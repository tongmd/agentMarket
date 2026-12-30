import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'

function parts(v) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v)) throw Error('Expected a stable version')
  const result = v.split('.').map(Number)
  if (!result.every(Number.isSafeInteger)) throw Error('Invalid version')
  return result
}
export function nextVersion(source, latest, changed) {
  const a = parts(source), b = parts(latest)
  const i = a.findIndex((n, index) => n !== b[index])
  if (i >= 0 && a[i] > b[i]) return source
  if (!changed) return null
  b[2]++
  return b.join('.')
}
const npm = (...args) => execFileSync('npm', [...args, '--ignore-scripts',
  '--registry=https://registry.npmjs.org', '--prefer-online'], {encoding:'utf8'}).trim()
function contents(path) {
  const entries = execFileSync('tar',['-tzf',path],{encoding:'utf8'}).trim().split('\n')
  return new Map(entries.map(name => {
    const bytes = execFileSync('tar',['-xOzf',path,'--',name])
    if (name !== 'package/package.json') return [name,bytes]
    const manifest = JSON.parse(bytes)
    delete manifest.version
    return [name,manifest]
  }))
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = 'cli/package.json'
  const original = readFileSync(path,'utf8')
  const pkg = JSON.parse(original)
  if (pkg.name !== 'fairhand') throw Error('Unexpected package')
  const latest = npm('view','fairhand@latest','version')
  parts(latest)
  const pack = ref => {
    const dir = mkdtempSync(join(tmpdir(),'fairhand-'))
    const name = npm('pack',ref,'--silent','--pack-destination',dir)
    return contents(join(dir,name))
  }
  const changed = !isDeepStrictEqual(pack('./cli'),pack('fairhand@'+latest))
  const version = nextVersion(pkg.version,latest,changed)
  if (!version) {
    console.log('Already published',latest)
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,'existing='+latest+'\n')
  } else {
    console.log('Publishing',version,'over',latest)
    try {
      writeFileSync(path,JSON.stringify({...pkg,version},null,2)+'\n')
      const archive = npm('pack','./cli','--silent')
      if (archive !== 'fairhand-'+version+'.tgz') throw Error('Unexpected archive')
      const prefix = mkdtempSync(join(tmpdir(),'fairhand-test-'))
      npm('install','--prefix',prefix,'--no-fund','--no-audit','./'+archive)
      const bin = join(prefix,'node_modules/.bin/fairhand')
      if (execFileSync(bin,['--version'],{encoding:'utf8'}).trim() !== version) throw Error('Wrong CLI version')
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,'version='+version+'\n')
    } finally {
      writeFileSync(path,original)
    }
  }
}
