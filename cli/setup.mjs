import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { skill, globalInstall } from './skill.mjs'

const here = dirname(fileURLToPath(import.meta.url))

function quoteArg(value) {
  if (process.platform === 'win32') {
    return '"' + String(value).replace(/"/g, '\\"') + '"'
  }
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

export function buildHookCommand(nodePath, cliPath, format) {
  return [nodePath, cliPath, 'hook', '--format', format].map(quoteArg).join(' ')
}

function isFairhandHookCommand(cmd) {
  if (typeof cmd !== 'string') return false
  return /(?:^|[\s'"/\\])fairhand(?:\.mjs)?['"]?\s+['"]?hook['"]?\s+['"]?--format['"]?/.test(cmd)
}

function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
}

function readJsonOrEmpty(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw e
  }
}

function upsertUserPromptHook(file, command, action) {
  const data = readJsonOrEmpty(file)
  if (!data.hooks || typeof data.hooks !== 'object') data.hooks = {}
  const existing = Array.isArray(data.hooks.UserPromptSubmit) ? data.hooks.UserPromptSubmit : []
  const cleaned = []
  for (const entry of existing) {
    if (entry && Array.isArray(entry.hooks)) {
      const kept = entry.hooks.filter(h => !isFairhandHookCommand(h?.command))
      if (kept.length) cleaned.push({ ...entry, hooks: kept })
    } else if (entry && !isFairhandHookCommand(entry.command)) {
      cleaned.push(entry)
    }
  }
  if (action === 'install') {
    cleaned.push({
      hooks: [{ command, timeout: 5, type: 'command' }]
    })
  }
  if (cleaned.length) {
    data.hooks.UserPromptSubmit = cleaned
  } else {
    delete data.hooks.UserPromptSubmit
  }
  writeJsonAtomic(file, data)
  return file
}

function onPath(bin, env = process.env) {
  const pathVar = env.PATH || ''
  const sep = process.platform === 'win32' ? ';' : ':'
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue
    for (const ext of exts) {
      if (existsSync(join(dir, bin + ext))) return true
    }
  }
  return false
}

function installAntigravityPlugin(home, command, version) {
  const pluginDir = join(home, '.gemini', 'config', 'plugins', 'fairhand')
  const skillDir = join(pluginDir, 'skills', 'fairhand')
  mkdirSync(skillDir, { recursive: true })
  const pluginJson = {
    author: 'Fairhand',
    description: 'Receive Fairhand teammate messages and see open claimable tasks automatically in Antigravity.',
    displayName: 'Fairhand',
    homepage: 'https://fairhand.wyndlab.com/community',
    name: 'fairhand',
    repository: 'https://github.com/tongmd/agentMarket',
    version
  }
  const hooksJson = {
    fairhand: {
      PreInvocation: [{ command, timeout: 5, type: 'command' }],
      SessionStart: [{ command, timeout: 5, type: 'command' }],
      enabled: true
    }
  }
  writeJsonAtomic(join(pluginDir, 'plugin.json'), pluginJson)
  writeJsonAtomic(join(pluginDir, 'hooks.json'), hooksJson)
  const skillSource = readFileSync(join(here, 'fairhand', 'SKILL.md'))
  const skillTarget = join(skillDir, 'SKILL.md')
  const tmp = skillTarget + '.' + randomUUID()
  writeFileSync(tmp, skillSource, { flag: 'wx' })
  renameSync(tmp, skillTarget)
  return pluginDir
}

