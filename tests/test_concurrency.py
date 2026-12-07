import asyncio
import hashlib
import json
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event

import httpx
import pytest

from agent_market.api import create_app
from agent_market.benchmark import _fixture, bench_concurrency
from agent_market.db import Conflict, Forbidden, Overloaded, Store
from agent_market.service import Market


@pytest.fixture
def market(tmp_path):
    instance = Market(tmp_path / "market.db")
    try:
        yield instance
    finally:
        instance.store.close()


def assert_conserved(connection, minted):
    issued = connection.execute("SELECT SUM(amount) FROM transfers WHERE source='issuance'").fetchone()[0]
    balance, minimum, invalid = connection.execute(
        "SELECT SUM(balance), MIN(balance), SUM(typeof(balance)!='integer') FROM accounts"
    ).fetchone()
    assert issued == balance == minted
    assert minimum >= 0 and invalid == 0


def test_32_threads_cannot_overdraw_shared_buyer_escrow(market):
    clock = [1_800_000_000.0]
    market.clock = lambda: clock[0]
    actors, _, _, escrow, _ = _fixture(market, clock, 32)
    ready = Barrier(32)

    def confirm(task):
        ready.wait(timeout=10)
        try:
            return market.command(actors["operator"]["actor"], "confirm", {}, task, "reserve")["state"]
        except Conflict as exc:
            assert str(exc) == "insufficient available credits"
            return "rejected"

    before = market.store.snapshot()
    with ThreadPoolExecutor(max_workers=32) as executor:
        outcomes = list(executor.map(confirm, escrow))
    assert outcomes.count("AWARDED") == outcomes.count("rejected") == 16
    after = market.store.snapshot()
    with market.store.read() as connection:
        assert_conserved(connection, (120 + 20 + 50) * 32)
        buyer = actors["buyer"]["actor"]["id"]
        assert Store.balance(connection, buyer) == 0
        for task, outcome in zip(escrow, outcomes, strict=True):
            expected = outcome == "AWARDED"
            assert Store.balance(connection, "escrow:" + task) == (120 if expected else 0)
            assert Store.balance(connection, "bond:" + task) == (50 if expected else 0)
            assert before.tasks[task]["state"] == "AWAITING_CONFIRMATION"
            assert after.tasks[task]["state"] == ("AWARDED" if expected else "AWAITING_CONFIRMATION")


def test_32_identical_http_bids_have_one_deposit_and_identical_results(market):
    clock = [1_800_000_000.0]
    market.clock = lambda: clock[0]
    actors, bid, bidding, _, _ = _fixture(market, clock, 2)
    task = bidding[0]

    async def race():
        app = create_app(market=market)
        headers = {"Authorization": "Bearer " + actors["owner"]["api_key"], "Idempotency-Key": "same"}
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app),
                base_url="http://test",
                headers=headers,
            ) as client,
        ):
            ready = asyncio.Barrier(32)

            async def send():
                await ready.wait()
                return await client.post(f"/api/tasks/{task}/bids", json=bid)

            responses = await asyncio.gather(*(send() for _ in range(32)))
            assert {response.status_code for response in responses} == {200}
            assert all(response.json() == responses[0].json() for response in responses)
            with market.store.read() as connection:
                assert_conserved(connection, 380)
                assert connection.execute(
                    "SELECT COUNT(*),SUM(amount) FROM transfers WHERE task_id=? AND reason='bid capacity deposit'",
                    (task,),
                ).fetchone()[:] == (1, 10)
                assert (
                    connection.execute(
                        "SELECT COUNT(*) FROM events WHERE task_id=? AND action='sealed_bid_received'",
                        (task,),
                    ).fetchone()[0]
                    == 1
                )
            assert len(market.store.snapshot().tasks[task]["bids"]) == 1

    asyncio.run(race())
    assert not market.store._writer.is_alive()


