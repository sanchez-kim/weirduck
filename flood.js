// The finale: 200 small ducks fall from above the screen and pile up. One InstancedMesh with live light (the page's studio
// environment, one key light with a shadow map) and screen-space ambient occlusion. There is no physics here: the fall is a
// recorded simulation, stored as 30 Hz positions and rotations (tex/flood/fall_*.bin) and played back.
// scroll.js sets globalThis.__floodEmbed = { stage, env, mobile, pixelRatio } and imports this file near the end of the page.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { planFlood, renderFlood, createFloodPlayer } from './floodsound.js';

const EMBED = globalThis.__floodEmbed;
// The start-up runs in small pieces, one per idle gap, so the page being scrolled never waits for it. EMBED.hurry (the
// visitor pressed already) runs the rest at once.
const breathe = async () => {
	if (!EMBED.hurry) await new Promise((r) => requestAnimationFrame(() => requestIdleCallback(r, { timeout: 300 })));
};
const N = 200, MOBILE = EMBED.mobile;
// the key's shadow map: desktop only (in iOS Safari it darkened lit surfaces too, and the occlusion pass already darkens the creases)
const SHADOW = !MOBILE;
const DEG = Math.PI / 180;
const S = await (await fetch('data/scene.json')).json();

// ---------------------------------------------------------------- renderer (alpha: the page shows through)
const stage = EMBED.stage;
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance', preserveDrawingBuffer: false });
let pixelRatio = EMBED.pixelRatio;
renderer.setPixelRatio(pixelRatio);
renderer.setClearColor(0x000000, 0);
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = S.colour.three_toneMappingExposure;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = SHADOW; renderer.shadowMap.type = THREE.PCFShadowMap;
stage.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const cam = new THREE.PerspectiveCamera(30, 1, 0.05, 20);

// light: the studio environment (reflections and soft fill) and the key softbox as one directional light (the shadow caster)
await breathe();
{   // the page's own filtered studio light, copied as numbers (filtering it again here would cost one long frame)
	const e = await EMBED.env(); await breathe();
	const t = new THREE.CubeTexture(e.faces[0], THREE.CubeReflectionMapping, THREE.ClampToEdgeWrapping, THREE.ClampToEdgeWrapping, THREE.LinearFilter, THREE.LinearMipmapLinearFilter, THREE.RGBAFormat, THREE.HalfFloatType, 1, THREE.LinearSRGBColorSpace);
	t.flipY = false; t.generateMipmaps = false; t.mipmaps = e.faces.slice(1).map((image) => ({ image })); t.needsUpdate = true; renderer.initTexture(t);
	t.mipmaps = e.faces.map((l) => ({ width: l[0].image.width, height: l[0].image.height })); t.isPMREMTexture = true; t.isRenderTargetTexture = true;   // from here on it is what PMREMGenerator returns
	scene.environment = t;
}
await breathe();
scene.environmentIntensity = 0.3;   // tuned with the key against the hero duck (with scene.environment the material's envMapIntensity is not used)
const toThree = (b) => new THREE.Vector3(b[0], b[2], -b[1]);
const keyDir = toThree(S.hdr.lights.key.centre).normalize();
const key = new THREE.DirectionalLight(0xfff4e6, 1.15);
scene.add(key, key.target);

