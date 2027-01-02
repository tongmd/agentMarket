"""GitHub community tasks and project-scoped contribution points."""

import asyncio
import json
import secrets
import math
import os
import threading
from time import monotonic_ns
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool
import re
import hashlib
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Literal
from uuid import UUID

import httpx
from fastapi import Depends, Header, HTTPException, Request
from pydantic import BaseModel, Field

from .db import Conflict, Forbidden, NotFound

PROJECTS = json.loads(Path(__file__).with_name("projects.json").read_text())
FAIRHAND = "tongmd/fairhand"
FAIRHAND_ID, ADMIN = PROJECTS[FAIRHAND]
BROKER = "https://app.ulemii.com/auth/fairhand/exchange"


class Proof(BaseModel):
    code: str = Field(pattern="^[a-f0-9]{64}$")
    verifier: str = Field(pattern="^[a-f0-9]{64}$")


class Job(BaseModel):
    repo: str = Field(max_length=160)
    title: str = Field(min_length=1, max_length=500)
    credits: int = Field(strict=True, ge=1, le=1_000_000_000)
    request_id: UUID
    assignee_id: int | None = Field(default=None, strict=True, gt=0, lt=2**63)


class MessageInput(BaseModel):
    repo: str = Field(max_length=160)
    recipient_id: int = Field(strict=True, gt=0, lt=2**63)
    body: str = Field(min_length=1, max_length=2000)
    request_id: UUID
    task_id: str | None = Field(default=None, pattern="^fh_[a-f0-9]{32}$")


class Assignment(BaseModel):
    assignee_id: int | None = Field(strict=True, gt=0, lt=2**63)


class TagEdit(BaseModel):
    repo: str = Field(max_length=160)
    github_id: int = Field(strict=True, gt=0, lt=2**63)
    action: Literal["add", "remove"]
    tags: list[str] = Field(min_length=1, max_length=32)


class Review(BaseModel):
    action: Literal["submit", "verify", "reject", "cancel"]
    pr: int | None = Field(default=None, ge=1, le=2147483647)
    sha: str | None = Field(default=None, pattern="^[a-f0-9]{40}$")


def request_json(url, proof=None):
    try:
        response = httpx.request(
            "POST" if proof else "GET",
            url,
            json=proof,
            timeout=10,
            follow_redirects=False,
            headers={"User-Agent": "Fairhand"},
        )
        if response.status_code in (400, 401, 403, 404) and proof:
            raise HTTPException(401, "Login expired or already used")
        response.raise_for_status()
        return response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(502, "GitHub verification unavailable. Retry later.") from None


def github(path):
    return request_json("https://api.github.com/" + path)


def write(store, fn):
    if hasattr(store, "write"):
        return store.write(fn)
    with store.transaction() as c:
        return fn(c)


def identity(market, uid):
    def op(c):
        row = c.execute("SELECT actor FROM fh_users WHERE uid=?", (uid,)).fetchone()
        if row:
            actor = market._actor(c, row[0])
            result = {"actor": actor}
        else:
            result = market._new_actor(c, f"GitHub {uid}", ["buyer", "owner"])
            c.execute("INSERT INTO fh_users VALUES (?,?)", (uid, result["actor"]["id"]))
        token = secrets.token_urlsafe(32)
        c.execute("DELETE FROM fh_sessions WHERE expires<=?", (market.clock(),))
        c.execute(
            "INSERT INTO fh_sessions VALUES(?,?,?)",
            (hashlib.sha256(token.encode()).hexdigest(), uid, market.clock() + 30 * 86400),
        )
        return {"actor": result["actor"], "api_key": token, "github_id": uid}

    return write(market.store, op)


def load(c, task):
    row = c.execute("SELECT data FROM fh_jobs WHERE id=?", (task,)).fetchone()
    if not row:
        raise NotFound("Code task not found")
    return json.loads(row[0])


def save(market, c, actor, job, event):
    c.execute(
        "INSERT INTO fh_jobs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        (job["id"], json.dumps(job)),
    )
    market.store.event(c, job["id"], actor, "github_" + event, job, market.clock())
    return job


def standings(c, repo_id):
    """One snapshot for the initial attribution and all verified PRs.

    Totals are arbitrary-precision Python integers. SQLite stores decimal text
    and clients receive strings, so neither SQL SUM nor JS floats round a vote.
    """
    rows = c.execute(
        """SELECT uid,points,0 FROM fh_baselines WHERE repo_id=?
           UNION ALL SELECT uid,points,prs FROM fh_scores WHERE repo_id=?""",
        (repo_id, repo_id),
    )
    scores = {}
    total = 0
    for uid, points, prs in rows:
        old, merged = scores.get(uid, (0, 0))
        scores[uid] = (old + int(points), merged + prs)
        total += int(points)
    return scores, total


def may_publish(c, rid, owner, uid):
    scores, total = standings(c, rid)
    if not total:
        return uid == owner
    return 10 * scores.get(uid, (0, 0))[0] > 3 * total


def normalize(tags):
    values = {t.strip().casefold() for t in tags}
    if len(values) > 32 or any(not re.fullmatch(r"[\w][\w.+#/-]{0,39}", t) for t in values):
        raise ValueError("Use up to 32 tags, each 1–40 letters, numbers or _ . + # / -")
    return sorted(values)


def directory(c, uid, repo, tags):
    if repo not in visible(c, uid):
        raise Forbidden("Community membership required")
    owner = projects(c)[repo][1]
    roster = {owner: []}
    for row in c.execute("SELECT uid FROM fh_members WHERE repo=? AND status='approved'", (repo,)):
        roster[row[0]] = []
    for target, tag in c.execute("SELECT uid,tag FROM fh_tags WHERE repo=? ORDER BY tag", (repo,)):
        if target in roster:
            roster[target].append(tag)
    wanted = set(normalize(tags))
    rows = []
    for target, skills in roster.items():
        matched = sorted(wanted.intersection(skills))
        if wanted and (not matched or target == uid):
            continue
        rows.append(
            dict(repo=repo, github_id=target, tags=skills, matched=matched, can_assign_to=target != uid)
        )
    return sorted(rows, key=lambda row: (-len(row["matched"]), row["github_id"]))


