/** Homepage flows use the smoke test's disposable API and synthetic identities only. */
import assert from 'node:assert/strict';

export async function testCommunityHomepage(page, base, credentials) {
  const setLanguage = async language => {
    await page.select('#language', language);
    await page.waitForFunction(language => document.documentElement.lang === language, {}, language);
    assert.equal(await page.evaluate(() => sessionStorage.fhLanguage), language);
  };
  const goto = async (key, language = 'zh-CN') => {
    await page.goto(base);
    await page.evaluate(value => {
      sessionStorage.clear();
      if (value) sessionStorage.fhKey = value;
      sessionStorage.fhRepo = 'tongmd/ulemii';
    }, key);
    await page.goto(base + '/community', {waitUntil: 'networkidle0'});
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en', 'A fresh session defaults to English');
    if (language !== 'en') await setLanguage(language);
  };
  const text = selector => page.$eval(selector, n => n.textContent);
  const click = async (selector, label) => page.$$eval(selector, (nodes, label) => {
    const button = nodes.find(n => n.textContent === label);
    if (!button) throw Error('Missing control: ' + label);
    button.click();
  }, label);
  let responseOverride;
  let loginURL;
  await page.setRequestInterception(true);
  const intercept = async request => {
    if (request.url().startsWith('https://app.ulemii.com/auth/github')) {
      loginURL = new URL(request.url());
      return request.respond({status: 200, contentType: 'text/html', body: '<p>Local OAuth navigation fixture</p>'});
    }
    const override = responseOverride?.(new URL(request.url()));
    if (override) {
      if (override.delay) await new Promise(r => setTimeout(r, override.delay));
      return request.respond({status: override.status || 200, contentType: 'application/json', body: JSON.stringify(override.body)});
    }
    return request.continue();
  };
  page.on('request', intercept);
  try {
    await goto(undefined, 'en');
    assert.equal(await page.$eval('#language', n => n.value), 'en');
    assert.deepEqual(await page.$$eval('#language option', nodes => nodes.map(n => n.value)), ['en', 'zh-CN']);
    const englishPrompt = await text('#prompt');
    assert.equal(await page.$eval('#prompt', n => n.lang), 'en');
    assert.doesNotMatch(englishPrompt, /\p{Script=Han}/u);
    for (const phrase of [
      'https://fairhand.ulemii.com/community', 'GitHub CLI', 'Codex CLI', 'Node.js 20+',
      'fairhand me', 'gh api user', 'fairhand list', 'fairhand applications', 'fairhand tasks',
      '24 hours', '20%', 'paid overage', 'fairhand submit TASK_ID PR_NUMBER',
    ]) assert(englishPrompt.includes(phrase), `Autopilot prompt is missing: ${phrase}`);
    for (const requirement of [
      /hourly/i, /weekly/i, /at most one task/i, /stop at reset/i,
      /lock/i, /saved reset timestamp/i, /isolated/i, /default branch/i,
      /read-only dry run/i, /without pushing code or submitting a PR/i,
      /pending approvals/i, /quota source/i, /next check/i, /scheduler location/i,
      /logs/i, /pause/i, /resume/i, /uninstall/i, /confirm/i,
      /Only start work in the final 24 hours before reset\./,
      /Keep at least 20% of the weekly allowance in reserve\./,
      /Never enable paid overage\./,
      /Pause if quota, timing or permissions cannot be verified\./,
      /execution environment I have already authorized/i,
      /only projects I have explicitly approved/i,
      /Wait for membership approval/i,
      /Do not request repository write access automatically/i,
      /Never ask me to paste credentials into chat/i,
      /respect assignments/i, /Never merge or verify your own submission/i,
      /confirmation before activating automation/i,
    ]) assert.match(englishPrompt, requirement, `Autopilot prompt must retain ${requirement}`);
    let reportedValidationLocale = false;
    const assertEnglishUI = async () => {
      const content = await page.evaluate(() => {
        const body = document.body.cloneNode(true);
        for (const option of body.querySelectorAll('#language option')) option.remove();
        for (const script of body.querySelectorAll('script')) script.remove();
        const attributes = ['aria-label', 'aria-description', 'placeholder', 'title', 'alt'];
        return {
          ui: body.textContent + [...body.querySelectorAll('*')]
            .map(n => attributes.map(name => n.getAttribute(name) || '').join('')).join(''),
          metadata: document.title + [...document.head.querySelectorAll('meta[content]')]
            .map(n => n.content).join(''),
          // Native form errors follow the browser locale, independently of the app language.
          browserLanguage: navigator.language,
          validation: [...document.querySelectorAll('input, select, textarea')]
            .map(n => n.validationMessage).join(''),
        };
      });
      for (const kind of ['ui', 'metadata']) {
        assert.doesNotMatch(content[kind], /\p{Script=Han}/u, `English ${kind} must contain zero Han characters`);
      }
      if (content.browserLanguage.toLowerCase().startsWith('en')) {
        assert.doesNotMatch(content.validation, /\p{Script=Han}/u, 'English validation must contain zero Han characters');
      } else if (!reportedValidationLocale) {
        console.log(`NOTE native validation Han check skipped for browser locale ${content.browserLanguage}; app UI, metadata and prompt checks remain strict.`);
        reportedValidationLocale = true;
      }
    };
    await assertEnglishUI();
    assert.equal(await page.$$eval('.hero-card .flow-step', nodes => nodes.length), 3);
    assert.equal(await page.$$eval('#safety article', nodes => nodes.length), 2);
    assert(await page.$('#quick-start .prompt-editor .prompt-chrome'), 'Prompt has editor chrome');
    assert(await page.$('#quick-start .guardrail-pills'), 'Prompt has visible quota guardrails');
    assert.equal(await page.$eval('#quick-start', n => n.nextElementSibling.id), 'safety');
    assert.match(await text('.rules'), /10\s*[×*]\s*(?:your|user)\s+points\s*>\s*3\s*[×*]\s*(?:all|total|project)\s+(?:project\s+)?points/i,
      'Publishing rule exposes its exact integer comparison');
    assert.equal(await page.$$eval('#live-tasks article', n => n.length), 0);
    assert((await page.$$eval('#project-list article', n => n.length)) > 0);
    assert.equal(await page.$('#publish-task'), null);
    assert.equal(await page.$eval('#proposal', n => n.hidden), true);

    // The manual language choice survives reloads; the agent prompt never changes language.
    await setLanguage('zh-CN');
    assert.match(await text('#live-task-status'), /登录并获批/);
    await page.reload({waitUntil: 'networkidle0'});
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh-CN');
    assert.equal(await page.$eval('#language', n => n.value), 'zh-CN');
    assert.equal(await text('#prompt'), englishPrompt);
    assert.equal(await page.$eval('#prompt', n => n.lang), 'en');

    // Measure every requested language/viewport pair before testing transient copied labels.
    for (const language of ['en', 'zh-CN']) {
      await setLanguage(language);
      for (const [width, height] of [[320, 640], [375, 667], [390, 844], [1440, 1000]]) {
        await page.setViewport({width, height});
        await page.evaluate(() => window.scrollTo(0, 0));
        const layout = await page.evaluate(() => {
          const rect = selector => {
            const {x, y, width, height, bottom, right} = document.querySelector(selector).getBoundingClientRect();
            return {x, y, width, height, bottom, right};
          };
          const targets = [...document.querySelectorAll('.hero button, .hero a, .site-header a, .site-header button, #language')]
            .filter(n => n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden')
            .map(n => ({selector: n.id || n.className || n.tagName, width: n.getBoundingClientRect().width, height: n.getBoundingClientRect().height}));
          return {
            scrollWidth: document.documentElement.scrollWidth,
            viewport: innerWidth,
            action: rect('.hero [data-copy-prompt]'),
            copy: rect('.hero-copy'), card: rect('.hero-card'),
            title: rect('h1').y,
            columns: getComputedStyle(document.querySelector('.hero-grid')).gridTemplateColumns,
            targets,
            actionBeforeCard: Boolean(document.querySelector('.hero [data-copy-prompt]')
              .compareDocumentPosition(document.querySelector('.hero-card')) & Node.DOCUMENT_POSITION_FOLLOWING),
          };
        });
        assert(layout.scrollWidth <= layout.viewport, `Horizontal overflow in ${language} at ${width}px`);
        assert(layout.action.y >= 0 && layout.action.bottom <= height,
          `Hero CTA below first fold in ${language} at ${width}×${height}: ${layout.action.bottom}`);
        assert(layout.title >= 0);
        assert(layout.targets.every(t => t.width >= 44 && t.height >= 44),
          `Touch target under 44×44px in ${language} at ${width}px: ${JSON.stringify(layout.targets)}`);
        assert(layout.actionBeforeCard, 'Hero visual must follow its primary action in the DOM');
        if (width >= 960) {
          assert(layout.card.x >= layout.copy.right, `Desktop hero must have two columns: ${language}`);
          assert(layout.card.y < layout.copy.bottom && layout.card.bottom > layout.copy.y,
            `Desktop hero columns occupy the same row: ${language}`);
        } else {
          assert(layout.card.y >= layout.copy.bottom, `Mobile hero must have a single column: ${language}`);
        }
        if (language === 'en') await assertEnglishUI();
        console.log('MEASURE homepage ' + JSON.stringify({
          language, viewport: `${width}×${height}`,
          scrollWidth: layout.scrollWidth,
          ctaTop: Number(layout.action.y.toFixed(2)),
          ctaBottom: Number(layout.action.bottom.toFixed(2)),
          foldSpace: Number((height - layout.action.bottom).toFixed(2)),
          minimumTargetWidth: Number(Math.min(...layout.targets.map(t => t.width)).toFixed(2)),
          minimumTargetHeight: Number(Math.min(...layout.targets.map(t => t.height)).toFixed(2)),
          heroColumns: width >= 960 ? 2 : 1,
        }));
      }
    }
    await page.browserContext().overridePermissions(base, ['clipboard-read', 'clipboard-sanitized-write']);
    await setLanguage('en');
    await page.click('.hero [data-copy-prompt]');
    await page.waitForFunction(() => /copied/i.test(document.querySelector('.hero [data-copy-prompt]').textContent));
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), englishPrompt);
    await setLanguage('zh-CN');
    assert.match(await text('#copy-status'), /已复制/);
    assert.match(await text('.hero [data-copy-prompt]'), /已复制/);
    await page.click('#quick-start [data-copy-prompt]');
    await page.waitForFunction(() => document.querySelector('#copy-status').textContent.includes('已复制'));
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), englishPrompt);
    assert.equal(await text('#prompt'), englishPrompt);
    await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', {configurable: true, value: async () => {throw Error('denied');}}));
    await page.click('#quick-start [data-copy-prompt]');
    await page.waitForFunction(() => document.querySelector('#copy-status').textContent.includes('未允许复制'));
    assert.equal(await page.evaluate(() => getSelection().toString()), englishPrompt);
    await setLanguage('en');
    assert.match(await text('#copy-status'), /copy|clipboard/i);
    assert.doesNotMatch(await text('#copy-status'), /\p{Script=Han}/u);
    await page.click('#quick-start [data-copy-prompt]');
    assert.equal(await page.evaluate(() => getSelection().toString()), englishPrompt);
    await setLanguage('zh-CN');
    await page.evaluate(() => document.querySelector('#login').click());
    await page.waitForFunction(() => location.hostname === 'app.ulemii.com');
    assert.equal(loginURL.searchParams.get('next'), '/fairhand-web');
    assert.match(loginURL.searchParams.get('challenge'), /^[a-f0-9]{64}$/);
    console.log('PASS English default, remembered bilingual UI, both-language first fold/touch targets, English-only clipboard success/fallback and GitHub login navigation');

    // Delayed/failed/empty public API responses must never become sample cards.
    responseOverride = url => url.pathname === '/api/github/repos' && {delay: 800, body: []};
    await page.goto(base + '/community', {waitUntil: 'domcontentloaded'});
    await page.waitForSelector('#project-list[aria-busy="true"] .skeleton');
    await page.waitForFunction(() => document.querySelector('#project-status').textContent.includes('暂无'));
    assert.equal(await page.$$eval('#project-list article', n => n.length), 0);
    assert.equal(await page.$eval('#repo', n => n.disabled), true);
    responseOverride = url => url.pathname === '/api/github/repos' && {status: 503, body: {detail: {kind: 'fixture-unavailable'}}};
    await page.click('#refresh-live');
    await page.waitForFunction(() => document.querySelector('#project-status').textContent.includes('加载失败'));
    assert.equal(await page.$$eval('#project-list article', n => n.length), 0);
    await page.waitForFunction(() => document.querySelector('#message').textContent.includes('请求失败'));
    await setLanguage('en');
    await assertEnglishUI();
    assert.match(await text('#message'), /Request failed/);
    await setLanguage('zh-CN');
    responseOverride = undefined;
    await page.click('#refresh-live');
    await page.waitForSelector('#project-list article');

    await goto(credentials.member);
    assert.match(await text('#live-task-status'), /暂无开放任务/);
    await page.select('#repo', 'tongmd/eidos');
    await page.waitForFunction(() => document.querySelector('#detail').textContent.includes('申请加入'));
    await click('#detail button', '申请加入');
    await page.waitForFunction(() => document.querySelector('#detail').textContent.includes('等待负责人审批'));
    const membership = await page.evaluate(async () => (await (await fetch('/api/github/applications', {headers: {Authorization: 'Bearer ' + sessionStorage.fhKey}})).json()));
    assert(membership.some(r => r.repo === 'tongmd/eidos' && r.status === 'pending'));
    assert.equal(await page.$eval('#tasks', n => n.hidden), true);
    console.log('PASS real API membership application, pending state, anonymous privacy, loading/empty/failure/retry');

    await goto(credentials.owner);
    assert(await page.$('#publish-task'), 'Zero-point project owner can publish');
    // UI boundary fixtures complement test_github.py's real API threshold tests.
    const ownerID = await page.evaluate(() => me.github_id);
    let points = '30';
    responseOverride = url => url.pathname === '/api/github/contributions' && {body: [{repo: 'tongmd/ulemii', github_id: ownerID, points, project_points: '100', prs: 0}]};
    await page.click('#refresh-live');
    await page.waitForFunction(() => document.querySelector('#tasks').textContent.includes('30.00%'));
    assert.equal(await page.$('#publish-task'), null, 'Exactly 30% cannot publish, including the owner');
    points = '31';
    await page.click('#refresh-live');
    await page.waitForSelector('#publish-task');
    responseOverride = undefined;
    await page.click('#refresh-live');
    await page.waitForFunction(() => document.querySelector('#tasks').textContent.includes('项目尚无积分'));
    await page.type('#publish-task input[aria-label="任务目标及验收条件"]', 'Homepage test <img src=x onerror=alert(1)>');
    await page.type('#publish-task input[aria-label="任务积分"]', '60');
    await page.select('#publish-task select', '333');
    await page.click('#tasks details > summary');
    await page.evaluate(() => {
      window.homepageDraftForm = document.querySelector('#publish-task');
      window.homepageMembersPanel = document.querySelector('#tasks details');
    });
    for (const language of ['en', 'zh-CN']) {
      await setLanguage(language);
      const draft = await page.evaluate(() => ({
        sameForm: window.homepageDraftForm === document.querySelector('#publish-task'),
        samePanel: window.homepageMembersPanel === document.querySelector('#tasks details'),
        title: document.querySelector('#publish-task input').value,
        score: document.querySelector('#publish-task input[type="number"]').value,
        assignee: document.querySelector('#publish-task select').value,
        repo: document.querySelector('#repo').value,
        membersOpen: document.querySelector('#tasks details').open,
      }));
      assert.deepEqual(draft, {
        sameForm: true, samePanel: true,
        title: 'Homepage test <img src=x onerror=alert(1)>', score: '60',
        assignee: '333', repo: 'tongmd/ulemii', membersOpen: true,
      }, `Language change must preserve the publication draft and selected project: ${language}`);
      if (language === 'en') await assertEnglishUI();
    }
    // Keep this fixture task unassigned so the existing inbox smoke test stays independent.
    await page.select('#publish-task select', '');
    await page.evaluate(() => updateLive());
    assert.match(await page.$eval('#publish-task input', n => n.value), /Homepage test/);
    await page.click('#publish-task button');
    await page.waitForSelector('#live-tasks article');
    assert.match(await text('#live-tasks'), /60 积分/);
    assert.match(await text('#live-tasks'), /<img src=x onerror=alert\(1\)>/);
    assert.equal(await page.$('#live-tasks img'), null);
    await setLanguage('en');
    assert.equal(await text('#live-tasks .points-pill'), '60 pts');
    await assertEnglishUI();
    await setLanguage('zh-CN');
    assert.equal(await text('#live-tasks .points-pill'), '60 积分');
    await click('#live-tasks button', '查看任务');
    await page.waitForSelector('#tasks article[id]');
    await goto(credentials.member);
    assert.match(await text('#live-tasks'), /Homepage test/);
    responseOverride = url => url.pathname === '/api/github/tasks' && {status: 503, body: {detail: 'Fixture offline'}};
    await page.evaluate(() => updateLive());
    assert.match(await text('#live-task-status'), /加载失败/);
    assert.equal(await page.$$eval('#live-tasks article', n => n.length), 0);
    await setLanguage('en');
    await assertEnglishUI();
    assert.match(await text('#live-task-status'), /could not load/i);
    await setLanguage('zh-CN');
    responseOverride = undefined;
    await page.evaluate(() => updateLive());
    assert.match(await text('#live-tasks'), /Homepage test/);
    responseOverride = url => url.pathname === '/api/github/tasks' && {status: 401, body: {detail: 'Expired fixture session'}};
    await page.evaluate(() => updateLive());
    assert.equal(await page.evaluate(() => sessionStorage.fhKey), undefined);
    assert.match(await text('#login'), /GitHub 登录/);
    assert.equal(await page.$eval('#tasks', n => n.hidden), true);
    assert.equal(await page.$$eval('#live-tasks article', n => n.length), 0);
    assert.equal(await page.$eval('#proposal', n => n.hidden), true);
    await setLanguage('en');
    await assertEnglishUI();
    assert.match(await text('#login'), /GitHub sign in/);
    await setLanguage('zh-CN');
    console.log('PASS real publication/live task, exact >30% UI threshold, safe text, language switching/polling preserve forms, failures and expired session');
  } finally {
    responseOverride = undefined;
    page.off('request', intercept);
    await page.setRequestInterception(false);
    await page.setViewport({width: 1440, height: 1000});
  }
}
