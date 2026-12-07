"""Transactional SQLite store. Integer accounts and double-entry transfers are authoritative."""

from __future__ import annotations

import json
import os
import sqlite3
from concurrent.futures import Future
from contextlib import closing, contextmanager, nullcontext
from dataclasses import dataclass, replace
from functools import partial
from pathlib import Path
from queue import Empty, Full, Queue
from threading import Condition, Lock, Thread
from types import MappingProxyType
from weakref import WeakSet, ref

MAX_CREDITS = (1 << 63) - 1


class Conflict(ValueError):
    pass


class RateLimited(ValueError):
    def __init__(self, retry_after):
        super().__init__("registration rate limit reached")
        self.retry_after = max(1, int(retry_after))


class Forbidden(PermissionError):
    pass


class NotFound(LookupError):
    pass


class Overloaded(RuntimeError):
    pass


CATALOGS = {"task": "tasks", "agent": "agents", "policy": "policies"}
REJECTED = (Conflict, Forbidden, NotFound, ValueError, RateLimited)


def freeze(value):
    if isinstance(value, dict):
        return MappingProxyType({key: freeze(item) for key, item in value.items()})
    if isinstance(value, list):
        return tuple(map(freeze, value))
    return value


def thaw(value):
    if isinstance(value, MappingProxyType):
        return {key: thaw(item) for key, item in value.items()}
    if isinstance(value, tuple):
        return list(map(thaw, value))
    return value


@dataclass(frozen=True, slots=True)
class ReadSnapshot:
    actors_by_key_hash: MappingProxyType
    actors_by_id: MappingProxyType
    tasks: MappingProxyType
    agents: MappingProxyType
    policies: MappingProxyType
    open_task_count: int
    summary_counts: MappingProxyType
    task_state_counts: MappingProxyType
    version: int
    revision: int


class _ReadLease:
    def __init__(self, connection):
        self._connection = connection
        self._cursors = WeakSet()

    def __getattr__(self, name):
        connection = self._connection
        if connection is None:
            raise sqlite3.ProgrammingError("Cannot operate on a closed database.")
        member = getattr(connection, name)
        if not callable(member):
            return member

        def invoke(*args, **kwargs):
            if self._connection is None:
                raise sqlite3.ProgrammingError("Cannot operate on a closed database.")
            result = member(*args, **kwargs)
            if isinstance(result, sqlite3.Cursor):
                self._cursors.add(result)
            return result

        return invoke

    def _release(self):
        self._connection = None
        for cursor in self._cursors:
            try:
                cursor.close()
            except sqlite3.ProgrammingError:
                pass


class _ReadPool:
    def __init__(self, size, connect):
        self._size, self._connect = size, connect
        self._condition = Condition()
        self._idle = []
        self._leased = 0
        self._closed = False

    @contextmanager
    def borrow(self):
        with self._condition:
            self._condition.wait_for(lambda: self._closed or self._leased < self._size)
            if self._closed:
                raise RuntimeError("read pool is closed")
            connection = self._idle.pop() if self._idle else None
            self._leased += 1
        try:
            if connection is None:
                connection = self._connect(query_only=True)
            yield connection
        finally:
            try:
                if connection is not None:
                    connection.rollback()
            except sqlite3.Error:
                connection.close()
                connection = None
            finally:
                with self._condition:
                    if connection is not None:
                        self._idle.append(connection)
                    self._leased -= 1
                    self._condition.notify_all()

    def close(self):
        with self._condition:
            self._closed = True
            self._condition.notify_all()
            self._condition.wait_for(lambda: not self._leased)
            while self._idle:
                self._idle.pop().close()


class _DataVersion:
    def __init__(self, connection):
        self._connection = connection
        self._guard = nullcontext() if sqlite3.threadsafety == 3 else Lock()
        self.seen = None

    def read(self):
        with self._guard, closing(self._connection.execute("PRAGMA data_version")) as cursor:
            return cursor.fetchone()[0]

    def __del__(self):
        self._connection.close()


