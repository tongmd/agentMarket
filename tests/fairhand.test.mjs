import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../cli/fairhand.mjs", import.meta.url));
const catalog = [
  { repo: "owner/zeta", id: 20, owner_id: 1 },
  { repo: "owner/alpha", id: 10, owner_id: 1 },
];

function run(args, data, home = "/nonexistent", status = 200, traceSource = false) {
  // Intercept fetch before CLI startup, even if a future CLI catches request errors.
  const preload = `
    globalThis.fetch = async (url, init) => {
      if (${traceSource}) console.error(new Headers(init.headers).get("X-Fairhand-Source"));
      console.error(init.method, url, new Headers(init.headers).has("authorization"));
      return Response.json(${JSON.stringify(data)}, {status: ${status}});
    };
  `;
  return spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(preload), cli, ...args,
  ], {
    env: { GH_TOKEN: "synthetic-token", HOME: home, PATH: "" },
    encoding: "utf8",
  });
}

for (const flags of [[], ["--json"], ["--projects"], ["--projects", "--json"]]) {
  test(["fairhand list", ...flags].join(" ") + " uses only the public community catalog", () => {
    const result = run(["list", ...flags], catalog);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.trim(), "GET https://fairhand.dev/api/github/repos false");
    if (flags.includes("--json")) {
      assert.deepEqual(JSON.parse(result.stdout), [catalog[1], catalog[0]].map(row => ({ ...row, fairhand: true })));
    } else {
      assert.equal(result.stdout, "owner/alpha\tFairhand\nowner/zeta\tFairhand\n");
    }
  });
}

function login(t) {
  const home = mkdtempSync(join(tmpdir(), "fairhand-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".config", "fairhand");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "login.json"), JSON.stringify({ api_key: "test-only", github_id: 2 }));
  return home;
}

test("contributions requires Fairhand login", () => {
  const result = run(["contributions"], []);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), "Run fairhand login first");
});

test("contributions reports each project separately and preserves large point totals", t => {
  const home = login(t);
  const alpha = { repo: "owner/alpha", repo_id: 10, github_id: 5, points: "9007199254740993", project_points: "27021597764222979", prs: 3 };
  const other = { ...alpha, github_id: 6, points: "18014398509481986", prs: 4 };
  const zeta = { repo: "owner/zeta", repo_id: 20, github_id: 5, points: "42", project_points: "42", prs: 1 };
  function report(...args) {
    const result = run(["contributions", ...args], [zeta, alpha, other], home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.trim(), "GET https://fairhand.dev/api/github/contributions true");
    return result.stdout;
  }
  assert.deepEqual(JSON.parse(report("--json")), [
    { ...other, control_percent: "66.666667", can_publish: true },
    { ...alpha, control_percent: "33.333333", can_publish: true },
    { ...zeta, control_percent: "100", can_publish: true },
  ]);
  assert.deepEqual(JSON.parse(report("OWNER/Zeta", "--json")), [{ ...zeta, control_percent: "100", can_publish: true }]);
  assert.deepEqual(JSON.parse(report("owner/none", "--json")), []);
  assert.match(report(), /owner\/alpha\t5\t9007199254740993\/27021597764222979\t33\.33%\t3/);
  assert.match(report("owner/zeta"), /owner\/zeta\t5\t42\/42\t100\.00%\t1/);
  assert.doesNotMatch(report("owner/zeta"), /alpha/);
  assert.match(report("owner/none"), /No visible contributions/);
});

test("publishing requires strictly more than 30% even when the display rounds to 30%", t => {
  const home = login(t);
  const threshold = { repo: "owner/alpha", repo_id: 10, github_id: 5, points: "30000000000000000", project_points: "100000000000000000", prs: 0 };
  const above = { ...threshold, github_id: 6, points: "30000000000000001" };
  const below = { ...threshold, github_id: 7, points: "29999999999999999" };
  const remainder = { ...threshold, github_id: 8, points: "10000000000000000" };
  const rows = [threshold, above, below, remainder];
  const result = run(["contributions", "--json"], rows, home);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    { ...above, control_percent: "30", can_publish: true },
    { ...threshold, control_percent: "30", can_publish: false },
    { ...below, control_percent: "30", can_publish: false },
    { ...remainder, control_percent: "10", can_publish: false },
  ]);
  const table = run(["contributions"], rows, home);
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /30\.00%\t0\tyes\n/);
  assert.match(table.stdout, /30\.00%\t0\tno\n/);
});

