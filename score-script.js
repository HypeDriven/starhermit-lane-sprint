// score-script.js — StarHermit platform script that posts a single-player game's
// results to its own leaderboards. Canonical copy: tools/score-script.js; each game
// ships a copy as score-script.js (declared in starhermit.txt as server=score-script.js)
// with Lane Sprint's weekly replay check below.
//
// Flow (StarHermit.submitScores in starhermit-sdk.js): the client opens a practice
// session (POST /games/{slug}/sessions/ai), sends {type:'result', scores:{key:n}} on
// the gameplay socket, and this script range-checks each score against its board and
// returns it in `scores`, then ends the session. Runs in the platform's Jint sandbox:
// one file, no imports, no Date/Math.random.
'use strict';

// BOARDS:BEGIN — JSON, read by tools/leaderboards.mjs to create the boards.
var BOARDS = {
  "high-score": { "name": "High score", "scoreType": "integer", "sortDirection": "desc", "minScore": 0, "maxScore": 100000 },
  "weekly-finish": { "name": "Weekly finish time", "scoreType": "time-ms", "sortDirection": "asc", "minScore": 22000, "maxScore": 90000, "resetSchedule": "weekly" }
};
// BOARDS:END

// WEEKLY RULES:BEGIN

// Lane Sprint — pure deterministic rules: state, legality, scoring, seeded random stream.
// The simulation runs at a fixed step so replays and daily seeds resolve identically.
'use strict';

const SCHEMA_VERSION = 3;

const LANE_COUNT = 3;
const DT = 1 / 60;              // fixed simulation step (seconds)
const LANE_WIDTH = 2.4;         // metres between lane centres
const CAR_LENGTH = 4.2;         // metres, used for collision extents
const CAR_HALF = CAR_LENGTH / 2;

const CRUISE_SPEED = 34;               // m/s target without boost
const BOOST_SPEED = 58;                // m/s target while boosting
const ACCEL = 16;                      // m/s^2 toward the current target
const BOOST_DURATION = 2.2;            // seconds of boost per activation
const BOOST_COOLDOWN = 6.0;            // seconds between manual boosts
const PAD_RADIUS = 2.6;                // metres of overlap needed to collect a pad

const TUNING = { CRUISE_SPEED, BOOST_SPEED, BOOST_DURATION, BOOST_COOLDOWN };

