// The squeezable duck: a dent under the pointer on the closed duck (vertex displacement + the matching shading normal,
// so the live reflections bend), a damped spring-back with overshoot, a little squash against the floor, and an
// air-driven squeak (air out while the dent deepens, a lower "inhale" while it springs back).
// Picking: one 1x1 float render of the undeformed duck under the pointer (object-space position + packed normal).
import * as THREE from 'three';

export const SQ = {
	maxDepth: 0.007,     // m: the press amount the spring and the sound run on (x = D / maxDepth, 0..1)
	localDepth: 0.0045,  // m: fingertip dent at x = 1 (the whole body carries most of the motion)
	radius: 0.034,       // m: total radius of the dent's shoulder
	tipRadius: 0.012,    // m: the fingertip pad (curvature ~ a 9-10 mm sphere at the centre)
	compress: 0.12,      // body compression along the press at x = 1 (widens by half of it across)
	lean: 0.0025,        // m: head-top lean at x = 1 when the body is pressed
	ramp: 0.22,          // s: time constant of the press while held
	occlusion: 0.30,     // light-map darkening at the dent centre, full press
};
// object-space landmarks of duck.glb (x: tail -> bill, y: up; the duck is 70.8 mm high)
const NECK_Y = 0.040, HEAD_C = new THREE.Vector3(0.017, 0.053, 0), BODY_C = new THREE.Vector3(0.002, 0.028, 0);

// ---------------------------------------------------------------- shader patch for the duck material
// 1. fingertip dent: displacement D * (0.7 (1-(L/R)^2)^3 + 0.3 (1-(L/Rt)^2)^3) along the press normal - two C2 bumps,
//    zero slope at the centre and at the edges, no bulge ring; max slope ~0.2, so a softbox reflection shifts and
//    squeezes but never wraps round into a ring. Stiff parts (crease, bill, tail tip, eye rim) take less of it.
// 2. whole body: compression c along the press axis a (towards the body centre), widening c/2 across, about the base.
// 3. head lean: a shear of the head region (quadratic in height above the neck).
// Normals follow each map exactly (inverse-transpose of its Jacobian), so the live reflections bend with the shape.
export function patchDuckShader(sh, U) {
	Object.assign(sh.uniforms, U);
	sh.vertexShader = sh.vertexShader
		.replace('#include <common>', `#include <common>
uniform vec3 uDP, uDN, uAx, uPiv, uLean, uSc; uniform float uDD, uDR, uRt, uDMax, uC, uNeckY, uTopY;
attribute float aStiff;
varying float vDent, vStiff;`)
		.replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
vec3 dentPos = position; vDent = 0.0; vStiff = aStiff;
if (abs(uDD) > 1e-7) {
	vec3 r = position - uDP; float L2 = dot(r, r);
	float q1 = max(0.0, 1.0 - L2 / (uDR * uDR)), q2 = max(0.0, 1.0 - L2 / (uRt * uRt));
	float P = 0.7 * q1 * q1 * q1 + 0.3 * q2 * q2 * q2;
	float facing = smoothstep(-0.75, -0.25, dot(objectNormal, uDN));
	float m = facing * (1.0 - 0.85 * aStiff);
	float h = uDD * P * m;
	vec3 G = uDD * m * r * (-4.2 * q1 * q1 / (uDR * uDR) - 1.8 * q2 * q2 / (uRt * uRt));   // grad of h (m held constant)
	dentPos -= uDN * h;
	objectNormal = normalize(objectNormal + G * dot(uDN, objectNormal) / (1.0 - dot(uDN, G)));
	vDent = max(0.0, uDD / uDMax) * P * m;
}
if (abs(uC) > 1e-6) {   // body: scale along e (horizontal part of the press), f (across), y (up, about the base)
	vec3 F = vec3(-uAx.z, 0.0, uAx.x);
	vec3 qv = dentPos - uPiv;
	dentPos = uPiv + uAx * (dot(qv, uAx) * uSc.x) + F * (dot(qv, F) * uSc.y) + vec3(0.0, qv.y * uSc.z, 0.0);
	objectNormal = normalize(uAx * (dot(objectNormal, uAx) / uSc.x) + F * (dot(objectNormal, F) / uSc.y) + vec3(0.0, objectNormal.y / uSc.z, 0.0));
}
if (dot(uLean, uLean) > 1e-12) {
	float yy = max(0.0, dentPos.y - uNeckY), span = uTopY - uNeckY;
	dentPos += uLean * (yy * yy / (span * span));
	objectNormal = normalize(objectNormal - vec3(0.0, 1.0, 0.0) * (2.0 * yy / (span * span)) * dot(uLean, objectNormal));
}`)
		.replace('#include <begin_vertex>', `#include <begin_vertex>
transformed = dentPos;`);
	sh.fragmentShader = sh.fragmentShader
		.replace('#include <common>', `#include <common>
uniform float uDOcc; varying float vDent, vStiff;`)
		// the vinyl stretches smooth under the finger: the normal map (mold seam, fine texture) fades with the dent,
		// so the seam groove does not swing into a softbox reflection as a thin bright line
		.replace('mapN.xy *= normalScale;', 'mapN.xy *= normalScale * (1.0 - 0.85 * clamp(vDent * 1.6, 0.0, 1.0));')
		.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance *= 1.0 - uDOcc * vDent;`);
}

