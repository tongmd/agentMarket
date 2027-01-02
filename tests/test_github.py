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


def test_skill_directory(community):
    client, auth, _ = community
    for uid in (333, 444):
        join(client, auth, uid)
    join(client, auth, 333, OTHER)

    def edit(uid, tags, actor=gh.ADMIN, action="add"):
        return client.post(
            API + "/tags", headers=auth[actor], json=dict(repo=REPO, github_id=uid, action=action, tags=tags)
        )

    def find(repo, tags="", uid=gh.ADMIN):
        return client.get(API + "/members", headers=auth[uid], params=dict(repo=repo, tags=tags))

    assert edit(333, ["rust"], 333).status_code == 403
    assert edit(555, ["rust"]).status_code == 403
    assert find(REPO, uid=555).status_code == 403
    assert edit(333, [" Rust ", "rust", "硬件"]).json()["tags"] == ["rust", "硬件"]
    assert edit(444, ["rust"]).is_success
    assert find(OTHER, "rust").json() == []
    rows = find(REPO, "硬件,RUST").json()
    assert [(r["github_id"], r["matched"]) for r in rows] == [(333, ["rust", "硬件"]), (444, ["rust"])]
    assert len(find(REPO, "rust", 333).json()) == 1
    assert edit(333, ["硬件"], action="remove").json()["tags"] == ["rust"]
    assert find(REPO, "硬件").json() == []
    with ThreadPoolExecutor(12) as pool:
        results = list(pool.map(lambda i: edit(333, [f"tag{i % 24}"]), range(48)))
    assert all(r.is_success for r in results)
    assert len(find(REPO, "tag1").json()[0]["tags"]) == 25
    assert edit(333, [f"extra{i}" for i in range(8)]).status_code == 409
    assert find(REPO, "extra1").json() == []


def test_task_assignment(community):
    client, auth, pulls = community
    for uid in (333, 444):
        join(client, auth, uid)
    owner = auth[gh.ADMIN]
    body = dict(repo=REPO, credits=40, title="Port", request_id=str(uuid4()), assignee_id=333)

    def create(target=333):
        return client.post(API + "/tasks", headers=owner, json={**body, "assignee_id": target})

    assert create(gh.ADMIN).status_code == 403
    assert create(555).status_code == 403
    task = create().json()["id"]

    def assign(target, actor=gh.ADMIN):
        return client.post(
            f"{API}/tasks/{task}/assignment", headers=auth[actor], json={"assignee_id": target}
        )

    def inbox(uid):
        return client.get(API + "/inbox", headers=auth[uid]).json()

    def read(uid, n):
        return client.post(f"{API}/inbox/{n}/read", headers=auth[uid])

    with ThreadPoolExecutor(12) as pool:
        assert all(r.is_success for r in pool.map(assign, [333] * 24))
    assert create(444).status_code == 409
    assert assign(444, 333).status_code == 403
    assert inbox(444) == []
    assert len(inbox(333)) == 1
    n = inbox(333)[0]["id"]
    read(444, n)
    assert inbox(333)[0]["id"] == n
    review(client, auth[444], task, "submit", pr=5, status=403)
    assert assign(444).is_success
    assert create().json()["assignee_id"] == 444
    assert not inbox(333) and len(inbox(444)) == 1
    assert assign(None).is_success and not inbox(444)
    assert assign(333).is_success
    read(333, n)
    read(333, inbox(333)[0]["id"])
    assert assign(333).is_success and not inbox(333)
    assert assign(444).is_success
    second = publish(client, owner, 30)
    pull(pulls, 444, 5)
    review(client, auth[444], task, "submit", pr=5)
    assert not inbox(444)
    assert assign(333).status_code == 409
    review(client, owner, task, "verify", sha=SHA)
    task = second
    assert assign(444).is_success
    review(client, owner, task, "cancel")
    assert not inbox(444)