export function setup(action = 'install', {
  home = homedir(),
  env = process.env,
  nodePath = process.execPath,
  cliPath = join(here, 'fairhand.mjs'),
  forceSkill = false,
  forceCodex = false,
  forceAntigravity = false,
  forceClaude = false
} = {}) {
  if (!['install', 'remove'].includes(action)) {
    throw Error('Use fairhand setup or fairhand setup --remove')
  }
  const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
  const report = { action, skill: null, codex: [], antigravity: null, claude: null }

  // 1. Skill in ~/.agents/skills/fairhand (never block hook setup if user customized SKILL.md)
  try {
    report.skill = skill(action, home, { force: forceSkill })
  } catch (e) {
    report.skill = { skipped: e.message }
  }

  // 2. Codex / code0 / CODEX_HOME hooks
  const codexCmd = buildHookCommand(nodePath, cliPath, 'codex')
  const codexHomes = new Set()
  const defaultCodex = join(home, '.codex')
  const code0Home = join(home, '.codex-code0')
  if (existsSync(defaultCodex) || forceCodex || (action === 'install' && onPath('codex', env))) {
    codexHomes.add(resolve(defaultCodex))
  }
  if (existsSync(code0Home)) {
    codexHomes.add(resolve(code0Home))
  }
  if (env.CODEX_HOME) {
    const custom = resolve(env.CODEX_HOME)
    if (existsSync(custom) || action === 'install') codexHomes.add(custom)
  }
  for (const codexDir of codexHomes) {
    const hooksFile = join(codexDir, 'hooks.json')
    if (action === 'remove' && !existsSync(hooksFile)) continue
    report.codex.push(upsertUserPromptHook(hooksFile, codexCmd, action))
  }

  // 3. Antigravity (agy) plugin + hooks in ~/.gemini/config/plugins/fairhand
  const geminiRoot = join(home, '.gemini')
  const agyPluginDir = join(geminiRoot, 'config', 'plugins', 'fairhand')
  if (action === 'install') {
    if (existsSync(geminiRoot) || forceAntigravity || onPath('agy', env)) {
      const agyCmd = buildHookCommand(nodePath, cliPath, 'antigravity')
      report.antigravity = installAntigravityPlugin(home, agyCmd, pkg.version)
    }
  } else if (existsSync(agyPluginDir)) {
    rmSync(agyPluginDir, { recursive: true, force: true })
    report.antigravity = agyPluginDir
  }

  // 4. Claude Code hooks in ~/.claude/settings.json
  const claudeRoot = join(home, '.claude')
  const claudeSettings = join(claudeRoot, 'settings.json')
  if (action === 'install') {
    if (existsSync(claudeRoot) || forceClaude) {
      const claudeCmd = buildHookCommand(nodePath, cliPath, 'claude')
      report.claude = upsertUserPromptHook(claudeSettings, claudeCmd, 'install')
    }
  } else if (existsSync(claudeSettings)) {
    report.claude = upsertUserPromptHook(claudeSettings, '', 'remove')
  }

  return report
}

export function isGlobalPackage(root = here) {
  return globalInstall({ npm_config_global: 'true' }, root)
}

export function ensureSetup(dir, version, {
  home = homedir(),
  env = process.env,
  nodePath = process.execPath,
  cliPath = join(here, 'fairhand.mjs')
} = {}) {
  if (env.CI || env.FAIRHAND_AUTO_SETUP === '0' || env.FAIRHAND_AUTO_SKILL === '0') return null
  if (!isGlobalPackage(dirname(cliPath))) return null
  const marker = join(dir, 'setup-state.json')
  try {
    const saved = JSON.parse(readFileSync(marker, 'utf8'))
    if (saved && saved.version === version && saved.cliPath === cliPath) return null
  } catch { /* First run or upgraded version. */ }
  const report = setup('install', { home, env, nodePath, cliPath })
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeJsonAtomic(marker, { version, cliPath, time: Date.now() })
  } catch {}
  return report
}

if (
  process.env.npm_lifecycle_event === 'postinstall' &&
  process.argv[1] === fileURLToPath(import.meta.url) &&
  globalInstall(process.env, here) &&
  process.env.FAIRHAND_AUTO_SETUP !== '0'
) {
  try {
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    setup('install')
    try {
      const cfgDir = join(homedir(), '.config', 'fairhand')
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
      writeJsonAtomic(join(cfgDir, 'setup-state.json'), {
        version: pkg.version,
        cliPath: join(here, 'fairhand.mjs'),
        time: Date.now()
      })
    } catch {}
  } catch (e) {
    console.warn('Fairhand auto-setup skipped:', e.message)
  }
}