// Stiff parts resist the dent. Two uses, both smooth: (1) per vertex, only the bill and the eye (small parts that should
// move as a whole, so they keep their shape inside a dent); (2) at the press point, everything incl. the neck crease and
// the tail tip: pressing there gives a shallower dent overall. A stiff line inside a dent would show as a ridge.
const ss = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
export function stiffAt(x, y, z, perVertex = false) {
	const bill = ss(0.026, 0.036, x) * ss(0.038, 0.044, y) * (1 - ss(0.056, 0.062, y));
	const de = Math.hypot(x - 0.0284, y - 0.0595, Math.abs(z) - 0.0126);
	if (perVertex) return Math.max(0.95 * bill, 0.55 * (1 - ss(0.003, 0.009, de)));   // the painted eye only stiffens a little (more makes it a hard button)
	const eye = 1 - ss(0.003, 0.0055, de);                                     // a press right on the eye barely dents
	const tail = (1 - ss(-0.038, -0.027, x)) * ss(0.028, 0.036, y);
	const dy = (y - 0.0405) / 0.0065, neck = Math.exp(-dy * dy) * (1 - ss(0.022, 0.030, Math.hypot(x - 0.017, z)));
	return Math.max(0.9 * Math.max(bill, eye, tail), 0.6 * neck);
}
// per-vertex stiffness attribute: only the smooth bill and eye masks (see stiffAt)
export function computeStiffness(geo) {
	const pos = geo.attributes.position, out = new Float32Array(pos.count);
	for (let i = 0; i < pos.count; i++) out[i] = stiffAt(pos.getX(i), pos.getY(i), pos.getZ(i), true);
	return out;
}

