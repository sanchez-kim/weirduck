// The squeak (WebAudio graph): used by the teardown's squeaker and by the falling ducks. `pitch` scales every frequency,
// `gain` the level, `dest` is where it goes; the defaults are the squeaker's own sound.
export function buildSqueak(ac, t, rand = Math.random, { dest = ac.destination, pitch = 1, gain = 1 } = {}) {
	// a reed tone: sawtooth sweeping up then down, a little vibrato, band-passed to a hollow rubber colour
	const o = ac.createOscillator(); o.type = 'sawtooth';
	o.frequency.setValueAtTime(1050 * pitch, t); o.frequency.exponentialRampToValueAtTime(2250 * pitch, t + 0.07); o.frequency.exponentialRampToValueAtTime(1350 * pitch, t + 0.21);
	const lfo = ac.createOscillator(); lfo.frequency.value = 34; const lg = ac.createGain(); lg.gain.value = 55 * pitch; lfo.connect(lg).connect(o.frequency);
	const bp = ac.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2100 * pitch; bp.Q.value = 1.4;
	const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 5200;
	const g = ac.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.28 * gain, t + 0.018);
	g.gain.setValueAtTime(0.28 * gain, t + 0.13); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.23);
	o.connect(bp).connect(lp).connect(g).connect(dest);
	// breath through the reed: band-passed noise under the tone
	const nb0 = ac.createBuffer(1, Math.floor(ac.sampleRate * 0.3), ac.sampleRate), d = nb0.getChannelData(0);
	for (let i = 0; i < d.length; i++) d[i] = rand() * 2 - 1;
	const n = ac.createBufferSource(); n.buffer = nb0;
	const nb = ac.createBiquadFilter(); nb.type = 'bandpass'; nb.frequency.value = 3300 * pitch; nb.Q.value = 0.9;
	const ng = ac.createGain(); ng.gain.setValueAtTime(0.0001, t); ng.gain.exponentialRampToValueAtTime(0.07 * gain, t + 0.02); ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
	n.connect(nb).connect(ng).connect(dest);
	o.start(t); lfo.start(t); n.start(t); o.stop(t + 0.25); lfo.stop(t + 0.25); n.stop(t + 0.25);
}
