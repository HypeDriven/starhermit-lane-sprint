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
const shot = async (t) => { try { await page.screenshot({ path: join(shots, String(++n).padStart(2, '0') + '.png') }); } catch {} console.log('shot', n, t); };
const key = async (k, hold = 70) => { await page.keyboard.down(k); await page.waitForTimeout(hold); await page.keyboard.up(k); };
const read = () => page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
await shot('title');
await key('Enter'); await page.waitForTimeout(1500);
const t0 = Date.now(); let lastSig = '', ticks = 0, phases = new Set();
while (Date.now() - t0 < 300000 && n < 80) {
  const t = await read();
  const m = t.match(/Score (\d+) Speed (\d+) km\/h ([A-Za-z ]+?) (?:Pause|\S+)/);
  const mir = t.match(/((?:[123✕▲]\S*\s*){3})\s*◀ Left/) || t.match(/Progress\s*((?:\S+\s+){2,6}?)◀/);
  if (/Score \d+ Speed \d+ km\/h/.test(t) && !/Crashed|Stage complete|Finish/i.test(t)) {
    // live run: parse the lane mirror, "1 ▲ 2 3" style: cells separated by spaces, ✕ marks hazards
    const seg = (t.match(/Boost.*?(?=Lane \d of 3|$)/) || [''])[0];
    const mm = t.match(/km\/h (?:Boost ready|Boosting|[A-Za-z ]*?) ?(1 .*?) Lane Sprint/) || t.match(/km\/h .*?(1 [^L]*)/);
    const cells = mm ? mm[1].split(' ') : [];
    // cells like "1","▲","2" ... find lane tokens
    let lane = -1; const haz = [false, false, false]; let cur = 0;
    for (const c of cells) { if (/^[123]$/.test(c)) cur = +c - 1; if (c === '▲') lane = cur; if (c === '✕') haz[cur] = true; }
    phases.add('run');
    if (lane >= 0 && haz[lane]) {
      const options = [lane - 1, lane + 1].filter((l) => l >= 0 && l < 3 && !haz[l]);
      if (options.length) await key(options[Math.floor(Math.random() * options.length)] < lane ? 'ArrowLeft' : 'ArrowRight');
    }
    if (/Boost ready/.test(t) && ticks % 6 === 0) await key('Space');
    if (ticks % 40 === 0) { await shot('run ' + (m ? m[0] : '') + ' ' + cells.join('')); }
    ticks++;
    await page.waitForTimeout(60);
    continue;
  }
  const sig = t.slice(0, 300);
  if (sig !== lastSig) { console.log('SCREEN', sig); lastSig = sig; await shot('screen'); }
  // menus / results: press Enter on focus (Next stage / Retry / Play)
  await page.waitForTimeout(1200);
  await key('Enter'); await page.waitForTimeout(1500);
}
await shot('final');
console.log('problems', JSON.stringify(problems));
await close(); server.close();