// ---------------------------------------------------------------- the voice: one reed tone driven by air flow
// update(t, flow, depthFrac): flow > 0 = air out (squeeze), flow < 0 = air in (spring-back).
export function createVoice(ac, t0, out, rand = Math.random) {
	const o = ac.createOscillator(); o.type = 'sawtooth'; o.frequency.setValueAtTime(900, t0);
	const lfo = ac.createOscillator(); lfo.frequency.value = 31; const lg = ac.createGain(); lg.gain.value = 40; lfo.connect(lg).connect(o.frequency);
	const bp = ac.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1750; bp.Q.value = 1.3;
	// through the vinyl body: two low-passes in series (24 dB/oct above 2.4 kHz); beat B's bare squeaker has one at 5.2 kHz
	const body = ac.createBiquadFilter(); body.type = 'lowpass'; body.frequency.value = 2400; body.Q.value = 0.6;
	const body2 = ac.createBiquadFilter(); body2.type = 'lowpass'; body2.frequency.value = 2400; body2.Q.value = 0.6;
	const g = ac.createGain(); g.gain.setValueAtTime(0.0001, t0);
	o.connect(bp).connect(body).connect(body2).connect(g).connect(out);
	const nbuf = ac.createBuffer(1, Math.floor(ac.sampleRate * 1.0), ac.sampleRate), d = nbuf.getChannelData(0);
	for (let i = 0; i < d.length; i++) d[i] = rand() * 2 - 1;
	const n = ac.createBufferSource(); n.buffer = nbuf; n.loop = true;
	const nb = ac.createBiquadFilter(); nb.type = 'bandpass'; nb.frequency.value = 2200; nb.Q.value = 1.2;
	const ng = ac.createGain(); ng.gain.setValueAtTime(0.0001, t0);
	n.connect(nb).connect(ng).connect(out);
	o.start(t0); lfo.start(t0); n.start(t0);
	let stopped = false;
	return {
		update(t, flow, depthFrac) {
			if (stopped) return;
			const out = flow > 0, a = Math.min(1, Math.abs(flow));   // flow normalised: 1 = full-speed squeeze
			const k = Math.min(1, Math.max(0, (a - 0.06) / 0.44)), on = k * k * (3 - 2 * k);   // silent when the air stops
			// air out: pitch rises with flow and with pressure (depth); air in: lower, breathier, quieter
			const f = out ? 900 + 1000 * a + 300 * depthFrac : 600 + 450 * a;
			const tone = on * (out ? 0.30 : 0.16) * (0.6 + 0.4 * Math.min(1, depthFrac * 1.6 + 0.2));
			const air = on * (out ? 0.02 : 0.04);
			o.frequency.setTargetAtTime(f, t, 0.012);
			bp.frequency.setTargetAtTime(out ? 1750 : 1150, t, 0.02);
			g.gain.setTargetAtTime(Math.max(0.0001, tone), t, on > 0 ? 0.008 : 0.02);
			ng.gain.setTargetAtTime(Math.max(0.0001, air), t, 0.012);
		},
		stop(t) {
			if (stopped) return; stopped = true;
			g.gain.setTargetAtTime(0.0001, t, 0.015); ng.gain.setTargetAtTime(0.0001, t, 0.015);
			o.stop(t + 0.12); lfo.stop(t + 0.12); n.stop(t + 0.12);
		},
	};
}

