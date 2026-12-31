/** Optional visual review using a freshly fetched public catalog (no private sessions).
 * Usage: COMMUNITY_BEFORE_REF=<base> AGENT_MARKET_PUPPETEER=<module> node tests/community_screenshots.mjs
 * Writes before/after desktop/mobile screenshots, Chinese variants and capture metadata under artifacts/homepage.
 */
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import {readFile, mkdir, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const require = createRequire(import.meta.url);
const puppeteer = require(process.env.AGENT_MARKET_PUPPETEER || 'puppeteer');
const root = fileURLToPath(new URL('..', import.meta.url));
const output = path.resolve(root, process.env.BROWSER_ARTIFACT_DIR || 'artifacts/homepage');
const baseline = process.env.COMMUNITY_BEFORE_REF;
if (!baseline) throw Error('Set COMMUNITY_BEFORE_REF to the original Git revision.');
const response = await fetch('https://agents.stonezhang.com/api/github/repos');
if (!response.ok) throw Error('Live public project catalog unavailable; do not substitute fixtures.');
const catalog = await response.json();
const capturedAt = new Date().toISOString();
await mkdir(output, {recursive: true});
const files = ['community.html', 'community.css', 'community.js', 'market-logo.svg'];
const before = Object.fromEntries(files.map(name => [name, execFileSync('git', ['show', `${baseline}:src/agent_market/static/${name}`], {cwd: root})]));
// The original revision has no localization script; only the updated page loads it.
const afterFiles = [...files, 'community-i18n.js'];
const after = Object.fromEntries(await Promise.all(afterFiles.map(async name => [name, await readFile(path.join(root, 'src/agent_market/static', name))])));
let phase = 'before';
const server = createServer((request, result) => {
  if (request.url === '/api/github/repos') {
    result.writeHead(200, {'Content-Type': 'application/json'});
    result.end(JSON.stringify(catalog));
    return;
  }
  const name = request.url === '/community' ? 'community.html' : request.url.replace('/static/', '');
  const body = (phase === 'before' ? before : after)[name];
  if (!body) {result.writeHead(404); result.end(); return;}
  result.writeHead(200, {'Content-Type': {'html': 'text/html', 'css': 'text/css', 'js': 'text/javascript', 'svg': 'image/svg+xml'}[name.split('.').pop()]});
  result.end(body);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await puppeteer.launch({headless: true, ...(process.env.BROWSER_EXECUTABLE ? {executablePath: process.env.BROWSER_EXECUTABLE} : {})});
try {
  const page = await browser.newPage();
  // Every navigation starts anonymous with the default language, regardless of prior captures.
  await page.evaluateOnNewDocument(() => sessionStorage.clear());
  for (phase of ['before', 'after']) {
    for (const [device, width, height] of [['desktop', 1440, 1000], ['mobile', 375, 812]]) {
      await page.setViewport({width, height, deviceScaleFactor: 1});
      await page.goto(`http://127.0.0.1:${server.address().port}/community`, {waitUntil: 'networkidle0'});
      if (phase === 'after') await page.waitForFunction(() => document.documentElement.lang === 'en');
      await page.screenshot({path: path.join(output, `${phase}-${device}.png`), fullPage: true});
      await page.screenshot({path: path.join(output, `${phase}-${device}-fold.png`)});
      if (phase === 'after') {
        await page.select('#language', 'zh-CN');
        await page.waitForFunction(() => document.documentElement.lang === 'zh-CN');
        await page.screenshot({path: path.join(output, `after-zh-${device}.png`), fullPage: true});
        await page.screenshot({path: path.join(output, `after-zh-${device}-fold.png`)});
      }
    }
  }
  await writeFile(path.join(output, 'capture.json'), JSON.stringify({baseline, capturedAt, catalogSource: response.url, catalog, languages: {default: 'en', optional: ['zh-CN'], prompt: 'en'}, note: 'Both revisions rendered locally using the same freshly fetched public catalog. Anonymous state; task privacy is preserved. Before captures retain the original page. After captures default to English, with optional Chinese variants; the copied prompt remains English in both languages.'}, null, 2));
  console.log(`Saved before/after desktop/mobile captures and Chinese variants in ${output}`);
} finally {
  await browser.close();
  server.close();
}
