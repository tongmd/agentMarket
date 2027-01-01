import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'

const stable = /^(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})$/
const REGISTRY_URL = 'https://registry.npmjs.org/fairhand/latest'
const LOCK_TTL_MS = 15 * 60 * 1000

export function newer(current, latest) {
  if (typeof latest !== 'string' || !stable.test(latest) || !stable.test(current)) return false
  const a = current.split('.').map(Number), b = latest.split('.').map(Number)
  const i = a.findIndex((x, idx) => x !== b[idx])
  return i !== -1 && a[i] < b[i]
}

export function interactive(args, env, stdout, stderr) {
  return stdout.isTTY && stderr.isTTY && !args.includes('--json') &&
    !env.CI && !env.NO_UPDATE_NOTIFIER && env.FAIRHAND_UPDATE_CHECK !== '0'
}

export function isLocalInstall(metaUrl) {
  const s = String(metaUrl || '')
  return s.includes('/node_modules/') && !s.includes('/lib/node_modules/') &&
    !s.includes('/npm/node_modules/')
}

function writeAtomic(file, data) {
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
}

async function fetchLatest(request = fetch, timeout = 1500) {
  try {
    const response = await request(REGISTRY_URL, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeout)
    })
    if (response.ok) {
      const manifest = await response.json()
      if (manifest.name === 'fairhand' && typeof manifest.version === 'string' &&
          stable.test(manifest.version)) {
        return manifest.version
      }
    }
  } catch { /* Offline checks never affect the command. */ }
  return undefined
}

export async function lookupUpdate(dir, current, { request = fetch, now = Date.now(), force = false, timeout = 1500 } = {}) {
  const file = join(dir, 'update-check.json')
  const hour = 3600000
  if (!force) {
    try {
      const cached = JSON.parse(readFileSync(file, 'utf8'))
      const age = now - cached.time
      if (cached.current === current && age >= 0 && age < (cached.ok ? 24 : 1) * hour) {
        return { checked: false, latest: undefined }
      }
    } catch { /* Fresh install or malformed cache. */ }
  }
  const latest = await fetchLatest(request, timeout)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeAtomic(file, { time: now, current, ok: !!latest, latest: latest || null })
  } catch { /* A read-only home directory still permits a notification. */ }
  return { checked: true, latest }
}

export async function checkUpdate(dir, current, local, request = fetch, now = Date.now()) {
  const { latest } = await lookupUpdate(dir, current, { request, now })
  if (newer(current, latest)) {
    const command = local ? 'npm install fairhand@latest' : 'npm install -g fairhand@latest'
    return `Fairhand update available (${current} → ${latest}). Run ${command}`
  }
}

function acquireUpdateLock(dir, now = Date.now()) {
  const lock = join(dir, 'update.lock')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, time: now }), { flag: 'wx', mode: 0o600 })
      return lock
    } catch (e) {
      if (e.code !== 'EEXIST') return null
      try {
        const age = now - statSync(lock).mtimeMs
        if (age > LOCK_TTL_MS) {
          unlinkSync(lock)
          continue
        }
      } catch { /* Lock removed concurrently. */ }
      return null
    }
  }
  return null
}

function npmBin() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

export function defaultSpawnInstall(version, env = process.env, lockPath = null) {
  if (!stable.test(version)) throw Error('Invalid Fairhand version')
  const script = [
    'const {spawnSync}=require("node:child_process"),{unlinkSync}=require("node:fs");',
    'const npm=process.platform==="win32"?"npm.cmd":"npm";',
    'const fh=process.platform==="win32"?"fairhand.cmd":"fairhand";',
    'const env={...process.env,FAIRHAND_UPDATING:"1"};',
    'const r=spawnSync(npm,["install","-g","fairhand@"+process.argv[1],"--prefer-online","--no-audit","--no-fund"],{stdio:"ignore",env});',
    'if(r.status===0)spawnSync(fh,["setup"],{stdio:"ignore",env});',
    'if(process.argv[2])try{unlinkSync(process.argv[2])}catch{}'
  ].join('')
  const child = spawn(
    process.execPath,
    ['-e', script, version, lockPath || ''],
    {
      stdio: 'ignore',
      detached: true,
      env: { ...env, FAIRHAND_UPDATING: '1' }
    }
  )
  child.on('error', () => {
    if (lockPath) try { unlinkSync(lockPath) } catch {}
  })
  child.unref()
  return child
}

export async function autoUpdate(dir, current, local, {
  env = process.env,
  request = fetch,
  now = Date.now(),
  spawnInstall = defaultSpawnInstall
} = {}) {
  if (env.CI || env.FAIRHAND_UPDATE_CHECK === '0' || env.FAIRHAND_UPDATING === '1') return null
  const { latest } = await lookupUpdate(dir, current, { request, now })
  if (!newer(current, latest)) return null
  if (local || env.FAIRHAND_AUTO_UPDATE === '0') {
    const command = local ? 'npm install fairhand@latest' : 'npm install -g fairhand@latest'
    return {
      current,
      latest,
      action: 'notify',
      message: `Fairhand update available (${current} → ${latest}). Run ${command}`
    }
  }
  const lock = acquireUpdateLock(dir, now)
  if (!lock) return { current, latest, action: 'locked' }
  try {
    writeAtomic(join(dir, 'update-state.json'), { from: current, to: latest, started_at: now, status: 'installing' })
  } catch {}
  try {
    spawnInstall(latest, env, lock)
  } catch {
    try { unlinkSync(lock) } catch {}
    return {
      current,
      latest,
      action: 'notify',
      message: `Fairhand update available (${current} → ${latest}). Run npm install -g fairhand@latest`
    }
  }
  return {
    current,
    latest,
    action: 'installing',
    message: `Fairhand updating automatically in background (${current} → ${latest}).`
  }
}

export async function upgradeNow(dir, current, local, {
  env = process.env,
  request = fetch,
  now = Date.now(),
  force = false,
  runInstall = null
} = {}) {
  const { latest } = await lookupUpdate(dir, current, { request, now, force: true, timeout: 10000 })
  if (!latest) throw Error('Unable to reach npm registry to check for Fairhand updates.')
  if (!newer(current, latest)) {
    return { current, latest, updated: false }
  }
  if (local && !force) {
    throw Error(`Fairhand is installed locally (${current} → ${latest}). Run npm install fairhand@latest in this project.`)
  }
  if (runInstall) {
    runInstall(latest, env)
  } else {
    const result = spawnSync(
      npmBin(),
      ['install', '-g', 'fairhand@' + latest, '--prefer-online', '--no-audit', '--no-fund'],
      {
        stdio: 'inherit',
        env: { ...env, FAIRHAND_UPDATING: '1' }
      }
    )
    if (result.status !== 0) throw Error(`Failed to install fairhand@${latest}`)
    const fh = process.platform === 'win32' ? 'fairhand.cmd' : 'fairhand'
    spawnSync(fh, ['setup'], { stdio: 'ignore', env: { ...env, FAIRHAND_UPDATING: '1' } })
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeAtomic(join(dir, 'update-check.json'), { time: now, current: latest, ok: true, latest })
    writeAtomic(join(dir, 'update-state.json'), { from: current, to: latest, finished_at: now, status: 'updated' })
  } catch {}
  return { current, latest, updated: true }
}