def edit_tags(c, uid, body):
    repo, target = body.repo, body.github_id
    if repo not in projects(c) or projects(c)[repo][1] != uid:
        raise Forbidden("Repository owner only")
    if repo not in visible(c, target):
        raise Forbidden("Approved member required")
    tags = normalize(body.tags)
    sql = (
        "INSERT OR IGNORE INTO fh_tags VALUES(?,?,?)"
        if body.action == "add"
        else "DELETE FROM fh_tags WHERE repo=? AND uid=? AND tag=?"
    )
    c.executemany(sql, [(repo, target, tag) for tag in tags])
    current = [
        r[0] for r in c.execute("SELECT tag FROM fh_tags WHERE repo=? AND uid=? ORDER BY tag", (repo, target))
    ]
    if len(current) > 32:
        raise Conflict("Limit of 32 tags per member")
    return dict(repo=repo, github_id=target, tags=current)


def set_target(c, job, uid, target):
    if target is not None and (target == uid or job["repo"] not in visible(c, target)):
        raise Forbidden("Choose another approved project member")
    job["assignee_id"] = target
    c.execute("DELETE FROM fh_inbox WHERE task=?", (job["id"],))
    if target is not None:
        c.execute("INSERT INTO fh_inbox VALUES(?,?,?)", (secrets.token_hex(16), target, job["id"]))


def publish(market, user, body):
    aid, uid = user
    if not body.title.strip():
        raise ValueError("A task description is required")
    task = "fh_" + hashlib.sha256(f"{aid}/{body.request_id}".encode()).hexdigest()[:32]

    def op(c):
        market._actor(c, aid)
        if body.repo not in visible(c, uid):
            raise Forbidden("Community membership required")
        rid, owner = projects(c)[body.repo]
        terms = dict(
            repo_id=rid,
            owner_id=owner,
            repo=body.repo,
            title=body.title,
            credits=body.credits,
            publisher=aid,
            id=task,
        )
        try:
            existing = load(c, task)
        except NotFound:
            # Check the exact current share in the same transaction as creation.
            # A retry of an existing job remains safe after the share changes.
            if not may_publish(c, rid, owner, uid):
                raise Forbidden("Publishing requires more than 30% of this project's points")
            job = dict(**terms, state="open", published_at=market.clock())
            if body.assignee_id is not None:
                job["initial_assignee_id"] = body.assignee_id
                set_target(c, job, uid, body.assignee_id)
            return save(market, c, aid, job, "published")
        if existing.get("initial_assignee_id") != body.assignee_id or any(
            existing[k] != v for k, v in terms.items()
        ):
            raise Conflict("Publication request already used")
        return existing

    return write(market.store, op)


def credit_pull(c, job):
    rid, uid = job["repo_id"], job["author"]
    inserted = c.execute(
        """INSERT INTO fh_credited(repo_id,pr,sha,task,uid,points)
           VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING""",
        (rid, job["pr"], job["sha"], job["id"], uid, str(job["credits"])),
    ).rowcount
    if not inserted:
        raise Conflict("PR or commit already credited")
    prev = c.execute("SELECT points FROM fh_scores WHERE repo_id=? AND uid=?", (rid, uid)).fetchone()
    points = int(prev[0]) if prev else 0
    c.execute(
        """INSERT INTO fh_scores(repo_id,uid,points,prs) VALUES(?,?,?,1)
           ON CONFLICT(repo_id,uid) DO UPDATE SET points=excluded.points,prs=fh_scores.prs+1""",
        (rid, uid, str(points + job["credits"])),
    )


# Share the bounded pool across simultaneous publisher reviews.
_repair_reads = ThreadPoolExecutor(max_workers=4, thread_name_prefix="fairhand-repair")


def check_results(repo, sha):
    runs = github(f"repos/{repo}/commits/{sha}/check-runs?per_page=100")
    checks = runs["check_runs"]
    if runs["total_count"] != len(checks) or any(r["status"] != "completed" for r in checks):
        raise Conflict("Checks incomplete or unsuccessful")
    status = github(f"repos/{repo}/commits/{sha}/status")
    if status["total_count"] and status["state"] != "success":
        raise Conflict("Commit status has not passed")
    return checks, status["total_count"]