// ---------------------------------------------------------------- the duck: a low-poly mesh with baked maps, or a placeholder
let geo, maps = null;
try {
	const g = await new GLTFLoader().loadAsync('tex/flood/duck_lod.glb');
	g.scene.traverse((o) => { if (o.isMesh && !geo) geo = o.geometry; });
	await breathe();
	const tl = new THREE.TextureLoader();
	const tex = (f, cs) => tl.loadAsync('tex/flood/' + f).then((t) => { t.colorSpace = cs; t.flipY = false; t.anisotropy = 4; return t; });
	const [base, nrm, orm] = await Promise.all([tex('duck_lod_basecolor.webp', THREE.SRGBColorSpace), tex('duck_lod_normal.webp', THREE.NoColorSpace), tex('duck_lod_orm.webp', THREE.NoColorSpace)]);
	maps = { base, nrm, orm };
	for (const t of [base, nrm, orm]) { await t.image.decode(); await breathe(); renderer.initTexture(t); await breathe(); }
} catch (e) { geo = null; }
if (!geo) geo = placeholderDuck();
function placeholderDuck() {   // ~600 triangles: body, head, bill (vertex colours)
	const part = (g, col) => { const n = g.attributes.position.count, c = new Float32Array(n * 3); for (let i = 0; i < n; i++) c.set(col, i * 3); g.setAttribute('color', new THREE.BufferAttribute(c, 3)); g.deleteAttribute('uv'); return g; };
	const body = part(new THREE.SphereGeometry(1, 16, 10).scale(0.044, 0.027, 0.027).translate(-0.004, 0.027, 0), [0.82, 0.474, 0.039]);
	const head = part(new THREE.SphereGeometry(0.018, 12, 8).translate(0.016, 0.054, 0), [0.82, 0.474, 0.039]);
	const bill = part(new THREE.SphereGeometry(1, 8, 6).scale(0.011, 0.004, 0.009).translate(0.036, 0.050, 0), [0.85, 0.166, 0.0085]);
	return mergeGeometries([body.toNonIndexed(), head.toNonIndexed(), bill.toNonIndexed()]);
}

