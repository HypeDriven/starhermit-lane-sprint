// Lane Sprint — the progress document: the furthest unlocked stage and the
// best score per stage and per Daily date. Pure (no storage, no platform) so
// the engine client and the node tests share it. The browser build kept the
// same fields (plus its settings, now the runtime's Options) in localStorage
// 'lane-sprint/v1' and in the cloud slot game:<slug> as plain JSON; readForeign
// reads that slot, merge() is its saveconflict merge (the best of each side).
'use strict';

export const MAX_STAGE = 40;
const RUN_KEY = /^(?:stage-\d{1,2}|weekly-\d{4}-\d{2}-\d{2})$/;
const SAFE_KEY = /^(?!__proto__$|prototype$|constructor$)[a-zA-Z0-9-]+$/;
const ACTIONS = new Set(['lane_left', 'lane_right', 'boost']);

function readTrial(run) {
	if (!run || !Number.isSafeInteger(run.ticks) || run.ticks < 1 || run.ticks > 12000 ||
		!Array.isArray(run.commands) || run.commands.length > 1500 || !Number.isInteger(run.seed)) return null;
	let prior = 0;
	for (const command of run.commands) {
		if (!command || !Number.isInteger(command.tick) || command.tick < prior || command.tick >= run.ticks ||
			!ACTIONS.has(command.actionId)) return null;
		prior = command.tick;
	}
	return { seed: run.seed, ticks: run.ticks, commands: run.commands.map(({ tick, actionId }) => ({ tick, actionId })) };
}

/** A clean progress document from anything (the old cloud doc included). */
export function normalize(raw) {
	const out = { highestStage: 1, bestScores: {}, dailyBest: {}, cleared: {}, trials: {} };
	if (!raw || typeof raw !== 'object') return out;
	const stage = Number(raw.highestStage);
	out.highestStage = Number.isFinite(stage) ? Math.max(1, Math.min(999, Math.floor(stage))) : 1;
	for (const map of ['bestScores', 'dailyBest', 'cleared']) {
		const src = raw[map];
		if (!src || typeof src !== 'object') continue;
		for (const k of Object.keys(src)) {
			const v = Number(src[k]);
			if (SAFE_KEY.test(k) && Number.isFinite(v) && v >= 0) out[map][k] = Math.floor(v);
		}
	}
	for (const [key, value] of Object.entries(raw.trials ?? {})) {
		const run = RUN_KEY.test(key) && readTrial(value);
		if (run) out.trials[key] = run;
	}
	if (typeof raw.car === 'string' && SAFE_KEY.test(raw.car)) out.car = raw.car;
	return out;
}

/** Two copies merged: the furthest unlocked stage and the best score per stage and per day. */
export function merge(a, b) {
	const x = normalize(a), y = normalize(b);
	const out = normalize(null);
	out.highestStage = Math.max(x.highestStage, y.highestStage);
	for (const map of ['bestScores', 'dailyBest', 'cleared']) {
		for (const k of new Set([...Object.keys(x[map]), ...Object.keys(y[map])])) out[map][k] = Math.max(x[map][k] || 0, y[map][k] || 0);
	}
	for (const key of new Set([...Object.keys(x.trials), ...Object.keys(y.trials)])) {
		const first = x.trials[key], second = y.trials[key];
		out.trials[key] = first && (!second || first.ticks <= second.ticks) ? first : second;
	}
	const car = x.car ?? y.car;
	if (car) out.car = car;
	return out;
}

export function recordTrial(doc, stage, state, commands) {
	const previous = doc.trials[stage.id];
	if (!state.finished || (previous?.seed === stage.seed && previous.ticks <= state.tick)) return false;
	const run = readTrial({ seed: stage.seed, ticks: state.tick, commands });
	if (!run) return false;
	// Keep the current weekly finish along with stage bests.
	if (stage.weekKey) for (const key of Object.keys(doc.trials)) {
		if (key.startsWith('weekly-') && key !== stage.id) delete doc.trials[key];
	}
	doc.trials[stage.id] = run;
	return true;
}

/** The browser build's cloud slot text (its whole store document as JSON), or null. */
export function readForeign(text) {
	if (typeof text !== 'string' || !text) return null;
	try {
		const doc = JSON.parse(text);
		return doc && typeof doc === 'object' ? normalize(doc) : null;
	} catch (_) { return null; }
}

export function hasProgress(d) {
	return d.highestStage > 1 || ['bestScores', 'dailyBest', 'cleared', 'trials'].some(key => Object.keys(d[key] ?? {}).length > 0);
}

/** Records a score in place; true when it beat the stored best. */
export function recordScore(doc, key, score, isDaily) {
	const map = isDaily ? doc.dailyBest : doc.bestScores;
	const prev = map[key] || 0;
	if (score <= prev) return false;
	map[key] = Math.floor(score);
	return true;
}

export function bestScore(doc, key, isDaily) {
	return (isDaily ? doc.dailyBest : doc.bestScores)[key] || 0;
}

/** Unlocks a stage in place; returns the furthest unlocked stage. */
export function unlockStage(doc, index) {
	if (index > doc.highestStage) doc.highestStage = index;
	return doc.highestStage;
}

/** The stage "Play" starts: the furthest unlocked, at most the last. */
export function nextStage(doc) {
	return Math.min(MAX_STAGE, doc.highestStage);
}