def test_mixed_batch_has_one_commit_and_exact_savepoint_rollbacks(market):
    store = market.store
    trace = []
    started, release = Event(), Event()

    def hold(connection):
        connection.set_trace_callback(trace.append)
        started.set()
        assert release.wait(10)

    def operation(identifier, failure=None):
        def perform(connection):
            Store.put(connection, "task", {"id": identifier, "state": "OPEN", "tools": ["json"]})
            Store.transfer(connection, identifier, "issuance", identifier, 7, "test", identifier, 0)
            if failure:
                raise failure
            return identifier

        return perform

    first = store.submit(hold)
    assert started.wait(10)
    old = store.snapshot()
    conflict, invalid = Conflict("local conflict"), ValueError("invalid operation")
    try:
        jobs = [
            store.submit(operation(identifier, error))
            for identifier, error in (
                ("valid-first", None),
                ("conflict", conflict),
                ("invalid", invalid),
                ("valid-last", None),
            )
        ]
        assert all(not job.done() for job in jobs)
        assert store.snapshot() is old
    finally:
        release.set()
    first.result(10)
    assert jobs[0].result(10) == "valid-first"
    assert jobs[1].exception(10) is conflict
    assert jobs[2].exception(10) is invalid
    assert jobs[3].result(10) == "valid-last"
    assert trace.count("BEGIN IMMEDIATE") == 1
    assert trace.count("COMMIT") == 2
    assert trace.count("ROLLBACK TO write_operation") == 2
    snapshot = store.snapshot()
    assert old.tasks == {} and snapshot.version == old.version + 2
    assert list(snapshot.tasks) == ["valid-first", "valid-last"]
    assert snapshot.open_task_count == 2
    with pytest.raises(TypeError):
        snapshot.tasks["valid-first"]["tools"][0] = "mutated"
    with store.read() as connection:
        assert_conserved(connection, 14)
        assert not Store.balance(connection, "invalid")


def test_coherence_across_instances_and_processes_including_key_revocation(market):
    admin = market.bootstrap()
    other = Market(market.store.path)
    try:
        old = market.store.snapshot()
        owner = other.command(admin["actor"], "create_actor", {"name": "external", "roles": ["owner"]})
        assert market.authenticate(owner["api_key"]) == owner["actor"]
        assert owner["actor"]["id"] not in old.actors_by_id
        agent = other.command(owner["actor"], "agent", {"name": "remote agent"})
        assert market.public_catalog("agents")["items"][0]["id"] == agent["id"]
    finally:
        other.store.close()
    code = """
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as connection:
    connection.execute("UPDATE actors SET active=0 WHERE id=?", (sys.argv[2],))
    connection.execute("INSERT INTO records VALUES ('task', 'external-task', ?)", (sys.argv[3],))
"""
    subprocess.run(
        [
            sys.executable,
            "-c",
            code,
            market.store.path,
            owner["actor"]["id"],
            json.dumps({"id": "external-task", "state": "OPEN"}),
        ],
        check=True,
        timeout=10,
    )
    with pytest.raises(Forbidden, match="invalid API key"):
        market.authenticate(owner["api_key"])
    assert market.public_catalog("tasks", task_state="OPEN")["items"] == [
        {"id": "external-task", "state": "OPEN"}
    ]


def test_queue_backpressure_keeps_http_responsive_and_lifespan_drains(tmp_path):
    market = Market(tmp_path / "small.db", max_queue_size=1)
    admin = market.bootstrap()
    started, release = Event(), Event()

    def hold(connection):
        started.set()
        assert release.wait(10)

    async def check():
        app = create_app(market=market)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app),
                base_url="http://test",
                headers={"Authorization": "Bearer " + admin["api_key"]},
            ) as client,
        ):
            first = market.store.submit(hold)
            try:
                assert await asyncio.to_thread(started.wait, 5)
                queued = market.store.submit(lambda connection: "drained")
                with pytest.raises(Overloaded):
                    market.store.submit(lambda connection: None)
                response = await asyncio.wait_for(
                    client.post(
                        "/api/admin/fund",
                        json={
                            "actor_id": admin["actor"]["id"],
                            "amount": 1,
                        },
                    ),
                    5,
                )
                assert response.status_code == 503 and response.headers["retry-after"] == "1"
                assert (await asyncio.wait_for(client.get("/api/me"), 5)).json() == admin["actor"]
                assert not first.done() and not queued.done()
            finally:
                release.set()
        assert first.result(0) is None and queued.result(0) == "drained"
        assert not market.store._writer.is_alive()
        with pytest.raises(RuntimeError, match="closed"):
            with market.store.read():
                pass

    asyncio.run(check())