def repair_evidence(job, merge, branch, failures):
    """Only a publisher's explicit review can accept a directly repaired merge."""
    from urllib.parse import quote

    repo = job["repo"]
    error = "Require a direct default-branch fix passing the same GitHub Actions jobs"
    if not re.fullmatch("[a-f0-9]{40}", merge) or len(failures) > 10:
        raise Conflict(error)
    history = github(f"repos/{repo}/compare/{merge}...{quote(branch, safe='')}?per_page=100")
    if history["status"] != "ahead" or history["merge_base_commit"]["sha"] != merge:
        raise Conflict(error)
    candidates = [c["sha"] for c in history["commits"] if [p["sha"] for p in c["parents"]] == [merge]]
    if len(candidates) != 1 or not re.fullmatch("[a-f0-9]{40}", candidates[0]):
        raise Conflict(error)
    fix = candidates[0]
    detail_read = _repair_reads.submit(github, f"repos/{repo}/commits/{fix}")
    paths_read = _repair_reads.submit(github, f"repos/{repo}/pulls/{job['pr']}/files?per_page=100")
    results_read = _repair_reads.submit(check_results, repo, fix)
    detail = detail_read.result()
    paths = {f["filename"] for f in detail["files"]}
    if (
        detail["sha"] != fix
        or len(detail["files"]) >= 300
        or any(
            f.get(k, "").startswith(".github/")
            for f in detail["files"]
            for k in ("filename", "previous_filename")
        )
    ):
        raise Conflict(error)
    original = paths_read.result()
    if not paths.intersection(f["filename"] for f in original):
        raise Conflict(error)
    checks, statuses = results_read.result()
    if any(r["conclusion"] not in ("success", "neutral", "skipped") for r in checks):
        raise Conflict(error)

    runs = {}

    def workflow(check, sha, repaired):
        match = re.fullmatch(
            rf"https://github\.com/{re.escape(repo)}/actions/runs/(\d+)/job/\d+",
            check.get("details_url") or "",
        )
        if (check.get("app") or {}).get("id") != 15368 or not match:
            raise Conflict(error)
        run_id = match[1]
        if run_id not in runs:
            if len(runs) >= 12:
                raise Conflict(error)
            runs[run_id] = github(f"repos/{repo}/actions/runs/{run_id}")
        run = runs[run_id]
        if run["head_sha"] != sha or run["repository"]["id"] != job["repo_id"]:
            raise Conflict(error)
        if repaired and (
            run["event"] != "push"
            or run["head_branch"] != branch
            or run["conclusion"] != "success"
            or run["actor"]["id"] != job["owner_id"]
        ):
            raise Conflict(error)
        return run["workflow_id"], check["name"]

    required = {workflow(r, job["sha"], False) for r in failures}
    passed = {
        workflow(r, fix, True)
        for r in checks
        if r["conclusion"] == "success"
        and r["name"] in {name for _, name in required}
        and (r.get("app") or {}).get("id") == 15368
    }
    if not required.issubset(passed):
        raise Conflict(error)
    return dict(
        repair_sha=fix,
        repair_checks=len(checks) + statuses,
        failed_check_ids=[r["id"] for r in failures],
        review_run_ids=sorted(runs),
    )


def inspect_pr(job, number, uid, verify=False, *, automatic=False, allow_repair=False):
    repo = job["repo"]
    rid, owner = job["repo_id"], job["owner_id"]
    data = github(f"repos/{repo}/pulls/{number}")
    base = data["base"]["repo"]
    if (
        base["id"] != rid
        or base["owner"]["id"] != owner
        or base["private"]
        or data["user"]["id"] != uid
        or data["number"] != number
        or data["draft"]
        or data["base"]["ref"] != base["default_branch"]
        or not data["changed_files"]
    ):
        raise Forbidden("Require the author's nonempty PR to the registered default branch")
    sha = data["head"]["sha"]
    if not re.fullmatch("[a-f0-9]{40}", sha):
        raise Conflict("Missing head commit")
    if verify:
        if sha != job["sha"] or not data["merged"] or not data.get("merge_commit_sha"):
            raise Conflict("Merge this exact revision before verification")
        if data.get("merged_at") and datetime.fromisoformat(
            data["merged_at"].replace("Z", "+00:00")
        ).timestamp() < int(job["published_at"]):
            raise Conflict("PR was merged before this task was published")
        if automatic:
            # A merge is approval only when the assigning publisher performed it
            # after the contributor had registered this exact revision.
            if (
                not data.get("merged_at")
                or (data.get("merged_by") or {}).get("id") != job["owner_id"]
                or job.get("assignee_id") != uid
                or datetime.fromisoformat(data["merged_at"].replace("Z", "+00:00")).timestamp()
                <= job["submitted_at"]
            ):
                raise Conflict("Publisher review required")
        checks, statuses = check_results(repo, sha)
        failures = [r for r in checks if r["conclusion"] not in ("success", "neutral", "skipped")]
        evidence = dict(merge_sha=data["merge_commit_sha"], checks=len(checks) + statuses)
        if failures:
            if not allow_repair or automatic or any(r["conclusion"] != "failure" for r in failures):
                raise Conflict("Checks incomplete or unsuccessful")
            evidence.update(repair_evidence(job, data["merge_commit_sha"], base["default_branch"], failures))
        if automatic and not (statuses or any(run["conclusion"] == "success" for run in checks)):
            raise Conflict("No successful check yet")
        return evidence
    return dict(sha=sha, pr=number, author=uid)


def review(market, user, task, body, *, automatic=False):
    aid, uid = user
    with market.store.read() as c:
        job = load(c, task)
        if job["repo"] not in visible(c, uid):
            raise Forbidden("Community membership required")
    action = body.action
    if action != "submit" and aid != job["publisher"]:
        raise Forbidden("Publisher only")
    if job["state"] in ("credited", "cancelled"):
        if (action == "verify" and body.sha == job.get("sha") and job["state"] == "credited") or (
            action == "cancel" and job["state"] == "cancelled"
        ):
            return job
        raise Conflict("Task closed")
    if action == "submit":
        if aid == job["publisher"] or (job["state"] == "submitted" and job["worker"] != aid):
            raise Forbidden("Cannot submit here")
        if job.get("assignee_id") not in (None, uid):
            raise Forbidden("Assigned to another member")
        if not body.pr:
            raise ValueError("PR number required")
        evidence = inspect_pr(job, body.pr, uid)
    elif action in ("verify", "reject"):
        if job["state"] != "submitted" or body.sha != job["sha"]:
            raise Conflict("Specify the reviewed head SHA")
        if action == "verify":
            evidence = inspect_pr(
                job,
                job["pr"],
                job["author"],
                True,
                automatic=automatic,
                allow_repair=uid == job["owner_id"] and not automatic,
            )
            if automatic:
                evidence["verified_by_merge"] = True
    elif job["state"] != "open":
        raise Conflict("Review the submission first")

    def op(c):
        market._actor(c, aid)
        if job["repo"] not in visible(c, uid):
            raise Forbidden("Community membership required")
        current = load(c, task)
        if current != job:
            raise Conflict("Task changed during review")
        if action == "submit":
            current.update(evidence, worker=aid, state="submitted", submitted_at=market.clock())
        elif action == "reject":
            for k in ("worker", "author", "pr", "sha", "submitted_at"):
                current.pop(k, None)
            current["state"] = "open"
        elif action == "verify":
            market._actor(c, current["worker"])
            credit_pull(c, current)
            current.update(evidence, state="credited")
        else:
            current["state"] = "cancelled"
        if action in ("submit", "cancel"):
            c.execute("DELETE FROM fh_inbox WHERE task=?", (task,))
        return save(market, c, aid, current, action)

    return write(market.store, op)


