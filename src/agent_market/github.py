"""GitHub identities and fixed-price, publisher-reviewed code tasks."""

import json
import secrets
from fastapi.responses import FileResponse
import re
import hashlib
from pathlib import Path
from typing import Literal
from uuid import UUID

import httpx
from fastapi import Depends, Header, HTTPException
from pydantic import BaseModel, Field

from .db import Conflict, Forbidden, NotFound

PROJECTS = json.loads(Path(__file__).with_name("projects.json").read_text())
BROKER = "https://app.ulemii.com/auth/fairhand/exchange"


class Proof(BaseModel):
    code: str = Field(pattern="^[a-f0-9]{64}$")
    verifier: str = Field(pattern="^[a-f0-9]{64}$")


class Job(BaseModel):
    repo: str = Field(max_length=160)
    title: str = Field(min_length=1, max_length=500)
    credits: int = Field(strict=True, ge=1, le=1_000_000_000)
    request_id: UUID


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


def publish(market, user, body):
    aid, uid = user
    with market.store.read() as c:
        project = projects(c).get(body.repo)
    if not project or project[1] != uid:
        raise Forbidden("Only the registered repository owner can publish")
    if not body.title.strip():
        raise ValueError("A task description is required")
    task = "fh_" + hashlib.sha256(f"{aid}/{body.request_id}".encode()).hexdigest()[:32]
    terms = dict(
        repo_id=project[0],
        owner_id=uid,
        repo=body.repo,
        title=body.title,
        credits=body.credits,
        publisher=aid,
        id=task,
    )

    def op(c):
        market._actor(c, aid)
        try:
            existing = load(c, task)
        except NotFound:
            market.store.transfer(
                c, task + "/hold", aid, task, body.credits, "GitHub task escrow", task, market.clock()
            )
            return save(market, c, aid, dict(**terms, state="open"), "published")
        if any(existing[k] != v for k, v in terms.items()):
            raise Conflict("Publication request already used")
        return existing

    return write(market.store, op)


def inspect_pr(job, number, uid, verify=False):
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
        runs = github(f"repos/{repo}/commits/{sha}/check-runs?per_page=100")
        if runs["total_count"] != len(runs["check_runs"]) or any(
            r["status"] != "completed" or r["conclusion"] not in ("success", "neutral", "skipped")
            for r in runs["check_runs"]
        ):
            raise Conflict("Checks incomplete or unsuccessful")
        status = github(f"repos/{repo}/commits/{sha}/status")
        if status["total_count"] and status["state"] != "success":
            raise Conflict("Commit status has not passed")
        return dict(merge_sha=data["merge_commit_sha"], checks=runs["total_count"] + status["total_count"])
    return dict(sha=sha, pr=number, author=uid)


def review(market, user, task, body):
    aid, uid = user
    with market.store.read() as c:
        job = load(c, task)
        if job["repo"] not in visible(c, uid):
            raise Forbidden("Community membership required")
    action = body.action
    if action != "submit" and aid != job["publisher"]:
        raise Forbidden("Publisher only")
    if job["state"] in ("paid", "cancelled"):
        if (action == "verify" and body.sha == job.get("sha") and job["state"] == "paid") or (
            action == "cancel" and job["state"] == "cancelled"
        ):
            return job
        raise Conflict("Task closed")
    if action == "submit":
        if aid == job["publisher"] or (job["state"] == "submitted" and job["worker"] != aid):
            raise Forbidden("Cannot submit here")
        if not body.pr:
            raise ValueError("PR number required")
        evidence = inspect_pr(job, body.pr, uid)
    elif action in ("verify", "reject"):
        if job["state"] != "submitted" or body.sha != job["sha"]:
            raise Conflict("Specify the reviewed head SHA")
        if action == "verify":
            evidence = inspect_pr(job, job["pr"], job["author"], True)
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
            current.update(evidence, worker=aid, state="submitted")
        elif action == "reject":
            for k in ("worker", "author", "pr", "sha"):
                current.pop(k)
            current["state"] = "open"
        else:
            if action == "verify":
                target = current["worker"]
                market._actor(c, target)
                if c.execute(
                    "SELECT 1 FROM fh_paid WHERE repo=? AND (pr=? OR sha=?)",
                    (job["repo"], job["pr"], job["sha"]),
                ).fetchone():
                    raise Conflict("PR or commit already paid")
                c.execute("INSERT INTO fh_paid VALUES (?,?,?)", (job["repo"], job["pr"], job["sha"]))
                current.update(evidence, state="paid")
            else:
                target = aid
                current["state"] = "cancelled"
            market.store.transfer(
                c, task + "/settle", task, target, job["credits"], "GitHub " + action, task, market.clock()
            )
        return save(market, c, aid, current, action)

    return write(market.store, op)


def install(app, market):
    with market.store.transaction() as c:
        c.execute("CREATE TABLE IF NOT EXISTS fh_sessions(hash TEXT PRIMARY KEY,uid INTEGER,expires REAL)")
        c.execute(
            "CREATE TABLE IF NOT EXISTS fh_members(repo TEXT,uid INTEGER,status TEXT,PRIMARY KEY(repo,uid))"
        )
        c.execute(
            "CREATE TABLE IF NOT EXISTS fh_proposals(repo TEXT COLLATE NOCASE PRIMARY KEY,rid INTEGER UNIQUE,owner INTEGER,proposer INTEGER,status TEXT)"
        )

        c.execute("CREATE TABLE IF NOT EXISTS fh_users(uid INTEGER PRIMARY KEY,actor TEXT UNIQUE NOT NULL)")
        c.execute("CREATE TABLE IF NOT EXISTS fh_jobs(id TEXT PRIMARY KEY,data TEXT NOT NULL)")
        c.execute(
            "CREATE TABLE IF NOT EXISTS fh_paid(repo TEXT,pr INTEGER,sha TEXT,PRIMARY KEY(repo,pr),UNIQUE(repo,sha))"
        )

    def user(authorization: str = Header(default="")):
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
        return row[0], row[1]

    @app.post("/api/github/logout")
    def logout(authorization: str = Header(default="")):
        key = hashlib.sha256(authorization[7:].encode()).hexdigest()
        write(market.store, lambda c: c.execute("DELETE FROM fh_sessions WHERE hash=?", (key,)).rowcount)
        return {"ok": True}

    @app.get("/api/github/me")
    def me(u=Depends(user)):
        with market.store.read() as c:
            return dict(
                github_id=u[1], account=u[0], credits=market.store.balance(c, u[0]), admin=u[1] == ADMIN
            )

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


ADMIN = PROJECTS["tongmd/agentMarket"][1]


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
        if not c.execute(
            "UPDATE fh_members SET status=? WHERE repo=? AND uid=? AND status='pending'",
            (status, b.repo, target),
        ).rowcount:
            raise Conflict("No pending application")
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
