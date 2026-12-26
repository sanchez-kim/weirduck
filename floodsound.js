// The sound of the duck fall, synthesized from the recorded take (tex/flood/fall_*.bin): soft rubber thuds at the real
// contacts, ten squeaks on chosen landings, one small squeak when the pile is still. The recording never changes, so the whole mix
// is rendered once offline (seeded) into one buffer; a press then plays that buffer (one node, same samples every time).
import { buildSqueak } from './squeaksynth.js';

const G9 = 9.81, VOICES = 10, THUD_S = 0.13, PEAK_DB = -3, FS = 48000;
const seeded = (s) => () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };

// contacts from the 30 Hz keys. first: the first contact of each duck, found from the vertical
// acceleration above -9.81 + 4); the moment inside the key interval comes from the size of the deviation. Later knocks of the
// same duck are velocity jumps above 0.18 m/s: the soft tail while the pile settles.
export function findContacts({ n, F, hz, first, pos }, hw) {
	const dt = 1 / hz, out = [], p = (f, i, a) => pos[(f * n + i) * 3 + a], v = (f, i, a) => (p(f + 1, i, a) - p(f, i, a)) / dt;   // v: mean velocity over keys f..f+1
	for (let i = 0; i < n; i++) {
		let last = -1;
		for (let f = first[i] + 1; f < F - 2; f++) {
			const dvy = v(f, i, 1) - v(f - 1, i, 1) + G9 * dt;   // against free fall
			if (last < 0 ? dvy <= 4 * dt : (f * dt - last < 0.12)) continue;
			// a knock departs from free flight and from rest: the smaller of the two velocity jumps counts (a resting duck has none)
			const hx = Math.hypot(v(f, i, 0) - v(f - 1, i, 0), v(f, i, 2) - v(f - 1, i, 2)), dv = Math.min(Math.hypot(hx, dvy), Math.hypot(hx, dvy - G9 * dt));
			const isFirst = last < 0; if (!isFirst && dv < 0.18) continue;
			const full = v(f + 1, i, 1) - v(f - 1, i, 1) + 2 * G9 * dt, after = full > 1e-3 ? Math.min(1, Math.max(0, dvy / full)) : 0.5;
			const t = (f + 1 - after) * dt;
			out.push({ t, duck: i, first: isFirst, speed: Math.hypot(v(f - 1, i, 0), v(f - 1, i, 1), v(f - 1, i, 2)), dv, x: Math.max(-1, Math.min(1, p(f, i, 0) / hw)) });
			last = f * dt;
		}
	}
	return out.sort((a, b) => a.t - b.t);
}
// when the pile looks still: the last key step in which a duck moves faster than 6 mm/s, and that duck's place
export function findStill({ n, F, hz, first, pos }, hw) {
	for (let f = F - 2; f > 0; f--) {
		let best = 0, bi = -1;
		for (let i = 0; i < n; i++) { if (f < first[i]) continue; const a = (f * n + i) * 3, b = a + n * 3, d = Math.hypot(pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]) * hz; if (d > best) { best = d; bi = i; } }
		if (best > 0.006) return { t: (f + 1) / hz, x: Math.max(-1, Math.min(1, pos[((f + 1) * n + bi) * 3] / hw)) };
	}
	return { t: (F - 1) / hz, x: 0 };
}
// how much the landed ducks still move: their mean speed (m/s) at every key; drives a quiet rubbing noise under the thuds
function pileMotion({ n, F, hz, first, pos }, firsts) {
	const at = new Float32Array(n).fill(1e9); for (const c of firsts) at[c.duck] = c.t;
	return Array.from({ length: F }, (_, f) => { let s = 0; if (f < F - 1) for (let i = 0; i < n; i++) { if (f / hz < at[i] + 0.05) continue; const a = (f * n + i) * 3, b = a + n * 3; s += Math.min(1, Math.hypot(pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]) * hz); } return s / n; });
}
export function planFlood(bake, hw) {
	const rand = seeded(20261224), contacts = findContacts(bake, hw), still = findStill(bake, hw), firsts = contacts.filter((c) => c.first);
	// thuds: level from the speed; at most VOICES at once (the louder one wins)
	const thuds = contacts.map((c) => ({ ...c, pan: c.x * 0.75, pitch: 0.8 + rand() * 0.5,
		level: c.first ? 0.25 + 0.75 * Math.min(1, c.speed / 4) ** 1.3 : 0.45 * Math.min(1, c.dv / 2.5) ** 0.8 }));
	const lastT = firsts.at(-1).t; for (const c of thuds) c.level *= 1 - 0.6 * Math.min(1, Math.max(0, (c.t - lastT + 1.1) / 1.1));   // the last second of the fall dies down
	const kept = [];
	for (const c of [...thuds].sort((a, b) => b.level - a.level)) if (kept.filter((k) => Math.abs(k.t - c.t) < THUD_S).length < VOICES) kept.push(c);
	kept.sort((a, b) => a.t - b.t);
	// squeaks: uneven places in the order of the landings; near each place the fastest duck squeaks
	const PLACES = [0.015, 0.07, 0.105, 0.27, 0.33, 0.52, 0.565, 0.60, 0.80, 0.97], PITCH = [1.0, 1.22, 0.86, 1.1, 0.8, 1.3, 0.94, 1.16, 0.84, 1.06], LEVEL = [0.8, 0.5, 0.65, 0.6, 0.75, 0.45, 0.6, 0.4, 0.55, 0.4];
	const squeaks = PLACES.map((pl, k) => { const m = Math.round(pl * (firsts.length - 1)), near = firsts.slice(Math.max(0, m - 2), m + 3), c = near.reduce((a, b) => (b.speed > a.speed ? b : a));
		return { t: c.t, duck: c.duck, pan: c.x * 0.75, pitch: PITCH[k], gain: LEVEL[k] }; });
	squeaks.push({ t: still.t, last: true, pan: still.x * 0.75, pitch: 1.34, gain: 0.28 });
	return { hz: bake.hz, motion: pileMotion(bake, firsts), contacts, thuds: kept, squeaks, still: still.t, lastLanding: firsts.at(-1).t, seconds: still.t + 0.6 };
}
function buildThud(ac, noise, { t, pitch, level, pan }, dest, rand) {
	const p = ac.createStereoPanner(); p.pan.value = pan; p.connect(dest);
	// the hollow body: a low tone that drops as the vinyl gives way, with a quieter one above it for small speakers
	for (const [f, a, d] of [[175, 0.5, THUD_S], [390, 0.13, 0.06]]) {
		const o = ac.createOscillator(), g = ac.createGain(); o.frequency.setValueAtTime(f * 1.35 * pitch, t); o.frequency.exponentialRampToValueAtTime(f * 0.7 * pitch, t + d * 0.7);
		g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(a * level, t + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
		o.connect(g).connect(p); o.start(t); o.stop(t + d + 0.01);
	}
	// the soft skin contact: a few ms of low-passed noise, brighter for a harder hit
	const n = ac.createBufferSource(), lp = ac.createBiquadFilter(), g = ac.createGain(); n.buffer = noise; lp.type = 'lowpass'; lp.frequency.value = (500 + 900 * level) * pitch;
	g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.32 * level, t + 0.003); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.035);
	n.connect(lp).connect(g).connect(p); n.start(t, rand() * 0.4); n.stop(t + 0.045);
}
export async function renderFlood(plan) {   // -> AudioBuffer, peak at PEAK_DB
	const oc = new OfflineAudioContext(2, Math.ceil(plan.seconds * FS), FS), rand = seeded(77), bus = oc.createGain(); bus.gain.value = 0.3; bus.connect(oc.destination);
	const noise = oc.createBuffer(1, FS / 2, FS), nd = noise.getChannelData(0); for (let i = 0; i < nd.length; i++) nd[i] = rand() * 2 - 1;
	for (const c of plan.thuds) buildThud(oc, noise, c, bus, rand);
	for (const s of plan.squeaks) { const p = oc.createStereoPanner(); p.pan.value = s.pan; p.connect(bus); buildSqueak(oc, s.t, rand, { dest: p, pitch: s.pitch, gain: s.gain * 1.5 }); }
	// the rubbing: vinyl on vinyl, soft band-passed noise that follows the motion of the pile and dies with it
	const rub = oc.createBufferSource(), bp = oc.createBiquadFilter(), rg = oc.createGain(), top = Math.max(...plan.motion);
	rub.buffer = noise; rub.loop = true; bp.type = 'bandpass'; bp.frequency.value = 520; bp.Q.value = 0.8;
	rg.gain.setValueCurveAtTime(Float32Array.from(plan.motion, (m) => 0.5 * (m / top) ** 0.8), 0, (plan.motion.length - 1) / plan.hz);
	rub.connect(bp).connect(rg).connect(bus); rub.start(0); rub.stop((plan.motion.length - 1) / plan.hz);
	const buf = await oc.startRendering(); let peak = 0;
	for (let c = 0; c < 2; c++) for (const x of buf.getChannelData(c)) peak = Math.max(peak, Math.abs(x));
	const k = 10 ** (PEAK_DB / 20) / peak; for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] *= k; }
	buf.rawPeak = peak; return buf;
}
// one playing fall: start() cuts the old one (30 ms fade), and lines sample 0 up with t0 (performance.now() ms), late or early
export function createFloodPlayer(buffer) {
	let cur = null, token = 0;
	const stop = (fade = 0.03) => { token++; if (!cur) return; const { ac, src, g } = cur; cur = null; const t = ac.currentTime; g.gain.setValueAtTime(1, t); g.gain.linearRampToValueAtTime(0, t + fade); src.stop(t + fade + 0.01); };
	return {
		stop, playing: () => !!cur,
		async start(ac, t0) {
			stop(); const mine = token; if (ac.state !== 'running') await ac.resume(); if (mine !== token) return;
			const src = ac.createBufferSource(), g = ac.createGain(); src.buffer = buffer; src.connect(g).connect(ac.destination);
			const wait = (t0 - performance.now()) / 1000;
			if (wait >= 0) src.start(ac.currentTime + wait); else if (-wait < buffer.duration) src.start(0, -wait); else return;
			const me = cur = { ac, src, g }; src.onended = () => { if (cur === me) cur = null; };
		},
	};
}
