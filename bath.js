// BATH: the duck in the water scene answers the visitor's hand. Cheap rigid-body state on the water plane (position,
// velocity, yaw, yaw rate), a buoyancy law for the height (hollow vinyl: submerged depth / draft = force / weight),
// pitch/roll springs, all stepped at the water simulation's fixed 120 Hz (frame-rate independent, deterministic).
// It writes ripples into the existing heightfield simulation (wake, bounces, dunk ring, splash, bubble pops) and owns
// a few bubbles (under water, so the water pass refracts and tints them) and droplets (above water).
import * as THREE from 'three';

export const BATH = {
	DUCK_H: 0.0708,           // m
	HALF_LEN: 0.047,          // m, bill to centre (screen bounds use a sphere of this radius)
	G: 9.81,
	dragLin: 1.4,             // 1/s: water drag on a sliding duck (a flick slides ~0.2-0.3 m)
	restitution: 0.55,        // bounce off the edge of the visible water
	maxSpeed: 1.1,            // m/s
	holdK: 220, holdZeta: 0.85,   // the hand: a stiff, near-critical spring from the duck to the pointer target
	dunkK: 600,               // the hand pushing down (plus exactly the buoyancy it has to beat)
	vertDamp: 2.8, vertQuad: 25.0, addedMass: 0.35,   // vertical: buoyancy / (1 + added water mass) and light drag: pops ~18 mm over rest, 3-4 bobs in ~2 s
	tiltW: 2 * Math.PI / 0.6, tiltZeta: 0.11, tiltMax: 8 * Math.PI / 180,
	yawK: 60, yawZeta: 0.9,
	longPressMs: 380, longPressPx: 9,
};