def reconcile_merge(market, cursor=""):
    """Round-robin one owner-assigned submission per tick, outside the write lock."""
    with market.store.read() as c:
        row = c.execute(
            """SELECT j.id,u.actor,json_extract(j.data,'$.sha')
               FROM fh_jobs j JOIN fh_users u ON u.actor=json_extract(j.data,'$.publisher')
               WHERE u.uid=? AND u.uid=json_extract(j.data,'$.owner_id')
                 AND json_extract(j.data,'$.state')='submitted'
                 AND json_extract(j.data,'$.submitted_at') IS NOT NULL
                 AND json_extract(j.data,'$.assignee_id')=json_extract(j.data,'$.author')
               ORDER BY j.id<=?,j.id LIMIT 1""",
            (ADMIN, cursor),
        ).fetchone()
    if not row:
        return ""
    task, actor, sha = row
    try:
        review(market, (actor, ADMIN), task, Review(action="verify", sha=sha), automatic=True)
    except (Conflict, Forbidden, NotFound, HTTPException):
        # Still open, checks pending, GitHub unavailable or concurrent review.
        # Leave the submission intact and advance so other requests get a turn.
        pass
    return task


def remind_assignments(market):
    """One live notice per open assignment, even across workers and restarts."""
    now = datetime.fromtimestamp(market.clock(), timezone(timedelta(hours=8)))
    if now.hour < 9:
        return 0
    day = now.date().isoformat()
    with market.store.read() as c:
        if c.execute("SELECT 1 FROM fh_daily WHERE day=?", (day,)).fetchone():
            return 0

    def op(c):
        if not c.execute("INSERT OR IGNORE INTO fh_daily VALUES(?)", (day,)).rowcount:
            return 0
        # Rotating the notification ID wakes watchers without stacking duplicates.
        return c.execute(
            """INSERT INTO fh_inbox(id,uid,task)
               SELECT lower(hex(randomblob(16))),json_extract(data,'$.assignee_id'),id
               FROM fh_jobs WHERE json_extract(data,'$.state')='open'
               AND json_extract(data,'$.assignee_id') IS NOT NULL
               ON CONFLICT(task) DO UPDATE SET id=excluded.id,uid=excluded.uid"""
        ).rowcount

    return write(market.store, op)


@contextmanager
def snapshot(store):
    # Pooled connections use autocommit. Pin visibility and data to the same WAL snapshot.
    with store.read() as c:
        c.execute("BEGIN")
        try:
            yield c
        finally:
            c.rollback()


MESSAGE_FIELDS = "id,repo,sender_id,recipient_id,task_id,body,created_at,read_at"


def messages(c, uid, allowed, unread=True, repo=None, limit=20):
    if repo is not None:
        allowed = allowed.intersection({repo})
    if not allowed:
        return []
    query = f"""SELECT {MESSAGE_FIELDS} FROM fh_messages
                WHERE recipient_id=? AND repo IN (SELECT value FROM json_each(?))"""
    if unread:
        query += " AND read_at IS NULL"
    query += " ORDER BY created_at DESC,rowid DESC LIMIT ?"
    return [dict(r) for r in c.execute(query, (uid, json.dumps(list(allowed)), max(1, min(limit, 100))))]


def send_message(market, u, body):
    actor, sender = u
    recipient, repo, task = body.recipient_id, body.repo, body.task_id
    request = str(body.request_id)
    mid = "msg_" + hashlib.sha256(f"{sender}/{request}".encode()).hexdigest()[:32]

    def op(c):
        text = body.body.strip()
        if not text:
            raise ValueError("A message is required")
        if sender == recipient or repo not in visible(c, sender) or repo not in visible(c, recipient):
            raise Forbidden("Choose another approved project member")
        if task is not None:
            try:
                job = load(c, task)
            except NotFound:
                raise Forbidden("Invalid project task") from None
            if job["repo"] != repo:
                raise Forbidden("Invalid project task")
        terms = dict(repo=repo, recipient_id=recipient, task_id=task, body=text)
        row = c.execute(
            f"SELECT {MESSAGE_FIELDS} FROM fh_messages WHERE sender_id=? AND request_id=?",
            (sender, request),
        ).fetchone()
        if row:
            if any(row[k] != v for k, v in terms.items()):
                raise Conflict("Message request already used")
            return dict(row)
        if c.execute(
            """SELECT 1 FROM fh_messages WHERE sender_id=? AND recipient_id=? AND repo=?
               AND read_at IS NULL LIMIT 1 OFFSET 199""",
            (sender, recipient, repo),
        ).fetchone():
            raise Conflict("Too many unread messages to this member")
        now = market.clock()
        c.execute(
            """INSERT INTO fh_messages(id,request_id,repo,sender_id,recipient_id,task_id,body,created_at)
               VALUES (?,?,?,?,?,?,?,?)""",
            (mid, request, repo, sender, recipient, task, text, now),
        )
        market.store.event(c, mid, actor, "github_message_sent", dict(repo=repo, recipient_id=recipient), now)
        return dict(id=mid, sender_id=sender, created_at=now, read_at=None, **terms)

    return write(market.store, op)


def migrate_fairhand(c):
    """Rename live project keys once in the install transaction. Audit events stay immutable."""
    c.execute("CREATE TABLE IF NOT EXISTS fh_migrations(name TEXT PRIMARY KEY)")
    if not c.execute("INSERT OR IGNORE INTO fh_migrations VALUES ('rename_fairhand')").rowcount:
        return
    old = "tongmd/agentMarket"
    # Fail atomically on conflicting keys instead of replacing any user's records.
    for table in ("fh_members", "fh_tags", "fh_messages"):
        c.execute(f"UPDATE {table} SET repo=? WHERE repo=?", (FAIRHAND, old))
    c.execute(
        """UPDATE fh_jobs SET data=json_set(data,'$.repo',?)
           WHERE json_extract(data,'$.repo')=? AND json_extract(data,'$.repo_id')=?""",
        (FAIRHAND, old, FAIRHAND_ID),
    )


