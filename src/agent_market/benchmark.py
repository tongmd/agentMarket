"""Mixed ASGI workload against a disposable market, with journal reconciliation."""

import asyncio
import math
import sqlite3
from contextlib import AsyncExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

import httpx

from . import models
from .api import create_app
from .service import Market


def _require(condition, message):
    if not condition:
        raise RuntimeError(f"concurrency benchmark verification failed: {message}")


def _latencies(samples):
    ordered = sorted(samples)
    return {
        f"p{percentile}": round(1000 * ordered[math.ceil(len(ordered) * percentile / 100) - 1], 3)
        for percentile in (50, 95, 99)
    }


def _fixture(market, clock, writers):
    admin = market.bootstrap()

    def command(who, action, model, payload=None, task=None):
        return market.command(who["actor"], action, model(**(payload or {})).model_dump(), task)

    accounts = {
        name: command(admin, "create_actor", models.ActorInput, {"name": name, "roles": [role]})
        for name, role in (("buyer", "buyer"), ("owner", "owner"), ("operator", "operator"))
    }
    buyer, owner, operator = (accounts[name] for name in ("buyer", "owner", "operator"))
    winners = writers // 2
    reserve = 120
    for who, amount in ((buyer, reserve * writers), (owner, 10 * writers * 2), (operator, 50 * writers)):
        command(admin, "fund", models.FundInput, {"actor_id": who["actor"]["id"], "amount": amount})
    agent = command(owner, "agent", models.AgentInput, {"name": "Benchmark executor", "family": "software"})
    policy = command(
        admin,
        "policy",
        models.PolicyInput,
        {
            "name": "Exact answer",
            "operator_id": operator["actor"]["id"],
            "fee": 20,
            "operator_fee": 12,
            "bond": 50,
            "audit_rate": 0,
            "substantive_rate": 0,
            "review_seconds": 1,
            "checks": [{"id": "answer", "kind": "equals", "path": "/answer", "expected": 42}],
            "admission_reason": "Repeatable exact-answer benchmark.",
        },
    )
    bid = {"agent_id": agent["id"], "offers": [{"policy_id": policy["id"], "price": 100}]}

    def create(title, deadline):
        return command(
            buyer,
            "task",
            models.TaskInput,
            {
                "title": title,
                "family": "software",
                "requirements": ["Answer must be 42"],
                "value": 1000,
                "loss": 100,
                "spending_cap": reserve,
                "policy_ids": [policy["id"]],
                "award_mode": "open",
                "capacity_deposit": 10,
                "bidding_deadline": deadline,
                "submission_deadline": clock[0] + 100,
            },
        )["id"]

    market.max_active_tasks = max(market.max_active_tasks, writers * 2)
    settle = [create(f"Settle {i}", clock[0] + 1) for i in range(winners)]
    escrow = [create(f"Reserve {i}", clock[0] + 1) for i in range(writers)]
    bidding = [create(f"Bid {i}", clock[0] + 40) for i in range(winners)]
    for task in settle + escrow:
        command(owner, "bid", models.BidInput, bid, task)
    clock[0] += 2
    for task in settle + escrow:
        command(buyer, "select", models.Input, task=task)
        command(owner, "confirm", models.Input, task=task)
    for task in settle:
        command(operator, "confirm", models.Input, task=task)
        command(owner, "submit", models.SubmitInput, {"artifact": {"answer": 42}}, task)
        command(operator, "verify", models.VerifyInput, task=task)
    clock[0] += 2
    return accounts, bid, bidding, escrow, settle


def _verify_ledger(store, bidding, escrow, settle, accepted):
    with store.read() as connection:
        balances = dict(connection.execute("SELECT id,balance FROM accounts").fetchall())
        journal = connection.execute(
            "SELECT id,source,target,amount FROM transfers ORDER BY rowid"
        ).fetchall()
    reconstructed = dict.fromkeys(balances, 0)
    minted = 0
    transfer_ids = set()
    for transfer, source, target, amount in journal:
        transfer_ids.add(transfer)
        _require(type(amount) is int and amount > 0, "noninteger/nonpositive journal amount")
        if source == "issuance":
            minted += amount
        else:
            reconstructed[source] -= amount
            _require(reconstructed[source] >= 0, f"overdrawn account {source}")
        reconstructed[target] += amount
    _require(all(type(amount) is int for amount in balances.values()), "noninteger account balance")
    _require(reconstructed == balances and sum(balances.values()) == minted, "journal does not reconcile")
    for task in bidding:
        _require(
            sum(item.startswith(f"deposit:{task}:") for item in transfer_ids) == 1, "duplicate bid deposit"
        )
    for task in escrow:
        _require((f"reserve:{task}" in transfer_ids) == (task in accepted), "incorrect escrow reserve")
        _require((f"bond:{task}" in transfer_ids) == (task in accepted), "incorrect escrow bond")
    for task in settle:
        _require(f"execution:{task}" in transfer_ids, "missing settlement payment")
        _require(balances[f"escrow:{task}"] == balances[f"bond:{task}"] == 0, "settled funds still locked")
    return minted