def test_snapshot_deltas_do_not_reparse_unrelated_records_and_read_pool_reuses_leases(monkeypatch, market):
    store = market.store
    admin = market.bootstrap()
    key_hash = hashlib.sha256(admin["api_key"].encode()).hexdigest()
    store.write(lambda connection: Store.put(connection, "agent", {"id": "old", "tools": ["json"]}))
    before = store.snapshot()
    with store.read() as first:
        assert first.execute("PRAGMA query_only").fetchone()[0] == 1
        underlying = first._connection
        first.execute("BEGIN")
        cursor = first.execute("SELECT 42")
    with store.read() as second:
        assert not second.in_transaction
        assert first._connection is None
        assert second._connection is underlying
        with pytest.raises(sqlite3.ProgrammingError):
            cursor.fetchone()
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            second.execute("UPDATE actors SET active=0")

    def fail_full_reload(connection):
        pytest.fail("local write or read reloaded the full catalog")

    monkeypatch.setattr(store, "_load_snapshot", fail_full_reload)
    store.write(lambda connection: Store.put(connection, "agent", {"id": "new"}))
    after = store.snapshot()
    assert after.agents["old"] is before.agents["old"]
    assert after.actors_by_key_hash[key_hash] is before.actors_by_key_hash[key_hash]
    assert market.public_catalog("agents")["items"] == [{"id": "new"}, {"id": "old", "tools": ["json"]}]


def test_unexpected_failure_rolls_back_batch_then_rebuilds(market):
    store = market.store
    started, release = Event(), Event()

    def hold(connection):
        started.set()
        assert release.wait(10)

    def transfer(connection):
        Store.transfer(connection, "batch-fund", "issuance", "recipient", 7, "test", None, 0)

    def fail(connection):
        Store.put(connection, "task", {"id": "not-committed", "state": "OPEN"})
        raise OSError("unexpected writer failure")

    first = store.submit(hold)
    try:
        assert started.wait(10)
        success_before_failure = store.submit(transfer)
        unexpected_failure = store.submit(fail)
    finally:
        release.set()
    first.result(10)
    for job in (success_before_failure, unexpected_failure):
        with pytest.raises(OSError, match="unexpected writer failure"):
            job.result(10)
    assert store.snapshot().tasks == {}
    with store.read() as connection:
        assert Store.balance(connection, "recipient") == 0
    store.write(transfer)
    with store.read() as connection:
        assert_conserved(connection, 7)


def test_lifespan_can_restart_the_same_app_and_reopen_database(market):
    admin = market.bootstrap()

    async def check():
        app = create_app(market=market)
        headers = {"Authorization": "Bearer " + admin["api_key"]}
        for amount in (1, 2):
            async with (
                app.router.lifespan_context(app),
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app),
                    base_url="http://test",
                    headers=headers,
                ) as client,
            ):
                response = await client.post(
                    "/api/admin/fund", json={"actor_id": admin["actor"]["id"], "amount": 1}
                )
                assert response.status_code == 200 and response.json()["balance"] == amount
            assert not market.store._writer.is_alive()

    asyncio.run(check())


def test_configurable_wal_and_full_sync(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_MARKET_SYNC_MODE", "FULL")
    store = Store(tmp_path / "full.db")
    try:

        def pragmas(connection):
            return tuple(
                connection.execute(f"PRAGMA {name}").fetchone()[0]
                for name in (
                    "journal_mode",
                    "synchronous",
                    "busy_timeout",
                    "temp_store",
                    "mmap_size",
                    "cache_size",
                    "wal_autocheckpoint",
                    "query_only",
                )
            )

        expected = ("wal", 2, 15000, 2, 268435456, -65536, 4000)
        assert store.write(pragmas) == (*expected, 0)
        with store.read() as connection:
            assert pragmas(connection) == (*expected, 1)
    finally:
        store.close()


def test_disposable_benchmark_reports_verified_workload():
    result = bench_concurrency(readers=2, writers=4, reads_per_reader=3)
    assert result["reads"] == 6 and result["writes"] == 16
    assert result["escrow_successes"] == result["escrow_insufficient_credit_rejections"] == 2
    assert result["zero double-spend verified"] and result["zero SQLITE_BUSY errors"]
    assert result["read_latency_ms"]["p99"] >= result["read_latency_ms"]["p50"] > 0
