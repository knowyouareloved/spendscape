// Optional cross-browser test: `npm run test:xbrowser` (Firefox and WebKit, through Playwright).
//
// tests/browser.mjs stays the install-free test (Chrome over the DevTools protocol) and is the
// one CI runs. This one needs Playwright, which the project does not depend on, so it is not
// in package.json and not in CI. To run it:
//
//   npm install --no-save playwright        # leaves package.json alone
//   npx playwright install firefox webkit
//   npm run test:xbrowser
//
//   XBROWSER_ENGINES=firefox,webkit,chromium   which engines (default: firefox,webkit)
//   XBROWSER_PLAYWRIGHT=/path/to/node_modules/playwright   use a Playwright installed elsewhere
//   XBROWSER_OPTIONAL=1                        exit 0 with a message when Playwright is missing
//
// WebKit under Playwright on Linux is Safari's engine, not Safari: it does not have macOS
// Safari's focus behaviour, form controls or download UI.

import http from 'node:http';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PREFIX = '/spendscape/';
const TIMEOUT = 20_000;
const ENGINES = (process.env.XBROWSER_ENGINES || 'firefox,webkit').split(',').map(s => s.trim()).filter(Boolean);

// ---------- Playwright, if it is there ----------

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const id of [process.env.XBROWSER_PLAYWRIGHT, 'playwright'].filter(Boolean)) {
    try { return { pw: require(id), version: require(`${id}/package.json`).version }; } catch { /* try the next one */ }
  }
  return null;
}

const loaded = loadPlaywright();
if (!loaded) {
  const msg = [
    'cross-browser test: Playwright is not installed, so nothing was tested.',
    '  It is optional and not a dependency of this project. To run it:',
    '    npm install --no-save playwright && npx playwright install firefox webkit',
    '  or point XBROWSER_PLAYWRIGHT at an existing node_modules/playwright.',
    '  The install-free Chrome test is `npm run test:browser`.',
  ].join('\n');
  if (process.env.XBROWSER_OPTIONAL === '1') { console.log(`${msg}\n  skipped because XBROWSER_OPTIONAL=1`); process.exit(0); }
  console.error(msg);
  process.exit(1);
}
const { pw, version: pwVersion } = loaded;

// ---------- static server (repo root under /spendscape/, like GitHub Pages) ----------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.csv': 'text/csv; charset=utf-8',
};

function startServer() {
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (pathname === '/favicon.ico') return send(204, '');
    if (!pathname.startsWith(PREFIX)) return send(404, 'not found');
    let rel = decodeURIComponent(pathname.slice(PREFIX.length));
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) || rel.split('/').some(part => part.startsWith('.'))) return send(404, 'not found');
    try { send(200, await readFile(file), MIME[path.extname(file)] ?? 'application/octet-stream'); } catch { send(404, 'not found'); }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---------- checks ----------