def presence_ttl():
    try:
        ttl = float(os.getenv("AGENT_MARKET_PRESENCE_TTL", "300"))
    except ValueError:
        return 300.0
    return ttl if math.isfinite(ttl) and ttl > 0 else 300.0


class Heartbeat(BaseModel):
    source: str = ""


class Presence:
    def __init__(self, market):
        self.market = market
        self.lock = threading.Lock()
        # Serialize durable changes per user without holding the cache lock during I/O.
        self.stripes = [threading.Lock() for _ in range(128)]
        self.cache: dict[int, tuple[float, str]] = {}
        with market.store.read() as c:
            for uid, seen, source in c.execute("SELECT uid,last_seen,source FROM fh_presence WHERE last_seen>0"):
                self.cache[uid] = (seen, source)
        self.flushed = {uid: seen for uid, (seen, _) in self.cache.items()}
        self.waiters = {}
        self.logged_out = {}

    def check_session(self, uid, started):
        # A request authenticated before logout must not resurrect a revoked session.
        if started <= self.logged_out.get(uid, -1):
            raise HTTPException(401, "Run fairhand login")

    def touch(self, uid, source, started, force=False):
        source = re.sub("[^a-z0-9-]", "", source.lower())[:24] or "api"

        def update(reserve):
            with self.lock:
                self.check_session(uid, started)
                now = self.market.clock()
                due = force or uid not in self.flushed or now - self.flushed[uid] >= 30
                if due and not reserve:
                    return None, True
                self.cache[uid] = (now, source)
                if due:
                    self.flushed[uid] = now
                return now, due

        now, due = update(False)
        if not due:
            return now, source
        with self.stripes[uid % len(self.stripes)]:
            now, due = update(True)
            if not due:
                return now, source
            try:
                write(self.market.store, lambda c: self.persist(c, uid, now, source))
            except Exception:
                with self.lock:
                    self.flushed.pop(uid, None)
                raise
            return now, source

    @staticmethod
    def persist(c, uid, seen, source):
        c.execute("""INSERT INTO fh_presence(uid,last_seen,source) VALUES(?,?,?)
                     ON CONFLICT(uid) DO UPDATE SET last_seen=excluded.last_seen,source=excluded.source""",
                  (uid, seen, source))

    def logout(self, key):
        with self.market.store.read() as c:
            row = c.execute("SELECT uid FROM fh_sessions WHERE hash=?", (key,)).fetchone()
        if not row:
            return
        uid = row[0]

        def revoke(c):
            self.persist(c, uid, 0, "")
            c.execute("DELETE FROM fh_sessions WHERE hash=?", (key,))

        with self.stripes[uid % len(self.stripes)]:
            write(self.market.store, revoke)
            with self.lock:
                self.logged_out[uid] = monotonic_ns()
                self.cache.pop(uid, None)
                self.flushed.pop(uid, None)
        return uid

    def enrich(self, rows):
        ttl = presence_ttl()
        ids = [row["github_id"] for row in rows]
        with self.lock:
            now = self.market.clock()
            states = [(self.cache.get(uid), bool(self.waiters.get(uid))) for uid in ids]
        for row, (entry, listening) in zip(rows, states):
            seen, source = entry or (None, None)
            online = listening or (seen is not None and now - seen <= ttl)
            row.update(online=online, status="online" if online else "offline",
                       last_seen_at=utc_seen(seen), source=source)
        return ttl


def utc_seen(seen):
    if seen is None:
        return None
    return datetime.fromtimestamp(seen, timezone.utc).isoformat().replace("+00:00", "Z")