def test_daily_assignment_inbox(community):
    client, auth, _ = community
    market = client.app.state.market
    join(client, auth, 333)
    owner = auth[gh.ADMIN]
    body = dict(repo=REPO, credits=40, title="Port", request_id=str(uuid4()), assignee_id=333)
    task = client.post(API + "/tasks", headers=owner, json=body).json()["id"]

    def inbox():
        return client.get(API + "/inbox", headers=auth[333]).json()

    def read(n):
        client.post(f"{API}/inbox/{n}/read", headers=auth[333])

    read(inbox()[0]["id"])
    assert gh.remind_assignments(market) == 0 and not inbox()
    start = market.clock() + 3600
    market.clock = lambda: start
    with ThreadPoolExecutor(12) as pool:
        assert sum(pool.map(lambda _: gh.remind_assignments(market), range(32))) == 1
    old = inbox()[0]["id"]
    market.clock = lambda: start + 86400
    assert gh.remind_assignments(market) == 1
    read(old)
    assert len(inbox()) == 1
    read(inbox()[0]["id"])
    assert gh.remind_assignments(market) == 0 and not inbox()
    review(client, owner, task, "cancel")
    market.clock = lambda: start + 172800
    assert gh.remind_assignments(market) == 0 and not inbox()


def test_contributor_accounts(community, monkeypatch):
    client, auth, _ = community
    url = API + "/suite"
    monkeypatch.setenv("FH_ROSTER_KEY", "a" * 64)
    monkeypatch.setenv("FH_CANON_KEY", "b" * 64)
    service = {"Authorization": "Bearer " + "a" * 64}
    assert client.get(url + "/roster", headers=auth[gh.ADMIN]).status_code == 403
    assert client.post(url + "/canon", headers=auth[333]).status_code == 403
    join(client, auth, 333)
    join(client, auth, 333, OTHER)
    assert client.get(url + "/roster", headers=service).json() == sorted([333, gh.ADMIN])
    path = url + "/canon"
    token = client.post(path, headers=auth[333]).json()["token"]
    scoped = {"Authorization": "Bearer " + token}
    assert client.get(API + "/me", headers=scoped).status_code == 401
    assert client.get(path + "/v1/memory", headers=auth[333]).status_code == 401
    assert client.get(path + "/v1/memory?owner=github-444", headers=scoped).status_code == 403
    assert client.post(path + "/v1/events", headers=scoped, json={"owner": "github-444"}).status_code == 403
    assert client.get(path + "/unknown", headers=scoped).status_code == 404
    assert client.post(API + "/logout", headers=auth[333]).is_success
    assert client.get(path + "/v1/memory", headers=scoped).status_code == 403


def test_canon_denial_does_not_rollback_concurrent_admissions(community):
    client, auth, _ = community
    join(client, auth, 333)
    barrier = Barrier(8)

    def issue(i):
        uid = 333 if i % 2 else 444
        barrier.wait(timeout=10)
        return client.post(API + "/suite/canon", headers=auth[uid]).status_code

    with ThreadPoolExecutor(8) as pool:
        assert list(pool.map(issue, range(8))) == [403, 200] * 4


def test_owner_merge_requires_live_assignment_checks_and_exact_head(community, monkeypatch):
    client, auth, pulls = community
    market = client.app.state.market
    owner, worker = auth[gh.ADMIN], auth[333]
    join(client, auth, 333)
    body = dict(repo=REPO, credits=40, title="Port", request_id=str(uuid4()), assignee_id=333)
    task = client.post(f"{API}/tasks", headers=owner, json=body).json()["id"]
    pr = pull(pulls, 333, 7)
    pr.update(merged=False, merged_by={"id": gh.ADMIN})
    review(client, worker, task, "submit", pr=7)
    assert gh.reconcile_merge(market) == task
    pr["merged"] = True
    for key, invalid in [("merged_by", {"id": 444}), ("merged_at", "2026-01-01T00:00:00Z"),
                         ("head", {"sha": "a" * 40})]:
        saved, pr[key] = pr[key], invalid
        assert gh.reconcile_merge(market) == task
        pr[key] = saved
    original = gh.github
    for result in ("failure", "skipped", "pending"):
        def failed(path):
            if path.endswith("/status"):
                return dict(total_count=0)
            if "/check-runs?" in path:
                return dict(total_count=1, check_runs=[dict(status="completed", conclusion=result)])
            return original(path)
        monkeypatch.setattr(gh, "github", failed)
        gh.reconcile_merge(market)
    assert contributions(client, owner) == []
    monkeypatch.setattr(gh, "github", original)
    with ThreadPoolExecutor(12) as pool:
        list(pool.map(lambda _: gh.reconcile_merge(market), range(48)))
    assert gh.reconcile_merge(market) == ""
    assert review(client, owner, task, "verify", sha=SHA)["verified_by_merge"]
    rows = contributions(client, owner)
    assert len(rows) == 1 and rows[0]["points"] == "40" and rows[0]["prs"] == 1


