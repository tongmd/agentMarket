#!/usr/bin/env python3
"""Read-only README validation. Run from the repository root; outputs stay in artifacts/readme."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
import html
import os
import re
import subprocess
from urllib.parse import unquote, urlsplit

ROOT = Path.cwd()
FILES = [ROOT / p for p in ('README.md', 'docs/fairhand-cli.md', 'docs/agent-market-reference.md', 'CONTRIBUTING.md', 'docs/operations.md')]
OUT = ROOT / 'artifacts/readme'
OUT.mkdir(parents=True, exist_ok=True)
LINK = re.compile(r'\]\(([^\s)]+)\)')


def without_fences(text):
    return re.sub(r'^(`{3,}|~{3,})[^\n]*\n.*?^\1\s*$', '', text, flags=re.M | re.S)


def anchors(path):
    text = without_fences(path.read_text())
    counts = {}
    result = set()
    for heading in re.findall(r'^#{1,6}\s+(.+?)\s*#*$', text, flags=re.M):
        heading = html.unescape(re.sub(r'<[^>]+>', '', heading)).lower()
        slug = re.sub(r'[^\w\- ]', '', heading).replace(' ', '-')
        occurrence = counts.get(slug, 0)
        counts[slug] = occurrence + 1
        result.add(slug + (f'-{occurrence}' if occurrence else ''))
    result.update(re.findall(r'\bid=["\']([^"\']+)', text))
    return result

local = []
for file in FILES:
    for line_number, line in enumerate(file.read_text().splitlines(), 1):
        for href in LINK.findall(line):
            parsed = urlsplit(href)
            if parsed.scheme or parsed.netloc:
                continue
            target = (file.parent / unquote(parsed.path)).resolve() if parsed.path else file
            status = 'PASS'
            if not target.exists():
                status = 'FAIL: missing target'
            elif parsed.fragment and target.is_file():
                if unquote(parsed.fragment) not in anchors(target):
                    status = 'FAIL: missing heading anchor'
            local.append((f'{file.relative_to(ROOT)}:{line_number}', href, status))

# Include README Markdown links plus URLs shown in install/clone commands and the copyable prompt.
urls = sorted({url.rstrip('.,;') for url in re.findall(r'https?://[^\s<>`)]+', (ROOT / 'README.md').read_text())})
proxy_env = os.environ.copy()
# Respect the caller's proxy settings; never change global configuration.


def check_url(url):
    result = subprocess.run(['curl', '--silent', '--show-error', '--location', '--request', 'GET', '--output', '/dev/null', '--connect-timeout', '10', '--max-time', '45', '--retry', '2', '--retry-all-errors', '--retry-delay', '1', '--write-out', '%{http_code}\t%{url_effective}', url], capture_output=True, text=True, env=proxy_env)
    fields = result.stdout.strip().split('\t', 1)
    code = fields[0] if fields else '000'
    final = fields[1] if len(fields) > 1 else url
    if result.returncode:
        status = f'NETWORK ERROR (curl {result.returncode}); not evidence of a missing resource'
    elif code.startswith('2'):
        status = 'PASS'
    else:
        status = 'HTTP FAILURE'
    return (url, code, final, status, result.stderr.strip())

with ThreadPoolExecutor(max_workers=4) as executor:
    external = list(executor.map(check_url, urls))
local_fail = [item for item in local if item[2] != 'PASS']
external_fail = [item for item in external if item[3] != 'PASS']
report = [
    '# README link checks', '',
    f'Checked at {datetime.now(timezone.utc).isoformat(timespec="seconds")}.', '',
    'Scope: README.md, docs/fairhand-cli.md, docs/agent-market-reference.md, CONTRIBUTING.md and docs/operations.md. Relative Markdown links and heading fragments were resolved locally. README external links (including install/clone/prompt URLs) were checked with read-only GET requests, following redirects, using command-scoped HTTP(S) proxy settings. No credentials or global configuration were changed.', '',
    f'- Local link occurrences: {len(local)}; passed: {len(local)-len(local_fail)}; failed: {len(local_fail)}.',
    f'- Unique external README URLs: {len(external)}; passed: {len(external)-len(external_fail)}; failed or unavailable: {len(external_fail)}.', '',
    '## Local targets and fragments', '', '| Source | Target | Result |', '| --- | --- | --- |',
]
report += [f'| `{source}` | `{href}` | {status} |' for source, href, status in local]
report += ['', '## External GET results', '', '| URL | GET status | Final URL | Result |', '| --- | --- | --- | --- |']
report += [f'| {url} | {code} | {final} | {status} |' for url, code, final, status, _ in external]
report += ['', '## Failures / limitations', '']
if not local_fail and not external_fail:
    report.append('No missing targets, missing anchors, HTTP failures or network errors were observed.')
for source, href, status in local_fail:
    report.append(f'- {source}: {href}: {status}.')
for url, code, final, status, error in external_fail:
    report.append(f'- {url}: {status}; HTTP {code}; {error}.')
report += ['', 'These checks verify link availability and local anchor targets, not the content or permissions behind authenticated workflows. Network or rate-limit failures are reported separately from missing resources.', '', 'Re-run: `python3 docs/reviews/fairhand-readme/check_links.py`.', '']
(OUT / 'link-results.md').write_text('\n'.join(report))
print(f'Local: {len(local)-len(local_fail)}/{len(local)} passed; external: {len(external)-len(external_fail)}/{len(external)} passed.')
print('Report: artifacts/readme/link-results.md')
for item in external_fail:
    print(item[0], item[1], item[3])

raise SystemExit(1 if local_fail or external_fail else 0)
