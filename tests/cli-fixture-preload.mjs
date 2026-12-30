// Test-only isolation: real CLI, synthetic credentials, loopback API, no GitHub subprocesses.
import fs from 'node:fs';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const read = fs.readFileSync;
const configPath = value => String(value).replaceAll('\\', '/').includes('/.config/fairhand/');
fs.readFileSync = function(path, ...args) {
  if (configPath(path)) {
    if (String(path).endsWith('/login.json')) return process.env.FAIRHAND_FIXTURE_IDENTITY;
    const error = new Error('No fixture binding'); error.code = 'ENOENT'; throw error;
  }
  return read.call(this, path, ...args);
};
for (const action of ['writeFileSync', 'renameSync', 'unlinkSync', 'mkdirSync']) {
  const original = fs[action];
  fs[action] = function(path, ...args) {
    if (configPath(path)) throw Error('Fixture refuses writes to real Fairhand configuration');
    return original.call(this, path, ...args);
  };
}
for (const action of ['execFileSync', 'execSync', 'spawn', 'spawnSync']) {
  childProcess[action] = () => {throw Error('Fixture refuses child processes / credential lookup');};
}
syncBuiltinESMExports();
const fetch = globalThis.fetch;
const local = new URL(process.env.FAIRHAND_FIXTURE_ORIGIN);
if (local.hostname !== '127.0.0.1' || local.protocol !== 'http:') throw Error('Loopback fixture required');
globalThis.fetch = (input, options) => {
  const url = new URL(input);
  if (url.origin !== 'https://agents.stonezhang.com' || !url.pathname.startsWith('/api/github/')) {
    throw Error('Fixture refuses non-Fairhand network requests');
  }
  return fetch(new URL(url.pathname + url.search, local), {...options, redirect: 'error'});
};