def test_repaired_merge_requires_owner_review_and_matching_evidence(community, monkeypatch):
    client, auth, pulls = community
    owner, worker = auth[gh.ADMIN], auth[333]
    join(client, auth, 333)
    task = publish(client, owner, 60)
    pr = pull(pulls, 333, 7)
    merge, fix = pr["merge_commit_sha"], "b" * 40
    review(client, worker, task, "submit", pr=7)
    api = gh.github

    def check(number, result):
        return dict(id=number, status="completed", name="test", conclusion=result, app={"id": 15368},
                    details_url=f"https://github.com/{REPO}/actions/runs/{number}/job/1")

    failed, passed = check(10, "failure"), check(11, "success")
    parent = {"sha": merge}
    file = {"filename": "community.css"}
    run = dict(workflow_id=12, head_sha=fix, repository={"id": gh.PROJECTS[REPO][0]},
               event="push", head_branch="main", conclusion="success", actor={"id": gh.ADMIN})
    history = dict(status="ahead", merge_base_commit={"sha": merge}, commits=[dict(sha=fix, parents=[parent])])
    responses = {
        f"commits/{SHA}/check-runs?per_page=100": dict(total_count=1, check_runs=[failed]),
        f"commits/{fix}/check-runs?per_page=100": dict(total_count=1, check_runs=[passed]),
        f"compare/{merge}...main?per_page=100": history,
        f"commits/{fix}": dict(sha=fix, files=[file]),
        "pulls/7/files?per_page=100": [{"filename": "community.css"}],
        "actions/runs/10": dict(run, head_sha=SHA, conclusion="failure"),
        "actions/runs/11": run,
    }

    def fake(path):
        key = path.removeprefix(f"repos/{REPO}/")
        return responses[key] if key in responses else api(path)

    monkeypatch.setattr(gh, "github", fake)
    review(client, worker, task, "verify", sha=SHA, status=403)
    review(client, owner, task, "verify", sha=fix, status=409)
    for obj, key, value in [
        (failed, "status", "queued"), (failed, "conclusion", "cancelled"),
        (history, "status", "diverged"), (parent, "sha", "c" * 40), (file, "filename", "unrelated"),
        (passed, "conclusion", "failure"), (passed, "conclusion", "skipped"), (passed, "name", "deploy"),
        (run, "workflow_id", 13), (run, "head_branch", "other"), (run, "actor", {"id": 333}),
        (run, "head_sha", SHA), (run, "event", "pull_request"), (run, "conclusion", "failure"),
    ]:
        old, obj[key] = obj[key], value
        review(client, owner, task, "verify", sha=SHA, status=409)
        obj[key] = old
    assert contributions(client, owner) == []
    with ThreadPoolExecutor(12) as pool:
        results = list(pool.map(lambda _: client.post(
            f"{API}/tasks/{task}", headers=owner, json=dict(action="verify", sha=SHA)
        ).status_code, range(48)))
    assert 200 in results and set(results) <= {200, 409}
    job = review(client, owner, task, "verify", sha=SHA)
    assert job["sha"] == SHA and job["repair_sha"] == fix and job["merge_sha"] == merge
    assert job["failed_check_ids"] == [10] and job["review_run_ids"] == ["10", "11"]
    assert contributions(client, owner) == [score(REPO, 333, 60, 60, 1)]


