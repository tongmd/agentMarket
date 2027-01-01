"""HTTP boundary: typed inputs, bearer authentication, atomic idempotent commands."""

import asyncio
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Query
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders

from . import __version__, models as m
from .db import Conflict, Forbidden, NotFound, Overloaded, RateLimited
from .service import Market


class BodyLimit:
    """Enforce the limit on actual bytes, including chunked bodies, before parsing."""

    def __init__(self, app, limit=2 * 1024 * 1024):
        self.app, self.limit = app, limit

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        parts, size = [], 0
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            size += len(message.get("body", b""))
            if size > self.limit:
                return await JSONResponse({"detail": "request exceeds 2 MiB"}, status_code=413)(
                    scope, receive, send
                )
            parts.append(message)
            if not message.get("more_body", False):
                break

        async def replay():
            return parts.pop(0) if parts else await receive()

        await self.app(scope, replay, send)


class SecureHeaders:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def add_headers(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Content-Type-Options"] = "nosniff"
                headers["Referrer-Policy"] = "no-referrer"
                headers["Cache-Control"] = "no-store"
                if scope["path"] not in {"/docs", "/redoc"}:
                    headers["Content-Security-Policy"] = (
                        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'"
                    )
            await send(message)

        await self.app(scope, receive, add_headers)


def create_app(db_path: str | None = None, *, market: Market | None = None) -> FastAPI:
    market = market or Market(db_path or os.environ.get("AGENT_MARKET_DB", "market.db"))

    async def reminder_loop(stopped):
        cursor = ""
        ticks = 0
        while not stopped.is_set():
            try:
                await asyncio.wait_for(stopped.wait(), timeout=60)
                break
            except TimeoutError:
                pass
            try:
                await run_in_threadpool(remind_assignments, market)
            except Exception:
                logging.getLogger(__name__).exception("Fairhand daily reminder failed, retrying")

            ticks += 1
            if ticks % 5 == 0:
                try:
                    cursor = await run_in_threadpool(reconcile_merge, market, cursor)
                except Exception:
                    logging.getLogger(__name__).exception("Fairhand merge reconciliation failed")

    @asynccontextmanager
    async def lifespan(app):
        await run_in_threadpool(market.store.start)
        stopped = asyncio.Event()
        reminders = asyncio.create_task(reminder_loop(stopped))
        try:
            yield
        finally:
            stopped.set()
            await reminders
            await run_in_threadpool(market.store.close)

    app = FastAPI(
        title="Agent Market",
        version=__version__,
        description="Evidence-aware agent procurement in internal credits.",
        lifespan=lifespan,
    )
    app.state.market = market
    from .github import install, reconcile_merge, remind_assignments

    install(app, market)
    app.add_middleware(BodyLimit)
    app.add_middleware(SecureHeaders)

    @app.exception_handler(RateLimited)
    async def limited(request, exc):
        return JSONResponse(
            {"detail": str(exc)}, status_code=429, headers={"Retry-After": str(exc.retry_after)}
        )

    @app.exception_handler(Overloaded)
    async def overloaded(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=503, headers={"Retry-After": "1"})

    @app.exception_handler(Conflict)
    async def conflict(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=409)

    @app.exception_handler(Forbidden)
    async def forbidden(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=403)

    @app.exception_handler(NotFound)
    async def missing(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=404)

    @app.exception_handler(ValueError)
    async def invalid(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=422)

    def actor(authorization: Annotated[str | None, Header()] = None):
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(401, "Bearer API key required", headers={"WWW-Authenticate": "Bearer"})
        try:
            return market.authenticate(authorization[7:])
        except Forbidden:
            raise HTTPException(401, "Invalid API key", headers={"WWW-Authenticate": "Bearer"}) from None

    Actor = Annotated[dict, Depends(actor)]

    @app.get("/health")
    async def health():
        return {"status": "ok", "version": __version__, "currency": "credits"}

    @app.get("/api/info")
    async def info():
        return {
            "version": __version__,
            **market.info(),
            "skill": "/skills/agent-market/SKILL.md",
            "public_url": os.environ.get("AGENT_MARKET_PUBLIC_URL"),
        }

    @app.post("/api/register", status_code=201)
    async def register(request: Request, body: m.RegisterInput):
        # request.client is ASGI peer metadata. Never parse an arbitrary
        # X-Forwarded-For header here; only the server's trusted proxy chain may do that.
        peer = request.client.host if request.client else "unknown-peer"
        return await market.register_async(body.model_dump(), peer)

    def add_public_catalog(kind):
        def endpoint(
            limit: Annotated[int, Query(ge=1, le=100)] = 50,
            offset: Annotated[int, Query(ge=0, le=1000000)] = 0,
            state: str | None = None,
        ):
            return market.public_catalog(kind, limit=limit, offset=offset, task_state=state)

        app.add_api_route("/api/public/" + kind, endpoint, methods=["GET"], name="public_" + kind)

    for kind in ["tasks", "agents", "policies"]:
        add_public_catalog(kind)

    @app.get("/api/me")
    async def me(a: Actor):
        return a

    # Dynamic endpoint construction retains concrete Pydantic annotations for OpenAPI.
    def add_command(path, action, model, task=False):
        async def endpoint(request: Request, body, a, idempotency_key=None):
            payload = body.model_dump() if body else {}
            if action == "pilot":
                payload["pilot"] = True
            return await market.command_async(
                a,
                "task" if action == "pilot" else action,
                payload,
                request.path_params.get("task_id"),
                idempotency_key,
            )

        endpoint.__annotations__ = {
            "request": Request,
            "body": model,
            "a": Actor,
            "idempotency_key": Annotated[str | None, Header()],
        }
        app.add_api_route(path, endpoint, methods=["POST"], name=action)

    for path, action, model in [
        ("actors", "create_actor", m.ActorInput),
        ("agents", "agent", m.AgentInput),
        ("policies", "policy", m.PolicyInput),
        ("tasks", "task", m.TaskInput),
        ("pilots", "pilot", m.TaskInput),
        ("admin/fund", "fund", m.FundInput),
        ("admin/development", "development", m.BudgetInput),
        ("evidence/import", "import_evidence", m.EvidenceImportInput),
        ("recoveries", "recover", m.RecoveryInput),
        ("keys/rotate", "rotate_key", m.RotateKeyInput),
        ("admin/deactivate", "deactivate_actor", m.DeactivateInput),
        ("admin/fraud", "confirm_fraud", m.FraudInput),
        ("admin/auditor-assignment", "reassign_auditor", m.AssignmentInput),
    ]:
        add_command("/api/" + path, action, model)
    for path, action, model in [
        ("interest", "interest", m.InterestInput),
        ("bids", "bid", m.BidInput),
        ("select", "select", m.Input),
        ("confirm", "confirm", m.Input),
        ("decline", "decline", m.ReasonInput),
        ("reopen", "reopen", m.ReopenInput),
        ("submit", "submit", m.SubmitInput),
        ("verify", "verify", m.VerifyInput),
        ("review", "review", m.ReviewInput),
        ("appeal", "appeal", m.ReasonInput),
        ("challenge", "challenge", m.ChallengeInput),
        ("adjudicate", "adjudicate", m.AdjudicateInput),
        ("audit/operational", "operational", m.Input),
        ("audit/label", "label", m.LabelInput),
        ("settle", "settle", m.Input),
        ("expire", "expire", m.Input),
    ]:
        add_command("/api/tasks/{task_id}/" + path, action, model, True)

    def add_query(path, kind):
        async def endpoint(request: Request, a, agent_id: str | None = None):
            return await run_in_threadpool(
                market.query, a, kind, request.path_params.get("task_id"), agent_id
            )

        endpoint.__annotations__ = {"request": Request, "a": Actor, "agent_id": str | None}
        app.add_api_route(path, endpoint, methods=["GET"], name="get_" + kind)

    for path, kind in [
        ("actors", "actors"),
        ("agents", "agents"),
        ("policies", "policies"),
        ("tasks", "tasks"),
        ("wallet", "wallet"),
        ("audit-jobs", "audit_jobs"),
        ("evidence-summary", "evidence"),
    ]:
        add_query("/api/" + path, kind)
    add_query("/api/tasks/{task_id}", "task")
    for kind in ["bids", "match", "artifact", "events"]:
        add_query("/api/tasks/{task_id}/" + kind, kind)

    bundled_skills = Path(__file__).parent / "skills"
    skill_root = bundled_skills if bundled_skills.is_dir() else Path(__file__).resolve().parents[2] / "skills"
    if skill_root.is_dir():
        app.mount("/skills", StaticFiles(directory=skill_root), name="skills")

        @app.get("/skill.md", include_in_schema=False)
        def skill_entry():
            return FileResponse(skill_root / "agent-market" / "SKILL.md", media_type="text/markdown")

    static = Path(__file__).parent / "static"
    app.mount("/static", StaticFiles(directory=static), name="static")

    @app.get("/", include_in_schema=False)
    def console():
        return FileResponse(static / "index.html")

    return app