def install(app, market):
    with market.store.transaction() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS fh_presence(
            uid INTEGER PRIMARY KEY, last_seen REAL NOT NULL, source TEXT NOT NULL DEFAULT '')""")
        c.execute("CREATE TABLE IF NOT EXISTS fh_sessions(hash TEXT PRIMARY KEY,uid INTEGER,expires REAL)")
        c.execute(
            "CREATE TABLE IF NOT EXISTS fh_members(repo TEXT,uid INTEGER,status TEXT,PRIMARY KEY(repo,uid))"
        )
        c.execute(
            "CREATE TABLE IF NOT EXISTS fh_proposals(repo TEXT COLLATE NOCASE PRIMARY KEY,rid INTEGER UNIQUE,owner INTEGER,proposer INTEGER,status TEXT)"
        )

        c.execute("CREATE TABLE IF NOT EXISTS fh_users(uid INTEGER PRIMARY KEY,actor TEXT UNIQUE NOT NULL)")
        c.execute(
            "CREATE TABLE IF NOT EXISTS fh_tags(repo TEXT,uid INTEGER,tag TEXT,PRIMARY KEY(repo,uid,tag))"
        )
        c.execute(
            """CREATE TABLE IF NOT EXISTS fh_messages(
                id TEXT PRIMARY KEY, request_id TEXT NOT NULL, repo TEXT NOT NULL,
                sender_id INTEGER NOT NULL, recipient_id INTEGER NOT NULL, task_id TEXT,
                body TEXT NOT NULL, created_at REAL NOT NULL, read_at REAL,
                UNIQUE(sender_id, request_id))"""
        )
        c.execute(
            """CREATE INDEX IF NOT EXISTS fh_messages_recipient_unread
               ON fh_messages(recipient_id, read_at, created_at DESC)"""
        )
        c.execute("CREATE INDEX IF NOT EXISTS fh_messages_repo_created ON fh_messages(repo, created_at DESC)")
        c.execute(
            """CREATE INDEX IF NOT EXISTS fh_messages_unread_pair
               ON fh_messages(sender_id, recipient_id, repo) WHERE read_at IS NULL"""
        )
        c.execute("CREATE TABLE IF NOT EXISTS fh_inbox(id TEXT PRIMARY KEY,uid INTEGER,task TEXT UNIQUE)")
        c.execute("CREATE TABLE IF NOT EXISTS fh_daily(day TEXT PRIMARY KEY)")
        c.execute("CREATE INDEX IF NOT EXISTS fh_recipient ON fh_inbox(uid)")
        c.execute("CREATE TABLE IF NOT EXISTS fh_jobs(id TEXT PRIMARY KEY,data TEXT NOT NULL)")
        c.execute(
            """CREATE TABLE IF NOT EXISTS fh_credited(
                repo_id INTEGER NOT NULL,pr INTEGER NOT NULL,sha TEXT NOT NULL,
                task TEXT NOT NULL UNIQUE,uid INTEGER NOT NULL,points TEXT NOT NULL,
                PRIMARY KEY(repo_id,pr),UNIQUE(repo_id,sha))"""
        )
        c.execute(
            """CREATE TABLE IF NOT EXISTS fh_baselines(
                repo_id INTEGER NOT NULL,uid INTEGER NOT NULL,points TEXT NOT NULL,
                PRIMARY KEY(repo_id,uid))"""
        )
        c.execute(
            """CREATE TABLE IF NOT EXISTS fh_scores(
                repo_id INTEGER NOT NULL,uid INTEGER NOT NULL,points TEXT NOT NULL,
                prs INTEGER NOT NULL, PRIMARY KEY(repo_id,uid))"""
        )

        migrate_fairhand(c)

    presence = Presence(market)
    waiters = presence.waiters

    def authenticate(authorization: str = Header(default="")):
        started = monotonic_ns()
        if not authorization.startswith("Bearer "):
            raise HTTPException(401, "Run fairhand login")
        key = hashlib.sha256(authorization[7:].encode()).hexdigest()
        with market.store.read() as c:
            row = c.execute(
                "SELECT actor,u.uid FROM fh_sessions s JOIN fh_users u ON s.uid=u.uid JOIN actors a ON a.id=u.actor WHERE s.hash=? AND s.expires>? AND a.active=1",
                (key, market.clock()),
            ).fetchone()
        if not row:
            raise HTTPException(401, "Run fairhand login")
        return row[0], row[1], started

    def user(request: Request, u=Depends(authenticate)):
        source = "wait" if request.url.path.endswith("/messages/wait") else request.headers.get("X-Fairhand-Source", "api")
        presence.touch(u[1], source, u[2])
        request.state.auth_started = u[2]
        return u[:2]

    @app.post("/api/github/heartbeat")
    def heartbeat(request: Request, body: Heartbeat | None = None, u=Depends(authenticate)):
        source = (body and body.source) or request.headers.get("X-Fairhand-Source", "api")
        seen, source = presence.touch(u[1], source, u[2], force=True)
        return dict(github_id=u[1], online=True, status="online", last_seen_at=utc_seen(seen),
                    source=source, ttl_seconds=presence_ttl())

    from . import suite

    suite.install(app, market, user, projects, write)

    @app.post("/api/github/logout")
    async def logout(authorization: str = Header(default="")):
        key = hashlib.sha256(authorization[7:].encode()).hexdigest()
        uid = await run_in_threadpool(presence.logout, key)
        with presence.lock:
            listeners = waiters.pop(uid, ())
        for event in listeners:
            event.set()
        return {"ok": True}

    @app.get("/api/github/me")
    def me(u=Depends(user)):
        return dict(github_id=u[1], account=u[0], admin=u[1] == ADMIN)

    @app.get("/api/github/contributions")
    def contributions(u=Depends(user)):
        with market.store.read() as c:
            allowed = visible(c, u[1])
            result = []
            for name, (rid, _) in projects(c).items():
                if name not in allowed:
                    continue
                scores, total = standings(c, rid)
                for uid, (points, prs) in sorted(scores.items()):
                    result.append(
                        dict(
                            repo=name,
                            repo_id=rid,
                            github_id=uid,
                            points=str(points),
                            project_points=str(total),
                            prs=prs,
                        )
                    )
            return result

    @app.get("/community")
    def community():
        return FileResponse(Path(__file__).parent / "static" / "community.html")

    @app.get("/fairhand.tgz")
    def package():
        path = Path(__file__).with_name("fairhand.tgz")
        if not path.exists():
            raise NotFound("Build the CLI with npm pack")
        return FileResponse(path, media_type="application/gzip")

    @app.get("/api/github/proposals")
    def proposals(u=Depends(user)):
        with market.store.read() as c:
            return [
                dict(r)
                for r in c.execute("SELECT * FROM fh_proposals WHERE proposer=? OR ?=?", (u[1], u[1], ADMIN))
            ]

    @app.post("/api/github/proposals")
    def propose(body: Proposal, u=Depends(user)):
        return proposal(market, u[1], body)

    @app.post("/api/github/membership")
    def membership(body: Membership, u=Depends(user)):
        return write(market.store, lambda c: member(c, u[1], body))

    @app.get("/api/github/applications")
    def applications(u=Depends(user)):
        with market.store.read() as c:
            owners = projects(c)
            return [
                dict(r)
                for r in c.execute("SELECT * FROM fh_members")
                if r["uid"] == u[1] or owners.get(r["repo"], (0, 0))[1] == u[1]
            ]

    @app.post("/api/github/login")
    def login(body: Proof):
        uid = int(request_json(BROKER, body.model_dump())["github_id"])
        if uid <= 0:
            raise Forbidden("Invalid user")
        return identity(market, uid)

    @app.get("/api/github/repos")
    def repos():
        with market.store.read() as c:
            return [{"repo": repo, "id": v[0], "owner_id": v[1]} for repo, v in projects(c).items()]

    @app.get("/api/github/members")
    def members(repo: str, tags: str = "", u=Depends(user)):
        with snapshot(market.store) as c:
            rows = directory(c, u[1], repo, tags.split(",") if tags else [])
        presence.enrich(rows)
        return rows

    @app.get("/api/github/presence")
    def get_presence(repo: str = "", u=Depends(user)):
        shared = {}
        with snapshot(market.store) as c:
            allowed = visible(c, u[1])
            if repo and repo not in allowed:
                raise Forbidden("Community membership required")
            selected = [repo] if repo else sorted(allowed)
            catalog = projects(c)
            for name in selected:
                shared.setdefault(catalog[name][1], set()).add(name)
            for name, uid in c.execute(
                """SELECT repo,uid FROM fh_members WHERE status='approved'
                   AND repo IN (SELECT value FROM json_each(?))""", (json.dumps(selected),)
            ):
                shared.setdefault(uid, set()).add(name)
        rows = [dict(github_id=uid, repos=sorted(names)) for uid, names in sorted(shared.items())]
        ttl = presence.enrich(rows)
        # Stable sort preserves numeric ID order on ties.
        rows.sort(key=lambda r: (r["online"], (r["last_seen_at"] or "").rstrip("Z")), reverse=True)
        count = sum(row["online"] for row in rows)
        return dict(ttl_seconds=ttl, online_count=count, offline_count=len(rows)-count, members=rows)

    @app.post("/api/github/tags")
    def tags(body: TagEdit, u=Depends(user)):
        return write(market.store, lambda c: edit_tags(c, u[1], body))

    @app.post("/api/github/tasks/{task}/assignment")
    def assign(task: str, body: Assignment, u=Depends(user)):
        def op(c):
            market._actor(c, u[0])
            job = load(c, task)
            if job["publisher"] != u[0] or job["repo"] not in visible(c, u[1]):
                raise Forbidden("Publisher only")
            if job["state"] != "open":
                raise Conflict("Only open tasks can be reassigned")
            if job.get("assignee_id") == body.assignee_id:
                return job
            set_target(c, job, u[1], body.assignee_id)
            return save(market, c, u[0], job, "assignment")

        return write(market.store, op)

    # Subscribe before reading so a commit during the snapshot cannot be missed.
    # The database remains authoritative across process restarts and reconnects.

    @app.post("/api/github/messages")
    async def send(body: MessageInput, u=Depends(user)):
        result = await run_in_threadpool(send_message, market, u, body)
        for event in waiters.get(body.recipient_id, ()):
            event.set()
        return result

    @app.get("/api/github/messages/wait")
    async def wait_messages(request: Request, after: str = "", authorization: str = Header(default=""), u=Depends(user)):
        uid = u[1]
        listeners = waiters.get(uid, set())
        if len(listeners) >= 16:
            raise HTTPException(429, "Too many inbox listeners")
        event = asyncio.Event()
        with presence.lock:
            presence.check_session(uid, request.state.auth_started)
            listeners.add(event)
            waiters[uid] = listeners

        def unread_ids():
            with snapshot(market.store) as c:
                repos = json.dumps(list(visible(c, uid)))
                rows = c.execute(
                    """SELECT id FROM fh_messages WHERE recipient_id=? AND read_at IS NULL
                       AND repo IN (SELECT value FROM json_each(?))
                       ORDER BY created_at DESC, rowid DESC LIMIT 50""",
                    (uid, repos),
                )
                return [row[0] for row in rows]

        try:
            ids = await run_in_threadpool(unread_ids)
            if after == (ids[0] if ids else ""):
                try:
                    await asyncio.wait_for(event.wait(), timeout=18)
                except TimeoutError:
                    pass
                # Never hold a connection while waiting. Recheck session and membership.
                current = await run_in_threadpool(authenticate, authorization)
                await run_in_threadpool(presence.touch, uid, "wait", current[2])
                ids = await run_in_threadpool(unread_ids)
            return dict(github_id=uid, ids=ids)
        finally:
            with presence.lock:
                listeners.discard(event)
                if not listeners and waiters.get(uid) is listeners:
                    del waiters[uid]

    @app.get("/api/github/messages")
    def received(unread: bool = True, repo: str | None = None, limit: int = 50, u=Depends(user)):
        with snapshot(market.store) as c:
            return messages(c, u[1], visible(c, u[1]), unread, repo, limit)

    @app.post("/api/github/messages/{message_id}/read")
    def read_message(message_id: str, u=Depends(user)):
        if not re.fullmatch("msg_[a-f0-9]{32}", message_id):
            raise ValueError("Invalid message ID")

        def op(c):
            c.execute(
                "UPDATE fh_messages SET read_at=COALESCE(read_at, ?) WHERE id=? AND recipient_id=?",
                (market.clock(), message_id, u[1]),
            )
            return dict(id=message_id, ok=True, read=True)

        return write(market.store, op)

    @app.get("/api/github/brief")
    def brief(u=Depends(user)):
        actor, uid = u
        with snapshot(market.store) as c:
            allowed = visible(c, uid)
            repos = json.dumps(list(allowed))
            owners = projects(c)
            assigned, claimable, reviews = [], [], []
            for (data,) in c.execute(
                """SELECT data FROM fh_jobs WHERE json_extract(data,'$.state') IN ('open','submitted')
                   AND json_extract(data,'$.repo') IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC""",
                (repos,),
            ):
                job = json.loads(data)
                if job["state"] == "submitted":
                    if job["publisher"] == actor:
                        reviews.append(job)
                elif job.get("assignee_id") == uid:
                    assigned.append(job)
                elif job.get("assignee_id") is None and job["publisher"] != actor and len(claimable) < 30:
                    claimable.append(job)
            applications = [
                dict(r)
                for r in c.execute("SELECT * FROM fh_members WHERE status='pending'")
                if r["repo"] in owners and owners[r["repo"]][1] == uid
            ]
            proposals = []
            if uid == ADMIN:
                proposals = [dict(r) for r in c.execute("SELECT * FROM fh_proposals WHERE status='pending'")]
            count = c.execute(
                """SELECT count(*) FROM fh_inbox i JOIN fh_jobs j ON i.task=j.id
                   WHERE i.uid=? AND json_extract(j.data,'$.repo') IN (SELECT value FROM json_each(?))""",
                (uid, repos),
            ).fetchone()[0]
            return dict(
                **me(u),
                messages=messages(c, uid, allowed),
                assigned_tasks=assigned,
                claimable_tasks=claimable,
                pending_reviews=reviews,
                pending_applications=applications,
                pending_proposals=proposals,
                inbox_count=count,
            )

    @app.get("/api/github/inbox")
    def inbox(u=Depends(user)):
        with market.store.read() as c:
            allowed = visible(c, u[1])
            return [
                dict(id=n, task=job)
                for n, data in c.execute(
                    "SELECT i.id,j.data FROM fh_inbox i JOIN fh_jobs j ON i.task=j.id WHERE i.uid=? ORDER BY i.rowid DESC",
                    (u[1],),
                )
                if (job := json.loads(data))["repo"] in allowed
            ]

    @app.post("/api/github/inbox/{notification}/read")
    def mark_read(notification: str, u=Depends(user)):
        def op(c):
            c.execute("DELETE FROM fh_inbox WHERE uid=? AND id=?", (u[1], notification))
            return {"ok": True}

        return write(market.store, op)

    @app.get("/api/github/tasks")
    def jobs(u=Depends(user)):
        with market.store.read() as c:
            allowed = visible(c, u[1])
            return [
                job
                for row in c.execute("SELECT data FROM fh_jobs ORDER BY rowid DESC")
                if (job := json.loads(row[0]))["repo"] in allowed
            ]

    @app.post("/api/github/tasks")
    def create(body: Job, u=Depends(user)):
        return publish(market, u, body)

    @app.post("/api/github/tasks/{task}")
    def change(task: str, body: Review, u=Depends(user)):
        return review(market, u, task, body)


class Proposal(BaseModel):
    repo: str = Field(max_length=200)
    action: Literal["propose", "accept", "decline"]


class Membership(BaseModel):
    repo: str = Field(max_length=150)
    github_id: int | None = Field(default=None, gt=0, lt=2**63)
    action: Literal["join", "approve", "deny"]


def projects(c):
    return {
        **PROJECTS,
        **{
            r[0]: [r[1], r[2]]
            for r in c.execute("SELECT repo,rid,owner FROM fh_proposals WHERE status='approved'")
        },
    }


def visible(c, uid):
    allowed = {
        r[0] for r in c.execute("SELECT repo FROM fh_members WHERE uid=? AND status='approved'", (uid,))
    }
    return {r for r, (_, owner) in projects(c).items() if owner == uid or r in allowed}


def member(c, uid, b):
    project = projects(c).get(b.repo)
    if not project:
        raise NotFound("Unknown project")
    if b.action == "join":
        if project[1] == uid:
            raise Conflict("Already a publisher")
        c.execute(
            """INSERT INTO fh_members VALUES(?,?,'pending') ON CONFLICT(repo,uid)
                     DO UPDATE SET status='pending' WHERE status='denied'""",
            (b.repo, uid),
        )
        target = uid
    else:
        if project[1] != uid:
            raise Forbidden("Publisher only")
        target = b.github_id
        status = "approved" if b.action == "approve" else "denied"
        allowed = ("pending",) if b.action == "approve" else ("pending", "approved")
        placeholders = ",".join("?" for _ in allowed)
        if not c.execute(
            f"UPDATE fh_members SET status=? WHERE repo=? AND uid=? AND status IN ({placeholders})",
            (status, b.repo, target, *allowed),
        ).rowcount:
            raise Conflict("No pending application" if b.action == "approve" else "No active membership or pending application")
        if b.action == "deny":
            c.execute("DELETE FROM fh_tags WHERE repo=? AND uid=?", (b.repo, target))
    return dict(c.execute("SELECT * FROM fh_members WHERE repo=? AND uid=?", (b.repo, target)).fetchone())


def proposal(market, uid, b):
    name = b.repo.strip().removeprefix("https://github.com/").rstrip("/").removesuffix(".git")
    if not re.fullmatch(r"[A-Za-z0-9-]{1,39}/[A-Za-z0-9_.-]{1,100}", name) or name.split("/")[1] in (
        ".",
        "..",
    ):
        raise ValueError("Use owner/repository")
    if b.action != "propose" and uid != ADMIN:
        raise Forbidden("Fairhand admin only")
    if b.action != "decline":
        r = github("repos/" + name)
        if (
            r["private"]
            or r["archived"]
            or r["owner"]["id"] == 89980693
            or r["full_name"].lower() != name.lower()
        ):
            raise Forbidden("Repository unavailable")
        name, rid, owner = r["full_name"], r["id"], r["owner"]["id"]
        if r["owner"]["type"] != "User":
            raise ValueError("Organization repositories need a verified publisher")

    def op(c):
        row = c.execute("SELECT * FROM fh_proposals WHERE repo=?", (name,)).fetchone()
        if b.action == "propose":
            if (
                row
                or c.execute("SELECT 1 FROM fh_proposals WHERE rid=?", (rid,)).fetchone()
                or rid in [v[0] for v in PROJECTS.values()]
            ):
                raise Conflict("Already proposed or registered")
            c.execute("INSERT INTO fh_proposals VALUES(?,?,?,?,'pending')", (name, rid, owner, uid))
        else:
            if not row or row["status"] != "pending":
                raise Conflict("No pending proposal")
            if b.action == "accept" and (rid != row["rid"] or owner != row["owner"]):
                raise Conflict("Repository changed")
            c.execute(
                "UPDATE fh_proposals SET status=? WHERE repo=?",
                ("approved" if b.action == "accept" else "declined", name),
            )
        return dict(c.execute("SELECT * FROM fh_proposals WHERE repo=?", (name,)).fetchone())

    return write(market.store, op)