def test_project_messages_authorization_idempotency_and_brief(community):
    client, auth, _ = community
    owner, worker, peer, outsider = auth[gh.ADMIN], auth[333], auth[444], auth[555]
    join(client, auth, 333)
    join(client, auth, 444)
    join(client, auth, 555, repo=OTHER)

    open_task = publish(client, owner, 50)
    assigned_task = client.post(
        f"{API}/tasks",
        headers=owner,
        json=dict(repo=REPO, credits=30, title="Assigned work", request_id=str(uuid4()), assignee_id=333),
    ).json()["id"]
    other_assigned = client.post(
        f"{API}/tasks",
        headers=owner,
        json=dict(repo=REPO, credits=20, title="Peer work", request_id=str(uuid4()), assignee_id=444),
    ).json()["id"]
    other_repo_task = publish(client, owner, 25, repo=OTHER)

    # Outsider cannot send to REPO member; self-send forbidden; cross-repo task forbidden.
    for headers, payload in [
        (outsider, dict(repo=REPO, recipient_id=333, body="hi", request_id=str(uuid4()))),
        (worker, dict(repo=REPO, recipient_id=555, body="hi", request_id=str(uuid4()))),
        (worker, dict(repo=REPO, recipient_id=333, body="self", request_id=str(uuid4()))),
        (
            owner,
            dict(
                repo=REPO,
                recipient_id=333,
                body="wrong task",
                task_id=other_repo_task,
                request_id=str(uuid4()),
            ),
        ),
    ]:
        assert client.post(f"{API}/messages", headers=headers, json=payload).status_code == 403

    # Idempotent send + conflict on modified payload.
    req = str(uuid4())
    payload = dict(repo=REPO, recipient_id=333, task_id=assigned_task, body="  Check PR checks  ", request_id=req)
    first = client.post(f"{API}/messages", headers=peer, json=payload)
    assert first.status_code == 200, first.text
    msg = first.json()
    assert msg["id"].startswith("msg_") and msg["body"] == "Check PR checks" and msg["sender_id"] == 444
    retry = client.post(f"{API}/messages", headers=peer, json=payload)
    assert retry.status_code == 200 and retry.json() == msg
    mutated = client.post(f"{API}/messages", headers=peer, json={**payload, "body": "Different"})
    assert mutated.status_code == 409

    # Worker brief sees unread message, own assigned task, and unassigned claimable task (not peer's assigned task).
    brief = client.get(f"{API}/brief", headers=worker).json()
    assert brief["github_id"] == 333
    assert [m["id"] for m in brief["messages"]] == [msg["id"]]
    assert [t["id"] for t in brief["assigned_tasks"]] == [assigned_task]
    assert [t["id"] for t in brief["claimable_tasks"]] == [open_task]
    assert other_assigned not in [t["id"] for t in brief["claimable_tasks"]]
    assert brief["inbox_count"] == 1

    # Owner does not see own published open task as claimable.
    owner_brief = client.get(f"{API}/brief", headers=owner).json()
    assert open_task not in [t["id"] for t in owner_brief["claimable_tasks"]]

    # Outsider sees neither REPO messages nor REPO tasks.
    outsider_brief = client.get(f"{API}/brief", headers=outsider).json()
    assert outsider_brief["messages"] == []
    assert [t["id"] for t in outsider_brief["claimable_tasks"]] == [other_repo_task]

    # Mark message read is idempotent and clears unread list.
    assert client.post(f"{API}/messages/{msg['id']}/read", headers=worker).status_code == 200
    assert client.post(f"{API}/messages/{msg['id']}/read", headers=worker).status_code == 200
    assert client.get(f"{API}/messages", headers=worker).json() == []
    all_msgs = client.get(f"{API}/messages?unread=false", headers=worker).json()
    assert len(all_msgs) == 1 and all_msgs[0]["read_at"] is not None


