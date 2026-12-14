// First-time phone player (390x844 portrait, touch only). Real UI: role buttons + road taps.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
const dir = resolve('.');
const out = process.env.PLAYTEST_OUT || 'out/playtest/phone';
mkdirSync(out, { recursive: true });
let pw;
for (const r of [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))]) {
  const p = join(r, 'node_modules', 'playwright-core');
  if (existsSync(p)) { pw = createRequire(join(r, 'package.json'))('playwright-core'); break; }
}
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  const file = join(dir, path);
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0]) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const extra = process.env.CHROME_EXTRA_ARGS ? JSON.parse(process.env.CHROME_EXTRA_ARGS) : [];
const browser = await pw.chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required', ...extra] });
const close = () => browser.close();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
const page = await ctx.newPage();
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) console.log('console', m.type(), m.text().slice(0, 200)); });
page.on('pageerror', (e) => console.log('pageerror', e.message));
const cdp = await ctx.newCDPSession(page);
let n = 0;
const shot = async (label) => {
  const f = String(++n).padStart(2, '0');
  try { await page.screenshot({ path: join(out, `${f}.png`), timeout: 120000 }); } catch (e) { console.log('shot failed', f); }
  console.log(f, label);
};
const tapXY = async (x, y) => {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
  await page.waitForTimeout(350);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};
const buttons = async () => page.evaluate(() => [...document.querySelectorAll('button,[role=button]')].map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim()).filter(Boolean));
const tapBtn = async (re) => {
  const b = page.getByRole('button', { name: re }).first();
  if (await b.count()) { const bb = await b.boundingBox(); if (bb) { await tapXY(bb.x + bb.width / 2, bb.y + bb.height / 2); return true; } }
  return false;
};
await page.goto(`http://127.0.0.1:${server.address().port}/?webgl2=1`, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 });
await page.waitForTimeout(4000);
await shot('title');
console.log('buttons:', await buttons());
await tapBtn(/how to play/i); await page.waitForTimeout(800); await shot('how to play');
console.log('buttons:', await buttons());
for (let k = 0; k < 4 && !(await buttons()).some((x) => /play stage/i.test(x)); k++) { const bb = await page.getByRole('button', { name: /back/i }).first().boundingBox(); console.log('back bbox', JSON.stringify(bb)); if (k % 2 === 0) await tapBtn(/back/i); else await tapXY(73, 596); await page.waitForTimeout(2000); }
await shot('after back');
await tapBtn(/play stage/i); await page.waitForTimeout(2500); await shot('run1 start (idle: expect lose)');
for (let i = 0; i < 5; i++) { await page.waitForTimeout(2000); await shot('run1 idle ' + i); const b = await buttons(); if (b.some((x) => /retry|next|again/i.test(x))) break; }
console.log('buttons:', await buttons());
for (let attempt = 0; attempt < 1; attempt++) {
  if (!(await tapBtn(/retry|play again|next stage/i))) await tapBtn(/play stage/i);
  await page.waitForTimeout(1200);
  await shot(`attempt ${attempt} start`);
  for (let t = 0; t < 20; t++) {
    await tapXY(Math.random() < 0.5 ? 100 : 290, 450);
    if (t === 3) await tapXY(195, 810);
    await page.waitForTimeout(500 + Math.random() * 500);
    if (t % 4 === 0) await shot(`attempt ${attempt} t${t}`);
    const bs = await buttons();
    if (bs.some((x) => /retry|next stage/i.test(x))) { await shot(`attempt ${attempt} results`); console.log('results buttons', bs); break; }
  }
  await page.waitForTimeout(500);
}
// Bot attempt: read the lane mirror (accessible text) and dodge to a lane without a hazard.
if (!(await buttons()).some((x) => /pause/i.test(x))) { await tapBtn(/retry|play again|next stage/i); await page.waitForTimeout(2500); }
let cur = 1;
for (let t = 0; t < 120; t++) {
  const txt = await page.evaluate(() => document.body.innerText);
  const cells = [...txt.matchAll(/^\s*([123])( ▲)?( ✕)?\s*$/gm)].map((m) => ({ lane: +m[1] - 1, me: !!m[2], bad: !!m[3] }));
  if (t === 0) console.log('mirror text', JSON.stringify(txt.slice(0, 200)), JSON.stringify(cells));
  const me = cells.find((c) => c.me); if (me) cur = me.lane;
  if (cells.length === 3 && cells[cur].bad) {
    const free = cells.filter((c) => !c.bad).sort((a, b) => Math.abs(a.lane - cur) - Math.abs(b.lane - cur))[0];
    if (free) await tapXY(free.lane < cur ? 100 : 290, 450);
  }
  if (t === 10) await tapXY(195, 810);
  if (t % 10 === 0) await shot('bot t' + t);
  await page.waitForTimeout(150);
  const bs = await buttons();
  if (bs.some((x) => /retry|next stage/i.test(x))) { await shot('bot results'); console.log('bot results buttons', bs); break; }
}
await shot('final');
await close(); server.close();
