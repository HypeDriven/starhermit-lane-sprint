// Casual 2-minute playtest through the real UI only.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
const dir = resolve(new URL('../..', import.meta.url).pathname);
const require = createRequire(join(dir, 'package.json'));
const { chromium } = require('playwright-core');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.ttf': 'font/ttf' };
const remoteIndex = join(dir, 'starhermit-remote.json');
const remote = existsSync(remoteIndex) ? Object.fromEntries(Object.entries(JSON.parse(readFileSync(remoteIndex, 'utf8')).files).map(([n, m]) => [m.sha256, n])) : {};
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  let file = join(dir, path);
  if (path.startsWith('_remote/')) { const n = remote[path.split('/').at(-1)]; file = n && join(dir, n); }
  else if (path.split('/').some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(path.split('/')[0])) file = null;
  if (!file || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, channel: process.env.CHROME_PATH ? undefined : 'chrome', headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] });
const close = () => browser.close();
const out = 'out/playtest/casual'; mkdirSync(out, { recursive: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const log = []; page.on('console', (m) => ['error', 'warning'].includes(m.type()) && log.push(m.text()));
page.on('pageerror', (e) => log.push('pageerror ' + e.message));
let n = 0; const shot = async (t = '') => { await page.screenshot({ path: `${out}/${String(n++).padStart(2, '0')}.png`, timeout: 120000 }).catch((e) => console.log('shot failed')); console.log('shot', n - 1, t); };
const text = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 400));
const t0 = Date.now(); const left = () => 120000 - (Date.now() - t0);
await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 180000 }).catch(() => {});
await page.waitForFunction(() => /Switch lanes/.test(document.body.innerText), null, { timeout: 120000 }).catch(() => {});
await page.waitForTimeout(6000);
console.log('DIAG', JSON.stringify(await page.evaluate(() => ({ st: document.documentElement.dataset.starhermit, cv: [...document.querySelectorAll('canvas')].map((c) => [c.width, c.height, c.getBoundingClientRect().width, getComputedStyle(c).visibility, getComputedStyle(c).opacity]), vis: document.visibilityState, bg: getComputedStyle(document.body).backgroundColor, kids: [...document.body.children].map((e) => e.tagName + '#' + e.id + '.' + e.className).slice(0, 15), gl: !!document.createElement('canvas').getContext('webgl2') }))));
await shot('title'); console.log('TEXT', await text());
console.log('BUTTONS', JSON.stringify(await page.getByRole('button').allInnerTexts()));
const clickAt = async (x, y) => { await page.mouse.move(x, y); await page.mouse.click(x, y); };
const click = async (re) => { const b = page.getByRole('button', { name: re }).first(); if (await b.count()) { await b.click({ timeout: 3000 }).catch(() => {}); return true; } return false; };
await clickAt(780, 632); await page.waitForTimeout(800); await shot('howto'); console.log('TEXT', await text());
await page.keyboard.press('Escape'); await page.waitForTimeout(500);
await clickAt(530, 578); await page.waitForTimeout(1500); await shot('play start'); console.log('TEXT', await text());
let runs = 0;
while (left() > 5000 && runs < 8) {
  runs++;
  const rs = Date.now();
  while (Date.now() - rs < 40000 && left() > 3000) {
    const k = ['ArrowLeft', 'ArrowRight'][Math.random() * 2 | 0];
    await page.keyboard.press(k);
    if (Math.random() < 0.15) await page.keyboard.press('Space');
    await page.waitForTimeout(250 + Math.random() * 400);
    if (Math.random() < 0.3) await shot('run' + runs);
    const t = await text();
    if (!/Speed \d/.test(t) && n > 4) { console.log('END', Date.now()-t0, t); await page.waitForTimeout(800); await shot('end'); break; }
  }
  console.log('BUTTONS', JSON.stringify(await page.getByRole('button').allInnerTexts()));
  await page.keyboard.press('Enter'); await page.keyboard.press('KeyR');
  await page.waitForTimeout(1500);
}
await shot('final'); console.log('LOG', JSON.stringify(log.slice(0, 10)));
await close(); server.close();