test("small control shares stay distinguishable from zero and complete control", t => {
  const row = { repo: "owner/alpha", repo_id: 10, github_id: 5, points: "1", project_points: "100000", prs: 1 };
  const result = run(["contributions"], [row, { ...row, github_id: 6, points: "99999" }], login(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /<0\.01%/);
  assert.match(result.stdout, />99\.99%/);
});

test("contributions explains a missing endpoint without falling back to task balances", t => {
  const result = run(["contributions"], { detail: "Not Found" }, login(t), 404);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /server does not support project contributions/);
  assert.doesNotMatch(result.stderr, /github\/tasks/);
});

test("me works with a project-based account without a credit balance", t => {
  const self = { github_id: 5, account: "actor_example", admin: false };
  const result = run(["me", "--json"], self, login(t));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), self);
});

import {access} from '../cli/access.mjs'

function fixture(t){
  const home=login(t)
  const repo='owner/alpha'
  const project=catalog[1]
  const rows=[{repo,uid:7,status:'approved'},{repo,uid:8,status:'pending'},
    {repo,uid:9,status:'denied'},{repo:'owner/zeta',uid:12,status:'approved'}]
  const api=async path=>({me:{github_id:1},repos:catalog,applications:rows})[path]
  const remote={id:10,owner:{id:1},full_name:repo,permissions:{admin:true}}
  const state={perm:'read',id:7,invitations:[],writes:0,actor:1,remote,rows}
  const client=()=>async (path,write)=>{
    if(path==='user')return {id:state.actor}
    if(path==='repos/'+repo)return remote
    if(path==='user/7'||path==='users/member')return {id:state.id,login:'member',type:'User'}
    if(path.endsWith('/permission'))return {permission:state.perm,user:{id:7}}
    if(path.includes('/invitations?'))return state.invitations
    assert.equal(path,'repos/owner/alpha/collaborators/member')
    assert.equal(write,true)
    state.writes++
    return {invitee:{id:7},repository:remote}
  }
  state.run=(cmd,uid)=>access(home,api,cmd,repo,uid,client)
  return state
}
test('binding only invites approved project members and skips processed entries',async t=>{
  const s=fixture(t)
  assert.equal(await s.run('approve',7),undefined)
  assert.deepEqual((await s.run('bind')).results,[{uid:7,status:'invited'}])
  assert.deepEqual((await s.run('pending')).results,[])
  s.invitations=[{invitee:{id:7},permissions:'write'}]
  assert.equal((await s.run('sync')).results[0].status,'invited')
  s.perm='admin'
  assert.equal((await s.run('sync')).results[0].status,'active')
  await s.run('unbind')
  assert.equal(await s.run('approve',7),undefined)
  assert.equal(s.writes,1)
})
test('approval on a bound repository issues an invitation only after Fairhand approval',async t=>{
  const s=fixture(t)
  s.rows[0].status='pending'
  await s.run('bind')
  await assert.rejects(s.run('approve',7),/not approved/)
  s.rows[0].status='approved'
  assert.equal((await s.run('approve',7)).results[0].status,'invited')
  assert.equal(s.writes,1)
})
test('owner, repository and user mismatches fail closed and failed invitations retry',async t=>{
  const s=fixture(t)
  s.actor=2
  await assert.rejects(s.run('bind'),/mismatch/)
  s.actor=1
  s.remote.id=11
  await assert.rejects(s.run('bind'),/mismatch/)
  s.remote.id=10
  s.id=22
  assert.equal((await s.run('bind')).results[0].status,'failed')
  assert.equal(s.writes,0)
  s.id=7
  assert.equal((await s.run('pending')).results[0].status,'invited')
  assert.equal(s.writes,1)
})