def test_messages_and_brief_high_concurrency_zero_loss_zero_double_write(community):
    client, auth, _ = community
    owner, worker, peer = auth[gh.ADMIN], auth[333], auth[444]
    join(client, auth, 333)
    join(client, auth, 444)
    publish(client, owner, 40)

    # 32 concurrent threads sending the exact same request_id -> strictly 1 row inserted.
    shared_req = str(uuid4())
    ready_same = Barrier(32)

    def send_same(_):
        ready_same.wait(timeout=10)
        res = client.post(
            f"{API}/messages",
            headers=peer,
            json=dict(repo=REPO, recipient_id=333, body="Dedup check", request_id=shared_req),
        )
        assert res.status_code == 200, res.text
        return res.json()["id"]

    with ThreadPoolExecutor(max_workers=32) as pool:
        ids = list(pool.map(send_same, range(32)))
    assert len(set(ids)) == 1

    # 32 concurrent distinct writers + 16 concurrent brief/message readers -> zero lost writes, zero lock errors.
    ready_mixed = Barrier(48)

    def worker_op(i):
        ready_mixed.wait(timeout=10)
        if i < 32:
            res = client.post(
                f"{API}/messages",
                headers=peer,
                json=dict(repo=REPO, recipient_id=333, body=f"msg-{i}", request_id=str(uuid4())),
            )
            assert res.status_code == 200, res.text
            return ("write", res.json()["id"])
        res = client.get(f"{API}/brief", headers=worker)
        assert res.status_code == 200, res.text
        data = res.json()
        assert data["github_id"] == 333 and len(data["claimable_tasks"]) == 1
        return ("read", len(data["messages"]))

    with ThreadPoolExecutor(max_workers=48) as pool:
        outcomes = list(pool.map(worker_op, range(48)))
    written_ids = {val for kind, val in outcomes if kind == "write"}
    assert len(written_ids) == 32
    inbox = client.get(f"{API}/messages?limit=100", headers=worker).json()
    assert len(inbox) == 33
    assert written_ids.issubset({m["id"] for m in inbox})



def test_inbox_wait_wakes_only_recipient_and_recovers_on_reconnect(community):
    client, auth, _ = community
    join(client, auth, 333)
    join(client, auth, 444)
    path = f"{API}/messages/wait"
    assert client.get(path).status_code == 401
    with ThreadPoolExecutor(max_workers=8) as pool:
        readers = [pool.submit(client.get, path, headers=auth[333]) for _ in range(8)]
        sent = client.post(
            f"{API}/messages", headers=auth[444],
            json=dict(repo=REPO, recipient_id=333, body="hello", request_id=str(uuid4())),
        ).json()
        for reader in readers:
            assert reader.result(timeout=5).json() == dict(github_id=333, ids=[sent["id"]])
    assert client.get(path, headers=auth[333]).json()["ids"] == [sent["id"]]
    assert client.get(path, headers=auth[444], params={"after": sent["id"]}).json()["ids"] == []


def test_fairhand_rename_preserves_existing_community(tmp_path):
    path = str(tmp_path / "legacy.db")
    old, new = "tongmd/agentMarket", "tongmd/fairhand"
    assert gh.PROJECTS[new] == [1473922012, gh.ADMIN]
    with TestClient(create_app(path)) as client:
        with client.app.state.market.store.transaction() as c:
            # Simulate a pre-rename installation in this disposable database.
            c.execute("DROP TABLE fh_migrations")
            c.execute("INSERT INTO fh_members VALUES (?,333,'approved')", (old,))
            c.execute("INSERT INTO fh_tags VALUES (?,333,'python')", (old,))
            c.execute(
                """INSERT INTO fh_jobs VALUES ('task',json_object(
                    'repo',?,'repo_id',1473922012,'title',?))""",
                (old, old),
            )
            c.execute(
                "INSERT INTO fh_messages VALUES ('msg','req',?,?,333,'task',?,123,NULL)",
                (old, gh.ADMIN, old),
            )

    for _ in range(2):
        with TestClient(create_app(path)) as client:
            with client.app.state.market.store.read() as c:
                allowed = gh.visible(c, 333)
                assert allowed == {new}
                assert gh.load(c, "task") == dict(repo=new, repo_id=1473922012, title=old)
                assert gh.directory(c, gh.ADMIN, new, ["python"])[0]["github_id"] == 333
                (message,) = gh.messages(c, 333, allowed)
                assert (message["repo"], message["body"], message["task_id"]) == (new, old, "task")


