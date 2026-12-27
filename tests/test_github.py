from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from agent_market import github as gh
from agent_market.api import create_app
from agent_market.db import Conflict, Forbidden

REPO = "tongmd/ulemii"
OTHER = "tongmd/eidos"
SHA = "f" * 40
API = "/api/github"


@pytest.fixture
def community(tmp_path, monkeypatch):
    app = create_app(str(tmp_path / "market.db"))
    app.state.market.clock = lambda: 1_767_225_600.0  # 2026-01-01 00:00:00 UTC
    store = app.state.market.store
    pulls = {}

    def fake(path):
        if "/pulls/" in path:
            return pulls[path]
        if "/check-runs?" in path:
            return dict(total_count=1, check_runs=[dict(status="completed", conclusion="success")])
        assert path.endswith("/status")
        return dict(total_count=1, state="success")

    def no_wallet(*args, **kwargs):
        raise AssertionError("GitHub contributions must never use wallet balances or transfers")

    monkeypatch.setattr(gh, "github", fake)
    with TestClient(app) as client:
        auth = {}
        for uid in (gh.ADMIN, 333, 444, 555):
            login = gh.identity(app.state.market, uid)
            auth[uid] = {"Authorization": "Bearer " + login["api_key"]}
        with store.read() as c:
            accounts = dict(c.execute("SELECT id, balance FROM accounts"))
            assert not any(accounts.values())
        monkeypatch.setattr(store, "balance", no_wallet)
        monkeypatch.setattr(store, "transfer", no_wallet)
        yield client, auth, pulls
        with store.read() as c:
            assert dict(c.execute("SELECT id, balance FROM accounts")) == accounts
            assert c.execute("SELECT count(*) FROM transfers").fetchone()[0] == 0


def join(client, auth, uid, repo=REPO):
    body = dict(action="join", repo=repo, github_id=uid)
    assert client.post(f"{API}/membership", headers=auth[uid], json=body).json()["status"] == "pending"
    body["action"] = "approve"
    assert client.post(f"{API}/membership", headers=auth[uid], json=body).status_code == 403
    result = client.post(f"{API}/membership", headers=auth[gh.ADMIN], json=body)
    assert result.json()["status"] == "approved"


def publish(client, headers, points, repo=REPO, *, request_id=None, status=200):
    body = dict(
        repo=repo, credits=points, title="Fix the search filter", request_id=request_id or str(uuid4())
    )
    result = client.post(f"{API}/tasks", headers=headers, json=body)
    assert result.status_code == status, result.text
    if status == 200:
        assert result.json()["credits"] == points
        return result.json()["id"]


def review(client, headers, task, action, *, status=200, **kwargs):
    result = client.post(f"{API}/tasks/{task}", headers=headers, json=dict(action=action, **kwargs))
    assert result.status_code == status, result.text
    return result.json()


def pull(pulls, author, number, sha=SHA, repo=REPO):
    rid, owner = gh.PROJECTS[repo]
    pr = dict(
        base=dict(repo=dict(id=rid, owner=dict(id=owner), private=False, default_branch="main"), ref="main"),
        user=dict(id=author),
        number=number,
        draft=False,
        changed_files=2,
        head=dict(sha=sha),
        merged=True,
        merged_at="2026-01-01T00:00:01Z",
        merge_commit_sha="a" * 40,
    )
    pulls[f"repos/{repo}/pulls/{number}"] = pr
    return pr


def contributions(client, headers):
    result = client.get(f"{API}/contributions", headers=headers)
    assert result.status_code == 200
    return sorted(result.json(), key=lambda row: (row["repo"], row["github_id"]))


def score(repo, uid, points, total, prs):
    return dict(
        repo=repo,
        repo_id=gh.PROJECTS[repo][0],
        github_id=uid,
        points=str(points),
        project_points=str(total),
        prs=prs,
    )