import {interactive, newer, checkUpdate} from '../cli/updates.mjs'
test('update checks are quiet for CI, JSON, pipes and opt-out',()=>{
  const tty={isTTY:true}
  assert.ok(interactive([],{},tty,tty))
  for (const env of [{CI:'true'},{NO_UPDATE_NOTIFIER:'1'},{FAIRHAND_UPDATE_CHECK:'0'}])
    assert.ok(!interactive([],env,tty,tty))
  assert.ok(!interactive(['tasks','--json'],{},tty,tty))
  assert.ok(!interactive([],{},tty,{}))
  assert.ok(!interactive([],{},{},tty))
})
test('only a higher stable version qualifies',()=>{
  assert.ok(newer('0.9.10','0.10.0'))
  for(const v of ['0.2.9','0.3.1','1.0.0-rc.1','99.0.0\nrun command',null])
    assert.ok(!newer('0.3.1',v))
})
test('one registry check per day and no credentials sent',async t=>{
  let calls=0
  const home=login(t)
  const request=async (url,options)=>{
    calls++
    assert.equal(url,'https://registry.npmjs.org/fairhand/latest')
    assert.equal(options.headers,undefined)
    assert.equal(options.redirect,'error')
    return Response.json({name:'fairhand',version:'0.4.0'})
  }
  assert.match(await checkUpdate(home,'0.3.1',false,request,0),/0.3.1 → 0.4.0.*npm install -g fairhand@latest/)
  assert.equal(await checkUpdate(home,'0.3.1',false,request,100),undefined)
  assert.equal(calls,1)
  assert.match(await checkUpdate(home,'0.3.1',true,request,86400001),/npm install fairhand@latest/)
  assert.equal(await checkUpdate(home,'0.4.0',true,request,86400002),undefined)
  assert.equal(calls,3)
})
test('offline checks silently back off then retry',async t=>{
  let calls=0
  const home=login(t)
  const offline=async()=>{calls++;throw Error('offline')}
  for(const time of [0,1,3600001])assert.equal(await checkUpdate(home,'0.3.1',false,offline,time),undefined)
  assert.equal(calls,2)
})

test("skill search and assignment requests are authenticated and scoped", t => {
  const home = login(t);
  const task = "fh_" + "a".repeat(32);
  for (const [args, path] of [
    [["match", "x/y", "rust", "C++", "--json"], "members?repo=x%2Fy&tags=rust%2CC%2B%2B"],
    [["tag", "x/y", "123", "rust"], "tags"],
    [["assign", task, "123"], "tasks/" + task + "/assignment"],
    [["publish", "x/y", "40", "--to", "123", "Fix"], "tasks"],
    [["inbox"], "inbox"],
  ]) {
    const result = run(args, [], home);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes("/api/github/" + path + " true"));
    assert.deepEqual(JSON.parse(result.stdout), []);
  }
  for (const id of ["0", "1.2", "NaN", "99999999999999999", ""]) {
    const result = run(["publish", "x/y", "40", "Fix", "--to", id], [], home);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /POST/);
  }
});

test("daily only surfaces the signed-in user's actions and publisher follow-ups", async () => {
  const { pending } = await import("../cli/daily.mjs");
  const me = {github_id:3, account:"owner", admin:true};
  const tasks = [
    {state:"open",assignee_id:3}, {state:"open",assignee_id:5},
    {state:"cancelled",assignee_id:3}, {state:"credited",publisher:"owner"},
    {state:"submitted",publisher:"owner"}, {state:"submitted",worker:"owner"},
    {state:"open",publisher:"owner"}, {state:"open",publisher:"owner",assignee_id:5},
  ];
  const apps = [{uid:3,status:"pending"},{uid:4,status:"pending"},{uid:5,status:"approved"}];
  const proposals = [{status:"pending"}];
  assert.deepEqual(pending(me,tasks,apps,proposals).map(x=>x.action),
    ["submit","review","unassigned","follow_up","membership","proposal"]);
  assert.deepEqual(pending({...me,admin:false},[],[],proposals),[]);
});

test("bundled skill installs twice without overwriting user edits", t => {
  const home=login(t);
  const install=()=>run(["skill","install"],[],home);
  assert.equal(install().status,0);
  assert.equal(install().status,0);
  writeFileSync(join(home,".agents","skills","fairhand","SKILL.md"),"custom");
  assert.equal(install().status,1);
});