const results = [];
let engineName = '';
function check(name, cond, detail = '') {
  results.push({ engine: engineName, name, ok: !!cond });
  console.log(`${cond ? '✓' : '✗'} ${engineName} · ${name}${!cond && detail ? `\n    ${String(detail).slice(0, 1200)}` : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const money = (n, code = 'EUR') => new Intl.NumberFormat('en-US', { style: 'currency', currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);

// What the engine says in Node about the demo files: every browser must show the same.
async function nodeTruth() {
  const { createEngine } = await import('../src/engine/engine.js');
  const { generateDemoFiles, DEMO_EXPECTED } = await import('../src/demo.js');
  const { run, results: r } = createEngine().ingest(generateDemoFiles());
  return { expected: DEMO_EXPECTED, totals: run.totals, expenses: r.summary.expenses, footers: r.footers.length };
}

async function openPage(browser, origin, url, { route404 } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const rec = { errors: [], requests: [], offOrigin: [], workers: [] };
  page.on('console', m => { if (m.type() === 'error') rec.errors.push(`console.error: ${m.text()}`); });
  page.on('pageerror', e => rec.errors.push(`pageerror: ${e.message}`));
  page.on('worker', w => rec.workers.push(w.url()));
  context.on('request', r => {
    const u = r.url();
    rec.requests.push(u);
    if (!u.startsWith(origin + '/') && !/^(data|blob|about):/.test(u)) rec.offOrigin.push(u);
  });
  if (route404) await context.route(route404, r => r.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }));
  await page.goto(url);
  return { page, rec, close: () => context.close() };
}

function checkClean(label, rec, allow = []) {
  const errors = rec.errors.filter(e => !allow.some(re => re.test(e)));
  check(`${label}: no console errors or page errors`, errors.length === 0, errors.join('\n    '));
  check(`${label}: no requests leave the local server (${rec.requests.length} requests)`, rec.offOrigin.length === 0, rec.offOrigin.join('\n    '));
}

const dashboardReady = page => page.waitForFunction(() => !document.querySelector('#dashboard').hidden
  && document.querySelectorAll('#kpis .kpi-value').length >= 4 && document.querySelectorAll('#txTable tr').length > 1, null, { timeout: TIMEOUT });
const receipt = page => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#period .run-identity [data-k]')]
  .map(b => [b.dataset.k, Number(b.textContent.replace(/[^\d-]/g, ''))])));
const kpis = page => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#kpis .kpi')]
  .map(k => [k.querySelector('.kpi-label').textContent, k.querySelector('.kpi-value').textContent.trim()])));
const engineShown = page => page.evaluate(() => ({ mode: document.documentElement.dataset.engine, strip: document.querySelector('#period .run-where')?.textContent ?? '' }));
const traceOpen = page => page.waitForFunction(() => {
  const d = document.querySelector('dialog.trace-sheet');
  return !!d && d.open && d.querySelectorAll('.trace-rows li').length > 0 && d.querySelector('.trace-check').textContent.length > 0;
}, null, { timeout: TIMEOUT });
const traceRead = page => page.evaluate(() => {
  const d = document.querySelector('dialog.trace-sheet');
  return { title: d.querySelector('.trace-title').textContent, value: d.querySelector('.trace-value').textContent,
    code: d.querySelector('.trace-code').textContent, check: d.querySelector('.trace-check').textContent, modal: d.matches(':modal') };
});
const traceClosed = async page => {
  await page.waitForFunction(() => !document.querySelector('dialog.trace-sheet')?.open, null, { timeout: 5000 });
  await sleep(120);   // the dialog's close event, which hands the focus back, arrives a task later
};
async function download(page, action) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10_000 }), action()]);
  return { name: dl.suggestedFilename(), text: await readFile(await dl.path(), 'utf8') };
}

/** ?demo in a worker: receipt, traces by mouse and keyboard, persistence, downloads, storage. */
async function checkDemo(browser, origin, truth) {
  const label = '?demo';
  const s = await openPage(browser, origin, `${origin}${PREFIX}?demo`);
  const { page, rec } = s;
  try {
    await dashboardReady(page);
    const counts = await receipt(page);
    const want = truth.expected;
    check(`${label}: the receipt balances (${counts.rowsRead} = ${counts.loaded} + ${counts.duplicates} + ${counts.quarantined})`,
      ['rowsRead', 'loaded', 'duplicates', 'quarantined'].every(k => counts[k] === want[k]) && counts.rowsRead === counts.loaded + counts.duplicates + counts.quarantined, JSON.stringify(counts));
    const shown = await engineShown(page);
    check(`${label}: the engine ran in a module worker (page "${shown.mode}", strip "${shown.strip}")`,
      shown.mode === 'worker' && shown.strip.includes('in a worker') && rec.workers.some(u => u.endsWith('/src/worker.js')), JSON.stringify({ shown, workers: rec.workers }));
    const k = await kpis(page);
    check(`${label}: Spending ${k.Spending} equals the engine's value in Node`, k.Spending === money(truth.expenses), `expected ${money(truth.expenses)}`);
    const filled = await page.evaluate(() => ({
      ridges: document.querySelectorAll('#range .range-ridge').length, bars: document.querySelectorAll('#monthlyChart rect[data-cat]').length,
      slices: document.querySelectorAll('#donutChart path[data-cat]').length, merchants: document.querySelectorAll('#merchants li').length,
      insights: document.querySelectorAll('#insights li').length, recurring: document.querySelectorAll('#recurring tr').length,
      heat: document.querySelectorAll('#heatmap rect.heat').length, anomalies: document.querySelectorAll('#anomalies tr').length,
      overflow: document.documentElement.scrollWidth - innerWidth,
    }));
    check(`${label}: every card has content and the page does not scroll sideways`,
      Object.entries(filled).every(([key, v]) => (key === 'overflow' ? v <= 0 : v > 1)) && filled.ridges === truth.footers, JSON.stringify(filled));

    // A trace by a real click; Esc closes it and the focus goes back to the figure.
    await page.locator('#kpis .kpi', { hasText: 'Spending' }).locator('button').click();
    await traceOpen(page);
    const trace = await traceRead(page);
    check(`${label}: the Spending trace is a modal sheet whose rows reproduce ${money(truth.expenses)} to the cent`,
      trace.modal && trace.check.startsWith('✓') && trace.check.includes(money(-truth.expenses)) && trace.value === money(truth.expenses), JSON.stringify(trace));
    await page.keyboard.press('Escape');
    await traceClosed(page);
    check(`${label}: Esc closes the sheet and the focus returns to the Spending figure`,
      await page.evaluate(() => document.activeElement?.closest('.kpi')?.querySelector('.kpi-label').textContent === 'Spending'));

    // Keyboard: Tab into the chart, an arrow moves, the tooltip stays, Enter opens the trace.
    await page.locator('#legend button').last().focus();
    await page.keyboard.press('Tab');
    const first = await page.evaluate(() => ({ inChart: !!document.activeElement?.closest('#monthlyChart'), tip: document.activeElement?.dataset?.tip ?? '' }));
    await page.keyboard.press('ArrowRight');
    await sleep(250);   // a scroll caused by the focus may fire pointer events under a resting mouse
    const moved = await page.evaluate(() => ({ tip: document.activeElement?.dataset?.tip ?? '', hidden: document.querySelector('#tooltip').hidden, text: document.querySelector('#tooltip').textContent }));
    await page.keyboard.press('Enter');
    await traceOpen(page);
    const keyTrace = await traceRead(page);
    check(`${label}: a chart mark is reachable by keyboard and keeps its tooltip ("${moved.tip}"), Enter opens "${keyTrace.title}"`,
      first.inChart && moved.tip && moved.tip !== first.tip && !moved.hidden && moved.text === moved.tip && keyTrace.check.startsWith('✓'), JSON.stringify({ first, moved, keyTrace }));
    await page.keyboard.press('Escape');
    await traceClosed(page);
    check(`${label}: after Esc the focus is back on the chart mark`, await page.evaluate(() => !!document.activeElement?.closest('#monthlyChart')));

    // A printed month label of the Range opens that month, not the hidden label beside it.
    const monthLabel = page.locator('#range .range-month.is-printed button.range-label').first();
    const month = await monthLabel.getAttribute('data-month');
    await monthLabel.click();
    await traceOpen(page);
    const monthTrace = await traceRead(page);
    check(`${label}: clicking the Range label of ${month} opens that month, and its footer equals its rows`,
      monthTrace.check.startsWith('✓') && monthTrace.code.includes(month), JSON.stringify(monthTrace));
    await page.locator('.trace-close').click();
    await traceClosed(page);
    check(`${label}: closing with ✕ returns the focus to the month's label`, await page.evaluate(m => document.activeElement?.dataset?.month === m, month));

    // A category correction and the currency survive a reload.
    const from = await page.locator('#txTable select').first().inputValue();
    const to = from === 'Travel' ? 'Education' : 'Travel';
    await page.locator('#txTable select').first().selectOption(to);
    await page.waitForFunction(v => { const sel = document.querySelector('#txTable select'); return sel.value === v && [...sel.options].some(o => o.value === ''); }, to);
    await page.locator('#currency').selectOption('USD');
    await page.waitForFunction(() => /\$/.test(document.querySelector('#kpis .kpi-value').textContent));
    await page.reload();
    await dashboardReady(page);
    const after = await page.evaluate(() => ({ category: document.querySelector('#txTable select').value, currency: document.querySelector('#currency').value, spending: document.querySelector('#kpis .kpi:nth-child(2) .kpi-value').textContent.trim() }));
    check(`${label}: a category correction (${from} → ${to}) and the currency survive a reload (Spending ${after.spending})`,
      after.category === to && after.currency === 'USD' && after.spending === money(truth.expenses, 'USD'), JSON.stringify(after));
    await page.locator('#txTable select').first().selectOption('');
    await page.waitForFunction(v => document.querySelector('#txTable select').value === v, from);

    // Both downloads are real files in this engine.
    await page.locator('#period summary').click();
    const rejected = await download(page, () => page.getByRole('button', { name: /Download rejected rows/ }).click()).catch(e => ({ error: e.message }));
    check(`${label}: "Download rejected rows" saves ${want.quarantined} rows (${rejected.name ?? rejected.error})`,
      rejected.name === 'spendscape-quarantined-rows.csv' && rejected.text.trim().split('\n').length === want.quarantined + 1, JSON.stringify(rejected).slice(0, 300));
    const exported = await download(page, () => page.locator('#exportBtn').click()).catch(e => ({ error: e.message }));
    const lines = exported.text?.trim().split('\n') ?? [];
    check(`${label}: "Export all" saves ${want.loaded} rows with two decimals (${exported.name ?? exported.error})`,
      exported.name === 'spendscape-categorised.csv' && lines.length === want.loaded + 1 && lines.slice(1).every(l => /,-?\d+\.\d\d$/.test(l)), JSON.stringify(exported).slice(0, 300));

    const stored = await page.evaluate(async () => ({ local: Object.keys(localStorage).sort(), session: Object.keys(sessionStorage),
      idb: indexedDB.databases ? (await indexedDB.databases()).length : 0, cookie: document.cookie }));
    check(`${label}: nothing is stored but category corrections and currency (${stored.local.join(', ')})`,
      stored.local.every(key => ['spendscape.overrides', 'spendscape.currency'].includes(key)) && stored.session.length === 0 && stored.idb === 0 && stored.cookie === '', JSON.stringify(stored));
    checkClean(label, rec);
  } catch (err) {
    check(`${label}: ${err.message.split('\n')[0]}`, false, err.stack);
  } finally {
    await s.close();
  }
}

