import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const args = process.argv.slice(2);
const dir = resolve('.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = 'out/playtest/desktop';

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  // The platform's clock (platform.serverTime / serverNow), as the game host answers it.
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const { launchChrome } = await import('/home/albert/games/tools/gpu-chrome.mjs');
const { browser, gpu, close } = await launchChrome(chromium);
console.log(`# chrome on ${gpu}`);
let failed = false;


mkdirSync(shots, { recursive: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const problems = [];
page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
page.on('pageerror', (e) => problems.push('pageerror ' + e.message));
await page.goto(url + '', { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 });
await page.waitForTimeout(15000);
let n = 0;
const shot = async (t) => { await page.waitForTimeout(400); try { console.log('UI', t, JSON.stringify((await page.locator('body').ariaSnapshot({ timeout: 3000 })).slice(0, 900))); } catch (e) { console.log('UI err', e.message.slice(0, 80)); } await page.screenshot({ path: join(shots, String(++n).padStart(2, '0') + '.png') }); console.log('shot', n, t); };
const key = async (k, hold = 90) => { await page.keyboard.down(k); await page.waitForTimeout(hold); await page.keyboard.up(k); };
console.log('state', await page.evaluate(() => document.documentElement.dataset.starhermit + ' ' + document.body.innerText.slice(0,200)));
await shot('title');
await key('Enter'); await page.waitForTimeout(1500);
await shot('start');
// Run 1: weave (lane changes every ~450ms, boost periodically)
const pats = [['ArrowLeft', 'ArrowRight'], ['ArrowRight', 'ArrowLeft', 'ArrowLeft', 'ArrowRight'], ['ArrowLeft', 'ArrowLeft', 'ArrowRight', 'ArrowRight']];
for (let run = 0; run < 3; run++) {
  const pat = pats[run];
  for (let i = 0; i < 70; i++) {
    await key(pat[i % pat.length]);
    if (i % 9 === 4) await key('Space');
    await page.waitForTimeout(250 + (i * 37) % 300);
    if (i % 5 === 0) await shot(`run${run} step${i}`);
    if (n > 60) break;
  }
  await shot(`run${run} end`);
  await page.waitForTimeout(3000); await shot('results?');
  if (run === 1) { await key('Escape'); await page.waitForTimeout(600); await shot('pause'); await key('Escape'); }
  await key('r'); await page.waitForTimeout(1200);
}
console.log('problems', JSON.stringify(problems));
await close(); server.close();