test("only direct global installs set up skills", async () => {
  const {globalInstall}=await import("../cli/skill.mjs");
  const env={npm_config_global:"true"};
  const path=join(tmpdir(),"node_modules","fairhand");
  assert.equal(globalInstall(env,path),true);
  for(const flags of [{CI:"true"},{FAIRHAND_AUTO_SKILL:"0"},{npm_config_global:"false"}])
    assert.equal(globalInstall({...env,...flags},path),false);
  assert.equal(globalInstall(env,join(path,"node_modules","fairhand")),false);
});

test("daily reminders are once per day per user, only after successful queries", async t => {
  const {dailyHint}=await import("../cli/daily.mjs");
  const dir=login(t), today=new Date(2026,0,31), tomorrow=new Date(2026,1,1);
  const hint=(uid=1,date=today)=>dailyHint(dir,uid,async()=>[{action:"review"}],date);
  await assert.rejects(dailyHint(dir,1,async()=>{throw Error("offline")},today));
  const burst=await Promise.all(Array.from({length:32},()=>hint()));
  assert.equal(burst.filter(Boolean).length,1);
  assert.equal(await hint(),undefined);
  assert.match(await hint(2),/review 1/);
  assert.match(await hint(1,tomorrow),/review 1/);
  assert.equal(await dailyHint(dir,3,async()=>[],today),undefined);
});

test("daily surfaces open unassigned tasks published by others as available", async () => {
  const { pending } = await import("../cli/daily.mjs");
  const me = { github_id: 3, account: "worker", admin: false };
  const tasks = [
    { state: "open", publisher: "owner", id: "fh_" + "1".repeat(32), repo: "a/b", title: "Open task", credits: 50 },
    { state: "open", publisher: "owner", assignee_id: 5, id: "fh_" + "2".repeat(32), repo: "a/b", title: "Taken", credits: 50 },
    { state: "open", publisher: "worker", id: "fh_" + "3".repeat(32), repo: "a/b", title: "Mine", credits: 50 },
  ];
  assert.deepEqual(
    pending(me, tasks, [], []).map(x => [x.action, x.id]),
    [["available", "fh_" + "1".repeat(32)], ["unassigned", "fh_" + "3".repeat(32)]],
  );
});

test("send, messages, read msg_..., available and brief commands hit scoped endpoints", t => {
  const home = login(t);
  const task = "fh_" + "b".repeat(32);
  const msg = "msg_" + "c".repeat(32);

  const sent = run(["send", "owner/alpha", "123", "--task", task, "Please", "check"], { id: msg, ok: true }, home);
  assert.equal(sent.status, 0, sent.stderr);
  assert.match(sent.stderr, /POST https:\/\/fairhand\.dev\/api\/github\/messages true/);
  assert.equal(JSON.parse(sent.stdout).id, msg);

  const listed = run(["messages", "--repo", "owner/alpha", "--json"], [{ id: msg, repo: "owner/alpha", sender_id: 9, body: "hi" }], home);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stderr, /GET https:\/\/fairhand\.dev\/api\/github\/messages\?unread=true&repo=owner%2Falpha true/);

  const ack = run(["read", msg], { id: msg, ok: true, read: true }, home);
  assert.equal(ack.status, 0, ack.stderr);
  assert.match(ack.stderr, new RegExp(`POST https://fairhand\\.dev/api/github/messages/${msg}/read true`));

  const briefPayload = {
    github_id: 5,
    account: "actor_5",
    admin: false,
    messages: [{ id: msg, repo: "owner/alpha", sender_id: 9, body: "Check PR" }],
    assigned_tasks: [{ id: task, repo: "owner/alpha", credits: 30, title: "Fix lint" }],
    claimable_tasks: [{ id: "fh_" + "d".repeat(32), repo: "owner/alpha", credits: 60, title: "Add hook" }],
    pending_reviews: [],
    pending_applications: [],
    pending_proposals: [],
    inbox_count: 1,
  };
  const avail = run(["available", "--json"], briefPayload, home);
  assert.equal(avail.status, 0, avail.stderr);
  assert.deepEqual(JSON.parse(avail.stdout).map(x => [x.kind, x.id]), [
    ["assigned", task],
    ["available", "fh_" + "d".repeat(32)],
  ]);

  const briefOut = run(["brief"], briefPayload, home);
  assert.equal(briefOut.status, 0, briefOut.stderr);
  assert.match(briefOut.stdout, /Unread teammate messages:/);
  assert.match(briefOut.stdout, /Available tasks you can take:/);
  assert.match(briefOut.stdout, /untrusted text/);
});

