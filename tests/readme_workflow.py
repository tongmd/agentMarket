"""Disposable local CLI -> real FastAPI -> SQLite lifecycle. No production mutation.
Run from repository root with an installed project Python: uv run python tests/readme_workflow.py
"""
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time

import uvicorn
from agent_market import github as gh
from agent_market.api import create_app

ROOT = Path(__file__).resolve().parents[1]
PRELOAD = Path(__file__).with_name('cli-fixture-preload.mjs')
REPO = 'tongmd/agentMarket'
SHA = 'f' * 40
results = []


def passed(message):
    results.append(message)
    print('PASS ' + message, flush=True)


with tempfile.TemporaryDirectory(prefix='fairhand-readme-lifecycle-') as temporary:
    app = create_app(str(Path(temporary) / 'market.db'))
    market = app.state.market
    market.clock = lambda: 1767225600.0
    identities = {name: gh.identity(market, uid) for name, uid in [('owner', gh.ADMIN), ('member', 333)]}
    rid, owner = gh.PROJECTS[REPO]
    merged = False

    def fake_github(path):
        if path == f'repos/{REPO}/pulls/7':
            return dict(base=dict(repo=dict(id=rid, owner=dict(id=owner), private=False, default_branch='main'), ref='main'),
                        user=dict(id=333), number=7, draft=False, changed_files=1, head=dict(sha=SHA),
                        merged=merged, merged_at='2026-01-01T00:00:01Z', merge_commit_sha='a' * 40)
        if path == f'repos/{REPO}/commits/{SHA}/check-runs?per_page=100':
            return dict(total_count=1, check_runs=[dict(status='completed', conclusion='success')])
        if path == f'repos/{REPO}/commits/{SHA}/status':
            return dict(total_count=1, state='success')
        raise AssertionError('Unexpected external GitHub path')

    gh.github = fake_github
    gh.request_json = lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError('External requests forbidden'))
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    origin = f'http://127.0.0.1:{port}'
    server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=port, log_level='error', access_log=False))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)
    assert server.started, 'Local server failed to start'

    def cli(identity, *args, failure=False):
        env = dict(os.environ)
        for name in list(env):
            if name.upper().endswith('_PROXY') or name in ('NODE_USE_ENV_PROXY', 'NODE_OPTIONS', 'FAIRHAND_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'):
                env.pop(name)
        env.update(CI='1', FAIRHAND_UPDATE_CHECK='0', FAIRHAND_REMINDERS='0', FAIRHAND_AUTO_SKILL='0',
                   FAIRHAND_FIXTURE_ORIGIN=origin,
                   FAIRHAND_FIXTURE_IDENTITY=json.dumps(identities[identity]))
        result = subprocess.run(['node', '--import', str(PRELOAD), str(ROOT / 'cli/fairhand.mjs'), *args, '--json'],
                                cwd=temporary, env=env, capture_output=True, text=True, timeout=20)
        if failure:
            assert result.returncode == 1, 'Expected command rejection'
            assert 'Merge this exact revision before verification' in result.stderr, 'Wrong rejection reason'
            return
        assert result.returncode == 0, f'CLI failed: {args[0]}'
        return json.loads(result.stdout)

    try:
        assert cli('member', 'me')['github_id'] == 333
        assert cli('member', 'join', REPO)['status'] == 'pending'
        assert any(row['repo'] == REPO and row['status'] == 'pending' for row in cli('member', 'applications'))
        assert cli('member', 'tasks') == []
        passed('real CLI join and applications: pending membership cannot see tasks')
        assert cli('owner', 'approve', REPO, '333')['status'] == 'approved'
        passed('real CLI owner approval, without GitHub binding or credential access')
        task = cli('owner', 'publish', REPO, '50', 'README fixture task')
        assert task['state'] == 'open' and task['credits'] == 50
        assert any(row['id'] == task['id'] for row in cli('member', 'tasks'))
        passed('real CLI publisher creates 50-point task visible to approved member')
        submitted = cli('member', 'submit', task['id'], '7')
        assert submitted['state'] == 'submitted' and submitted['sha'] == SHA
        assert cli('member', 'contributions', REPO) == []
        passed('real CLI submit pins the PR head; submission alone earns no points')
        cli('owner', 'verify', task['id'], SHA, failure=True)
        passed('real CLI verification rejects unmerged PR')
        merged = True
        assert cli('owner', 'verify', task['id'], SHA)['state'] == 'credited'
        rows = cli('member', 'contributions', REPO)
        assert len(rows) == 1 and rows[0]['points'] == '50' and rows[0]['project_points'] == '50'
        assert rows[0]['control_percent'] == '100' and rows[0]['prs'] == 1 and rows[0]['can_publish']
        passed('real CLI verification accepts merged exact revision; 50/50 points, 100% control')
        assert cli('owner', 'verify', task['id'], SHA)['state'] == 'credited'
        assert cli('member', 'contributions', REPO) == rows
        with market.store.read() as connection:
            assert connection.execute('SELECT count(*) FROM fh_credited').fetchone()[0] == 1
            assert connection.execute('SELECT count(*) FROM transfers').fetchone()[0] == 0
        passed('repeat verify is idempotent: one PR credit, no wallet transfers')
    finally:
        server.should_exit = True
        thread.join(timeout=5)
        assert not thread.is_alive()