async def _measure(path, readers, writers, reads_per_reader):
    clock = [1_800_000_000.0]
    market = Market(path, clock=lambda: clock[0], open_registration=True)
    try:
        accounts, bid, bidding, escrow, settle = _fixture(market, clock, writers)
        market.registration_global_limit = max(market.registration_global_limit, writers)
        app = create_app(market=market)
        read_ms, write_ms = [], []
        busy_errors = 0

        async def request(client, method, path, role=None, key=None, payload=None, expected=(200,)):
            headers = {"Authorization": "Bearer " + accounts[role]["api_key"]} if role else {}
            if key:
                headers["Idempotency-Key"] = key
            start = perf_counter()
            try:
                response = await client.request(method, path, headers=headers, json=payload)
            except sqlite3.OperationalError as exc:
                nonlocal busy_errors
                if (getattr(exc, "sqlite_errorcode", 0) & 0xFF) in (
                    sqlite3.SQLITE_BUSY,
                    sqlite3.SQLITE_LOCKED,
                ):
                    busy_errors += 1
                    return None
                raise
            (read_ms if method == "GET" else write_ms).append(perf_counter() - start)
            _require(response.status_code in expected, f"{method} {path}: HTTP {response.status_code}")
            return response.status_code, response.json()

        async def read(client, index):
            targets = (
                ("/api/info", None),
                ("/api/public/tasks?limit=10", None),
                ("/api/public/agents", None),
                ("/api/public/policies", None),
                ("/api/me", "owner"),
                (f"/api/tasks/{escrow[0]}", "buyer"),
            )
            for iteration in range(reads_per_reader):
                target, role = targets[(index + iteration) % len(targets)]
                await request(client, "GET", target, role)

        async def write(client, index):
            await request(
                client,
                "POST",
                "/api/register",
                payload={"name": f"Benchmark client {index}"},
                expected=(201,),
            )
            pair = index // 2
            bid_result = await request(
                client, "POST", f"/api/tasks/{bidding[pair]}/bids", "owner", "bid", bid
            )
            award = await request(
                client, "POST", f"/api/tasks/{escrow[index]}/confirm", "operator", "reserve", {}, (200, 409)
            )
            if award is not None and award[0] == 409:
                _require(award[1]["detail"] == "insufficient available credits", "unrelated escrow conflict")
            settlement = await request(
                client, "POST", f"/api/tasks/{settle[pair]}/settle", "owner", "settle", {}
            )
            return bid_result, award, settlement

        async with AsyncExitStack() as stack:
            await stack.enter_async_context(app.router.lifespan_context(app))
            reader = await stack.enter_async_context(
                httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://bench")
            )
            clients = [
                await stack.enter_async_context(
                    httpx.AsyncClient(
                        transport=httpx.ASGITransport(app, client=(f"bench-peer-{index}", 12345)),
                        base_url="http://bench",
                    )
                )
                for index in range(writers)
            ]
            start = perf_counter()
            results = await asyncio.gather(
                *(write(client, index) for index, client in enumerate(clients)),
                *(read(reader, index) for index in range(readers)),
            )
            elapsed = perf_counter() - start
            _require(busy_errors == 0, f"{busy_errors} SQLITE_BUSY/SQLITE_LOCKED errors")
            writes = results[:writers]
            for index in range(0, writers, 2):
                _require(writes[index][0] == writes[index + 1][0], "bid replay changed response")
                _require(writes[index][2] == writes[index + 1][2], "settlement replay changed response")
                _require(writes[index][2][1]["state"] == "SETTLED", "settlement did not complete")
            accepted = {task for task, (_, award, _) in zip(escrow, writes, strict=True) if award[0] == 200}
            _require(
                len(accepted) == writers // 2, "shared buyer did not admit exactly the affordable awards"
            )
            minted = _verify_ledger(market.store, bidding, escrow, settle, accepted)
        return {
            "transport": "in-process HTTP/ASGI (no network)",
            "sqlite_sync": market.store.sync_mode,
            "concurrent_readers": readers,
            "concurrent_writers": writers,
            "elapsed_s": round(elapsed, 4),
            "reads": len(read_ms),
            "writes": len(write_ms),
            "reads/s": round(len(read_ms) / elapsed, 2),
            "writes/s": round(len(write_ms) / elapsed, 2),
            "read_latency_ms": _latencies(read_ms),
            "write_latency_ms": _latencies(write_ms),
            "escrow_successes": len(accepted),
            "escrow_insufficient_credit_rejections": writers - len(accepted),
            "minted_credits": minted,
            "zero double-spend verified": True,
            "zero SQLITE_BUSY errors": True,
        }
    finally:
        market.store.close()


def bench_concurrency(readers=64, writers=64, reads_per_reader=32):
    if not 1 <= readers <= 512 or not 2 <= writers <= 512 or writers % 2 or reads_per_reader < 1:
        raise ValueError("require 1–512 readers, 2–512 even writers, and at least one read per reader")
    with TemporaryDirectory(prefix="agent-market-bench-") as directory:
        return asyncio.run(_measure(Path(directory) / "benchmark.db", readers, writers, reads_per_reader))