class Store:
    def __init__(self, path: str, *, read_pool_size=8, max_queue_size=1024, max_batch_size=64):
        if min(read_pool_size, max_queue_size, max_batch_size) < 1:
            raise ValueError("store pool, queue and batch sizes must be positive")
        self.sync_mode = os.environ.get("AGENT_MARKET_SYNC_MODE", "NORMAL").upper()
        if self.sync_mode not in {"NORMAL", "FULL"}:
            raise ValueError("AGENT_MARKET_SYNC_MODE must be NORMAL or FULL")
        self.path = str(Path(path).expanduser())
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._publication = Lock()
        self._lifecycle = Lock()
        self._close_gate = Lock()
        self._maintenance_gate = Lock()
        self._read_pool_size = read_pool_size
        self._queue = Queue(maxsize=max_queue_size)
        self._admission = Condition(self._lifecycle)
        self._max_batch_size = max_batch_size
        self._writer = None
        self._closed = True
        self._pending = 0
        self._maintenance = 0
        self._snapshot = None
        self._version = 0
        with closing(self.connect()) as c:
            journal = c.execute("PRAGMA journal_mode=WAL").fetchone()[0]
            if journal != "wal":
                raise RuntimeError(f"could not enable SQLite WAL (journal_mode={journal})")
            c.executescript("""
            BEGIN IMMEDIATE;
            CREATE TABLE IF NOT EXISTS registration_limits(
                subject TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL,
                PRIMARY KEY(subject,window));
            CREATE INDEX IF NOT EXISTS registration_window ON registration_limits(window);
            CREATE TABLE IF NOT EXISTS actors(
                id TEXT PRIMARY KEY, name TEXT NOT NULL, roles TEXT NOT NULL,
                key_hash TEXT UNIQUE NOT NULL, active INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE IF NOT EXISTS records(
                kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,
                PRIMARY KEY(kind,id));
            CREATE TABLE IF NOT EXISTS accounts(
                id TEXT PRIMARY KEY,balance INTEGER NOT NULL DEFAULT 0 CHECK(balance>=0));
            CREATE TABLE IF NOT EXISTS transfers(
                id TEXT PRIMARY KEY,source TEXT NOT NULL,target TEXT NOT NULL,
                amount INTEGER NOT NULL CHECK(amount>0),reason TEXT NOT NULL,
                task_id TEXT,at REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS events(
                seq INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT,
                actor_id TEXT NOT NULL,action TEXT NOT NULL,data TEXT NOT NULL,at REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS idempotency(
                actor_id TEXT NOT NULL,action TEXT NOT NULL,key TEXT NOT NULL,
                digest TEXT NOT NULL,result TEXT NOT NULL,
                PRIMARY KEY(actor_id,action,key));
            CREATE TABLE IF NOT EXISTS catalog_revision(revision INTEGER NOT NULL);
            INSERT INTO catalog_revision SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM catalog_revision);
            CREATE INDEX IF NOT EXISTS records_agent_owner ON records(json_extract(data,'$.owner_id'))
                WHERE kind='agent';
            CREATE INDEX IF NOT EXISTS records_active_task_buyer ON records(json_extract(data,'$.buyer_id'))
                WHERE kind='task' AND json_extract(data,'$.state')
                NOT IN ('SETTLED','NON_DELIVERY','NO_AWARD','VERIFICATION_FAILED');
            INSERT OR IGNORE INTO accounts(id) VALUES ('platform'), ('development');
            """)
            for table in ("actors", "records"):
                for action in ("INSERT", "UPDATE", "DELETE"):
                    clause = self._catalog_clause(table, action)
                    c.execute(f"""CREATE TRIGGER IF NOT EXISTS catalog_{table}_{action}
                        AFTER {action} ON {table} {clause} BEGIN
                        UPDATE catalog_revision SET revision=revision+1;
                        END""")
            c.commit()
        self.start()

    def start(self):
        """Start a fresh runtime, including on repeated ASGI lifespan startup."""
        with self._close_gate, self._lifecycle:
            if not self._closed:
                return
            self._open_readers()
            self._writer = None
            self._closed = False

    def _open_readers(self):
        pool = _ReadPool(self._read_pool_size, partial(self._connect, self.path, self.sync_mode))
        observer = _DataVersion(self.connect(query_only=True, cached_statements=0))
        connection = self.connect(query_only=True)
        try:
            version = observer.read()
            connection.execute("BEGIN")
            candidate = self._load_snapshot(connection)
            connection.rollback()
        except BaseException:
            connection.close()
            raise
        with self._publication:
            observer.seen = version
            self._pool, self._refresh, self._observer = pool, connection, observer
            self._publish(candidate)

    @staticmethod
    def _catalog_clause(table, action):
        if table == "actors":
            return ""
        kinds = "('task','agent','policy')"
        if action == "UPDATE":
            return f"WHEN OLD.kind IN {kinds} OR NEW.kind IN {kinds}"
        row = "OLD" if action == "DELETE" else "NEW"
        return f"WHEN {row}.kind IN {kinds}"

    def connect(self, *, query_only=False, cached_statements=128):
        return self._connect(
            self.path, self.sync_mode, query_only=query_only, cached_statements=cached_statements
        )

    @staticmethod
    def _connect(path, sync_mode, *, query_only, cached_statements=128):
        connection = sqlite3.connect(
            path,
            timeout=15,
            isolation_level=None,
            check_same_thread=False,
            cached_statements=cached_statements,
        )
        try:
            connection.row_factory = sqlite3.Row
            connection.executescript(f"""
                PRAGMA foreign_keys=ON;
                PRAGMA synchronous={sync_mode};
                PRAGMA busy_timeout=15000;
                PRAGMA temp_store=MEMORY;
                PRAGMA mmap_size=268435456;
                PRAGMA cache_size=-65536;
                PRAGMA wal_autocheckpoint=4000;
                PRAGMA recursive_triggers=ON;
            """)
            if query_only:
                connection.execute("PRAGMA query_only=ON")
            return connection
        except BaseException:
            connection.close()
            raise

    @contextmanager
    def read(self):
        """Borrow a query-only connection; the lease expires at context exit."""
        with self._pool.borrow() as connection:
            lease = _ReadLease(connection)
            try:
                yield lease
            finally:
                lease._release()

    @contextmanager
    def transaction(self):
        """Exclusive maintenance transaction for callers with external side effects."""
        with self._admission:
            if self._closed:
                raise RuntimeError("store is closed")
            self._maintenance += 1
        try:
            with self._maintenance_gate:
                with self._admission:
                    self._admission.wait_for(lambda: self._pending == 0)
                with closing(self.connect()) as connection:
                    connection.execute("BEGIN IMMEDIATE")
                    yield connection
                    candidate = self._load_snapshot(connection)
                    self._commit(connection, candidate)
        finally:
            with self._admission:
                self._maintenance -= 1
                self._admission.notify_all()

    def close(self):
        """Drain admitted writes, stop the writer, and release all read connections."""
        with self._close_gate:
            with self._admission:
                if self._closed:
                    return
                self._closed = True
                writer = self._writer
                self._admission.wait_for(lambda: self._maintenance == 0)
            if writer is not None:
                self._queue.put(None)
                writer.join()
            with self._publication:
                self._observer = None
                self._refresh.close()
            self._pool.close()

    def submit(self, operation):
        """Admit a synchronous transactional callable without waiting for SQLite."""
        future = Future()
        future.set_running_or_notify_cancel()
        with self._admission:
            if self._closed:
                raise RuntimeError("store is closed")
            if self._maintenance:
                raise Overloaded("market write queue is paused for maintenance")
            if self._writer is None:
                self._writer = Thread(
                    target=self._run_writer,
                    args=(ref(self), self._queue, self._max_batch_size),
                    name="agent-market-writer",
                    daemon=True,
                )
                self._writer.start()
            try:
                self._queue.put_nowait((operation, future))
            except Full:
                raise Overloaded("market write queue is full") from None
            self._pending += 1
        return future

    def write(self, operation):
        return self.submit(operation).result()

    @staticmethod
    def _run_writer(store_ref, queue, batch_size):
        connection = None
        try:
            while True:
                try:
                    first = queue.get(timeout=0.25)
                except Empty:
                    if store_ref() is None:
                        return
                    continue
                if first is None:
                    return
                batch = [first]
                stopping = False
                while len(batch) < batch_size:
                    try:
                        item = queue.get_nowait()
                    except Empty:
                        break
                    if item is None:
                        stopping = True
                        break
                    batch.append(item)
                store = store_ref()
                if store is None:
                    for _, future in batch:
                        future.set_exception(RuntimeError("store is closed"))
                    return
                try:
                    if connection is None:
                        connection = store._writer_connection()
                    outcomes = store._run_batch(connection, batch)
                except BaseException as exc:
                    if connection is not None:
                        connection.close()
                        connection = None
                    outcomes = [(False, exc.with_traceback(None))] * len(batch)
                with store._admission:
                    store._pending -= len(batch)
                    store._admission.notify_all()
                Store._reply_batch(batch, outcomes)
                if stopping:
                    return
                first = item = batch = store = outcomes = None
        finally:
            if connection is not None:
                connection.close()

    @staticmethod
    def _reply_batch(batch, outcomes):
        for (_, future), (success, value) in zip(batch, outcomes, strict=True):
            if success:
                future.set_result(value)
            else:
                future.set_exception(value)

    def _writer_connection(self):
        connection = self.connect()
        try:
            connection.execute("CREATE TEMP TABLE dirty(kind, id, reset, PRIMARY KEY(kind,id))")
            for table in ("actors", "records"):
                for action in ("INSERT", "UPDATE", "DELETE"):
                    clause = self._catalog_clause(table, action)
                    rows = (
                        ("NEW",) if action == "INSERT" else ("OLD",) if action == "DELETE" else ("OLD", "NEW")
                    )
                    reset = "1" if action == "DELETE" else "0"
                    if action == "UPDATE":
                        reset = "OLD.id IS NOT NEW.id OR OLD.rowid IS NOT NEW.rowid"
                        if table == "records":
                            reset += " OR OLD.kind IS NOT NEW.kind"
                    changes = [
                        f"INSERT INTO dirty VALUES ({row + '.kind' if table == 'records' else repr(table)},"
                        f"{row}.id,({reset})) ON CONFLICT(kind,id) DO UPDATE SET"
                        " reset=max(dirty.reset,excluded.reset);"
                        for row in rows
                    ]
                    connection.execute(f"""CREATE TEMP TRIGGER dirty_{table}_{action}
                        AFTER {action} ON main.{table} {clause} BEGIN {"".join(changes)} END""")
            return connection
        except BaseException:
            connection.close()
            raise

    def _run_batch(self, connection, batch):
        try:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("DELETE FROM dirty")
            baseline = self._snapshot
            if baseline is None or baseline.revision != self._revision(connection):
                baseline = self._load_snapshot(connection)
            outcomes = []
            for operation, _ in batch:
                connection.execute("SAVEPOINT write_operation")
                try:
                    outcome = (True, operation(connection))
                except REJECTED as exc:
                    connection.execute("ROLLBACK TO write_operation")
                    outcome = (False, exc.with_traceback(None))
                connection.execute("RELEASE write_operation")
                outcomes.append(outcome)
            candidate = self._update_snapshot(connection, baseline)
            self._commit(connection, candidate)
            return outcomes
        except BaseException:
            try:
                connection.rollback()
            finally:
                with self._publication:
                    self._snapshot = None
            raise

    def _publish(self, candidate):
        self._version += 1
        self._snapshot = replace(candidate, version=self._version)
        return self._snapshot

    def _commit(self, connection, candidate):
        with self._publication:
            candidate = replace(candidate, version=self._version + 1)
            connection.commit()
            self._version = candidate.version
            self._snapshot = candidate

    def snapshot(self):
        observer = self._observer
        if observer is None:
            raise RuntimeError("store is closed")
        seen = observer.seen
        if self._snapshot is not None and observer.read() == seen:
            snapshot = self._snapshot
            if snapshot is not None:
                return snapshot
        with self._publication:
            observer = self._observer
            if observer is None:
                raise RuntimeError("store is closed")
            version = observer.read()
            snapshot = self._snapshot
            if snapshot is None or version != observer.seen:
                connection = self._refresh
                connection.execute("BEGIN")
                try:
                    if snapshot is None or snapshot.revision != self._revision(connection):
                        candidate = self._load_snapshot(connection)
                        if snapshot is None or candidate.revision != snapshot.revision:
                            snapshot = self._publish(candidate)
                finally:
                    connection.rollback()
                observer.seen = version
            return snapshot

    @staticmethod
    def _revision(connection):
        return connection.execute("SELECT revision FROM catalog_revision").fetchone()[0]

    @staticmethod
    def _snapshot_actor(row):
        return freeze(
            {
                "id": row["id"],
                "name": row["name"],
                "roles": json.loads(row["roles"]),
                "active": bool(row["active"]),
            }
        )

    def _load_snapshot(self, connection):
        actors, keys = {}, {}
        catalogs = {name: {} for name in CATALOGS.values()}
        states = {}
        for row in connection.execute("SELECT * FROM actors ORDER BY rowid"):
            actor = actors[row["id"]] = self._snapshot_actor(row)
            if actor["active"]:
                keys[row["key_hash"]] = actor
        for row in connection.execute(
            "SELECT * FROM records WHERE kind IN ('task','agent','policy') ORDER BY rowid"
        ):
            record = freeze(json.loads(row["data"]))
            catalogs[CATALOGS[row["kind"]]][row["id"]] = record
            if row["kind"] == "task" and (state := record.get("state")) is not None:
                states[state] = states.get(state, 0) + 1
        return self._make_snapshot(connection, actors, keys, catalogs, states)

    def _update_snapshot(self, connection, baseline):
        changes = connection.execute("SELECT kind,id,reset FROM dirty").fetchall()
        if any(change["reset"] for change in changes):
            return self._load_snapshot(connection)
        if not changes:
            return baseline
        kinds = {change["kind"] for change in changes}
        actors, keys = baseline.actors_by_id, baseline.actors_by_key_hash
        if "actors" in kinds:
            updated = connection.execute("""SELECT actors.* FROM dirty CROSS JOIN actors USING(id)
                WHERE dirty.kind='actors' ORDER BY actors.rowid""").fetchall()
            updated_ids = {row["id"] for row in updated}
            actors = dict(actors)
            keys = {key: actor for key, actor in keys.items() if actor["id"] not in updated_ids}
            for row in updated:
                actor = actors[row["id"]] = self._snapshot_actor(row)
                if actor["active"]:
                    keys[row["key_hash"]] = actor
        catalogs = {name: getattr(baseline, name) for name in CATALOGS.values()}
        states = baseline.task_state_counts
        for kind in kinds & CATALOGS.keys():
            name = CATALOGS[kind]
            catalog = catalogs[name] = dict(catalogs[name])
            if kind == "task":
                states = dict(states)
            for row in connection.execute(
                """SELECT records.* FROM dirty CROSS JOIN records USING(kind,id)
                WHERE dirty.kind=? ORDER BY records.rowid""",
                (kind,),
            ):
                record = freeze(json.loads(row["data"]))
                if kind == "task":
                    old_state = catalog.get(row["id"], {}).get("state")
                    new_state = record.get("state")
                    if old_state is not None:
                        states[old_state] -= 1
                    if new_state is not None:
                        states[new_state] = states.get(new_state, 0) + 1
                catalog[row["id"]] = record
        return self._make_snapshot(connection, actors, keys, catalogs, states)

    def _make_snapshot(self, connection, actors, keys, catalogs, states):
        return ReadSnapshot(
            actors_by_key_hash=MappingProxyType(keys),
            actors_by_id=MappingProxyType(actors),
            **{name: MappingProxyType(items) for name, items in catalogs.items()},
            open_task_count=states.get("OPEN", 0),
            summary_counts=MappingProxyType(
                {"actors": len(actors), **{name: len(items) for name, items in catalogs.items()}}
            ),
            task_state_counts=MappingProxyType(states),
            version=0,
            revision=self._revision(connection),
        )

    @staticmethod
    def get(c, kind, ident):
        row = c.execute("SELECT data FROM records WHERE kind=? AND id=?", (kind, ident)).fetchone()
        if row is None:
            raise NotFound(f"{kind} not found")
        return json.loads(row[0])

    @staticmethod
    def put(c, kind, data):
        c.execute(
            "INSERT INTO records VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
            (kind, data["id"], json.dumps(data, allow_nan=False, separators=(",", ":"))),
        )
        return data

    @staticmethod
    def all(c, kind):
        return [
            json.loads(r[0])
            for r in c.execute("SELECT data FROM records WHERE kind=? ORDER BY rowid", (kind,))
        ]

    @staticmethod
    def balance(c, account):
        row = c.execute("SELECT balance FROM accounts WHERE id=?", (account,)).fetchone()
        if row and type(row[0]) is not int:
            raise Conflict("account balance is not an exact integer")
        return row[0] if row else 0

    @staticmethod
    def transfer(c, ident, source, target, amount, reason, task_id, at):
        if isinstance(amount, bool) or not isinstance(amount, int) or not 0 <= amount <= MAX_CREDITS:
            raise ValueError("amount must be a nonnegative integer number of credits")
        if amount == 0:
            return
        if source == target:
            raise ValueError("transfer accounts must differ")
        existing = c.execute("SELECT * FROM transfers WHERE id=?", (ident,)).fetchone()
        if existing:
            if (
                existing["source"],
                existing["target"],
                existing["amount"],
                existing["reason"],
                existing["task_id"],
            ) != (source, target, amount, reason, task_id):
                raise Conflict("transfer identifier reused with different terms")
            return
        if Store.balance(c, target) > MAX_CREDITS - amount:
            raise Conflict("target balance exceeds exact integer credit limit")
        c.execute("INSERT OR IGNORE INTO accounts(id) VALUES (?)", (target,))
        if source != "issuance":
            changed = c.execute(
                "UPDATE accounts SET balance=balance-? WHERE id=? AND balance>=?", (amount, source, amount)
            ).rowcount
            if not changed:
                raise Conflict("insufficient available credits")
        c.execute("UPDATE accounts SET balance=balance+? WHERE id=?", (amount, target))
        c.execute(
            "INSERT INTO transfers VALUES (?,?,?,?,?,?,?)",
            (ident, source, target, amount, reason, task_id, at),
        )

    @staticmethod
    def event(c, task_id, actor, action, data, at):
        c.execute(
            "INSERT INTO events(task_id,actor_id,action,data,at) VALUES (?,?,?,?,?)",
            (task_id, actor, action, json.dumps(data, allow_nan=False), at),
        )