def test_deny_revokes_approved_member_and_clears_tags(community):
    client, auth, _ = community
    join(client, auth, 333)
    assert client.post(
        f"{API}/tags", headers=auth[gh.ADMIN],
        json=dict(repo=REPO, github_id=333, tags=["python"], action="add"),
    ).status_code == 200
    assert any(m["github_id"] == 333 for m in client.get(f"{API}/members", headers=auth[gh.ADMIN], params=dict(repo=REPO)).json())

    revoked = client.post(
        f"{API}/membership", headers=auth[gh.ADMIN],
        json=dict(repo=REPO, github_id=333, action="deny"),
    )
    assert revoked.status_code == 200
    assert revoked.json() == dict(repo=REPO, uid=333, status="denied")
    assert all(m["github_id"] != 333 for m in client.get(f"{API}/members", headers=auth[gh.ADMIN], params=dict(repo=REPO)).json())
    assert client.post(
        f"{API}/membership", headers=auth[gh.ADMIN],
        json=dict(repo=REPO, github_id=333, action="deny"),
    ).status_code == 409
    assert client.post(
        f"{API}/membership", headers=auth[gh.ADMIN],
        json=dict(repo=REPO, github_id=333, action="approve"),
    ).status_code == 409



@pytest.mark.parametrize("value", ["0", "-1", "nan", "inf", "bad", ""])
def test_presence_invalid_ttl(monkeypatch, value):
    monkeypatch.setenv("AGENT_MARKET_PRESENCE_TTL", value)
    assert gh.presence_ttl() == 300


def test_presence_lifecycle(community, monkeypatch):
    client, auth, _ = community
    market = client.app.state.market
    join(client, auth, 333)
    start = market.clock()
    monkeypatch.setenv("AGENT_MARKET_PRESENCE_TTL", "2.5")

    def member():
        rows = client.get(API + "/members", headers=auth[gh.ADMIN], params=dict(repo=REPO)).json()
        return next(row for row in rows if row["github_id"] == 333)

    def persisted():
        with market.store.read() as c:
            return tuple(c.execute("SELECT last_seen,source FROM fh_presence WHERE uid=333").fetchone())

    assert client.post(API + "/heartbeat").status_code == 401
    headers = {**auth[333], "X-Fairhand-Source": "CLI!"}
    assert client.post(API + "/heartbeat", headers=headers).json() == dict(
        github_id=333, online=True, status="online", source="cli", ttl_seconds=2.5,
        last_seen_at="2026-01-01T00:00:00Z",
    )
    market.clock = lambda: start + 2.5
    assert member()["online"]
    market.clock = lambda: start + 2.51
    assert member()["status"] == "offline"
    assert client.get(API + "/me", headers=auth[333]).is_success
    assert member()["source"] == "api"
    assert persisted() == (start, "cli")
    market.clock = lambda: start + 30
    assert client.get(API + "/me", headers=auth[333]).is_success
    assert persisted() == (start + 30, "api")
    body = {"source": "A-b !@" * 20}
    assert client.post(API + "/heartbeat", headers=headers, json=body).json()["source"] == "a-b" * 8
    assert persisted() == (start + 30, "a-b" * 8)
    assert client.post(API + "/logout", headers=headers).is_success
    assert persisted() == (0, "")
    row = member()
    assert not row["online"] and row["last_seen_at"] is None and row["source"] is None
    assert client.post(API + "/heartbeat", headers=headers).status_code == 401