def test_private_tasks(community, monkeypatch):
    client, auth, pulls = community
    owner, worker, outsider = auth[gh.ADMIN], auth[333], auth[444]
    for route in ("tasks", "contributions"):
        assert client.get(f"{API}/{route}").status_code == 401
    me = client.get(f"{API}/me", headers=worker).json()
    assert me["github_id"] == 333 and "credits" not in me
    assert contributions(client, owner) == []
    for invalid in (0, -1, True, 1.5, "10"):
        publish(client, owner, invalid, status=422)
    publish(client, worker, 10, status=403)
    cancelled = publish(client, owner, 10)
    assert review(client, owner, cancelled, "cancel")["state"] == "cancelled"
    assert review(client, owner, cancelled, "cancel")["state"] == "cancelled"
    assert contributions(client, owner) == []
    task = publish(client, owner, 10)
    assert client.get(f"{API}/tasks", headers=worker).json() == []
    join(client, auth, 333)
    assert task in {row["id"] for row in client.get(f"{API}/tasks", headers=worker).json()}
    assert client.get(f"{API}/tasks", headers=outsider).json() == []
    review(client, outsider, task, "submit", pr=7, status=403)
    pull(pulls, gh.ADMIN, 7)
    review(client, owner, task, "submit", pr=7, status=403)
    pr = pull(pulls, 333, 7)
    pr["merged"] = False
    assert review(client, worker, task, "submit", pr=7)["state"] == "submitted"
    review(client, worker, task, "verify", sha=SHA, status=403)
    review(client, owner, task, "verify", sha=SHA, status=409)
    pr["merged"] = True
    pr["head"]["sha"] = "b" * 40
    review(client, owner, task, "verify", sha=SHA, status=409)
    pr["head"]["sha"] = SHA
    github = gh.github
    with monkeypatch.context() as patch:
        patch.setattr(
            gh,
            "github",
            lambda path: dict(total_count=1, state="failure") if path.endswith("/status") else github(path),
        )
        review(client, owner, task, "verify", sha=SHA, status=409)
    assert contributions(client, owner) == []
    assert review(client, owner, task, "verify", sha=SHA)["state"] == "credited"
    assert contributions(client, worker) == [score(REPO, 333, 10, 10, 1)]
    assert contributions(client, outsider) == []
    client.post(f"{API}/logout", headers=worker)
    for route in ("tasks", "contributions"):
        assert client.get(f"{API}/{route}", headers=worker).status_code == 401


def test_pull_merged_before_publication_cannot_earn_points(community):
    client, auth, pulls = community
    owner, worker = auth[gh.ADMIN], auth[333]
    join(client, auth, 333)
    pr = pull(pulls, 333, 7)
    pr["merged_at"] = "2025-12-31T23:59:59Z"
    task = publish(client, owner, 10)
    review(client, worker, task, "submit", pr=7)
    review(client, owner, task, "verify", sha=SHA, status=409)
    assert contributions(client, owner) == []


def test_concurrent_publish_and_verify_credit_a_pull_once(community):
    client, auth, pulls = community
    owner, worker = auth[gh.ADMIN], auth[333]
    join(client, auth, 333)
    request = str(uuid4())
    start = Barrier(16)

    def post(i):
        if i < 16:
            start.wait(timeout=10)
        return publish(client, owner, 17, request_id=request)

    with ThreadPoolExecutor(16) as pool:
        tasks = set(pool.map(post, range(48)))
    assert len(tasks) == 1
    assert len(client.get(f"{API}/tasks", headers=worker).json()) == 1
    publish(client, owner, 18, request_id=request, status=409)
    # Two different tasks race to claim the same merged pull request.
    tasks.add(publish(client, owner, 17))
    assert len(tasks) == 2
    extra = [publish(client, owner, 25) for _ in range(2)]
    pull(pulls, 333, 7)
    for task in tasks:
        review(client, worker, task, "submit", pr=7)

    def verify(pair):
        i, task = pair
        if i < 16:
            start.wait(timeout=10)
        result = client.post(f"{API}/tasks/{task}", headers=owner, json=dict(action="verify", sha=SHA))
        if result.status_code == 409:
            return None
        assert result.status_code == 200 and result.json()["state"] == "credited"
        return task

    with ThreadPoolExecutor(16) as pool:
        winners = set(pool.map(verify, enumerate(list(tasks) * 32))) - {None}
    assert len(winners) == 1
    winner = winners.pop()
    assert review(client, owner, winner, "verify", sha=SHA)["state"] == "credited"
    assert contributions(client, owner) == [score(REPO, 333, 17, 17, 1)]
    # Each uniqueness constraint must work independently.
    for task, number, sha in ((extra[0], 7, "b" * 40), (extra[1], 8, SHA)):
        pull(pulls, 333, number, sha)
        review(client, worker, task, "submit", pr=number)
        review(client, owner, task, "verify", sha=sha, status=409)
    assert contributions(client, owner) == [score(REPO, 333, 17, 17, 1)]