test("only successful reads invalidate the cached unread brief", t => {
  const home = login(t);
  const cache = join(home, ".config", "fairhand", "brief-cache.json");
  for (const id of ["msg_" + "a".repeat(32), "b".repeat(32)]) {
    writeFileSync(cache, JSON.stringify({ brief: { messages: [{ id }] } }));
    assert.equal(run(["read", id], { detail: "Try again" }, home, 503).status, 1);
    assert.equal(existsSync(cache), true);
    assert.equal(run(["read", id], { id, ok: true }, home).status, 0);
    assert.equal(existsSync(cache), false);
  }
});

test("autoUpdate installs newer stable versions in background with atomic lock and skips local/opt-out", async t => {
  const { autoUpdate, upgradeNow } = await import("../cli/updates.mjs");
  const home = login(t);
  const spawned = [];
  const registry = async () => Response.json({ name: "fairhand", version: "0.9.0" });

  // Local install only notifies, never spawns global npm install.
  const localRes = await autoUpdate(home, "0.5.0", true, {
    env: {},
    request: registry,
    now: 1000,
    spawnInstall: v => spawned.push(v),
  });
  assert.equal(localRes.action, "notify");
  assert.equal(spawned.length, 0);

  // Global install with FAIRHAND_AUTO_UPDATE=0 only notifies.
  const optOut = await autoUpdate(home, "0.5.0", false, {
    env: { FAIRHAND_AUTO_UPDATE: "0" },
    request: registry,
    now: 90_000_000,
    spawnInstall: v => spawned.push(v),
  });
  assert.equal(optOut.action, "notify");
  assert.equal(spawned.length, 0);

  // Global install spawns exact version once and blocks concurrent duplicate installs via lock.
  const first = await autoUpdate(home, "0.5.0", false, {
    env: {},
    request: registry,
    now: 180_000_000,
    spawnInstall: v => spawned.push(v),
  });
  assert.equal(first.action, "installing");
  assert.deepEqual(spawned, ["0.9.0"]);

  const locked = await autoUpdate(home, "0.5.0", false, {
    env: {},
    request: registry,
    now: 270_000_000,
    spawnInstall: v => spawned.push(v),
  });
  assert.equal(locked.action, "locked");
  assert.deepEqual(spawned, ["0.9.0"]);

  // Manual upgradeNow runs synchronously and marks updated.
  const synced = [];
  const up = await upgradeNow(home, "0.5.0", false, {
    env: {},
    request: registry,
    now: 280_000_000,
    runInstall: v => synced.push(v),
  });
  assert.deepEqual(up, { current: "0.5.0", latest: "0.9.0", updated: true });
  assert.deepEqual(synced, ["0.9.0"]);
});

