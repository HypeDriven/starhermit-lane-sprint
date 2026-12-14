/**
 * Lane Sprint — headless checks for rules, content, scoring, the session, i18n and the progress save.
 * Run: npm run test:unit
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as fsMod from 'node:fs';
import { runInNewContext } from 'node:vm';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const src = (f) => join(ROOT, 'src', f);

const rules = await import(src('rules.js'));
const content = await import(src('content.js'));
const session = await import(src('session.js'));
const TABLES = JSON.parse(fsMod.readFileSync(join(ROOT, 'assets/strings.json'), 'utf8'));

let passed = 0;
const failures = [];
async function test(name, fn) {
	try { await fn(); passed++; console.log(`ok - ${name}`); }
	catch (err) { failures.push(`${name}: ${err.message}`); console.log(`not ok - ${name}\n    ${err.message}`); }
}

await test('rng is deterministic for a seed', () => {
	const a = rules.createRng(1234), b = rules.createRng(1234);
	for (let i = 0; i < 50; i++) assert.equal(a(), b());
});

await test('every stage validates: rows never block all lanes', () => {
	const results = content.validateAllStages();
	assert.equal(results.length, content.getStageCount());
	const bad = results.filter(r => !r.ok);
	assert.deepEqual(bad, [], `invalid stages: ${JSON.stringify(bad)}`);
});

await test('daily stage is stable within a UTC day and differs across days', () => {
	const d1 = content.getDailyStage(Date.UTC(2026, 8, 7, 1));
	const d2 = content.getDailyStage(Date.UTC(2026, 8, 7, 23));
	const d3 = content.getDailyStage(Date.UTC(2026, 8, 8, 1));
	assert.equal(d1.seed, d2.seed);
	assert.notEqual(d1.seed, d3.seed);
});

await test('the next 40 daily stages are all completable', () => {
	const start = Date.UTC(2026, 0, 1);
	const failed = [];
	for (let d = 0; d < 40; d++) {
		const stage = content.getDailyStage(start + d * 86400000);
		const solution = content.solveStage(stage);
		if (!solution.finished) failed.push(`${stage.dayKey}: ${solution.reason} at ${solution.position}m`);
	}
	assert.deepEqual(failed, []);
});

await test('daily errands are stable and all three count distinct driving goals', () => {
	const day = content.getDailyStage(Date.UTC(2026, 11, 3));
	assert.deepEqual(day.goals, content.getDailyStage(Date.UTC(2026, 11, 3, 23)).goals);
	assert.deepEqual(day.goals.map(g => g.metric), ['finished', 'closePasses', 'boostCount']);
	assert.ok(day.goals.every(g => g.target >= 1));
});

await test('boost goals count manual activations and pads', async () => {
	const goal = content.GOALS.find(g => g.id === 'boost');
	const { plan } = await import(join(ROOT, 'tools', 'gen-plays.mjs'));
	const { state } = plan(content.getStage(goal.stage));
	assert.ok(state.finished);
	assert.equal(content.goalProgress(goal, state), goal.target);
});

await test('a boost close pass and an oncoming pass each add their own bonus', () => {
	const state = rules.createInitialState(content.getStage(1));
	state.traffic = [
		{ lane: 0, z: 4, speed: 0, kind: 'car', scale: 1, close: false, passed: false },
		{ lane: 2, z: 5, speed: -16, kind: 'oncoming', scale: 1, close: false, passed: false },
	];
	assert.equal(rules.applyAction(state, 'boost'), true);
	for (let i = 0; i < 25; i++) rules.step(state);
	assert.equal(state.cleanPasses, 2);
	assert.equal(state.closePasses, 2);
	assert.equal(state.oncomingPasses, 1);
	assert.equal(state.boostCount, 1);
	assert.equal(rules.scoreBreakdown(state).closePasses, 110);
	assert.equal(rules.scoreBreakdown(state).oncoming, 35);
});

await test('trucks fill consecutive rows and collide at the end of the trailer', () => {
	const stage = content.getStage(10), state = rules.createInitialState(stage);
	const truck = state.traffic.find(car => car.kind === 'truck');
	assert.equal(truck.scale * rules.CAR_LENGTH, stage.rowSpacing * 2);
	assert.equal(state.traffic.some(car => car.kind === 'car' && car.lane === truck.lane && Math.abs(car.row - truck.row) <= 1), false);
	state.position = truck.z - stage.rowSpacing;
	state.lane = truck.lane;
	rules.step(state);
	assert.equal(state.crashed, true);
});

await test('a pursuit car catches in the same lane and a boost opens the gap', () => {
	const stage = content.getStage(10), state = rules.createInitialState(stage);
	const pursuit = state.traffic.find(car => car.kind === 'pursuit');
	assert.ok(pursuit.z < state.position);
	state.position = pursuit.z + 3.7;
	rules.step(state);
	assert.equal(state.crashed, true);
	const escape = rules.createInitialState(stage);
	const chaser = escape.traffic.find(car => car.kind === 'pursuit');
	escape.position = 0;
	escape.speed = 34;
	chaser.z = -38;
	assert.equal(rules.applyAction(escape, 'lane_left'), true);
	assert.equal(rules.applyAction(escape, 'boost'), true);
	for (let i = 0; i < 95; i++) rules.step(escape);
	assert.equal(escape.crashed, false);
	assert.ok(escape.position - chaser.z > 38);
});

await test('garage cars use distinct boost durations and weather preserves road layout', () => {
	const first = content.CARS[0], last = content.CARS.at(-1);
	const stage = content.getStage(3);
	assert.ok(stage.visibility < 100);
	assert.deepEqual(rules.buildLayout(stage), rules.buildLayout({ ...stage, visibility: undefined }));
	const stock = rules.createInitialState({ ...stage, boostDuration: first.boostDuration });
	const upgraded = rules.createInitialState({ ...stage, boostDuration: last.boostDuration });
	rules.applyAction(stock, 'boost');
	rules.applyAction(upgraded, 'boost');
	assert.ok(upgraded.boostTimer > stock.boostTimer);
});

await test('weekly race switches at UTC Monday and accepts only the current verifiable finish time', async () => {
	const monday = Date.UTC(2026, 10, 30);
	const stage = content.getWeeklyStage(monday);
	assert.equal(stage.seed, content.getWeeklyStage(monday + 7 * 86400000 - 1).seed);
	assert.notEqual(stage.seed, content.getWeeklyStage(monday - 1).seed);
	const { plan } = await import(join(ROOT, 'tools', 'gen-plays.mjs'));
	const { cmds, state } = plan(stage, { boost: false });
	assert.ok(state.finished, `weekly route ended at ${state.position}`);
	const game = {};
	runInNewContext(fsMod.readFileSync(join(ROOT, 'score-script.js'), 'utf8'), game);
	const score = Math.round(state.tick * rules.DT * 1000);
	const evidence = { seed: stage.seed, commands: cmds.map(c => c.tick * 3 + ['lane_left', 'lane_right', 'boost'].indexOf(c.action)) };
	const result = (now, time) => game.game.onPlayerMessage({
		now, message: { from: 'guest-fixture', data: { type: 'result', scores: { 'weekly-finish': time }, evidence } },
	});
	assert.equal(result(monday, score).scores['weekly-finish']['guest-fixture'], score);
	assert.equal(result(monday, score - 17).scores['weekly-finish'], undefined);
	assert.equal(result(monday - 1, score).scores['weekly-finish'], undefined);
	for (let i = 1; i <= 24; i++) {
		const next = content.getWeeklyStage(monday + i * 604800000);
		assert.ok(content.solveStage(next).finished, `unreachable week ${next.weekKey}`);
	}
});

await test('legality respects lane bounds, boost cooldown and terminal state', () => {
	const state = rules.createInitialState(content.getStage(1));
	assert.equal(rules.isLegalAction(state, 'lane_left'), true);
	state.lane = 0;
	assert.equal(rules.isLegalAction(state, 'lane_left'), false);
	assert.equal(rules.isLegalAction(state, 'lane_right'), true);
	assert.equal(rules.isLegalAction(state, 'boost'), true);
	rules.applyAction(state, 'boost');
	assert.equal(rules.isLegalAction(state, 'boost'), false, 'boost must not stack');
	state.crashed = true;
	assert.equal(rules.isLegalAction(state, 'lane_right'), false);
	assert.equal(rules.isLegalAction(state, 'boost'), false);
	assert.equal(rules.terminalReason(state), 'crashed');
});

await test('illegal actions are rejected and counted, never applied', () => {
	const state = rules.createInitialState(content.getStage(1));
	state.lane = 0;
	assert.equal(rules.applyAction(state, 'lane_left'), false);
	assert.equal(state.lane, 0);
	assert.equal(state.invalidActions, 1);
});

await test('a passive run in the start lane eventually terminates', () => {
	const state = rules.createInitialState(content.getStage(1));
	let guard = 0;
	while (!rules.isTerminal(state) && guard++ < 20000) rules.step(state);
	assert.ok(rules.isTerminal(state), 'run never terminated');
	assert.ok(state.elapsed < 200, `run took too long: ${state.elapsed}s`);
});

await test('a perfect-lane policy can finish stage 1 without boosting', () => {
	// Greedy dodge proves the layout is completable through legal actions only.
	const stage = content.getStage(1);
	const state = rules.createInitialState(stage);
	let guard = 0;
	while (!rules.isTerminal(state) && guard++ < 40000) {
		const danger = (lane) => state.traffic.some(c => c.lane === lane && c.z > state.position - 6 && c.z - state.position < 40);
		if (danger(state.lane)) {
			for (const next of [state.lane - 1, state.lane + 1]) {
				if (next < 0 || next >= rules.LANE_COUNT || danger(next)) continue;
				rules.applyAction(state, next < state.lane ? 'lane_left' : 'lane_right');
				break;
			}
		}
		rules.step(state);
	}
	assert.equal(rules.terminalReason(state), 'finished', `ended as ${rules.terminalReason(state)} at ${Math.round(state.position)}m`);
});

await test('score breakdown components sum to the total', () => {
	const state = rules.createInitialState(content.getStage(1));
	state.position = state.stageLength;
	state.finished = true;
	state.elapsed = 10;
	state.cleanPasses = 3;
	state.padsCollected = 2;
	const b = rules.scoreBreakdown(state);
	assert.equal(b.passes, 75);
	assert.equal(b.pads, 80);
	assert.equal(b.distance + b.passes + b.pads + b.timeBonus + b.finishBonus, b.total);
	assert.ok(Number.isInteger(b.total));
});

await test('an unfinished run earns no time or finish bonus', () => {
	const state = rules.createInitialState(content.getStage(1));
	state.position = 100; state.crashed = true; state.elapsed = 3;
	const b = rules.scoreBreakdown(state);
	assert.equal(b.timeBonus, 0);
	assert.equal(b.finishBonus, 0);
});

await test('identical command streams produce identical state hashes', () => {
	const run = () => {
		const s = session.startSession(content.getStage(3));
		for (let i = 0; i < 600; i++) {
			if (i === 100) session.sendCommand(s, 'lane_left');
			if (i === 200) session.sendCommand(s, 'boost');
			if (i === 300) session.sendCommand(s, 'lane_right');
			session.advance(s, 1 / 60);
		}
		return session.snapshot(s).hash;
	};
	assert.equal(run(), run());
});

await test('replay verification reproduces the live state', () => {
	const s = session.startSession(content.getStage(2));
	for (let i = 0; i < 400; i++) {
		if (i % 97 === 0) session.sendCommand(s, i % 2 ? 'lane_left' : 'lane_right');
		session.advance(s, 1 / 60);
	}
	const result = session.verifyReplay(s);
	assert.equal(result.matches, true, 'replay hash diverged');
});

await test('replay includes inputs on the current tick before advancing', () => {
	const s = session.startSession(content.getStage(1));
	session.sendCommand(s, 'lane_left');
	assert.equal(session.verifyReplay(s).matches, true);
	session.advance(s, 1 / 60);
	session.sendCommand(s, 'lane_right');
	assert.equal(session.verifyReplay(s).matches, true);
});

await test('advance is frame-rate independent for the same elapsed time', () => {
	const fine = session.startSession(content.getStage(4));
	for (let i = 0; i < 300; i++) session.advance(fine, 1 / 60);
	const coarse = session.startSession(content.getStage(4));
	for (let i = 0; i < 150; i++) session.advance(coarse, 2 / 60);
	assert.equal(session.snapshot(fine).tick, session.snapshot(coarse).tick);
});

await test('the required and regional locales ship', () => {
	for (const loc of ['en-US', 'en-GB', 'es-419', 'es-ES', 'de-DE', 'fr-FR', 'fr-CA', 'pt-BR', 'it-IT']) assert.ok(TABLES[loc], loc);
});

await test('every key the engine client shows is authored in every shipped locale (no silent English fallback)', () => {
	const { readdirSync, readFileSync } = fsMod;
	const used = new Set(['syncSynced', 'syncSaving', 'syncError', 'syncOffline']); // shown through a lookup table
	for (const f of readdirSync(join(ROOT, 'native'))) {
		if (!f.endsWith('.ts')) continue;
		const code = readFileSync(join(ROOT, 'native', f), 'utf8');
		for (const m of code.matchAll(/\bt\(\s*"([^"]+)"/g)) if (!m[1].startsWith('starhermit.')) used.add(m[1]);
	}
	assert.ok(used.size > 50, 'only ' + used.size + ' keys found');
	const en = TABLES['en-US'];
	assert.deepEqual([...used].filter((k) => !(k in en)), [], 'keys used but not defined');
	assert.deepEqual(Object.keys(en).filter((k) => !used.has(k)), [], 'keys defined but never shown');
	for (const [id, table] of Object.entries(TABLES)) {
		const missing = Object.keys(en).filter((key) => typeof table[key] !== 'string' || !table[key].trim());
		assert.deepEqual(missing, [], `${id} falls back to English for these keys`);
		const split = JSON.parse(fsMod.readFileSync(join(ROOT, 'assets', 'l10n', 'strings', `${id}.json`), 'utf8'));
		assert.deepEqual(split, table, `${id} differs in the client’s locale table`);
	}
});

await test('placeholders survive in each locale', () => {
	const placeholders = (value) => [...new Set(value.match(/\{\w+\}/g) ?? [])].sort();
	for (const [key, english] of Object.entries(TABLES['en-US'])) {
		const expected = placeholders(english);
		for (const [id, table] of Object.entries(TABLES)) assert.deepEqual(placeholders(table[key]), expected, `${id}.${key}`);
	}
});


// --- the progress save (src/progress.js) ---
const progress = await import(src('progress.js'));

await test('progress: normalize cleans any document, the old store document included', () => {
	assert.deepEqual(progress.normalize(null), { highestStage: 1, bestScores: {}, dailyBest: {}, cleared: {}, trials: {} });
	const old = { version: 1, reducedMotion: true, highContrast: false, sound: true, graphics: { preset: 'auto' }, highestStage: '7', bestScores: { 'stage-1': 512.7, bad: -3, x: 'no' }, dailyBest: { '2026-10-01': 900 } };
	assert.deepEqual(progress.normalize(old), { highestStage: 7, bestScores: { 'stage-1': 512 }, dailyBest: { '2026-10-01': 900 }, cleared: {}, trials: {} });
});

await test('progress: the browser build\'s cloud slot text is read (and junk is not)', () => {
	const text = JSON.stringify({ version: 1, sound: false, highestStage: 4, bestScores: { 'stage-3': 1200 }, dailyBest: {} });
	assert.deepEqual(progress.readForeign(text), { highestStage: 4, bestScores: { 'stage-3': 1200 }, dailyBest: {}, cleared: {}, trials: {} });
	assert.equal(progress.readForeign('not json'), null);
	assert.equal(progress.readForeign(''), null);
	assert.equal(progress.readForeign(null), null);
});

await test('progress: merge keeps the furthest stage and the best score per stage and per day', () => {
	const a = { highestStage: 4, bestScores: { 'stage-1': 450 }, dailyBest: { d1: 100 } };
	const b = { highestStage: 6, bestScores: { 'stage-1': 100, 'stage-5': 800 }, dailyBest: { d1: 300, d2: 5 } };
	assert.deepEqual(progress.merge(a, b), { highestStage: 6, bestScores: { 'stage-1': 450, 'stage-5': 800 }, dailyBest: { d1: 300, d2: 5 }, cleared: {}, trials: {} });
	assert.deepEqual(progress.merge(b, a), progress.merge(a, b));
	assert.deepEqual(progress.merge(null, a), progress.normalize(a));
});

await test('progress merges stamps and trials while keeping the faster ghost', () => {
	const a = progress.normalize(null), b = progress.normalize(null), stage = content.getStage(1);
	a.cleared['stamp-original'] = 1;
	b.cleared['stamp-swift'] = 1;
	const commands = [{ tick: 5, actionId: 'lane_left' }];
	assert.equal(progress.recordTrial(a, stage, { finished: true, tick: 1500 }, commands), true);
	assert.equal(progress.recordTrial(a, stage, { finished: true, tick: 1600 }, commands), false);
	assert.equal(progress.recordTrial(b, stage, { finished: true, tick: 1400 }, commands), true);
	const both = progress.merge(a, b);
	assert.deepEqual(both.cleared, { 'stamp-original': 1, 'stamp-swift': 1 });
	assert.deepEqual(both.trials[stage.id], { seed: stage.seed, ticks: 1400, commands });
});

await test('progress: records, bests, unlocks and the next stage', () => {
	const d = progress.normalize(null);
	assert.equal(progress.recordScore(d, 'stage-1', 300, false), true);
	assert.equal(progress.recordScore(d, 'stage-1', 200, false), false);
	assert.equal(progress.bestScore(d, 'stage-1', false), 300);
	assert.equal(progress.recordScore(d, 'daily-x', 50, true), true);
	assert.equal(progress.bestScore(d, 'daily-x', true), 50);
	assert.equal(progress.bestScore(d, 'daily-x', false), 0);
	assert.equal(progress.unlockStage(d, 3), 3);
	assert.equal(progress.unlockStage(d, 2), 3);
	assert.equal(progress.nextStage(d), 3);
	d.highestStage = 45;
	assert.equal(progress.nextStage(d), content.getStageCount());
	assert.equal(progress.hasProgress(progress.normalize(null)), false);
});

await test('the generated play script still matches the bot\'s run (tools/gen-plays.mjs)', async () => {
	const { readFileSync } = fsMod;
	const { plan } = await import(join(ROOT, 'tools', 'gen-plays.mjs'));
	const r = plan(content.getStage(1));
	assert.ok(r.state.finished);
	const text = readFileSync(join(ROOT, 'tests', 'native', 'stage-1-finish.play'), 'utf8');
	assert.ok(text.includes(`expect ${rules.scoreBreakdown(r.state).total}`), 'stale play script: run node tools/gen-plays.mjs');
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