def test_presence_visibility_and_order(community):
    client, auth, _ = community
    market = client.app.state.market
    start = market.clock()
    for uid, repo in [(333, REPO), (333, OTHER), (444, OTHER), (555, REPO)]:
        join(client, auth, uid, repo)
    assert client.get(API + "/presence", headers=auth[444], params=dict(repo=REPO)).status_code == 403
    result = client.get(API + "/presence", headers=auth[444]).json()
    assert {r["github_id"] for r in result["members"]} == {444, gh.ADMIN, 333}
    assert all(r["repos"] == [OTHER] for r in result["members"])
    market.clock = lambda: start + 301
    assert client.get(API + "/me", headers=auth[gh.ADMIN]).is_success
    market.clock = lambda: start + 301.25
    result = client.get(API + "/presence", headers=auth[333]).json()
    assert [r["github_id"] for r in result["members"]] == [333, gh.ADMIN, 444, 555]
    assert result["members"][0]["repos"] == sorted([REPO, OTHER])
    assert result["online_count"] == result["offline_count"] == 2


def test_listener_outlives_presence_ttl(community):
    import time

    client, auth, _ = community
    join(client, auth, 333)
    market = client.app.state.market
    start = market.clock()

    def waiting_member():
        result = client.get(API + "/presence", headers=auth[gh.ADMIN], params=dict(repo=REPO)).json()
        return next(row for row in result["members"] if row["github_id"] == 333)

    with ThreadPoolExecutor(1) as pool:
        reader = pool.submit(client.get, API + "/messages/wait", headers=auth[333])
        deadline = time.monotonic() + 5
        while waiting_member()["source"] != "wait":
            assert time.monotonic() < deadline
            time.sleep(0.01)
        market.clock = lambda: start + 301
        row = waiting_member()
        assert row["online"] and row["last_seen_at"] == "2026-01-01T00:00:00Z"
        assert client.post(API + "/logout", headers=auth[333]).is_success
        assert reader.result(timeout=5).status_code == 401
        assert not waiting_member()["online"]


def test_presence_concurrent_mixed_requests(community, monkeypatch):
    client, auth, _ = community
    market = client.app.state.market
    for uid in (333, 444, 555):
        join(client, auth, uid)
    start = market.clock()
    market.clock = lambda: start + 301
    active = (333, 444, gh.ADMIN)
    for uid in active:
        assert client.get(API + "/me", headers=auth[uid]).is_success
    writes = []
    persist = gh.Presence.persist

    def track(c, uid, seen, source):
        writes.append(uid)
        persist(c, uid, seen, source)

    monkeypatch.setattr(gh.Presence, "persist", staticmethod(track))
    barrier = Barrier(60)

    def worker(i):
        uid = active[i % 3]
        barrier.wait(timeout=10)
        for j in range(12):
            path = ("/me", "/heartbeat", "/members", "/presence")[(i + j) % 4]
            if path == "/heartbeat":
                response = client.post(API + path, headers=auth[uid])
            else:
                response = client.get(API + path, headers=auth[uid], params=dict(repo=REPO))
            assert response.status_code == 200, response.text
            data = response.json()
            if path in ("/me", "/heartbeat"):
                assert data["github_id"] == uid
                continue
            if path == "/presence":
                assert (data["online_count"], data["offline_count"]) == (3, 1)
                data = data["members"]
            assert len(data) == 4
            assert {row["github_id"]: row["online"] for row in data} == {
                333: True, 444: True, gh.ADMIN: True, 555: False,
            }

    with ThreadPoolExecutor(60) as pool:
        list(pool.map(worker, range(60)))
    assert sorted(writes) == sorted(active * 60)


def test_logout_beats_inflight_heartbeat(community, monkeypatch):
    from threading import Event

    client, auth, _ = community
    join(client, auth, 333)
    authenticated, resume = Event(), Event()
    touch = gh.Presence.touch

    def delayed(self, uid, source, started, force=False):
        if force:
            authenticated.set()
            assert resume.wait(5)
        return touch(self, uid, source, started, force)

    monkeypatch.setattr(gh.Presence, "touch", delayed)
    with ThreadPoolExecutor(1) as pool:
        beat = pool.submit(client.post, API + "/heartbeat", headers=auth[333])
        assert authenticated.wait(5)
        assert client.post(API + "/logout", headers=auth[333]).is_success
        resume.set()
        assert beat.result(timeout=5).status_code == 401
    data = client.get(API + "/presence", headers=auth[gh.ADMIN], params=dict(repo=REPO)).json()
    assert data["offline_count"] == 1