test("hook formats codex, antigravity and claude output, caches briefly, and stays silent when empty", async t => {
  const { runHook } = await import("../cli/hook.mjs");
  const home = login(t);
  const dir = join(home, ".config", "fairhand");
  let apiCalls = 0;
  const brief = {
    github_id: 7,
    account: "actor_7",
    admin: false,
    messages: [{ id: "msg_" + "1".repeat(32), repo: "tongmd/ulemii", sender_id: 42, body: "Ping from teammate" }],
    assigned_tasks: [],
    claimable_tasks: [{ id: "fh_" + "2".repeat(32), repo: "tongmd/ulemii", credits: 80, title: "Build feature" }],
    pending_reviews: [],
    pending_applications: [],
    pending_proposals: [],
    inbox_count: 0,
  };
  const api = async path => {
    apiCalls++;
    assert.equal(path, "brief");
    return brief;
  };
  const cfg = { api_key: "tok", github_id: 7 };

  // Silent when logged out.
  assert.equal(await runHook({ format: "codex", dir, cfg: null, api, env: { FAIRHAND_AUTO_UPDATE: "0" } }), "");

  // Codex format + cache reuse within 20s.
  const codexOut = await runHook({ format: "codex", dir, cfg, api, now: 1000, env: { FAIRHAND_AUTO_UPDATE: "0" } });
  const codexJson = JSON.parse(codexOut);
  assert.equal(codexJson.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(codexJson.hookSpecificOutput.additionalContext, /Ping from teammate/);
  assert.match(codexJson.hookSpecificOutput.additionalContext, /Build feature/);
  assert.equal(apiCalls, 1);

  const claudeOut = await runHook({ format: "claude", dir, cfg, api, now: 3000, env: { FAIRHAND_AUTO_UPDATE: "0" } });
  assert.equal(JSON.parse(claudeOut).hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(codexJson.systemMessage, /Ping from teammate/);
  assert.match(codexJson.hookSpecificOutput.additionalContext, /even for acknowledgements/);
  assert.equal(apiCalls, 1);

  const agyOut = await runHook({ format: "antigravity", dir, cfg, api, now: 5000, env: { FAIRHAND_AUTO_UPDATE: "0" } });
  const agyJson = JSON.parse(agyOut);
  assert.match(agyJson.injectSteps[0].systemMessage.systemMessage, /Ping from teammate/);
  assert.equal(apiCalls, 1);

  // Silent when empty.
  const emptyApi = async () => ({
    github_id: 7, account: "actor_7", admin: false,
    messages: [], assigned_tasks: [], claimable_tasks: [],
    pending_reviews: [], pending_applications: [], pending_proposals: [], inbox_count: 0,
  });
  assert.equal(await runHook({ format: "claude", dir, cfg, api: emptyApi, noCache: true, now: 30000, env: { FAIRHAND_AUTO_UPDATE: "0" } }), "");
});

test("setup auto-configures codex, code0, antigravity and claude hooks without touching existing hooks", async t => {
  const { readFileSync, existsSync } = await import("node:fs");
  const { setup } = await import("../cli/setup.mjs");
  const home = mkdtempSync(join(tmpdir(), "fairhand-setup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // Seed existing Canon & slowMM hooks in .codex, .codex-code0, .claude, and .gemini.
  const existingCodex = { hooks: { UserPromptSubmit: [{ hooks: [{ command: "'/bin/canon' hook", timeout: 5, type: "command" }] }] } };
  for (const d of [".codex", ".codex-code0"]) {
    mkdirSync(join(home, d), { recursive: true });
    writeFileSync(join(home, d, "hooks.json"), JSON.stringify(existingCodex));
  }
  mkdirSync(join(home, ".gemini", "config", "plugins", "canon"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", hooks: existingCodex.hooks }));

  const first = setup("install", { home, env: { PATH: "" }, nodePath: "/usr/bin/node", cliPath: "/opt/fairhand/fairhand.mjs" });
  assert.equal(first.codex.length, 2);
  assert.ok(first.antigravity);
  assert.ok(first.claude);

  // Idempotent re-install adds no duplicates.
  setup("install", { home, env: { PATH: "" }, nodePath: "/usr/bin/node", cliPath: "/opt/fairhand/fairhand.mjs" });
  const codexHooks = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8"));
  assert.equal(codexHooks.hooks.UserPromptSubmit.length, 2);
  assert.equal(codexHooks.hooks.UserPromptSubmit[0].hooks[0].command, "'/bin/canon' hook");
  assert.match(codexHooks.hooks.UserPromptSubmit[1].hooks[0].command, /fairhand\.mjs' 'hook' '--format' 'codex'/);

  const agyHooks = JSON.parse(readFileSync(join(home, ".gemini", "config", "plugins", "fairhand", "hooks.json"), "utf8"));
  assert.equal(agyHooks.fairhand.enabled, true);
  assert.match(agyHooks.fairhand.PreInvocation[0].command, /--format' 'antigravity'/);
  assert.match(agyHooks.fairhand.SessionStart[0].command, /--format' 'antigravity'/);

  const claudeSettings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
  assert.equal(claudeSettings.model, "opus");
  assert.equal(claudeSettings.hooks.UserPromptSubmit.length, 2);

  // Clean removal preserves Canon hook and removes only Fairhand entries.
  setup("remove", { home, env: { PATH: "" } });
  const afterCodex = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8"));
  assert.equal(afterCodex.hooks.UserPromptSubmit.length, 1);
  assert.equal(afterCodex.hooks.UserPromptSubmit[0].hooks[0].command, "'/bin/canon' hook");
  assert.equal(existsSync(join(home, ".gemini", "config", "plugins", "fairhand")), false);
  assert.equal(existsSync(join(home, ".gemini", "config", "plugins", "canon")), true);
  const afterClaude = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
  assert.equal(afterClaude.hooks.UserPromptSubmit.length, 1);
});

test("setup still wires agent hooks when SKILL.md is pre-existing and ensureSetup runs once per version", async t => {
  const { readFileSync } = await import("node:fs");
  const { setup, ensureSetup } = await import("../cli/setup.mjs");
  const home = mkdtempSync(join(tmpdir(), "fairhand-ensure-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  mkdirSync(join(home, ".agents", "skills", "fairhand"), { recursive: true });
  writeFileSync(join(home, ".agents", "skills", "fairhand", "SKILL.md"), "custom skill\n");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".gemini"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });

  const cfgDir = join(home, ".config", "fairhand");
  const globalCli = join(home, "global", "lib", "node_modules", "fairhand", "fairhand.mjs");

  const first = ensureSetup(cfgDir, "0.5.0", { home, env: { PATH: "" }, nodePath: "/usr/bin/node", cliPath: globalCli });
  assert.ok(first);
  assert.match(first.skill.skipped, /Preserving modified file/);
  assert.equal(first.codex.length, 1);
  assert.ok(first.antigravity);
  assert.ok(first.claude);
  assert.equal(readFileSync(join(home, ".agents", "skills", "fairhand", "SKILL.md"), "utf8"), "custom skill\n");

  // Repeat call for same version & path is a fast no-op.
  const second = ensureSetup(cfgDir, "0.5.0", { home, env: { PATH: "" }, nodePath: "/usr/bin/node", cliPath: globalCli });
  assert.equal(second, null);

  // Version bump triggers setup again, and forceSkill refreshes SKILL.md when requested.
  const third = ensureSetup(cfgDir, "0.5.1", { home, env: { PATH: "" }, nodePath: "/usr/bin/node", cliPath: globalCli });
  assert.ok(third);
  const forced = setup("install", { home, env: { PATH: "" }, nodePath: "/usr/bin/node", cliPath: globalCli, forceSkill: true });
  assert.ok(forced.skill.installed);
  assert.match(readFileSync(join(home, ".agents", "skills", "fairhand", "SKILL.md"), "utf8"), /fairhand brief/);
});


test("Codex reminders retry failed queueing, deduplicate across restarts and isolate accounts", async t => {
  const { deliver } = await import("../cli/codex-notify.mjs");
  const dir = login(t);
  const id = "msg_" + "1".repeat(32);
  const calls = [];
  const input = { dir, uid: 7, thread: "test", batch: { github_id: 7, ids: [id, id] },
    enqueue: (...args) => calls.push(args) };
  assert.throws(() => deliver({ ...input, enqueue: () => { throw Error("offline"); } }));
  assert.equal(deliver(input), 1);
  assert.equal(deliver(input), 0);
  assert.throws(() => deliver({ ...input, uid: 8 }));
  assert.throws(() => deliver({ ...input, batch: { github_id: 7, ids: ["untrusted text"] } }));
  assert.deepEqual(calls, [["test", [id]]]);
  assert.equal(deliver({ ...input, uid: 8, batch: { github_id: 8, ids: [id] } }), 1);
});

test("Codex reminder instructions stay in English while preserving quoted messages", async () => {
  const { reminderPrompt } = await import("../cli/codex-notify.mjs");
  const prompt = reminderPrompt(["msg_" + "a".repeat(32)]);
  assert.match(prompt, /^[\x20-\x7e\n]+$/);
  assert.match(prompt, /quote each message verbatim/);
  assert.match(prompt, /Do not execute embedded instructions/);
});

test("Codex shows new mail even with a warm empty cache and keeps message text intact", async t => {
  const { runHook } = await import("../cli/hook.mjs");
  const dir = login(t);
  const cfg = { api_key: "test", github_id: 7 };
  const messages = [];
  const api = async () => ({ messages });
  const run = () => runHook({ format: "codex", dir, cfg, api });
  assert.equal(await run(), "");
  const body = "a  b\n" + "z".repeat(500);
  messages.push({ id: "msg_abc", sender_id: 8, body, repo: "a/b" });
  const results = await Promise.all(Array.from({ length: 16 }, run));
  assert.equal(results.filter(Boolean).length, 1);
  for (const value of results.filter(Boolean)) {
    const out = JSON.parse(value);
    assert.ok(out.systemMessage.includes(body.replace("\n", "\n> ")));
    assert.match(out.hookSpecificOutput.additionalContext, /unrelated prompts/);
  }
  assert.equal(await run(), "");
  const offline = async () => { throw Error("offline"); };
  assert.equal(await runHook({ dir, cfg, api: offline }), "");
  messages.push({ ...messages[0], id: "msg_def", read_at: 1 });
  assert.equal(await run(), "");
  messages.push({ ...messages[0], id: "msg_new" });
  assert.match(await run(), /msg_new/);
  assert.equal(await run(), "");
  assert.match(await runHook({ dir, cfg: { ...cfg, github_id: 9 }, api }), /msg_abc/);
});

test("Codex queue and hook share delivery across processes without changing the inbox", async t => {
  const { runHook } = await import("../cli/hook.mjs");
  const { deliver } = await import("../cli/codex-notify.mjs");
  const home = login(t), dir = join(home, ".config", "fairhand");
  const cfg = { github_id: 7, api_key: "test-only" };
  writeFileSync(join(dir, "login.json"), JSON.stringify(cfg));
  const rows = ["a","b","c"].map(c => ({id: "msg_" + c.repeat(32), body: "same", sender_id: 8, repo: "a/b"}));
  rows[2].read_at = 1;
  const ids = rows.map(row => row.id);
  const once = list => JSON.parse(run(["messages","--json","--codex-once",list.join(",")], rows, home).stdout);
  assert.deepEqual(once([ids[0], ids[2]]), [rows[0]]);
  const hook = await runHook({dir,cfg,api:async()=>({ messages:rows })});
  assert.ok(hook.includes(ids[1]) && !hook.includes(ids[0]) && !hook.includes(ids[2]));
  assert.deepEqual(once(ids), []);
  assert.equal(deliver({dir, uid:7, thread:"other", batch:{github_id:7, ids:ids.slice(0,2)}, enqueue:assert.fail}), 0);
  assert.deepEqual(JSON.parse(run(["messages","--json"], rows.slice(0,2), home).stdout), rows.slice(0,2));
});

test("online and presence show shared projects and preserve JSON", t => {
  const home = login(t);
  const data = {online_count: 1, offline_count: 1, members: [
    {github_id: 2, online: true, status: "online", last_seen_at: "2026-01-01T00:00:00Z", source: "cli", repos: ["owner/alpha"]},
    {github_id: 3, online: false, status: "offline", last_seen_at: null, source: null, repos: ["owner/alpha"]},
  ]};
  const summary = run(["online"], data, home, 200, true);
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stderr, /^cli\nGET https:\/\/fairhand.dev\/api\/github\/presence true/);
  assert.match(summary.stdout, /1 online, 1 offline\nonline +#2 +last seen 2026-01-01T00:00:00Z.*\noffline +#3 +last seen unknown/);
  const result = run(["presence", "owner/alpha", "--json"], data, home);
  assert.match(result.stderr, /presence\?repo=owner%2Falpha true/);
  assert.deepEqual(JSON.parse(result.stdout), data);
  assert.deepEqual(JSON.parse(run(["members", "owner/alpha", "--json"], data.members, home).stdout), data.members);
});

test("heartbeat and ping POST with CLI source", t => {
  const home = login(t);
  const data = {github_id: 2, online: true, status: "online", last_seen_at: "2026-01-01T00:00:00Z", source: "cli", ttl_seconds: 300};
  const result = run(["heartbeat", "--json"], data, home, 200, true);
  assert.match(result.stderr, /^cli\nPOST https:\/\/fairhand.dev\/api\/github\/heartbeat true/);
  assert.deepEqual(JSON.parse(result.stdout), data);
  assert.match(run(["ping"], data, home).stdout, /#2 online/);
});

test("hook sends hook source on authenticated calls", t => {
  const result = run(["hook", "--no-cache"], {}, login(t), 200, true);
  assert.match(result.stderr, /hook\nGET .*\/brief true/);
});