/** ?demo&engine=sync, and ?demo with src/worker.js answering 404: the same engine in-process. */
async function checkInProcess(browser, origin, truth, { label, query, route404, allow = [] }) {
  const s = await openPage(browser, origin, `${origin}${PREFIX}?${query}`, { route404 });
  const { page, rec } = s;
  try {
    const started = Date.now();
    await dashboardReady(page);
    const ms = Date.now() - started;
    const [counts, shown, k] = [await receipt(page), await engineShown(page), await kpis(page)];
    check(`${label}: the dashboard opens in-process with the same receipt and Spending ${k.Spending} (${ms} ms)`,
      shown.mode === 'in-process' && shown.strip.includes('in-process') && counts.rowsRead === truth.expected.rowsRead && counts.loaded === truth.expected.loaded
        && k.Spending === money(truth.expenses) && ms < 6000, JSON.stringify({ shown, counts, k, ms }));
    checkClean(label, rec, allow);
  } catch (err) {
    check(`${label}: ${err.message.split('\n')[0]}`, false, `${err.stack}\n    ${rec.errors.join('\n    ')}`);
  } finally {
    await s.close();
  }
}

/** Synthetic files through the real file input: several at once, then one that cannot be read. */
async function checkUpload(browser, origin, dir) {
  const label = 'upload';
  const s = await openPage(browser, origin, `${origin}${PREFIX}`);
  const { page, rec } = s;
  const HEADER = 'Date,Description,Amount';
  const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `2026-03-${String(from + i).padStart(2, '0')},SHOP ${(from + i) % 4},-${from + i}.25`);
  const files = {
    'first.csv': [HEADER, ...rows(1, 20), '2026-02-31,IMPOSSIBLE,-5'].join('\n'),
    'second.csv': [HEADER, ...rows(11, 28)].join('\n'),
    'not-a-statement.csv': 'foo,bar,baz\n1,2,3\n',
  };
  const paths = {};
  for (const [name, text] of Object.entries(files)) { paths[name] = path.join(dir, name); await writeFile(paths[name], text); }
  try {
    await page.waitForFunction(() => !document.querySelector('#landing').hidden);
    await sleep(200);   // the module script wires the file input after the first paint
    await page.locator('#fileInput').setInputFiles([paths['first.csv'], paths['second.csv']]);
    await dashboardReady(page);
    const counts = await receipt(page);
    check(`${label}: two overlapping files become one ledger (${counts.rowsRead} = ${counts.loaded} + ${counts.duplicates} + ${counts.quarantined})`,
      counts.rowsRead === 39 && counts.loaded === 28 && counts.duplicates === 10 && counts.quarantined === 1, JSON.stringify(counts));
    await page.locator('#fileInput').setInputFiles(paths['not-a-statement.csv']);
    await page.waitForFunction(() => !document.querySelector('#notice').hidden, null, { timeout: TIMEOUT });
    const notice = await page.evaluate(() => document.querySelector('#notice .msg-text').textContent);
    check(`${label}: a file that is not a statement is named in a notice and the ledger is kept`, /not-a-statement\.csv/.test(notice) && /date column/.test(notice) && (await receipt(page)).loaded === 28, notice);
    // "New file" and an import with no frame between them: the monthly chart is drawn hidden and
    // again when it gets its width, and WebKit reported that redraw as a ResizeObserver page error.
    for (let i = 0; i < 3; i++) {
      await page.locator('#resetBtn').click();
      await page.locator('#fileInput').setInputFiles(paths['first.csv']);
    }
    await dashboardReady(page);
    await sleep(400);
    const again = await receipt(page);
    const bars = await page.evaluate(() => {
      const box = document.querySelector('#monthlyChart');
      return Math.abs(box.querySelector('svg').viewBox.baseVal.width - Math.min(760, box.clientWidth)) <= 1;
    });
    check(`${label}: "New file" then an import at once gives one ledger, bars as wide as their card and no page error`,
      again.rowsRead === 21 && again.loaded === 20 && bars && !rec.errors.some(e => /ResizeObserver/.test(e)),
      JSON.stringify({ again, bars, errors: rec.errors }));
    await page.locator('#resetBtn').click();
    await page.waitForFunction(() => !document.querySelector('#landing').hidden && document.querySelector('#dashboard').hidden);
    check(`${label}: "New file" goes back to the landing page with the focus on the dropzone`, await page.evaluate(() => document.activeElement?.id === 'dropzone'));
    checkClean(label, rec);
  } catch (err) {
    check(`${label}: ${err.message.split('\n')[0]}`, false, err.stack);
  } finally {
    await s.close();
  }
}

