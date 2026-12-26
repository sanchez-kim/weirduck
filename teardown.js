// TEARDOWN: the split duck (two hollow halves and the squeaker). Loaded lazily after the hero is interactive.
// Light: base colour black, emissive = mix(closed light map * k_closed, open light map * k_open, s) with the same Fresnel
// correction as the solid duck; reflections stay live from studio.hdr. Motion (scene.json teardown.pose): each half
// swings about a pivot at the tail tip and then slides sideways, both linear in s; the squeaker lifts 8 mm.
import { buildSqueak } from './squeaksynth.js';
import * as THREE from 'three';

export function createTeardown({ renderer, scene, camera, parent, solidRoot, S, floorMat, loadGLTF, asset }) {
	const T = S.teardown, T2 = S.teardown_v2, poseCfg = T.pose, parts = poseCfg.parts, SQ = T2.squeaker;
	const pivot = new THREE.Vector3(...poseCfg.pivot_gltf_yup);
	const state = { ready: false, loading: false, s: 0, sTarget: 0, group: null, meshes: {}, hover: false, squash: -1, squashT: 0 };
	let mat = null, lmOpen = null;
	// inner and cut faces (roughness > 0.5 in the atlas) sit inside a cavity: the live environment reflection has no occlusion
	// there and reads as a grey sheen, so it is scaled down on those faces (uInnerSpec)
	const uni = { uLmOpen: { value: null }, uKc: { value: T.lightmaps.closed.k }, uKo: { value: T2.shell_lightmap_open_v2.k }, uS: { value: 0 }, uInnerSpec: { value: 0.25 } };
	state.uni = uni;

	async function load() {
		if (state.loading) return; state.loading = true;
		const tl = new THREE.TextureLoader();
		const tex = (url, cs) => new Promise((res, rej) => tl.load(url, (t) => { t.colorSpace = cs; t.flipY = false; t.anisotropy = renderer.capabilities.getMaxAnisotropy(); res(t); }, undefined, rej));
		const [gltf, sqGltf, nrm, orm, lmC, lmO, floorOpen, sqN, sqO, sqL] = await Promise.all([
			loadGLTF(asset('duck_split_draco.glb')), loadGLTF(asset('squeaker_v3_draco.glb')),
			tex(asset('duck_split_normal_v3_2k.webp'), THREE.NoColorSpace), tex(asset('duck_split_orm_v2_2k.webp'), THREE.NoColorSpace),
			tex(asset('duck_split_lightmap_closed.webp'), THREE.SRGBColorSpace), tex(asset('duck_split_lightmap_open_v2.webp'), THREE.SRGBColorSpace),
			new Promise((res, rej) => tl.load(asset('duck_split_floor_open_v2.webp'), (t) => { t.colorSpace = THREE.NoColorSpace; t.flipY = true; res(t); }, undefined, rej)),
			// the squeaker's own maps
			tex(asset('squeaker_normal_v4.webp'), THREE.NoColorSpace), tex(asset('squeaker_orm_v4.webp'), THREE.NoColorSpace), tex(asset('squeaker_lightmap_open_v4.webp'), THREE.SRGBColorSpace),
		]);
		lmOpen = lmO; uni.uLmOpen.value = lmO;
		mat = new THREE.MeshPhysicalMaterial({
			color: 0x000000, normalMap: nrm, aoMap: orm, roughnessMap: orm, roughness: 1.0, metalness: 0.0, ior: S.principled.ior,
			specularIntensity: 1.0, envMapIntensity: 1.0, emissive: 0xffffff, emissiveMap: lmC, emissiveIntensity: 1.0,
		});
		mat.onBeforeCompile = (sh) => {
			Object.assign(sh.uniforms, uni);
			sh.fragmentShader = sh.fragmentShader
				.replace('#include <common>', '#include <common>\nuniform sampler2D uLmOpen; uniform float uKc, uKo, uS, uInnerSpec;')
				.replace('#include <aomap_fragment>', `#include <aomap_fragment>
	reflectedLight.indirectSpecular *= mix( 1.0, uInnerSpec, smoothstep( 0.4, 0.55, roughnessFactor ) );`)
				.replace('#include <emissivemap_fragment>', `
	// light map cross-fade: closed (k_closed) -> open (k_open) with the opening
	totalEmissiveRadiance = mix( texture2D( emissiveMap, vEmissiveMapUv ).rgb * uKc, texture2D( uLmOpen, vEmissiveMapUv ).rgb * uKo, uS );`)
				.replace('#include <lights_fragment_begin>', `#include <lights_fragment_begin>
	{ float NoV = saturate( dot( nonPerturbedNormal, geometryViewDir ) ); totalEmissiveRadiance *= ( 1.0 - ( 0.04 + 0.96 * pow( 1.0 - NoV, 5.0 ) ) ) / 0.96; }`);
		};
		// the squeaker: hidden inside the closed duck, so it only carries the open light map
		const sqMat = new THREE.MeshPhysicalMaterial({
			color: 0x000000, normalMap: sqN, aoMap: sqO, roughnessMap: sqO, roughness: 1.0, metalness: 0.0, ior: S.principled.ior,
			specularIntensity: 1.0, envMapIntensity: 1.0, emissive: 0xffffff, emissiveMap: sqL, emissiveIntensity: SQ.lightmap_open.k,
		});
		sqMat.onBeforeCompile = (sh) => {
			sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_begin>', `#include <lights_fragment_begin>
	{ float NoV = saturate( dot( nonPerturbedNormal, geometryViewDir ) ); totalEmissiveRadiance *= ( 1.0 - ( 0.04 + 0.96 * pow( 1.0 - NoV, 5.0 ) ) ) / 0.96; }`);
		};
		const g = new THREE.Group(); g.position.copy(solidRoot.position);   // same place as the solid duck inside the rig
		gltf.scene.traverse((o) => { if (o.isMesh) { o.material = mat; o.renderOrder = 2; } });
		for (const name of ['half_L', 'half_R']) {
			const o = gltf.scene.getObjectByName(name);
			const mesh = o.isMesh ? o : o.getObjectByProperty('isMesh', true);
			state.meshes[name] = { node: o, mesh, closedPos: o.position.clone(), closedQuat: o.quaternion.clone() };
		}
		gltf.scene.getObjectByName('squeaker').visible = false;   // the separate, more detailed squeaker replaces it
		let sqMesh = null; sqGltf.scene.traverse((o) => { if (o.isMesh && !sqMesh) sqMesh = o; });
		sqMesh.material = sqMat; sqMesh.renderOrder = 2;
		const sqNode = sqGltf.scene.getObjectByName('squeaker') || sqMesh;
		state.meshes.squeaker = { node: sqNode, mesh: sqMesh };
		g.add(gltf.scene); g.add(sqGltf.scene); g.visible = false; parent.add(g);
		state.group = g;
		floorMat.uniforms.uRatioOpen.value = floorOpen;
		// upload textures and compile now, so the first visible frame does not stall
		for (const t of [nrm, orm, lmC, lmO, floorOpen, sqN, sqO, sqL]) renderer.initTexture(t);
		g.visible = true; await renderer.compileAsync(scene, camera); g.visible = false;   // shader ready before the swap (no hitch)
		state.ready = true;
	}

	const q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), tmp = new THREE.Vector3();
	const SQ_OPEN = new THREE.Vector3(...SQ.open_position_gltf_yup), SQ_QOPEN = new THREE.Quaternion(...SQ.open_quaternion_gltf_xyzw).normalize();
	function applyPose(s) {
		for (const name of ['half_L', 'half_R']) {
			const m = state.meshes[name], cfg = parts[name];
			const yaw = THREE.MathUtils.degToRad(cfg.open_yaw_deg) * s;
			// open matrix = T(t) * T(pivot) * R(yaw) * T(-pivot); t = open position - (pivot - R(full yaw) pivot)
			const qFull = new THREE.Quaternion().setFromAxisAngle(up, THREE.MathUtils.degToRad(cfg.open_yaw_deg));
			const tFull = new THREE.Vector3(...cfg.open_position_gltf_yup).sub(pivot.clone().sub(pivot.clone().applyQuaternion(qFull)));
			q.setFromAxisAngle(up, yaw);
			const p = pivot.clone().sub(tmp.copy(pivot).applyQuaternion(q)).addScaledVector(tFull, s);
			m.node.position.copy(m.closedPos).add(p);
			m.node.quaternion.copy(q).multiply(m.closedQuat);
		}
		// the squeaker drops out of its seat and tips onto the floor: straight line plus a 3 mm lift in the middle (so the
		// tilting flange never dips into the floor or a shell), rotation by slerp from identity to the open quaternion
		const sq = state.meshes.squeaker.node;
		sq.position.set(...SQ.closed_seat_gltf_yup).lerp(SQ_OPEN, s); sq.position.y += 0.003 * Math.sin(Math.PI * s);
		sq.quaternion.identity().slerp(SQ_QOPEN, s);
	}

	// ---------------------------------------------------------------- the squeak (WebAudio, only after a user gesture)
	// buildSqueak() (squeaksynth.js) is the whole graph
	let ac = null;
	// iOS: the context must be created or resumed inside a gesture handler WebKit trusts (touchend/click); a one-sample
	// silent buffer completes the unlock. A squeak scheduled while the context is still suspended plays once it resumes.
	function unlockAudio() {
		ac = ac || new (window.AudioContext || window.webkitAudioContext)();
		if (ac.state !== 'running') ac.resume();
		const b = ac.createBuffer(1, 1, ac.sampleRate), src = ac.createBufferSource(); src.buffer = b; src.connect(ac.destination); src.start(0);
	}
	function squeak() {
		ac = ac || new (window.AudioContext || window.webkitAudioContext)();
		if (ac.state !== 'running') ac.resume();
		buildSqueak(ac, ac.currentTime + 0.005);
		state.squash = 0;
	}

	const ray = new THREE.Raycaster();
	return {
		state, load, squeak,
		// sTarget from scroll; s follows it, but only once the assets are in (until then the solid duck stays, closed)
		update(sTarget, dt, solidMesh) {
			state.sTarget = sTarget;
			if (!state.ready) { state.s = 0; solidMesh.visible = true; floorMat.uniforms.uOpen.value = 0; return; }
			state.s += (sTarget - state.s) * (1 - Math.exp(-dt * 10));
			if (Math.abs(state.s - sTarget) < 1e-4) state.s = sTarget;
			const open = sTarget > 0 || state.s > 1e-4;
			state.group.visible = open; solidMesh.visible = !open;
			uni.uS.value = state.s; floorMat.uniforms.uOpen.value = open ? state.s : 0;
			applyPose(state.s);
			// squash: 0.9 in 80 ms, back in 160 ms
			const sq = state.meshes.squeaker.node;
			if (state.squash >= 0) {
				state.squash += dt;
				const a = state.squash < 0.08 ? state.squash / 0.08 : Math.max(0, 1 - (state.squash - 0.08) / 0.16);
				sq.scale.set(1 + 0.04 * a, 1 - 0.1 * a, 1 + 0.04 * a);
				if (state.squash > 0.24) { state.squash = -1; sq.scale.set(1, 1, 1); }
			}
		},
		hitSqueaker(ndcX, ndcY, cam) {
			if (!state.ready || !state.group.visible) return false;
			ray.setFromCamera(new THREE.Vector2(ndcX, ndcY), cam);
			return ray.intersectObject(state.meshes.squeaker.mesh, false).length > 0;
		},
		unlockAudio, audioState: () => (ac ? ac.state : 'none'),
		prepareAudio() { if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)(); },   // pay the construction early (stays suspended)
		getAudio() { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); if (ac.state !== 'running') ac.resume(); return ac; },
		squeakerScreen(cam, vw, vh) {   // screen box of the squeaker (for the signal)
			if (!state.ready) return null;
			const b = new THREE.Box3().setFromObject(state.meshes.squeaker.mesh), pts = [];
			for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [b.min.z, b.max.z]) { const p = new THREE.Vector3(x, y, z).project(cam); pts.push([(p.x + 1) / 2 * vw, (1 - p.y) / 2 * vh]); }
			const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
			return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
		},
	};
}
