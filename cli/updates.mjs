import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const stable = /^(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})$/
export function newer(current, latest) {
  if (typeof latest !== 'string' || !stable.test(latest) || !stable.test(current)) return false
  const a = current.split('.').map(Number), b = latest.split('.').map(Number)
  const i = a.findIndex((x, i) => x !== b[i])
  return i !== -1 && a[i] < b[i]
}

export function interactive(args, env, stdout, stderr) {
  return stdout.isTTY && stderr.isTTY && !args.includes('--json') &&
    !env.CI && !env.NO_UPDATE_NOTIFIER && env.FAIRHAND_UPDATE_CHECK !== '0'
}

export async function checkUpdate(dir, current, local, request = fetch, now = Date.now()) {
  const file = join(dir, 'update-check.json')
  const hour = 3600000
  try {
    const cached = JSON.parse(readFileSync(file, 'utf8'))
    const age = now - cached.time
    if (cached.current === current && age >= 0 && age < (cached.ok ? 24 : 1) * hour) return
  } catch { /* Fresh install or malformed cache. */ }
  let latest
  try {
    const response = await request('https://registry.npmjs.org/fairhand/latest', {
      redirect: 'error', signal: AbortSignal.timeout(1500)
    })
    if (response.ok) {
      const manifest = await response.json()
      if (manifest.name === 'fairhand' && typeof manifest.version === 'string' &&
          stable.test(manifest.version)) latest = manifest.version
    }
  } catch { /* Offline checks never affect the command. */ }
  try {
    mkdirSync(dir, {recursive:true, mode:0o700})
    const tmp = file + '.' + randomUUID()
    writeFileSync(tmp, JSON.stringify({time:now, current, ok:!!latest}), {flag:'wx', mode:0o600})
    renameSync(tmp, file)
  } catch { /* A read-only home directory still permits a notification. */ }
  if (newer(current, latest)) {
    const command = local ? 'npm install fairhand@latest' : 'npm install -g fairhand@latest'
    return `Fairhand update available (${current} → ${latest}). Run ${command}`
  }
}