async function checkUnitTests(browser, origin) {
  const label = 'tests/index.html';
  const s = await openPage(browser, origin, `${origin}${PREFIX}tests/index.html`);
  const { page, rec } = s;
  try {
    await page.waitForFunction(() => /^[✓✗]/.test(document.title), null, { timeout: 120_000 });
    const title = await page.title();
    const lines = (await page.evaluate(() => document.getElementById('out').textContent)).trim().split('\n');
    const failed = lines.flatMap((l, i) => (l.startsWith('✗') ? [`${l} ${(lines[i + 1] ?? '').trim()}`] : [])).join('\n    ');
    check(`${label}: all tests pass in this engine (${lines.at(-1)})`, title === '✓ all passed', failed || title);
    checkClean(label, rec);
  } catch (err) {
    check(`${label}: ${err.message.split('\n')[0]}`, false, err.stack);
  } finally {
    await s.close();
  }
}

// ---------- main ----------

const server = await startServer();
const origin = `http://127.0.0.1:${server.address().port}`;
const dir = await mkdtemp(path.join(tmpdir(), 'spendscape-xbrowser-'));
const versions = {};
let crashed = null;
try {
  const truth = await nodeTruth();
  console.log(`cross-browser test · Playwright ${pwVersion} · ${origin}${PREFIX}\n`);
  for (const name of ENGINES) {
    engineName = name;
    if (!pw[name]) { check(`"${name}" is not an engine Playwright knows (chromium, firefox, webkit)`, false); continue; }
    let browser;
    try {
      browser = await pw[name].launch();
    } catch (err) {
      check(`the browser starts (if it is not downloaded: npx playwright install ${name})`, false, err.message.split('\n')[0]);
      continue;
    }
    versions[name] = browser.version();
    console.log(`--- ${name} ${versions[name]} ---`);
    try {
      await checkDemo(browser, origin, truth);
      await checkInProcess(browser, origin, truth, { label: '?demo&engine=sync', query: 'demo&engine=sync' });
      // The 404 itself is the one error a browser may log here.
      await checkInProcess(browser, origin, truth, { label: 'worker 404', query: 'demo', route404: '**/src/worker.js', allow: [/worker\.js/i, /404/, /MIME type/i] });
      await checkUpload(browser, origin, dir);
      await checkUnitTests(browser, origin);
    } finally {
      await browser.close();
    }
  }
} catch (err) {
  crashed = err;
} finally {
  server.close();
  server.closeAllConnections?.();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

if (crashed) { console.error(`\ncross-browser test could not run: ${crashed.stack ?? crashed}`); process.exit(1); }
console.log('');
for (const name of ENGINES) {
  const mine = results.filter(r => r.engine === name);
  console.log(`${name}${versions[name] ? ` ${versions[name]}` : ''}: ${mine.filter(r => r.ok).length}/${mine.length} checks passed`);
}
process.exit(results.some(r => !r.ok) || !results.length ? 1 : 0);
