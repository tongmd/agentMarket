"""GitHub subject-based contributor accounts. No access to personal Canon."""

import hashlib
import os
import secrets

import httpx
from fastapi import Depends, Header, HTTPException, Request, Response

from .db import Forbidden

BASE = "/api/github/suite"
CANON = "http://127.0.0.1:19527/"
READ = {
    "health",
    "v1/protocol",
    "v1/clients",
    "v1/memory",
    "v1/sync",
    "v1/rules",
    "v1/merges",
    "v1/agents",
    "v1/export",
}
WRITE = {"v1/handshake", "v1/align", "v1/events", "v1/events/batch", "v1/revert", "mcp"}


def eligible(c, projects):
    users = {owner for _, owner in projects.values()}
    users.update(
        uid
        for repo, uid in c.execute("SELECT repo,uid FROM fh_members WHERE status='approved'")
        if repo in projects
    )
    return {uid for uid in users if type(uid) is int and uid > 0}


def active(c, projects):
    return eligible(c, projects).intersection(
        row[0]
        for row in c.execute("SELECT uid FROM fh_users JOIN actors ON actor=actors.id WHERE actors.active=1")
    )


def install(app, market, user, projects, write):
    with market.store.transaction() as c:
        c.execute("CREATE TABLE IF NOT EXISTS fh_canon(hash TEXT PRIMARY KEY, session TEXT UNIQUE NOT NULL)")
        # Old admin imports can predate a member's first OAuth login.
        members = {r[0] for r in c.execute("SELECT DISTINCT uid FROM fh_members WHERE status='approved'")}
        for uid in members & eligible(c, projects(c)):
            if not c.execute("SELECT 1 FROM fh_users WHERE uid=?", (uid,)).fetchone():
                account = market._new_actor(c, f"GitHub {uid}", ["buyer", "owner"])
                c.execute("INSERT INTO fh_users VALUES (?,?)", (uid, account["actor"]["id"]))

    @app.get(BASE + "/roster")
    def roster(authorization: str = Header(default="")):
        key = os.environ.get("FH_ROSTER_KEY", "")
        if len(key) < 32 or not secrets.compare_digest(authorization.encode(), ("Bearer " + key).encode()):
            raise HTTPException(403)
        with market.store.read() as c:
            return sorted(active(c, projects(c)))

    @app.post(BASE + "/canon")
    def issue(authorization: str = Header(default=""), u=Depends(user)):
        session = hashlib.sha256(authorization[7:].encode()).hexdigest()
        token = "fhc_" + secrets.token_urlsafe(32)

        def grant(c):
            if u[1] not in active(c, projects(c)):
                raise Forbidden("Approved membership required")
            c.execute(
                "DELETE FROM fh_canon WHERE session NOT IN (SELECT hash FROM fh_sessions WHERE expires>?)",
                (market.clock(),),
            )
            c.execute(
                "INSERT OR REPLACE INTO fh_canon VALUES (?,?)",
                (hashlib.sha256(token.encode()).hexdigest(), session),
            )

        write(market.store, grant)
        return {"token": token, "owner": f"github-{u[1]}"}

    def account(authorization: str = Header(default="")):
        if not authorization.startswith("Bearer fhc_"):
            raise HTTPException(401)
        key = hashlib.sha256(authorization[7:].encode()).hexdigest()
        with market.store.read() as c:
            row = c.execute(
                "SELECT s.uid FROM fh_canon t JOIN fh_sessions s ON s.hash=t.session WHERE t.hash=? AND s.expires>?",
                (key, market.clock()),
            ).fetchone()
            if not row or row[0] not in active(c, projects(c)):
                raise HTTPException(403)
            return f"github-{row[0]}"

    @app.get(BASE + "/canon/{path:path}")
    @app.post(BASE + "/canon/{path:path}")
    def proxy(path: str, request: Request, owner=Depends(account), body: dict | None = None):
        post = request.method == "POST"
        if path not in (WRITE if post else READ):
            raise HTTPException(404)
        query = request.query_params
        if any(value not in (owner, "default") for value in query.getlist("owner")):
            raise HTTPException(403)
        if post:
            if body is None:
                raise HTTPException(400)
            if path != "mcp":
                if body.get("owner") not in (None, "default", owner):
                    raise HTTPException(403)
                body["owner"] = owner
        secret = os.environ.get("FH_CANON_KEY", "")
        if len(secret) < 32:
            raise HTTPException(503)
        try:
            with httpx.Client(trust_env=False, timeout=15) as client:
                res = client.request(
                    request.method,
                    CANON + path,
                    params={**query, "owner": owner},
                    json=body if post else None,
                    headers={"Authorization": "Bearer " + secret},
                )
        except httpx.HTTPError:
            raise HTTPException(503) from None
        return Response(
            res.content,
            status_code=res.status_code,
            media_type="application/json",
            headers={"Cache-Control": "no-store"},
        )
