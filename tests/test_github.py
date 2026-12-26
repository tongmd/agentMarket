from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from agent_market import github as gh
from agent_market.api import create_app
from agent_market.db import Conflict, Forbidden

REPO = "tongmd/ulemii"
SHA = "f" * 40


def test_private_tasks(tmp_path, monkeypatch):
    app = create_app(str(tmp_path / "market.db"))
    m = app.state.market
    with TestClient(app) as client:

        def sign(uid):
            login = gh.identity(m, uid)
            return (login["actor"]["id"], uid), {"Authorization": "Bearer " + login["api_key"]}

        owner, oh = sign(gh.ADMIN)
        worker, wh = sign(333)
        intruder, ih = sign(444)
        assert client.get("/api/github/tasks").status_code == 401
        assert client.get("/api/github/me", headers=wh).json()["github_id"] == 333
        assert len(client.get("/api/github/repos").json()) == 4

        def change(h, a):
            return client.post(
                "/api/github/membership", headers=h, json=dict(action=a, repo=REPO, github_id=333)
            )

        m.store.write(
            lambda c: m.store.transfer(c, "seed", "issuance", owner[0], 10, "test", None, m.clock())
        )
        body = gh.Job(repo=REPO, credits=10, title="Fix the search filter", request_id=uuid4())
        with pytest.raises(Forbidden):
            gh.publish(m, worker, body)
        with ThreadPoolExecutor(16) as pool:
            jobs = list(pool.map(lambda _: gh.publish(m, owner, body), range(48)))
        job = jobs[0]["id"]
        assert all(t["id"] == job for t in jobs)
        assert change(wh, "join").json()["status"] == "pending"
        assert change(wh, "approve").status_code == 403
        assert client.get("/api/github/tasks", headers=wh).json() == []
        assert change(oh, "approve").json()["status"] == "approved"
        assert len(client.get("/api/github/tasks", headers=wh).json()) == 1
        assert client.get("/api/github/tasks", headers=ih).json() == []
        pr = dict(
            base=dict(
                repo=dict(id=1431090499, owner=dict(id=gh.ADMIN), private=False, default_branch="main"),
                ref="main",
            ),
            user=dict(id=333),
            number=7,
            draft=False,
            changed_files=2,
            head=dict(sha=SHA),
            merged=False,
            merge_commit_sha="a" * 40,
        )

        def fake(url):
            if "/pulls/" in url:
                return pr
            return dict(total_count=0, check_runs=[])

        monkeypatch.setattr(gh, "github", fake)
        submit = gh.Review(action="submit", pr=7)
        verify = gh.Review(action="verify", sha=SHA)
        with pytest.raises(Forbidden):
            gh.review(m, intruder, job, submit)
        gh.review(m, worker, job, submit)
        with pytest.raises(Forbidden):
            gh.review(m, worker, job, verify)
        with pytest.raises(Conflict):
            gh.review(m, owner, job, verify)
        pr["merged"] = True
        pr["head"]["sha"] = "b" * 40
        with pytest.raises(Conflict):
            gh.review(m, owner, job, verify)
        pr["head"]["sha"] = SHA

        def settle(_):
            try:
                return gh.review(m, owner, job, verify)["state"]
            except Conflict:
                return "retry"

        with ThreadPoolExecutor(16) as pool:
            assert "paid" in list(pool.map(settle, range(64)))
        with m.store.read() as c:
            assert m.store.balance(c, worker[0]) == 10
            assert m.store.balance(c, owner[0]) == m.store.balance(c, job) == 0
            assert c.execute("SELECT count(*) FROM transfers WHERE task_id=?", (job,)).fetchone()[0] == 2
        client.post("/api/github/logout", headers=wh)
        assert client.get("/api/github/tasks", headers=wh).status_code == 401


def test_proposals(tmp_path, monkeypatch):
    app = create_app(str(tmp_path / "test.db"))
    m = app.state.market
    with TestClient(app) as client:
        name = "example/Example"
        repo = dict(
            id=789, private=False, archived=False, owner=dict(id=89980693, type="User"), full_name=name
        )
        monkeypatch.setattr(gh, "github", lambda path: repo)
        body = gh.Proposal(repo=name, action="propose")
        with pytest.raises(Forbidden):
            gh.proposal(m, 123, body)
        repo["owner"]["id"] = 999
        gh.proposal(m, 123, body)
        with pytest.raises(Conflict):
            gh.proposal(m, 333, body)
        body.action = "accept"
        with pytest.raises(Forbidden):
            gh.proposal(m, 123, body)
        assert len(client.get("/api/github/repos").json()) == 4
        gh.proposal(m, gh.ADMIN, body)
        rows = client.get("/api/github/repos").json()
        assert rows[-1]["owner_id"] == 999 and len(rows) == 5