def test_points_and_publish_rights_are_project_scoped(community):
    client, auth, pulls = community
    owner, worker, peer = auth[gh.ADMIN], auth[333], auth[444]
    for uid in (333, 444, 555):
        join(client, auth, uid)
    for uid in (333, 555):
        join(client, auth, uid, OTHER)

    def seed(repo, awards):
        # Only the owner can publish while total contributions are zero.
        publish(client, worker, 1, repo, status=403)
        tasks = [publish(client, owner, points, repo) for _, points in awards]
        for number, (task, (uid, _)) in enumerate(zip(tasks, awards, strict=True), start=7):
            sha = str(number) * 40
            pull(pulls, uid, number, sha, repo)
            review(client, auth[uid], task, "submit", pr=number)
            assert review(client, owner, task, "verify", sha=sha)["state"] == "credited"
        publish(client, owner, 1, repo, status=403)

    seed(REPO, [(333, 30), (444, 31), (555, 39)])
    # The same PR numbers and head SHAs are valid in a separate repository.
    seed(OTHER, [(333, 1), (555, 1)])
    rows = [score(REPO, 333, 30, 100, 1), score(REPO, 444, 31, 100, 1), score(REPO, 555, 39, 100, 1)]
    assert contributions(client, peer) == rows
    assert (
        contributions(client, owner)
        == contributions(client, worker)
        == [
            score(OTHER, 333, 1, 2, 1),
            score(OTHER, 555, 1, 2, 1),
            *rows,
        ]
    )

    publish(client, worker, 1, OTHER)  # 1/2 qualifies.
    publish(client, worker, 1, status=403)  # Exactly 30/100 does not.
    request = str(uuid4())
    task = publish(client, peer, 4, request_id=request)  # 31/100 qualifies.
    pull(pulls, 444, 10, "d" * 40)
    review(client, peer, task, "submit", pr=10, status=403)
    pull(pulls, 333, 10, "d" * 40)
    review(client, worker, task, "submit", pr=10)
    review(client, worker, task, "verify", sha="d" * 40, status=403)
    assert review(client, peer, task, "verify", sha="d" * 40)["state"] == "credited"
    assert contributions(client, peer) == [
        score(REPO, 333, 34, 104, 2),
        score(REPO, 444, 31, 104, 1),
        score(REPO, 555, 39, 104, 1),
    ]
    publish(client, peer, 1, status=403)  # 31/104 no longer qualifies.
    assert publish(client, peer, 4, request_id=request) == task  # Retries are still safe.
    publish(client, worker, 1)


def test_large_historical_points_keep_exact_owner_threshold(community):
    client, auth, pulls = community
    owner, worker = auth[gh.ADMIN], auth[333]
    join(client, auth, 333)
    # A one-point margin smaller than floating-point precision must still count.
    scale = 10**36
    rid = gh.PROJECTS[REPO][0]
    client.app.state.market.store.write(
        lambda c: (
            c.executemany(
                "INSERT INTO fh_baselines(repo_id,uid,points) VALUES(?,?,?)",
                [(rid, gh.ADMIN, str(3 * scale + 1)), (rid, 333, str(7 * scale - 1))],
            ).rowcount
        )
    )
    task = publish(client, owner, 4)
    pull(pulls, 333, 7)
    review(client, worker, task, "submit", pr=7)
    review(client, owner, task, "verify", sha=SHA)
    assert contributions(client, worker) == [
        score(REPO, 333, 7 * scale + 3, 10 * scale + 4, 1),
        score(REPO, gh.ADMIN, 3 * scale + 1, 10 * scale + 4, 0),
    ]
    publish(client, owner, 1, status=403)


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
        assert len(client.get("/api/github/repos").json()) == len(gh.PROJECTS)
        gh.proposal(m, gh.ADMIN, body)
        rows = client.get("/api/github/repos").json()
        assert rows[-1]["owner_id"] == 999 and len(rows) == len(gh.PROJECTS) + 1