export function createBath({ scene, duckRig, DRAFT, addDrop, rand }) {
	const B = BATH;
	const S = {
		x: 0, z: 0, vx: 0, vz: 0, yaw: 0, wy: 0, s: 0, vs: 0,     // s = how far below the rest height (m, + = deeper)
		pitch: 0, wp: 0, roll: 0, wr: 0,
		t: 0, lastBounce: -1, mode: 'float', target: null, grabOff: [0, 0], pressT: 0, pressMoved: false, dunkT: 0,
		home: true, bounds: null, wake: 0, tilt: [0, 0], lastAcc: [0, 0], under: 0,
		grabs: 0, drags: 0, dunks: 0, bounces: 0, splashes: 0, events: [],
	};
	const fwd = () => [Math.cos(S.yaw), -Math.sin(S.yaw)];   // local +x (the bill) on the water plane, yaw CCW from above
	const submerged = () => Math.min(B.DUCK_H, Math.max(0, DRAFT + S.s));

	// ------------------------------------------------ bubbles (under water) and droplets (above)
	const NB = 24, ND = 20;
	const bub = Array.from({ length: NB }, () => ({ on: false, x: 0, y: 0, z: 0, vy: 0, r: 0, ph: 0 }));
	const drp = Array.from({ length: ND }, () => ({ on: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, r: 0 }));
	const bubGeo = new THREE.BufferGeometry();
	bubGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(NB * 3), 3));
	bubGeo.setAttribute('aR', new THREE.BufferAttribute(new Float32Array(NB), 1));
	const bubMat = new THREE.ShaderMaterial({
		uniforms: { uScale: { value: 800 } },
		vertexShader: `attribute float aR; varying float vR; uniform float uScale;
			void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vR = aR; gl_PointSize = max(1.0, aR * uScale / -mv.z); gl_Position = projectionMatrix * mv; }`,
		// an air bubble: a bright thin rim and a small highlight, see-through inside (linear HDR, the post pass tone maps)
		fragmentShader: `varying float vR;
			void main() { vec2 p = gl_PointCoord * 2.0 - 1.0; float r = length(p); if (r > 1.0 || vR <= 0.0) discard;
				float rim = smoothstep(0.55, 0.95, r) * (1.0 - smoothstep(0.95, 1.0, r));
				float hi = 1.0 - smoothstep(0.0, 0.28, length(p - vec2(-0.35, -0.35)));
				gl_FragColor = vec4(vec3(0.42, 0.45, 0.48) * (rim * 0.6 + hi * 1.3), clamp(rim * 0.6 + hi * 0.9, 0.0, 1.0)); }`,
		transparent: true, depthWrite: false, depthTest: true,
	});
	const bubPts = new THREE.Points(bubGeo, bubMat); bubPts.frustumCulled = false; bubPts.renderOrder = 4; scene.add(bubPts);
	// droplets: small bright dots with a short trail along their flight (a streak), no outline; they catch the key light
	const DT = 3;   // points per droplet: the drop and two trail points behind it
	const drGeo = new THREE.BufferGeometry();
	drGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ND * DT * 3), 3));
	drGeo.setAttribute('aR', new THREE.BufferAttribute(new Float32Array(ND * DT), 1));
	drGeo.setAttribute('aA', new THREE.BufferAttribute(new Float32Array(ND * DT), 1));
	const drMat = new THREE.ShaderMaterial({
		uniforms: { uScale: bubMat.uniforms.uScale },
		vertexShader: `attribute float aR, aA; varying float vR, vA; uniform float uScale;
			void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vR = aR; vA = aA; gl_PointSize = max(1.5, aR * uScale / -mv.z); gl_Position = projectionMatrix * mv; }`,
		fragmentShader: `varying float vR, vA;
			void main() { vec2 p = gl_PointCoord * 2.0 - 1.0; float r2 = dot(p, p); if (r2 > 1.0 || vR <= 0.0) discard;
				float core = exp(-r2 * 3.5); gl_FragColor = vec4(vec3(1.6, 1.62, 1.6) * core * vA, core * vA); }`,
		transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending,
	});
	const drops = new THREE.Points(drGeo, drMat); drops.frustumCulled = false; drops.renderOrder = 4; scene.add(drops);
	const m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), v3 = new THREE.Vector3(), s3 = new THREE.Vector3();

	function emitBubble(H) {
		const b = bub.find((x) => !x.on); if (!b) return;
		// air escapes round the hull, mostly from the tail end and the underside
		const [fx, fz] = fwd(), a = rand() * Math.PI * 2, rr = 0.012 + rand() * 0.02;
		b.on = true; b.x = S.x - fx * 0.02 + Math.cos(a) * rr; b.z = S.z - fz * 0.02 + Math.sin(a) * rr;
		b.y = H - S.s - DRAFT + 0.01 + rand() * 0.03; b.vy = 0.12 + rand() * 0.1; b.r = 0.0012 + rand() * 0.0022; b.ph = rand() * 6.28;
	}
	function splash(H, power) {
		addDrop(S.x, S.z, 1.6 * power, 0.028);
		const n = Math.round(9 + 9 * Math.min(1, power));
		for (let i = 0; i < n; i++) {
			const d = drp.find((x) => !x.on); if (!d) break;
			const a = rand() * Math.PI * 2, sp = (0.25 + rand() * 0.45) * Math.min(1.2, 0.5 + power);
			d.on = true; d.x = S.x + Math.cos(a) * 0.03; d.z = S.z + Math.sin(a) * 0.025; d.y = H + 0.004;
			d.vx = Math.cos(a) * sp * 0.5; d.vz = Math.sin(a) * sp * 0.5; d.vy = 0.55 + rand() * 0.6; d.r = 0.0011 + rand() * 0.0012;   // up to ~6 cm, back in < 0.25 s
		}
		S.splashes++; S.events.push(['splash', +power.toFixed(2)]);
	}

	// ------------------------------------------------ input (scroll.js maps pointers to points on the water plane)
	function grab(pw) {   // pw = [x, z] on the water plane under the pointer
		S.mode = 'hold'; S.target = pw.slice(); S.grabOff = [S.x - pw[0], S.z - pw[1]]; S.pressT = 0; S.pressMoved = false; S.dunkT = 0;
		S.grabs++; S.events.push(['grab']);
	}
	function move(pw, movedPx) {
		if (S.mode === 'float') return;
		S.target = pw.slice();
		if (movedPx > B.longPressPx) { if (!S.pressMoved && S.mode === 'hold') { S.drags++; S.events.push(['drag']); } S.pressMoved = true; }
	}
	function release() {
		if (S.mode === 'float') return;
		const wasDunk = S.mode === 'dunk';
		S.mode = 'float'; S.target = null;
		const sp = Math.hypot(S.vx, S.vz);
		if (sp > B.maxSpeed) { S.vx *= B.maxSpeed / sp; S.vz *= B.maxSpeed / sp; }
		S.events.push([wasDunk ? 'release-under' : 'release', +sp.toFixed(3)]);
	}

	// ------------------------------------------------ one fixed step
	let popArmed = false, wasUnder = false;
	function step(h, { active, H, nudge }) {
		const tiltA = S.tilt;
		if (!active) {   // the scene is away: glide home (rest pose), so the next camera move starts from a known pose
			if (S.mode !== 'float') release();
			const k = 1 - Math.exp(-h * 2.2);
			S.x -= S.x * k; S.z -= S.z * k; S.vx = S.vz = 0;
			S.yaw -= wrap(S.yaw) * k; S.wy = 0; S.yaw = wrap(S.yaw);
			S.s -= S.s * k; S.vs = 0; S.pitch -= S.pitch * k; S.roll -= S.roll * k; S.wp = S.wr = 0;
			S.home = Math.abs(S.x) + Math.abs(S.z) < 1e-4 && Math.abs(S.yaw) < 1e-3;
			for (const b of bub) b.on = false; for (const d of drp) d.on = false;
			return;
		}
		S.home = false; S.t += h;
		// hold / dunk timing
		if (S.mode === 'hold') {
			S.pressT += h;
			if (!S.pressMoved && S.pressT * 1000 > B.longPressMs) { S.mode = 'dunk'; S.dunks++; S.events.push(['dunk']); }
		}
		if (S.mode === 'dunk') S.dunkT += h;
		// horizontal
		let ax = 0, az = 0;
		if (S.mode !== 'float' && S.target) {
			const tx = S.target[0] + S.grabOff[0], tz = S.target[1] + S.grabOff[1];
			const k = B.holdK, c = 2 * B.holdZeta * Math.sqrt(k);
			ax += -k * (S.x - tx) - c * S.vx; az += -k * (S.z - tz) - c * S.vz;
		} else { ax -= B.dragLin * S.vx; az -= B.dragLin * S.vz; }
		ax += tiltA[0]; az += tiltA[1];   // a tilted bath: the duck drifts downhill
		if (nudge) { S.vx += nudge[0]; S.vz += nudge[1]; S.wy += nudge[2] || 0; }
		S.vx += ax * h; S.vz += az * h; S.x += S.vx * h; S.z += S.vz * h;
		S.x = THREE.MathUtils.clamp(S.x, -0.2, 0.2); S.z = THREE.MathUtils.clamp(S.z, -0.2, 0.2);   // the simulated water
		S.lastAcc = [ax, az];
		// edges of the visible water (scroll.js gives the gradient of the screen coordinates on the plane)
		if (S.bounds) {
			const hit = S.bounds(S.x, S.z);
			if (hit) {
				const [nx, nz, pushRaw] = hit, vn = S.vx * nx + S.vz * nz, push = Math.min(pushRaw, 0.015);   // at most 15 mm per step (a far-off duck has a weak screen gradient)
				S.x -= nx * push; S.z -= nz * push;
				if (vn > 0) {
					// below 0.12 m/s (a duck leaning on the wall under tilt, or a held duck) it is resting contact: it stops, no
					// bounce, no ripple; faster, it bounces with a ring
					const bounce = S.mode === 'float' && vn > 0.12;
					S.vx -= (1 + (bounce ? B.restitution : 0)) * vn * nx; S.vz -= (1 + (bounce ? B.restitution : 0)) * vn * nz;
					if (bounce && S.t - S.lastBounce > 0.15) {
						S.lastBounce = S.t;
						addDrop(S.x + nx * B.HALF_LEN * 0.8, S.z + nz * B.HALF_LEN * 0.8, Math.min(1.4, vn * 3.2), 0.012);
						S.wr += (rand() - 0.5) * vn * 6; S.wp += (rand() - 0.5) * vn * 6; S.wy += (rand() - 0.5) * vn * 10;
						S.bounces++; S.events.push(['bounce', +vn.toFixed(3)]);
					}
				}
			}
		}
		// yaw: turn the bill into the direction of travel (only when it really travels), else drift to a stop
		const sp = Math.hypot(S.vx, S.vz);
		if (sp > 0.03) {
			const want = Math.atan2(-S.vz, S.vx), e = wrap(want - S.yaw) * Math.min(1, (sp - 0.03) / 0.08);
			S.wy += (B.yawK * e - 2 * B.yawZeta * Math.sqrt(B.yawK) * S.wy) * h;
		} else S.wy *= Math.exp(-h * (S.mode === 'float' ? 0.55 : 3));   // a floating duck keeps turning slowly
		S.yaw = wrap(S.yaw + S.wy * h);
		// vertical: buoyancy of the hollow duck, the hand in a dunk, water drag; free fall above the water
		const d = submerged();
		let as = d > 0 ? -B.addedMass * B.G * (d / DRAFT - 1) : B.G;
		if (d > 0) as -= (B.vertDamp * S.vs + B.vertQuad * S.vs * Math.abs(S.vs)) * (d / B.DUCK_H + 0.35);
		if (S.mode === 'dunk') {
			const sT = Math.min(B.DUCK_H - DRAFT + 0.005, S.dunkT * 0.2);   // pushed under over ~0.35 s, just enough to cover the head (top 5 mm below)
			as += B.addedMass * B.G * (d / DRAFT - 1) + B.dunkK * (sT - S.s) - 2 * 0.9 * Math.sqrt(B.dunkK) * S.vs;   // the hand holds it against the buoyancy
		}
		S.vs += as * h; S.s += S.vs * h;
		const floorS = H - DRAFT - 0.001; if (S.s > floorS) { S.s = floorS; S.vs = Math.min(0, S.vs); }
		// under / pop-up events
		const under = DRAFT + S.s > B.DUCK_H - 0.002;
		if (under && !wasUnder) { addDrop(S.x, S.z, 1.2, 0.03); S.events.push(['under']); popArmed = true; }
		wasUnder = under; S.under = under ? Math.min(1, S.under + h * 4) : Math.max(0, S.under - h * 4);
		if (popArmed && S.mode === 'float' && S.s < 0.004 && S.vs < -0.15) {
			popArmed = false; splash(H, Math.min(1.5, -S.vs * 1.6));
			S.wp += (rand() - 0.5) * 3.2; S.wr += (rand() < 0.5 ? -1 : 1) * (1.6 + rand() * 1.6);   // it comes up crooked and wobbles
			S.wy += (rand() < 0.5 ? -1 : 1) * (0.25 + rand() * 0.2);   // and turns a little, slowly
		}
		// pitch / roll: springs, driven by acceleration in the duck's own axes (it leans back when pulled, out of a turn)
		const [fx, fz] = fwd(), aLong = ax * fx + az * fz, aSide = -ax * fz + az * fx;
		const leanP = THREE.MathUtils.clamp(-aLong * 0.0035, -0.11, 0.11), leanR = THREE.MathUtils.clamp(aSide * 0.0035 + S.wy * sp * 0.25, -0.11, 0.11);   // lean ~ acceleration, at most ~6 deg
		const w = B.tiltW, z = B.tiltZeta;
		S.wp += (-w * w * (S.pitch - leanP) - 2 * z * w * S.wp) * h; S.pitch += S.wp * h;
		S.wr += (-w * w * (S.roll - leanR) - 2 * z * w * S.wr) * h; S.roll += S.wr * h;
		S.pitch = THREE.MathUtils.clamp(S.pitch, -B.tiltMax, B.tiltMax); S.roll = THREE.MathUtils.clamp(S.roll, -B.tiltMax, B.tiltMax);
		// wake: a bow wave and a stern trough while it travels on the surface
		if (sp > 0.03 && !under) {
			S.wake += h;
			if (S.wake > 1 / 60) {
				S.wake = 0;
				const a = Math.min(3.0, sp * 14.0), sx = -fz, sz = fx;   // as strong as the pop-up rings at a brisk drag
				addDrop(S.x + fx * B.HALF_LEN * 1.05, S.z + fz * B.HALF_LEN * 1.05, a, 0.018);
				addDrop(S.x - fx * B.HALF_LEN * 0.8 + sx * 0.026, S.z - fz * B.HALF_LEN * 0.8 + sz * 0.026, a * 0.75, 0.015);   // the V: two stern corners
				addDrop(S.x - fx * B.HALF_LEN * 0.8 - sx * 0.026, S.z - fz * B.HALF_LEN * 0.8 - sz * 0.026, a * 0.75, 0.015);
				addDrop(S.x - fx * B.HALF_LEN * 1.0, S.z - fz * B.HALF_LEN * 1.0, -a * 0.6, 0.022);
			}
		}
		// bubbles and droplets
		// bubbles only while it is held under (a cloud of them left at the waterline read as a teal smear on the way up)
		if (S.mode === 'dunk' && d > B.DUCK_H * 0.6) {   // a short burst as it goes under, then a thin stream while held
			if (!S.burst) { S.burst = true; for (let i = 0; i < 9; i++) emitBubble(H); }
			if (rand() < h * 7) emitBubble(H);
		}
		if (S.mode !== 'dunk') S.burst = false;
		for (const b of bub) if (b.on) {
			b.vy = Math.min(0.26, b.vy + h * 0.35); b.y += b.vy * h; b.x += Math.sin(b.ph + b.y * 140) * 0.012 * h * 8; b.ph += h * 3;
			if (b.y + b.r > H - 0.0015) { b.on = false; addDrop(b.x, b.z, 0.12 + b.r * 60, 0.003); }   // nothing ring-shaped above the water
		}
		for (const dd of drp) if (dd.on) {
			dd.vy -= B.G * h; dd.x += dd.vx * h; dd.y += dd.vy * h; dd.z += dd.vz * h;
			if (dd.y < H && dd.vy < 0) { dd.on = false; addDrop(dd.x, dd.z, 0.25 + dd.r * 120, 0.004); }
		}
	}
	const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

	// ------------------------------------------------ pose and particles to the scene
	const qYaw = new THREE.Quaternion(), qTilt = new THREE.Quaternion(), eul = new THREE.Euler();
	function apply(H, drift) {
		duckRig.position.set(S.x + drift[0], H - S.s, S.z + drift[1]);
		qYaw.setFromAxisAngle(v3.set(0, 1, 0), S.yaw);
		eul.set(S.roll, 0, S.pitch, 'XYZ'); qTilt.setFromEuler(eul);   // roll about the duck's own x (bill), pitch about its z
		duckRig.quaternion.copy(qYaw).multiply(qTilt);
		const pa = bubGeo.attributes.position.array, ra = bubGeo.attributes.aR.array;
		bub.forEach((b, i) => { pa[i * 3] = b.x; pa[i * 3 + 1] = b.y; pa[i * 3 + 2] = b.z; ra[i] = b.on ? b.r * 2.0 : 0; });
		bubGeo.attributes.position.needsUpdate = true; bubGeo.attributes.aR.needsUpdate = true;
		const da = drGeo.attributes.position.array, dr = drGeo.attributes.aR.array, dA = drGeo.attributes.aA.array;
		drp.forEach((d, i) => {
			for (let k = 0; k < DT; k++) {   // trail points 6 ms apart along the velocity
				const j = i * DT + k, back = k * 0.006;
				da[j * 3] = d.x - d.vx * back; da[j * 3 + 1] = d.y - d.vy * back; da[j * 3 + 2] = d.z - d.vz * back;
				dr[j] = d.on ? d.r * (2.2 - k * 0.5) : 0; dA[j] = 1 - k * 0.33;
			}
		});
		drGeo.attributes.position.needsUpdate = true; drGeo.attributes.aR.needsUpdate = true; drGeo.attributes.aA.needsUpdate = true;
	}
	function setPixelScale(px) { bubMat.uniforms.uScale.value = px; }
	return { S, grab, move, release, step, apply, setPixelScale, submerged };
}