// ---------------------------------------------------------------- the squeeze state: spring + gesture
// One gesture: down(point, normal) -> held (depth ramps up) -> up() -> under-damped spring-back.
export function createSqueeze({ renderer, cam, duckMesh, getView, getAudio }) {
	const geo = duckMesh.geometry; geo.computeBoundingBox();
	const bb = geo.boundingBox;
	const U = {
		uDP: { value: new THREE.Vector3() }, uDN: { value: new THREE.Vector3(0, 1, 0) }, uAx: { value: new THREE.Vector3(0, -1, 0) },
		uPiv: { value: new THREE.Vector3(BODY_C.x, bb.min.y, BODY_C.z) }, uLean: { value: new THREE.Vector3() }, uSc: { value: new THREE.Vector3(1, 1, 1) },
		uDD: { value: 0 }, uDR: { value: SQ.radius }, uRt: { value: SQ.tipRadius }, uDMax: { value: SQ.localDepth }, uC: { value: 0 },
		uNeckY: { value: NECK_Y }, uTopY: { value: bb.max.y }, uDOcc: { value: SQ.occlusion },
	};
	geo.setAttribute('aStiff', new THREE.BufferAttribute(computeStiffness(geo), 1));
	// press amount x (0..1, negative in the jelly overshoot) -> the dent, the body compression and the head lean
	const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3();
	function setPress(P, N, x) {
		U.uDP.value.copy(P); U.uDN.value.copy(N);
		U.uDD.value = SQ.localDepth * (1 - stiffAt(P.x, P.y, P.z)) * (x > 0 ? x : 0.25 * x);
		const head = THREE.MathUtils.smoothstep(P.y, NECK_Y, NECK_Y + 0.008) * THREE.MathUtils.smoothstep(P.x, -0.008, 0.002);
		// compression axis a: into the body, bent a little towards its centre; split into a vertical squash and a
		// horizontal squeeze along a's horizontal part; each widens the other two directions by half (volume-ish)
		tmpA.copy(N).negate().multiplyScalar(0.8); tmpB.copy(BODY_C).sub(P).normalize().multiplyScalar(0.2); tmpA.add(tmpB).normalize();
		const c = SQ.compress * (1 - 0.55 * head) * x;   // a head press: the body follows a little
		// the duck rests on the floor: any downward part of the press squashes it against the floor; the sideways part
		// squeezes less (a real duck would partly slide or tip instead)
		const cv = c * Math.max(0, -tmpA.y), ch = c * 0.6 * (1 - Math.abs(tmpA.y));
		tmpB.set(tmpA.x, 0, tmpA.z); if (tmpB.lengthSq() < 1e-8) tmpB.set(1, 0, 0); tmpB.normalize(); U.uAx.value.copy(tmpB);
		U.uSc.value.set(1 - ch + cv / 2, 1 + ch / 2 + cv / 2, 1 - cv + ch / 2);
		U.uC.value = c;
		tmpA.set(P.x - HEAD_C.x, 0, P.z - HEAD_C.z); const l = tmpA.length();
		U.uLean.value.copy(l > 1e-6 ? tmpA.multiplyScalar(1 / l) : tmpA.set(0, 0, 0)).multiplyScalar(SQ.lean * (1 - head) * x);
	}

	// ------------------------------------------------ GPU pick (1x1, float RGBA: object xyz + packed normal)
	const floatOK = renderer.extensions.has('EXT_color_buffer_float');
	const pickRT = new THREE.WebGLRenderTarget(1, 1, { type: floatOK ? THREE.FloatType : THREE.HalfFloatType, depthBuffer: true });
	const pickMat = new THREE.ShaderMaterial({
		uniforms: { uPass: { value: 0 } },
		vertexShader: `varying vec3 vP; varying vec3 vN; void main() { vP = position; vN = normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
		fragmentShader: `uniform float uPass; varying vec3 vP; varying vec3 vN;
		vec2 oct(vec3 n) { n /= (abs(n.x) + abs(n.y) + abs(n.z)); vec2 p = n.z >= 0.0 ? n.xy : (1.0 - abs(n.yx)) * vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0); return p * 0.5 + 0.5; }
		void main() {
			vec3 n = normalize(vN);
			if (uPass < 0.5) { vec2 o = floor(oct(n) * 4095.0 + 0.5); gl_FragColor = vec4(vP, o.x * 4096.0 + o.y + 1.0); }   // float path: one pass
			else if (uPass < 1.5) gl_FragColor = vec4(vP * 10.0, 1.0);   // half path, pass 1: position (dm)
			else gl_FragColor = vec4(n, 1.0);                             // half path, pass 2: normal
		}`,
	});
	const pickScene = new THREE.Scene(), pickMesh = new THREE.Mesh(geo, pickMat); pickMesh.matrixAutoUpdate = false; pickScene.add(pickMesh);
	const pickCam = new THREE.PerspectiveCamera();
	const buf = new Float32Array(4), hbuf = new Uint16Array(4);
	const half = (h) => { const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff; return e === 0 ? s * f * 2 ** -24 : e === 31 ? NaN : s * (1 + f / 1024) * 2 ** (e - 15); };
	const unoct = (u, v) => { let x = u * 2 - 1, y = v * 2 - 1; const z = 1 - Math.abs(x) - Math.abs(y); if (z < 0) { const ox = x; x = (1 - Math.abs(y)) * Math.sign(ox || 1); y = (1 - Math.abs(ox)) * Math.sign(y || 1); } return new THREE.Vector3(x, y, z).normalize(); };
	// x, y in CSS px of the full viewport; returns { p, n, world } in duck object space, or null
	function pick(x, y) {
		if (!duckMesh.visible || !duckMesh.parent || !duckMesh.parent.visible) return null;
		const { vw, vh } = getView();
		duckMesh.updateWorldMatrix(true, false); pickMesh.matrix.copy(duckMesh.matrixWorld); pickMesh.matrixWorld.copy(duckMesh.matrixWorld);
		pickCam.copy(cam); const v = cam.view;
		pickCam.setViewOffset(vw, vh, (v && v.enabled ? v.offsetX : 0) + x, (v && v.enabled ? v.offsetY : 0) + y, 1, 1);
		pickCam.updateProjectionMatrix();
		const prevRT = renderer.getRenderTarget(), prevClear = renderer.getClearColor(new THREE.Color()), prevA = renderer.getClearAlpha();
		renderer.setRenderTarget(pickRT); renderer.setClearColor(0x000000, 0);
		let res = null;
		const pass = (k) => { pickMat.uniforms.uPass.value = k; renderer.clear(); renderer.render(pickScene, pickCam); };
		if (floatOK) {
			pass(0); renderer.readRenderTargetPixels(pickRT, 0, 0, 1, 1, buf);
			if (buf[3] > 0.5) { const w = Math.round(buf[3]) - 1; res = { p: new THREE.Vector3(buf[0], buf[1], buf[2]), n: unoct(Math.floor(w / 4096) / 4095, (w % 4096) / 4095) }; }
		} else {
			pass(1); renderer.readRenderTargetPixels(pickRT, 0, 0, 1, 1, hbuf);
			if (half(hbuf[3]) > 0.5) {
				const p = new THREE.Vector3(half(hbuf[0]), half(hbuf[1]), half(hbuf[2])).multiplyScalar(0.1);
				pass(2); renderer.readRenderTargetPixels(pickRT, 0, 0, 1, 1, hbuf);
				res = { p, n: new THREE.Vector3(half(hbuf[0]), half(hbuf[1]), half(hbuf[2])).normalize() };
			}
		}
		renderer.setRenderTarget(prevRT); renderer.setClearColor(prevClear, prevA);
		if (res) res.world = res.p.clone().applyMatrix4(duckMesh.matrixWorld);
		return res;
	}

	// ------------------------------------------------ spring + gesture
	const S = {
		held: false, heldT: 0, D: 0, vD: 0, target: new THREE.Vector3(), targetN: new THREE.Vector3(0, 1, 0), P: new THREE.Vector3(), N: new THREE.Vector3(0, 1, 0),
		voice: null, demo: false, gestures: 0, lastFlow: 0, active: false,
	};
	function down(hit, { demo = false } = {}) {
		S.held = true; S.heldT = 0; S.demo = demo; S.active = true;
		S.target.copy(hit.p); S.targetN.copy(hit.n);
		if (S.D < 1e-5) { S.P.copy(hit.p); S.N.copy(hit.n); }
		// the first frame after the press already shows a dent (0.6 mm), the rest ramps up
		S.D = Math.max(S.D, 0.0006); S.vD = Math.max(S.vD, SQ.maxDepth / SQ.ramp);
		if (!demo) {
			const ac = getAudio();
			if (ac) { if (S.voice) S.voice.stop(ac.currentTime); S.voice = createVoice(ac, ac.currentTime, ac.destination); S.voiceT = 0; }
			S.gestures++;
		}
	}
	function move(hit) { if (S.held && hit) { S.target.copy(hit.p); S.targetN.copy(hit.n); } }
	function up() { S.held = false; }
	// spring step (fixed 1/240 s substeps)
	function step(dt) {
		if (!S.active) return;
		let left = dt;
		const prevD = S.D;
		while (left > 1e-9) {
			const h = Math.min(left, 1 / 240); left -= h;
			if (S.held) S.heldT += h;
			const T = S.held ? SQ.maxDepth * (1 - Math.exp(-S.heldT / SQ.ramp)) : 0;
			const w = S.held ? 34 : 38, z = S.held ? 0.9 : 0.20;   // held: follows the ramp; released: a jelly wobble, 2 swings in ~330 ms
			const a = -w * w * (S.D - T) - 2 * z * w * S.vD;
			S.vD += a * h; S.D += S.vD * h;
		}
		// the dent follows the pointer quickly but never jumps
		const k = 1 - Math.exp(-dt * 28);
		S.P.lerp(S.target, k); S.N.lerp(S.targetN, k).normalize();
		setPress(S.P, S.N, S.D / SQ.maxDepth);
		// air flow from the depth rate (1 = the speed of a fresh squeeze), only while the dent is inward
		const flow = dt > 0 ? (S.D - prevD) / dt / (SQ.maxDepth / SQ.ramp) : 0;
		S.lastFlow = flow;
		if (S.voice) {
			const ac = getAudio();
			const f = S.D > 0.0002 ? flow : 0;
			S.voice.update(ac.currentTime, f, Math.max(0, S.D / SQ.maxDepth));
			if (!S.held && S.D <= 0) { S.voice.stop(ac.currentTime); S.voice = null; }   // the inhale ends when the dent is out
		}
		if (!S.held && Math.abs(S.D) < 1e-5 && Math.abs(S.vD) < 1e-4) {
			S.active = false; S.D = S.vD = 0; setPress(S.P, S.N, 0); U.uLean.value.set(0, 0, 0);
		}
	}
	return { U, S, pick, down, move, up, step };
}