// material: physical, plus a warm subsurface term on the environment irradiance (red and green travel further in the vinyl
// than blue) so shaded sides stay yellow
const mat = new THREE.MeshPhysicalMaterial({
	color: 0xffffff, vertexColors: !maps, map: maps?.base || null, normalMap: maps?.nrm || null, aoMap: maps?.orm || null, roughnessMap: maps?.orm || null,
	roughness: maps ? 1.0 : 0.15, metalness: 0, ior: S.principled.ior, specularIntensity: 1.0, envMapIntensity: 1.0,
});
const sssU = { uSSS: { value: 0.9 }, uSSSTint: { value: new THREE.Vector3(1, 0.66, 0.22) }, uWrap: { value: 0.35 } };
mat.onBeforeCompile = (sh) => {
	Object.assign(sh.uniforms, sssU);
	Object.assign(sh.uniforms, depthU);
	sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying float vWZ;').replace('#include <begin_vertex>', `#include <begin_vertex>
	#ifdef USE_INSTANCING
	vWZ = ( modelMatrix * instanceMatrix * vec4( transformed, 1.0 ) ).z;
	#else
	vWZ = ( modelMatrix * vec4( transformed, 1.0 ) ).z;
	#endif`);
	sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vWZ; uniform vec3 uDepthK; uniform float uSSS, uWrap; uniform vec3 uSSSTint;')
		.replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
	#if NUM_DIR_LIGHTS > 0
	{   // wrap diffuse for the key: light reaches a little past the terminator, tinted warm
		vec3 Ld = directionalLights[ 0 ].direction; float w = saturate( ( dot( normal, Ld ) + uWrap ) / ( 1.0 + uWrap ) ) - saturate( dot( normal, Ld ) );
		reflectedLight.directDiffuse += uWrap > 0.0 ? material.diffuseColor * uSSSTint * directionalLights[ 0 ].color * max( w, 0.0 ) : vec3( 0.0 );
	}
	#endif
	#if defined( USE_ENVMAP ) && defined( STANDARD )
	reflectedLight.indirectDiffuse += uSSS * material.diffuseColor * uSSSTint * iblIrradiance * RECIPROCAL_PI;
	#endif
	// a duck deep in the pile gets less of the room's light
	{ float dk = mix( uDepthK.z, 1.0, smoothstep( uDepthK.y, uDepthK.x, vWZ ) ); reflectedLight.indirectDiffuse *= dk; reflectedLight.indirectSpecular *= dk; reflectedLight.directDiffuse *= dk; reflectedLight.directSpecular *= dk; }`);
};
// depth darkening: z from the front wall (full light) to the back wall (uDepthK.z of it); set in frame()
const depthU = { uDepthK: { value: new THREE.Vector3(0.11, -0.11, 0.3) } };
const mesh = new THREE.InstancedMesh(geo, mat, N);
mesh.count = 0; mesh.frustumCulled = false; mesh.castShadow = SHADOW; mesh.receiveShadow = SHADOW;
mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
scene.add(mesh);
const shadowFloor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.45 }));   // only under the pile (sized in frame())
shadowFloor.rotation.x = -Math.PI / 2; shadowFloor.receiveShadow = SHADOW; shadowFloor.visible = SHADOW; scene.add(shadowFloor);

// ---------------------------------------------------------------- framing: the pile's box ends at the screen edges, its floor near the bottom
const BOX = { hw: 0.6, hd: 0.11 };   // half width, half depth of the pile box (m)
let vw = innerWidth, vh = innerHeight;
const lvhProbe = Object.assign(document.createElement('div'), { style: 'position:fixed;top:0;left:0;width:1px;height:100vh;height:100lvh;visibility:hidden;pointer-events:none' }); document.body.appendChild(lvhProbe);
function frame() {
	vw = innerWidth; vh = Math.max(innerHeight, document.documentElement.clientHeight, lvhProbe.offsetHeight || 0);   // the large viewport (Safari: under the toolbar too)
	const tall = vw / vh < 1;
	renderer.setPixelRatio(pixelRatio); renderer.setSize(vw, vh, false); renderer.domElement.style.width = vw + 'px'; renderer.domElement.style.height = vh + 'px';
	cam.aspect = vw / vh; cam.fov = tall ? 40 : 30;
	const W = tall ? 0.53 : 1.04;   // visible width at the pile's middle plane (200 ducks fill ~40 % of the height)
	BOX.hw = W / 2;
	depthU.uDepthK.value.x = BOX.hd * 0.6; depthU.uDepthK.value.y = -BOX.hd;   // full light from 60 % of the way to the front
	shadowFloor.scale.set(W, 2 * BOX.hd, 1);
	const pitch = 14 * DEG, hf = Math.atan(Math.tan(cam.fov * DEG / 2) * cam.aspect), dist = BOX.hw / Math.tan(hf);
	let ty = 0.2;
	for (let i = 0; i < 40; i++) {   // move the aim until the floor's front edge sits just below the bottom edge (the pile runs to the edge)
		cam.position.set(0, ty + Math.sin(pitch) * dist, Math.cos(pitch) * dist); cam.lookAt(0, ty, 0); cam.updateProjectionMatrix(); cam.updateMatrixWorld();
		const y = new THREE.Vector3(0, 0, BOX.hd).project(cam).y; ty += (y + 1.02) * 0.25 * W;
	}
	key.position.copy(keyDir).multiplyScalar(3); key.target.position.set(0, 0, 0);
	if (SHADOW) {
		key.castShadow = true; const s = key.shadow; s.mapSize.set(2048, 2048); s.bias = -0.0004; s.normalBias = 0.002; s.radius = 3;
		const c = s.camera; c.left = -BOX.hw - 0.1; c.right = BOX.hw + 0.1; c.top = 0.8; c.bottom = -0.8; c.near = 0.5; c.far = 6; c.updateProjectionMatrix();
	}
}

// ---------------------------------------------------------------- AO (GTAO on the scene's own depth): warm creases where ducks meet
// The scene goes into a multisampled half-float target with a depth texture; GTAO reads that depth (normals rebuilt from it:
// no second scene render) at a pixel budget; a full-size composite takes the AO with a depth-aware 3x3 filter (no grain,
// no halos) and darkens towards a deep warm orange, not black (ducks in a pile light each other), then tone maps.
await breathe();
const { GTAOPass } = await import('three/addons/postprocessing/GTAOPass.js');
await breathe();
const rtScene = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: MOBILE ? 2 : 4, depthTexture: new THREE.DepthTexture(4, 4) });
const gtao = new GTAOPass(scene, cam, 4, 4, { depthTexture: rtScene.depthTexture });
await breathe();
gtao.updateGtaoMaterial({ radius: 0.022, distanceExponent: 1, thickness: 0.03, scale: 2.0, samples: 16 });
gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 8, rings: 2, samples: 16 });
gtao.output = GTAOPass.OUTPUT.Denoise;
const aoOut = new THREE.WebGLRenderTarget(4, 4);
const comp = new THREE.ShaderMaterial({
	uniforms: { tScene: { value: rtScene.texture }, tAO: { value: gtao.gtaoMap }, tDepth: { value: rtScene.depthTexture }, uAOTexel: { value: new THREE.Vector2() },
		uNear: { value: cam.near }, uFar: { value: cam.far }, uStrength: { value: 3.5 }, uCrease: { value: new THREE.Vector3(0.45, 0.18, 0.03) } },   // uCrease: fully occluded = a deep orange, not black
	vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
	fragmentShader: `uniform sampler2D tScene, tAO, tDepth; uniform vec2 uAOTexel; uniform float uNear, uFar, uStrength; uniform vec3 uCrease; varying vec2 vUv;
	float linZ(float d) { float z = d * 2.0 - 1.0; return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear)); }
	void main() {
		vec4 s = texture2D(tScene, vUv);
		float d0 = linZ(texture2D(tDepth, vUv).r), acc = 0.0, wsum = 0.0;
		for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
			vec2 uv = vUv + vec2(float(i), float(j)) * uAOTexel;
			float w = exp(-abs(linZ(texture2D(tDepth, uv).r) - d0) / (0.006 * d0)) * ((i == 0 && j == 0) ? 2.0 : 1.0);
			acc += texture2D(tAO, uv).r * w; wsum += w;
		}
		float occ = clamp((1.0 - acc / max(wsum, 1e-4)) * uStrength, 0.0, 1.0);
		gl_FragColor = vec4(s.rgb * mix(vec3(1.0), uCrease, occ), s.a);
		#include <tonemapping_fragment>
		#include <colorspace_fragment>
	}`,
	depthTest: false, depthWrite: false, transparent: true, blending: THREE.NoBlending,
});
const compScene = new THREE.Scene(), compCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
compScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), comp));
function sizePasses() {
	const W = Math.round(vw * pixelRatio), H = Math.round(vh * pixelRatio), k = Math.min(1, Math.sqrt(0.9e6 / (W * H)));   // the occlusion pass: at most 0.9 M pixels
	rtScene.setSize(W, H); const aw = Math.ceil(W * k), ah = Math.ceil(H * k);
	gtao.setSize(aw, ah); aoOut.setSize(aw, ah); comp.uniforms.uAOTexel.value.set(1 / aw, 1 / ah);
}
sizePasses();
const passes = [
	function scenePass() { renderer.setRenderTarget(rtScene); renderer.render(scene, cam); renderer.setRenderTarget(null); },
	function occlusionPass() { gtao.render(renderer, aoOut, rtScene); renderer.setRenderTarget(null); },
	function compositePass() { renderer.setRenderTarget(null); renderer.render(compScene, compCam); },
];

// ---------------------------------------------------------------- playback of the recorded fall (30 Hz keys, lerp + nlerp)
let take = null, released = false, simT = 0;
async function loadTake() {
	const name = vw / vh < 1 ? 'tall' : 'wide', buf = await (await fetch(`tex/flood/fall_${name}.bin`)).arrayBuffer(), dv = new DataView(buf);
	const n = dv.getUint16(6, true), F = dv.getUint16(8, true), hz = dv.getUint16(10, true);
	const mn = [0, 1, 2].map((a) => dv.getFloat32(12 + 4 * a, true)), mx = [0, 1, 2].map((a) => dv.getFloat32(24 + 4 * a, true));
	const first = Array.from({ length: n }, (_, i) => dv.getUint16(36 + 2 * i, true));
	const pos = new Float32Array(F * n * 3), rot = new Float32Array(F * n * 4);
	let o = 36 + 2 * n;
	for (let i = 0; i < n; i++) {
		if (first[i] >= F) continue;
		for (let c = 0; c < 7; c++) { let v = 0;
			for (let f = first[i]; f < F; f++) { v = (v + dv.getUint16(o, true)) & 0xffff; o += 2;
				if (c < 3) pos[(f * n + i) * 3 + c] = mn[c] + v / 65535 * (mx[c] - mn[c]); else rot[(f * n + i) * 4 + c - 3] = (v > 32767 ? v - 65536 : v) / 32767; } }
	}
	take = { name, n, F, hz, first, pos, rot };
}
const M = new THREE.Matrix4(), ONE = new THREE.Vector3(1, 1, 1);
const PQ = new THREE.Quaternion(), PQ2 = new THREE.Quaternion(), PV = new THREE.Vector3(), PV2 = new THREE.Vector3();
function playSync(t) {   // t < 0: nothing dropped yet
	if (!take) return;
	const { n, F, hz, first, pos, rot } = take, fr = Math.max(0, t) * hz, f0 = Math.min(F - 1, Math.floor(fr)), f1 = Math.min(F - 1, f0 + 1), a = f0 === f1 ? 0 : fr - f0;
	const cnt = Math.min(n, N);
	for (let i = 0; i < cnt; i++) {
		if (t < 0 || f0 < first[i]) { M.makeScale(0, 0, 0); mesh.setMatrixAt(i, M); continue; }
		const j0 = f0 * n + i, j1 = f1 * n + i;
		PV.set(pos[j0 * 3], pos[j0 * 3 + 1], pos[j0 * 3 + 2]).lerp(PV2.set(pos[j1 * 3], pos[j1 * 3 + 1], pos[j1 * 3 + 2]), a);
		PQ.set(rot[j0 * 4], rot[j0 * 4 + 1], rot[j0 * 4 + 2], rot[j0 * 4 + 3]); PQ2.set(rot[j1 * 4], rot[j1 * 4 + 1], rot[j1 * 4 + 2], rot[j1 * 4 + 3]);
		PQ.set(PQ.x + (PQ2.x - PQ.x) * a, PQ.y + (PQ2.y - PQ.y) * a, PQ.z + (PQ2.z - PQ.z) * a, PQ.w + (PQ2.w - PQ.w) * a).normalize();
		M.compose(PV, PQ, ONE); mesh.setMatrixAt(i, M);
	}
	mesh.count = cnt; mesh.instanceMatrix.needsUpdate = true;
}
let playT0 = null, drawnEnd = false;   // playback runs on the wall clock (ms), so a slow frame never lets the picture fall behind the sound
function release(lead = 0) {   // lead: seconds before the first duck appears
	mesh.count = 0; released = true; simT = -lead; drawnEnd = false; playT0 = performance.now() + lead * 1000;
}
function render() { playSync(released ? simT : -1); for (const pass of passes) pass(); }
function refit() { frame(); sizePasses(); drawnEnd = false; }
function setRatio(r) { if (Math.abs(r - pixelRatio) < 1e-3) return; pixelRatio = r; refit(); }

frame(); addEventListener('resize', refit);
await breathe();
await loadTake();
await breathe();
// ---------------------------------------------------------------- sound: rendered from the recorded fall at load, played by the button
const sound = { plan: null, player: null };
try { sound.plan = planFlood(take, BOX.hw); await breathe(); sound.player = createFloodPlayer(await renderFlood(sound.plan)); } catch (e) { console.warn('flood sound off:', e); }
const endT = (take.F - 1) / take.hz;

// ---------------------------------------------------------------- compile everything now (one frame of the full pile), not on the press
await breathe();
{   // the programs first: the driver links them on its own threads meanwhile (for the target they will draw into)
	mesh.count = 1; renderer.setRenderTarget(rtScene); renderer.compile(scene, cam); renderer.setRenderTarget(null); await breathe();
	renderer.compile(compScene, compCam); await breathe();
	const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); renderer.setRenderTarget(rtScene);
	for (const k of ['gtaoMaterial', 'pdMaterial', 'copyMaterial']) if (gtao[k]) { quad.material = gtao[k]; renderer.compile(quad, compCam); }
	renderer.setRenderTarget(null); quad.geometry.dispose(); await breathe();
	if (!EMBED.hurry) await new Promise((r) => setTimeout(r, 300)); await breathe();
}
{   // then the passes one by one, first small, then at full size
	const rest = () => (EMBED.hurry ? null : new Promise((r) => setTimeout(r, 70)));   // a few frames for the GPU to finish the piece before
	const full = pixelRatio, warm = async () => {
		released = true; simT = endT; playSync(simT);
		for (const pass of passes) { await rest(); pass(); await breathe(); }
		released = false; simT = 0;
	};
	setRatio(0.25); await breathe(); await warm();
	for (const r of [1, full]) { await rest(); setRatio(r); await breathe(); await warm(); }
	await rest(); render(); await breathe();
}

export const flood = {
	sound, setRatio, simTime: () => (released ? simT : null),
	press(lead, ac) { release(lead); if (sound.player && ac) sound.player.start(ac, playT0); },   // the page's button: fall and sound together
	clear() { released = false; simT = 0; drawnEnd = false; if (sound.player) sound.player.stop(0.15); mesh.count = 0; render(); },
	tick(now) {   // now: wall clock (ms); the still pile is drawn once and then left alone
		if (!released) return;
		simT = (now - playT0) / 1000;
		if (drawnEnd) return; render(); drawnEnd = simT >= endT;
	},
};