// Seeded PRNG stream (mulberry32). Rules, decoration and audio use separate streams.
function createRng(seed) {
	let s = seed >>> 0;
	return () => {
		s |= 0; s = (s + 0x6D2B79F5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function hashSeed(str) {
	let h = 2166136261 >>> 0;
	for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
	return h >>> 0;
}

// UTC Monday and fixed vehicle settings are shared with the ranked authority.
function weeklyRun(now) {
	const msPerDay = 86400000;
	const monday = Math.floor((Math.floor(now / msPerDay) + 3) / 7) * 7 - 3;
	return {
		startMs: monday * msPerDay,
		seed: hashSeed(`lane-sprint/weekly-route-1/${monday}`),
		index: 0, length: 1320, rowSpacing: 66, doubleBlockChance: 0, padChance: 0.4,
		trafficSpeedMin: 14, trafficSpeedMax: 23, checkpoints: 4, parTime: 44,
		oncoming: true,
	};
}

/**
 * Build deterministic rows. Trucks reserve clearance through neighboring
 * rows, and an oncoming car keeps both other lanes open in its own row.
 */
function buildLayout(stage) {
	const rng = createRng(stage.seed);
	const traffic = [];
	const pads = [];
	const firstRow = 140;
	const spacing = stage.rowSpacing;
	const maxJitter = spacing * 0.15;
	let rowSpeed = stage.trafficSpeedMin;
	let row = 0;
	for (let z = firstRow; z < stage.length + 60; z += spacing, row++) {
		rowSpeed = Math.min(stage.trafficSpeedMax,
			rowSpeed + rng() * (stage.trafficSpeedMax - stage.trafficSpeedMin) * 0.35);
		const double = rng() < stage.doubleBlockChance;
		const lanes = [0, 1, 2];
		// Fisher–Yates with the seeded stream keeps row contents reproducible.
		for (let i = lanes.length - 1; i > 0; i--) {
			const j = Math.floor(rng() * (i + 1));
			const t = lanes[i]; lanes[i] = lanes[j]; lanes[j] = t;
		}
		const jitter = (rng() - 0.5) * 2 * maxJitter;
		const oncoming = stage.oncoming && row % 7 === 3 && (!stage.trucks || Math.abs(row % 8 - 4) > 1);
		const truck = stage.trucks && row % 8 === 4;
		const blocked = double && !oncoming && (!stage.trucks || Math.abs(row % 8 - 4) > 1) ? 2 : 1;
		// Long trucks stay out of the centre lane on two-way courses. The
		// driver can cross the centre to escape from either shoulder.
		if (stage.oncoming && stage.trucks) {
			const middle = lanes.indexOf(1);
			if ((oncoming && middle !== 0) || (truck && middle === 0)) {
				const other = oncoming ? middle : 1;
				[lanes[0], lanes[other]] = [lanes[other], lanes[0]];
			} else if (blocked === 2 && middle === 2) {
				[lanes[1], lanes[2]] = [lanes[2], lanes[1]];
			}
		}
		for (let i = 0; i < blocked; i++) {
			const scale = truck && i === 0 ? spacing * 2 / CAR_LENGTH : 1;
			traffic.push({
				row,
				lane: lanes[i],
				z: z + jitter + i * 3.5,
				speed: oncoming && i === 0 ? -16 : rowSpeed,
				kind: truck && i === 0 ? 'truck' : oncoming && i === 0 ? 'oncoming' : 'car',
				scale,
				passed: false,
				close: false,
				hue: rng(),
			});
		}
		if (rng() < stage.padChance) {
			pads.push({ lane: lanes[lanes.length - 1], z: z + jitter + spacing * 0.5, taken: false });
		}
	}
	if (stage.trucks) {
		for (const truck of traffic.filter(car => car.kind === 'truck')) {
			// The truck and the following row use the same lane for the whole overlap.
			for (let i = traffic.length - 1; i >= 0; i--) {
				const car = traffic[i];
				if (car.lane === truck.lane && Math.abs(car.row - truck.row) <= 1 && car !== truck) traffic.splice(i, 1);
			}
		}
	}
	if (stage.pursuit) traffic.push({
		row: -1, lane: 1, z: -82, speed: 39, kind: 'pursuit', scale: 1, close: false, passed: true, hue: 0,
	});
	return { traffic, pads };
}

function createInitialState(stage) {
	const layout = buildLayout(stage);
	return {
		schemaVersion: SCHEMA_VERSION,
		seed: stage.seed >>> 0,
		stageIndex: stage.index,
		tick: 0,
		elapsed: 0,          // seconds of simulated time
		lane: 1,             // 0..LANE_COUNT-1 (middle lane at start)
		position: 0,         // metres travelled
		speed: 18,           // m/s
		boostActive: false,
		boostTimer: 0,
		boostReadyAt: 0,     // simulated seconds at which a manual boost is legal
		boostDuration: stage.boostDuration ?? BOOST_DURATION,
		crashed: false,
		finished: false,
		stageLength: stage.length,
		parTime: stage.parTime,
		checkpointCount: stage.checkpoints,
		checkpointIndex: 0,
		cleanPasses: 0,
		closePasses: 0,
		oncomingPasses: 0,
		boostCount: 0,
		padsCollected: 0,
		invalidActions: 0,
		laneChanges: 0,
		traffic: layout.traffic,
		pads: layout.pads,
		events: [],          // transient event names drained by the presentation layer
	};
}

function isLegalAction(state, actionId) {
	if (!state || typeof state !== 'object') return false;
	if (state.finished || state.crashed) return false;
	switch (actionId) {
		case 'lane_left': return state.lane > 0;
		case 'lane_right': return state.lane < LANE_COUNT - 1;
		case 'boost': return !state.boostActive && state.elapsed >= state.boostReadyAt;
		default: return false;
	}
}

/** Distance at cruising speed to the next possible collision in a lane. */
function laneClearance(state, lane) {
	let nearest = Infinity;
	for (const car of state.traffic) {
		if (car.lane !== lane) continue;
		const extent = CAR_LENGTH * (0.36 + car.scale / 2);
		const gap = car.z - state.position;
		const closingSpeed = state.speed - car.speed;
		if (gap < -extent) {
			if (car.kind === 'pursuit' && gap > -18 && closingSpeed < 0) {
				nearest = Math.min(nearest, (-gap - extent) * CRUISE_SPEED / Math.max(4, -closingSpeed));
			}
		} else {
			nearest = Math.min(nearest, (gap - extent) * CRUISE_SPEED / Math.max(15, closingSpeed));
		}
	}
	return nearest;
}

/** Apply a player command. Returns true when the command was accepted. */
function applyAction(state, actionId) {
	if (!isLegalAction(state, actionId)) {
		if (state && !state.finished && !state.crashed) state.invalidActions += 1;
		return false;
	}
	switch (actionId) {
		case 'lane_left': state.lane -= 1; state.laneChanges += 1; state.events.push('lane'); break;
		case 'lane_right': state.lane += 1; state.laneChanges += 1; state.events.push('lane'); break;
		case 'boost':
			state.boostActive = true;
			state.boostTimer = state.boostDuration;
			state.boostReadyAt = state.elapsed + state.boostDuration + BOOST_COOLDOWN;
			state.boostCount += 1;
			state.events.push('boost');
			break;
	}
	return true;
}

/**
 * Advance the simulation by exactly one fixed step. Mutates `state` in place so
 * the loop performs no per-frame allocation; only this module writes to it.
 */
function step(state) {
	if (state.finished || state.crashed) return state;
	state.tick += 1;
	state.elapsed += DT;

	if (state.boostActive) {
		state.boostTimer -= DT;
		if (state.boostTimer <= 0) { state.boostActive = false; state.boostTimer = 0; }
	}

	const target = state.boostActive ? BOOST_SPEED : CRUISE_SPEED;
	if (state.speed < target) state.speed = Math.min(target, state.speed + ACCEL * DT);
	else state.speed = Math.max(target, state.speed - ACCEL * DT);

	state.position += state.speed * DT;

	const traffic = state.traffic;
	for (let i = 0; i < traffic.length; i++) {
		const car = traffic[i];
		if (car.kind === 'pursuit') {
			if (car.z < state.position - 120) continue;
			// Commit to the lane while closing so the driver can dodge before contact.
			if (car.z < state.position - 24 && state.tick % 102 === 0) car.lane += Math.sign(state.lane - car.lane);
			// Missing the player costs speed and opens a gap for another attempt.
			if (car.z > state.position + CAR_LENGTH && car.lane !== state.lane) car.z = state.position - 58;
		}
		car.z += car.speed * DT;
		const gap = car.z - state.position;
		const half = CAR_HALF * car.scale;
		const overlap = Math.abs(gap) < half + CAR_LENGTH * 0.36;
		if (car.lane === state.lane && overlap) {
			state.crashed = true;
			state.events.push('crash');
			return state;
		}
		if (!car.passed && overlap && Math.abs(car.lane - state.lane) === 1 && state.boostActive) car.close = true;
		if (!car.passed && gap < -half) {
			car.passed = true;
			state.cleanPasses += 1;
			if (car.close) { state.closePasses += 1; state.events.push('close-pass'); }
			if (car.kind === 'oncoming') { state.oncomingPasses += 1; state.events.push('oncoming-pass'); }
		}
	}

	const pads = state.pads;
	for (let i = 0; i < pads.length; i++) {
		const pad = pads[i];
		if (pad.taken) continue;
		if (pad.lane === state.lane && Math.abs(pad.z - state.position) < PAD_RADIUS) {
			pad.taken = true;
			state.padsCollected += 1;
			state.boostActive = true;
			state.boostTimer = Math.max(state.boostTimer, state.boostDuration);
			state.events.push('pad');
		}
	}

	const nextCheckpoint = Math.floor((state.position / state.stageLength) * state.checkpointCount);
	if (nextCheckpoint > state.checkpointIndex && nextCheckpoint <= state.checkpointCount) {
		state.checkpointIndex = nextCheckpoint;
		if (state.position < state.stageLength) state.events.push('checkpoint');
	}

	if (state.position >= state.stageLength) {
		state.position = state.stageLength;
		state.finished = true;
		state.events.push('finish');
	}
	return state;
}

/** Integer score breakdown. Presentation formats these; rules only produce integers. */
function scoreBreakdown(state) {
	const distance = Math.round(Math.min(state.position, state.stageLength));
	const passes = state.cleanPasses * 25;
	const pads = state.padsCollected * 40;
	const closePasses = state.closePasses * 55;
	const oncoming = state.oncomingPasses * 35;
	const timeBonus = state.finished
		? Math.max(0, Math.round((state.parTime - state.elapsed) * 60))
		: 0;
	const finishBonus = state.finished ? 500 : 0;
	const total = distance + passes + pads + timeBonus + finishBonus + closePasses + oncoming;
	return { distance, passes, pads, timeBonus, finishBonus, closePasses, oncoming, total };
}

function progressPct(state) {
	if (!state || !state.stageLength) return 0;
	return Math.max(0, Math.min(100, (state.position / state.stageLength) * 100));
}

function stateHash(state) {
	if (!state || typeof state !== 'object') return 0;
	let h = (state.schemaVersion >>> 0);
	const add = v => { h = (Math.imul(h ^ (v >>> 0), 16777619)) >>> 0; };
	add(state.seed); add(state.tick); add(state.lane);
	add(Math.round(state.position * 100)); add(Math.round(state.speed * 100));
	add(state.cleanPasses); add(state.padsCollected);
	add(state.closePasses); add(state.oncomingPasses); add(state.boostCount);
	add((state.boostActive ? 1 : 0) | (state.crashed ? 2 : 0) | (state.finished ? 4 : 0));
	return h >>> 0;
}

function isTerminal(state) {
	return !!(state && (state.finished || state.crashed));
}

function terminalReason(state) {
	if (!state) return '';
	if (state.finished) return 'finished';
	if (state.crashed) return 'crashed';
	return '';
}

// WEEKLY RULES:END

function verifiedTime(now, score, evidence) {
  if (!evidence || !Array.isArray(evidence.commands) || evidence.commands.length > 1500) return false;
  const stage = weeklyRun(now);
  if (evidence.seed !== stage.seed) return false;
  const state = createInitialState(stage);
  const target = Math.round(score * 60 / 1000);
  const commands = evidence.commands;
  const actions = ['lane_left', 'lane_right', 'boost'];
  let next = 0;
  while (state.tick < target && !isTerminal(state)) {
    while (next < commands.length) {
      const encoded = commands[next];
      if (!Number.isSafeInteger(encoded) || encoded < 0) return false;
      const tick = Math.floor(encoded / 3);
      if (tick > state.tick) break;
      if (tick < state.tick || !applyAction(state, actions[encoded % 3])) return false;
      next++;
    }
    step(state);
    state.events.length = 0;
  }
  return state.finished && next === commands.length && Math.round(state.tick * DT * 1000) === score;
}

function valid(board, v) {
  if (typeof v !== 'number' || !isFinite(v)) return false;
  if (board.scoreType !== 'decimal' && Math.floor(v) !== v) return false;
  if (board.scoreType === 'time-ms' && v < 0) return false;
  if (board.minScore != null && v < board.minScore) return false;
  if (board.maxScore != null && v > board.maxScore) return false;
  return true;
}

globalThis.game = {
  tickRateHz: 0,

  createSession: function (ctx) {
    return { ok: true, sessionState: { startedAt: ctx.now, summary: { status: 'active' } } };
  },

  onPlayerMessage: function (ctx) {
    var data = ctx.message.data || {};
    if (data.type !== 'result' || !data.scores || typeof data.scores !== 'object') {
      return { ok: false, error: 'Unknown command' };
    }
    var from = ctx.message.from;
    var scores = {}, accepted = [], n = 0;
    for (var key in BOARDS) {
      if (!Object.prototype.hasOwnProperty.call(BOARDS, key)) continue;
      if (!Object.prototype.hasOwnProperty.call(data.scores, key) || n >= 16) continue;
      var v = data.scores[key];
      if (!valid(BOARDS[key], v)) continue;
      if (key === 'weekly-finish' && !verifiedTime(ctx.now, v, data.evidence)) continue;
      scores[key] = {}; scores[key][from] = v; accepted.push(key); n++;
    }
    var state = ctx.sessionState || {};
    state.summary = { status: 'finished' };
    return {
      ok: true,
      sessionState: state,
      scores: scores,
      broadcast: [{ to: [from], data: { type: 'result-ack', accepted: accepted } }],
      result: { kind: 'finished', reason: 'result' }
    };
  },

  onTick: function () { return { ok: true }; }
};
