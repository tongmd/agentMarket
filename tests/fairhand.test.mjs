import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../cli/fairhand.mjs", import.meta.url));
const catalog = [
  { repo: "owner/zeta", id: 20, owner_id: 1 },
  { repo: "owner/alpha", id: 10, owner_id: 1 },
];

function run(args, data, home = "/nonexistent") {
  // Intercept fetch before CLI startup, even if a future CLI catches request errors.
  const preload = `
    globalThis.fetch = async (url, init) => {
      console.error(init.method, url, new Headers(init.headers).has("authorization"));
      return Response.json(${JSON.stringify(data)});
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
    assert.equal(result.stderr.trim(), "GET https://agents.stonezhang.com/api/github/repos false");
    if (flags.includes("--json")) {
      assert.deepEqual(JSON.parse(result.stdout), [catalog[1], catalog[0]].map(row => ({ ...row, fairhand: true })));
    } else {
      assert.equal(result.stdout, "owner/alpha\tFairhand\nowner/zeta\tFairhand\n");
    }
  });
}

test("contributions requires Fairhand login before fetching tasks", () => {
  const result = run(["contributions"], []);
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), "Run fairhand login first");
});

test("contributions counts each paid, merged PR once per repository with exact totals", t => {
  const home = mkdtempSync(join(tmpdir(), "fairhand-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".config", "fairhand");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "login.json"), JSON.stringify({ api_key: "test-only" }));
  const paid = { id: "a", repo_id: 20, author: 5, pr: 1, state: "paid", merge_sha: "a".repeat(40), credits: 2 };
  const tasks = [
    paid,
    { ...paid, id: "b" }, // Duplicate PR.
    { ...paid, pr: 2 }, // Duplicate task.
    { ...paid, id: "c", repo_id: 10, credits: Number.MAX_SAFE_INTEGER },
    { ...paid, id: "d", pr: 3, author: 7 },
    { ...paid, id: "e", pr: 4, state: "submitted" },
    { ...paid, id: "f", pr: 5, state: "cancelled" },
    { ...paid, id: "g", pr: 6, state: "open" },
    { ...paid, id: "h", pr: 7, merge_sha: null },
  ];
  function report(jobs, ...flags) {
    const result = run(["contributions", ...flags], jobs, home);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.trim(), "GET https://agents.stonezhang.com/api/github/tasks true");
    return result.stdout;
  }
  assert.deepEqual(JSON.parse(report(tasks, "--json")), [
    { github_id: 5, prs: 2, credits: "9007199254740993" },
    { github_id: 7, prs: 1, credits: "2" },
  ]);
  assert.match(report(tasks), /5\t2\t9007199254740993\n7\t1\t2\n/);
  assert.deepEqual(JSON.parse(report([], "--json")), []);
  assert.match(report([]), /No paid, merged PRs/);
});
