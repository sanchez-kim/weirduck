// WEIRDUCK scroll page: one fixed WebGL canvas, DOM copy on top, native scroll drives a camera timeline.
// The light is baked onto the duck (light map), so the duck never moves: every move is a camera move.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { createWater } from './water.js';
import { createTeardown } from './teardown.js';
import { createSqueeze, patchDuckShader } from './squeeze.js';
import { createBath } from './bath.js';

const DEG = Math.PI / 180;
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smoother = (x) => { x = clamp01(x); return x * x * x * (x * (x * 6 - 15) + 10); };
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const lerp = (a, b, t) => a + (b - a) * t;

const S = await (await fetch('data/scene.json')).json();

// ================================================================ renderer
const stage = document.getElementById('stage');
const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: 'high-performance' });
// device tier: phones/tablets with a touch screen get a pixel budget and leaner render targets
const MOBILE = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820;
const MOBILE_MAX_PX = 2.2e6;   // rendered pixels per frame on the mobile tier
let pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
renderer.setPixelRatio(pixelRatio);
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = S.colour.three_toneMappingExposure;
renderer.outputColorSpace = THREE.SRGBColorSpace;
stage.appendChild(renderer.domElement);
const gl = renderer.getContext();
const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: MOBILE ? 2 : 4, depthBuffer: true, depthTexture: new THREE.DepthTexture(4, 4) });
const scene = new THREE.Scene();
const cam = new THREE.PerspectiveCamera(19, 1.6, 0.005, 30);

// ================================================================ assets (baked diffuse + subsurface light, live reflections)
// Draco meshes and WebP maps in tex/w/.
const asset = (name) => 'tex/w/' + name;
const draco = new DRACOLoader().setDecoderPath('vendor/three/examples/jsm/libs/draco/gltf/');   // decodes in a worker
draco.preload();
const loadGLTF = (url) => { const l = new GLTFLoader(); l.setDRACOLoader(draco); return l.loadAsync(url); };
const texLoader = new THREE.TextureLoader();
const loadTex = (url, colorSpace, flipY) => new Promise((res, rej) => texLoader.load(url, (t) => {
	t.colorSpace = colorSpace; t.flipY = flipY; t.anisotropy = renderer.capabilities.getMaxAnisotropy(); t.needsUpdate = true; res(t);
}, undefined, rej));
const [gltf, hdr, texNormal, texOrm, texFloor, texLight] = await Promise.all([
	loadGLTF(asset('duck_draco.glb')),
	new HDRLoader().loadAsync('tex/studio.hdr'),
	loadTex(asset('duck_normal_v2_2k.webp'), THREE.NoColorSpace, false),
	loadTex(asset('duck_orm_2k.webp'), THREE.NoColorSpace, false),
	loadTex(asset('floor_shadow.webp'), THREE.NoColorSpace, true),
	loadTex(asset('duck_lightmap_2k.webp'), THREE.SRGBColorSpace, false),
]);
hdr.mapping = THREE.EquirectangularReflectionMapping;
let envRT = null;
{ const pm = new THREE.PMREMGenerator(renderer); envRT = pm.fromEquirectangular(hdr); scene.environment = envRT.texture; hdr.dispose(); pm.dispose(); }

// ================================================================ the set: the studio sweep, lit by the same four softboxes
// Geometry: flat floor to 0.22 m behind the duck (away from the hero camera), a 1.0 m radius curve,
// then a vertical wall. Its diffuse light is computed once on the GPU from the softbox list in scene.json (position, size,
// aim, honeycomb falloff, rounded/feathered face) and stored in a texture over the sweep's (arc length, width) coordinates.
// The backdrop shader ray-traces the sweep per pixel, so the light pool and the floor gradient belong to the world.
const toThree = (b) => new THREE.Vector3(b[0], b[2], -b[1]);
const backB = [Math.cos(140 * DEG), Math.sin(140 * DEG)];
const BACK = new THREE.Vector3(backB[0], 0, -backB[1]).normalize();          // from the duck away from the hero camera
const SIDE = new THREE.Vector3(-backB[1], 0, -backB[0]).normalize();
const SW = { S0: 0.22, R: 1.0, AMIN: -2.5, AMAX: 0.22 + Math.PI / 2 + 2.0, TMAX: 2.5 };
const duckC = new THREE.Vector3(0, 0.036, 0);
const bgTarget = toThree([BACK.x * 0.75, -BACK.z * 0.75, 0.05]);
function makeLight([L, grid, corner, feather, tgt]) {
	const c = toThree(L.centre), z = tgt.clone().sub(c).normalize();
	const y = new THREE.Vector3(0, 1, 0).addScaledVector(z, -z.y).normalize(), x = new THREE.Vector3().crossVectors(y, z);
	// mean of the rounded, feathered face mask (same formula as the shaders), 64 x 64 samples
	const [w, h] = L.size_m, sh = Math.min(w, h), r = corner * sh, fe = Math.max(feather * sh, 1e-4);
	let m = 0;
	for (let i = 0; i < 64; i++) for (let j = 0; j < 64; j++) {
		const px = ((i + 0.5) / 64 - 0.5) * w, py = ((j + 0.5) / 64 - 0.5) * h;
		const qx = Math.abs(px) - (w / 2 - r), qy = Math.abs(py) - (h / 2 - r);
		const dd = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0);
		const t = Math.min(1, Math.max(0, (dd - (r - fe)) / fe)); m += 1 - t * t * (3 - 2 * t);
	}
	return { c, x, y, z, size: new THREE.Vector2(w, h), S: L.strength, grid, corner, feather, maskAvg: m / 4096 };
}
const LIGHTS = [
	['key', 6.0, 0.22, 0.10, duckC], ['rim', 4.0, 0.45, 0.35, duckC], ['fill', 1.0, 0.25, 0.12, duckC], ['background', 4.0, 0.5, 0.5, bgTarget],
].map(([k, ...rest]) => makeLight([S.hdr.lights[k], ...rest]));
// the teardown's extra soft box behind the opened shells (in the open light map and the open floor map): it lights the set
// too, so the set gets a second baked texture with it, cross-faded with the opening
const OB = S.teardown.open_back_light;
const BACKLIGHT = makeLight([{ centre: OB.centre_blender_zup, size_m: OB.size_m, strength: OB.strength }, OB.grid_cos_power, 0.25, 0.12, duckC]);
const SET_W = 1024, SET_H = 512;
function bakeSet(list) {
	const setRT = new THREE.WebGLRenderTarget(SET_W, SET_H, { type: THREE.HalfFloatType, depthBuffer: false });
	setRT.texture.minFilter = setRT.texture.magFilter = THREE.LinearFilter; setRT.texture.generateMipmaps = false;
	const L = (f) => list.map(f), NL = list.length;
	const m = new THREE.ShaderMaterial({
		uniforms: {
			uBack: { value: BACK }, uSide: { value: SIDE }, uAlb: { value: new THREE.Vector3(...S.floor.floor_albedo_linear) },
			uC: { value: L((l) => l.c) }, uX: { value: L((l) => l.x) }, uY: { value: L((l) => l.y) }, uZ: { value: L((l) => l.z) },
			uSize: { value: L((l) => l.size) }, uS: { value: L((l) => l.S) }, uGrid: { value: L((l) => l.grid) },
			uCorner: { value: L((l) => l.corner) }, uFeather: { value: L((l) => l.feather) },
		},
		vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
		fragmentShader: /* glsl */`
		#define NS 10
		varying vec2 vUv;
		uniform vec3 uBack, uSide, uAlb; uniform vec3 uC[${NL}], uX[${NL}], uY[${NL}], uZ[${NL}]; uniform vec2 uSize[${NL}];
		uniform float uS[${NL}], uGrid[${NL}], uCorner[${NL}], uFeather[${NL}];
		const float S0 = ${SW.S0.toFixed(4)}, R = ${SW.R.toFixed(4)}, AMIN = ${SW.AMIN.toFixed(4)}, AMAX = ${SW.AMAX.toFixed(6)}, TMAX = ${SW.TMAX.toFixed(4)};
		void main() {
			float a = mix(AMIN, AMAX, vUv.x), t = mix(-TMAX, TMAX, vUv.y);
			vec3 P, N;
			if (a <= S0) { P = uBack * a + uSide * t; N = vec3(0.0, 1.0, 0.0); }
			else if (a <= S0 + R * 1.5707963) { float th = (a - S0) / R; P = uBack * (S0 + R * sin(th)) + uSide * t; P.y = R - R * cos(th); N = normalize(-uBack * sin(th) + vec3(0.0, cos(th), 0.0)); }
			else { P = uBack * (S0 + R) + uSide * t; P.y = R + (a - S0 - R * 1.5707963); N = -uBack; }
			vec3 E = vec3(0.0);
			for (int i = 0; i < ${NL}; i++) {
				float sh = min(uSize[i].x, uSize[i].y), r = uCorner[i] * sh, fe = max(uFeather[i] * sh, 1e-4);
				float dA = uSize[i].x * uSize[i].y / float(NS * NS);
				for (int u = 0; u < NS; u++) for (int v = 0; v < NS; v++) {
					vec2 lp = ((vec2(u, v) + 0.5) / float(NS) - 0.5) * uSize[i];
					vec2 dq = abs(lp) - (uSize[i] * 0.5 - r);
					float dd = length(max(dq, 0.0)) + min(max(dq.x, dq.y), 0.0);
					float mask = 1.0 - smoothstep(r - fe, r, dd);
					vec3 Q = uC[i] + uX[i] * lp.x + uY[i] * lp.y;
					vec3 D = P - Q; float d2 = dot(D, D); vec3 l = D * inversesqrt(d2);
					float ce = dot(l, uZ[i]), cr = dot(N, -l);
					if (ce > 0.0 && cr > 0.0) E += vec3(uS[i] * pow(ce, uGrid[i]) * mask * ce * cr * dA / d2);
				}
			}
			gl_FragColor = vec4(uAlb / 3.14159265 * E, 1.0);
		}`,
		depthTest: false, depthWrite: false,
	});
	const s = new THREE.Scene(); s.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), m));
	renderer.setRenderTarget(setRT); renderer.render(s, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)); renderer.setRenderTarget(null);
	m.dispose();
	return setRT;
}
const setRT = bakeSet(LIGHTS), setOpenRT = bakeSet([...LIGHTS, BACKLIGHT]);

// the set as GLSL, shared by the backdrop pass and the water pass
const setUniforms = {
	uSet: { value: setRT.texture }, uSetOpen: { value: setOpenRT.texture }, uSetMix: { value: 0 }, uBack: { value: BACK }, uSide: { value: SIDE }, uRoom: { value: new THREE.Vector3(0.00025, 0.0005, 0.0030) },
	uC: { value: LIGHTS.map((l) => l.c) }, uX: { value: LIGHTS.map((l) => l.x) }, uY: { value: LIGHTS.map((l) => l.y) }, uZ: { value: LIGHTS.map((l) => l.z) },
	uSize: { value: LIGHTS.map((l) => l.size) }, uS: { value: LIGHTS.map((l) => l.S) }, uGrid: { value: LIGHTS.map((l) => l.grid) },
	uCorner: { value: LIGHTS.map((l) => l.corner) }, uFeather: { value: LIGHTS.map((l) => l.feather) },
	uF0: { value: 0.004 }, uF90: { value: 0.3 }, uRough: { value: S.floor.floor_roughness },
	uMaskAvg: { value: LIGHTS.map((l) => l.maskAvg) },
	// how the softbox faces look to the water (key, rim, fill, background): dimmed and widened into soft shapes, so their
	// reflections read as soft streaks and never as hard white bars; the duck still sees them through the HDR
	uEmit: { value: [0.22, 0.0, 1.0, 0.5] }, uEmitSoft: { value: [0.9, 1.4, 0.3, 0.6] },
};
const SET_CHUNK = /* glsl */`
	uniform vec3 uBack, uSide, uRoom; uniform sampler2D uSet, uSetOpen; uniform float uSetMix;
	uniform vec3 uC[4], uX[4], uY[4], uZ[4]; uniform vec2 uSize[4]; uniform float uS[4], uGrid[4], uCorner[4], uFeather[4];
	uniform float uF0, uF90, uRough;
	// the sweep's faint glossy layer (Principled, roughness 0.85, specular level 0.05): GGX from each softbox. The lobe is
	// wide, so each box is one sample at its centre carrying its whole area times its mean face mask (uMaskAvg).
	uniform float uMaskAvg[4]; uniform float uEmit[4], uEmitSoft[4];
	vec3 setSpecular(vec3 P, vec3 N, vec3 V) {
		float a2 = pow(uRough * uRough, 2.0), NoV = max(dot(N, V), 1e-3), spec = 0.0, k = a2 * 0.5;
		for (int i = 0; i < 4; i++) {
			vec3 D = uC[i] - P; float d2 = dot(D, D); vec3 l = D * inversesqrt(d2);
			float ce = dot(-l, uZ[i]), NoL = dot(N, l);
			if (ce <= 0.0 || NoL <= 0.0) continue;
			vec3 H = normalize(l + V); float NoH = max(dot(N, H), 0.0), VoH = max(dot(V, H), 0.0);
			float Dg = a2 / (3.14159265 * pow(NoH * NoH * (a2 - 1.0) + 1.0, 2.0));
			float G = (NoL / (NoL * (1.0 - k) + k)) * (NoV / (NoV * (1.0 - k) + k));
			float F = uF0 + (uF90 - uF0) * pow(1.0 - VoH, 5.0);
			spec += uS[i] * pow(ce, uGrid[i]) * uMaskAvg[i] * ce * uSize[i].x * uSize[i].y / d2 * Dg * G * F / (4.0 * NoV);
		}
		return vec3(spec);
	}
	// the softbox faces themselves (never seen by the camera directly; they show up in reflections on the water)
	vec3 emitters(vec3 O, vec3 d) {
		vec3 c = vec3(0.0);
		for (int i = 0; i < 4; i++) {
			float den = dot(d, uZ[i]); if (den >= -1e-4) continue;   // the face points along +Z towards its target
			float l = dot(uC[i] - O, uZ[i]) / den; if (l <= 0.0) continue;
			vec3 P = O + d * l - uC[i]; vec2 lp = vec2(dot(P, uX[i]), dot(P, uY[i]));
			float sh = min(uSize[i].x, uSize[i].y), r = uCorner[i] * sh, fe = max(uFeather[i] * sh, 1e-4) + uEmitSoft[i] * sh;
			vec2 dq = abs(lp) - (uSize[i] * 0.5 - r);
			float mask = 1.0 - smoothstep(r - fe, r + 0.5 * uEmitSoft[i] * sh, length(max(dq, 0.0)) + min(max(dq.x, dq.y), 0.0));
			c += vec3(uEmit[i] * uS[i] * pow(-den, uGrid[i]) * mask);
		}
		return c;
	}
	const float S0 = ${SW.S0.toFixed(4)}, R = ${SW.R.toFixed(4)}, AMIN = ${SW.AMIN.toFixed(4)}, AMAX = ${SW.AMAX.toFixed(6)}, TMAX = ${SW.TMAX.toFixed(4)};
	vec3 setRadiance(vec3 O, vec3 d, out float tHit) {
		float best = 1e9, a = 0.0, t = 0.0; bool hit = false; vec3 N = vec3(0.0, 1.0, 0.0);
		if (d.y < 0.0) {   // flat floor
			float l = -O.y / d.y; vec3 P = O + l * d; float s = dot(P, uBack);
			if (s <= S0) { best = l; a = s; t = dot(P, uSide); hit = true; }
		}
		float sO = dot(O, uBack), sD = dot(d, uBack), ps = sO - S0, py = O.y - R;   // quarter cylinder
		float A = sD * sD + d.y * d.y, B = 2.0 * (ps * sD + py * d.y), C = ps * ps + py * py - R * R, disc = B * B - 4.0 * A * C;
		if (disc > 0.0 && A > 1e-8) {
			float sq = sqrt(disc);
			for (int k = 0; k < 2; k++) {
				float l = (-B + (k == 0 ? -sq : sq)) / (2.0 * A);
				float s = sO + l * sD, y = O.y + l * d.y;
				if (l > 0.0 && l < best && s >= S0 && s <= S0 + R && y >= 0.0 && y <= R) { best = l; float th = atan(s - S0, R - y); a = S0 + R * th; t = dot(O + l * d, uSide); hit = true; N = normalize(-uBack * sin(th) + vec3(0.0, cos(th), 0.0)); }
			}
		}
		if (sD > 1e-5) {   // wall
			float l = (S0 + R - sO) / sD, y = O.y + l * d.y;
			if (l > 0.0 && l < best && y >= R) { best = l; a = S0 + R * 1.5707963 + (y - R); t = dot(O + l * d, uSide); hit = true; N = -uBack; }
		}
		tHit = best;
		if (!hit) return uRoom;
		vec2 st = vec2((a - AMIN) / (AMAX - AMIN), (t + TMAX) / (2.0 * TMAX));
		vec3 c = mix(texture2D(uSet, st).rgb, texture2D(uSetOpen, st).rgb, uSetMix) + setSpecular(O + best * d, N, -d);
		float edge = smoothstep(TMAX, TMAX - 0.6, abs(t)) * smoothstep(AMAX, AMAX - 0.6, a);   // sweep ends fade into the room
		return mix(uRoom, max(c, uRoom), edge);
	}
`;
const backdropMat = new THREE.ShaderMaterial({
	uniforms: {
		...setUniforms,
		uRes: { value: new THREE.Vector2(1, 1) }, uProjInv: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() }, uCamPos: { value: new THREE.Vector3() },
		uText: { value: null }, uTextA: { value: 0 }, uInk: { value: new THREE.Color('#F5F1E6') },
	},
	vertexShader: `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
	fragmentShader: /* glsl */`
	uniform vec2 uRes; uniform mat4 uProjInv, uCamWorld; uniform vec3 uCamPos;
	uniform sampler2D uText; uniform float uTextA; uniform vec3 uInk;
	${SET_CHUNK}
	void main() {
		vec2 uv = gl_FragCoord.xy / uRes;
		vec4 v = uProjInv * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
		vec3 d = normalize((uCamWorld * vec4(v.xyz / v.w, 0.0)).xyz);
		float tHit; vec3 c = setRadiance(uCamPos, d, tHit);
		if (uTextA > 0.0) {
			float a = texture2D(uText, uv).a * uTextA;
			// the letters hang in the set: lit by the same background light that makes the pool behind the duck
			float pool = clamp(c.b / 0.03, 0.0, 1.0);
			c = mix(c, uInk * mix(0.62, 1.0, pool * pool), a);
		}
		gl_FragColor = vec4(c, 1.0);
	}`,
	depthTest: false, depthWrite: false,
});
const backdrop = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)), backdropMat);
backdrop.frustumCulled = false; backdrop.renderOrder = 0; scene.add(backdrop);

// contact shadow and yellow bounce: baked floor ratio multiplied onto whatever the set put there
const floorMat = new THREE.ShaderMaterial({
	uniforms: { uRatio: { value: texFloor }, uRatioOpen: { value: texFloor }, uOpen: { value: 0 }, uSqShadow: { value: 0 }, uSqAt: { value: new THREE.Vector2(-0.0022, 0.0) }, uFloorShift: { value: 1 }, uOffset: { value: new THREE.Vector2() }, uLift: { value: 0 }, uShadowOn: { value: 1 }, uYawCS: { value: new THREE.Vector2(1, 0) } },
	vertexShader: `varying vec2 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xz; gl_Position = projectionMatrix * viewMatrix * w; }`,
	fragmentShader: `uniform sampler2D uRatio, uRatioOpen; uniform float uOpen, uFloorShift, uSqShadow; uniform vec2 uSqAt; uniform vec2 uOffset, uYawCS; uniform float uLift, uShadowOn; varying vec2 vW;
	void main() {
		vec2 p = vW - uOffset;                                   // shadow follows the duck, shifted away from the key light
		p = vec2(uYawCS.x * p.x - uYawCS.y * p.y, uYawCS.y * p.x + uYawCS.x * p.y);   // and turns with it (bath)
		vec2 uv = vec2((p.x + 0.2) / 0.4, (0.2 - p.y) / 0.4);
		vec3 rC = textureLod(uRatio, uv, uLift * 260.0).rgb;   // a floating duck casts a softer shadow
		// opening shells: the open-state shadow is slid towards the centre line by (1 - s) of the halves' 51 mm travel, so it
		// moves out with the halves; the closed shadow fades out early (no double shadow halfway)
		float side = sign(p.y) * smoothstep(0.004, 0.02, abs(p.y));
		vec2 po = vec2(p.x, p.y + side * (1.0 - uOpen) * 0.051 * uFloorShift);
		vec3 rO = texture2D(uRatioOpen, vec2((po.x + 0.2) / 0.4, (0.2 - po.y) / 0.4)).rgb;
		// the squeaker's own shadow (baked into the open map) only appears as it lands
		float dq = length(p - uSqAt), sqMask = 1.0 - smoothstep(0.006, 0.013, dq);
		rO = mix(rO, vec3(0.5), sqMask * (1.0 - uSqShadow));                  // 0.5 = ratio 1 (texel stores ratio / 2)
		float w = uFloorShift > 0.5 ? smoothstep(0.0, 0.35, uOpen) : uOpen;
		vec3 r = mix(rC, rO, w) * 2.0;
		r = mix(vec3(1.0), r, uShadowOn / (1.0 + uLift * 45.0));   // uShadowOn: off in the bath (invisible through its water)
		vec2 e = min(uv, 1.0 - uv);
		gl_FragColor = vec4(mix(vec3(1.0), r, smoothstep(0.0, 0.14, min(e.x, e.y))), 1.0);
	}`,
	blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.ZeroFactor, blendDst: THREE.SrcColorFactor,
	depthTest: false, depthWrite: false,
});
const floor = new THREE.Mesh(new THREE.PlaneGeometry(S.floor.size_m + 0.1, S.floor.size_m + 0.1), floorMat);
floor.rotation.x = -Math.PI / 2; floor.position.y = 0.0005; floor.renderOrder = 1; scene.add(floor);

// ================================================================ duck
let duckMesh = null;
gltf.scene.traverse((o) => { if (o.isMesh && !duckMesh) duckMesh = o; });
const duckMat = new THREE.MeshPhysicalMaterial({
	color: 0x000000, normalMap: texNormal, aoMap: texOrm, roughnessMap: texOrm, roughness: 1.0, metalness: 0.0,
	ior: S.principled.ior, specularIntensity: 1.0, envMapIntensity: 1.0, emissive: 0xffffff, emissiveMap: texLight, emissiveIntensity: S.lightmap.k,
});
const squeezeU = {};
// light maps by yaw (bath): 12 maps, 30 deg steps (CCW from above, 0 = the water-scene pose), linear blend of the two
// neighbours, radiance = k * srgb_to_linear(texel). Loaded from tex/w/bath/ (see YAW_DIR); until they arrive the duck
// keeps its one light map (uYawOn = 0).
// underU: the part of the duck below the water line. uRefrComp compresses it toward the surface (apparent depth); 1 = none.
const underU = { uUnderOn: { value: 0 }, uWaterY: { value: 0 }, uRefrComp: { value: 1 } };
const yawU = { uYawOn: { value: 0 }, uYawA: { value: null }, uYawB: { value: null }, uYawF: { value: 0 }, uYawK: { value: 1 } };
const yawSet = { maps: null, yaws: null, k: 1 };   // filled by createSqueeze (the dent's uniforms), shared with the duck material
duckMat.onBeforeCompile = (sh) => {
	sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_begin>', `#include <lights_fragment_begin>
	{ float NoV = saturate( dot( nonPerturbedNormal, geometryViewDir ) ); totalEmissiveRadiance *= ( 1.0 - ( 0.04 + 0.96 * pow( 1.0 - NoV, 5.0 ) ) ) / 0.96; }`);
	patchDuckShader(sh, squeezeU);
	Object.assign(sh.uniforms, yawU, underU);
	sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nuniform float uUnderOn, uWaterY, uRefrComp; varying float vWY;')
		.replace('#include <project_vertex>', `vec4 mvPosition = vec4( transformed, 1.0 );
	{ vec4 wq = modelMatrix * mvPosition; vWY = wq.y; if (uUnderOn > 0.5 && wq.y < uWaterY) wq.y = uWaterY - (uWaterY - wq.y) * uRefrComp; mvPosition = viewMatrix * wq; }
	gl_Position = projectionMatrix * mvPosition;`);
	sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nuniform sampler2D uYawA, uYawB; uniform float uYawOn, uYawF, uYawK, uUnderOn, uWaterY; varying float vWY;')
		// under water the live gloss goes (a faint broad sheen stays): sharp highlights read as 'in air'
		.replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
	{ float uw = uUnderOn > 0.5 ? smoothstep(uWaterY + 0.0008, uWaterY - 0.004, vWY) : 0.0;
	  reflectedLight.directSpecular *= 1.0 - 0.9 * uw; reflectedLight.indirectSpecular *= 1.0 - 0.88 * uw; }`)
		.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
	if (uYawOn > 0.0) totalEmissiveRadiance = mix(totalEmissiveRadiance, mix(texture2D(uYawA, vEmissiveMapUv).rgb, texture2D(uYawB, vEmissiveMapUv).rgb, uYawF) * uYawK, uYawOn);`);
};
duckMesh.material = duckMat; duckMesh.renderOrder = 2;
const DRAFT = 0.0708 / 4;
const duckRig = new THREE.Group(); duckRig.position.y = DRAFT; gltf.scene.position.y = -DRAFT;   // pivot at the waterline
duckRig.add(gltf.scene); scene.add(duckRig);

// ================================================================ post: Neutral tone map, sRGB, grain, vignette
const postScene = new THREE.Scene(), postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const postMat = new THREE.ShaderMaterial({
	uniforms: { tScene: { value: rt.texture }, uRes: { value: new THREE.Vector2(1, 1) }, uTime: { value: 0 }, uGrain: { value: 0.022 }, uVignette: { value: 0.22 } },
	vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
	fragmentShader: /* glsl */`
	uniform sampler2D tScene; uniform vec2 uRes; uniform float uTime, uGrain, uVignette; varying vec2 vUv;
	float hash(vec3 p) { p = fract(p * vec3(443.897, 441.423, 437.195)); p += dot(p, p.yzx + 19.19); return fract((p.x + p.y) * p.z); }
	void main() {
		vec4 c = texture2D(tScene, vUv);
		vec2 d = (vUv - 0.5) * vec2(uRes.x / uRes.y, 1.0);
		c.rgb *= 1.0 - uVignette * smoothstep(0.35, 1.05, length(d));
		gl_FragColor = c;
		#include <tonemapping_fragment>
		#include <colorspace_fragment>
		float f = floor(uTime * 24.0);
		float n1 = hash(vec3(gl_FragCoord.xy, f)), n2 = hash(vec3(gl_FragCoord.yx + 17.0, f + 3.0));
		float l = dot(gl_FragColor.rgb, vec3(0.2126, 0.7152, 0.0722));
		gl_FragColor.rgb += (n1 + n2 - 1.0) / 255.0 + uGrain * (n1 - 0.5) * (0.35 + 0.65 * smoothstep(0.0, 0.35, l) * (1.0 - smoothstep(0.7, 1.0, l)));
	}`,
	depthTest: false, depthWrite: false,
});
postMat.toneMapped = true;
postScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMat));

// ================================================================ water (scene 6)
const water = createWater({ renderer, scene, cam, duckRig, duckMesh, rt, SET_CHUNK, setUniforms, lean: MOBILE });
// the bath fills 10 cm, deep enough to dunk the duck
const WATER_FULL = 0.10, WATER_LIFT = WATER_FULL - 0.032;   // the water camera rises with the level
// The scene table, the camera keys and the copy's data-in / data-out are written in a base scroll scale; sh() maps that scale
// to the page: the squeaker hold is 1 viewport height longer, the bath hold 1 longer, the way to the close 2.2 shorter.
const B_END_OLD = 13.4, B_EXTRA = 1.0;
const W_END_OLD = 15.6, W_EXTRA = 1.0;
const CLOSE_OLD = 18, CLOSE_CUT = 2.2;
const sh = (u) => u + (u > B_END_OLD ? B_EXTRA : 0) + (u > W_END_OLD ? W_EXTRA : 0) - (u > CLOSE_OLD ? CLOSE_CUT : 0);
const RISE = [sh(13.8), sh(14.5)], DRAIN = [sh(15.68), sh(16.3)];
const teardown = createTeardown({ renderer, scene, camera: cam, parent: duckRig, solidRoot: gltf.scene, S, floorMat, loadGLTF, asset });
const squeeze = createSqueeze({ renderer, cam, duckMesh, getView: () => ({ vw, vh }), getAudio: () => teardown.getAudio() });
Object.assign(squeezeU, squeeze.U);
let bathSeed = 4242; const bathRand = () => { bathSeed = (bathSeed * 1664525 + 1013904223) >>> 0; return bathSeed / 4294967296; };
const bath = createBath({ scene, duckRig, DRAFT, addDrop: (x, z, a, r) => water.addDrop(x, z, a, r), rand: bathRand });
water.attachBath(bath);
const waterLevelAt = (u) => WATER_FULL * Math.max(0, smooth(RISE[0], RISE[1], u) - smooth(DRAIN[0], DRAIN[1], u));

// ================================================================ the story: scenes, holds, camera keyframes
// u = scroll position in viewport heights. Each scene: hold [h0, h1] (camera almost still, copy readable),
// transitions between holds ease with smootherstep. Pose: yaw (deg, atan2(x, z) around the target), pitch (deg),
// dist (m), target, fov (deg), roll (deg), fx/fy = where the target sits on screen (fractions), drift = yaw drift over the hold.
const P = (o) => ({ roll: 0, drift: 0, pitchDrift: 0, distDrift: 0, ...o, target: new THREE.Vector3(...o.target) });
const TEAR_A = P({ yaw: 80, pitch: 21, dist: 0.60, target: [-0.005, 0.03, 0], fov: 20, fx: 0.685, fy: 0.55, drift: 1.5 });
// beat B: a 6 deg lens from 31 deg above: squeaker 26 % of the frame height, both shells out of frame over the whole hold
const TEAR_B = P({ yaw: 82.7, pitch: 31, dist: 0.3754, target: [-0.0022, 0.0034, 0], fov: 6, fx: 0.565, fy: 0.55, drift: 0.3 });   // squeaker alone: no shell in frame
// tall (portrait, aspect < 1) compositions: same scroll table, own cameras.
// beat A tall: the open halves splay ~2 duck lengths apart, so a stacked top view shows one shell from outside; a low
// side view keeps both interiors in sight (halves side by side, 88 % of the width)
const TEAR_A_T = P({ yaw: 80, pitch: 26, dist: 0.7592, target: [-0.005, 0.03, 0], fov: 30, fx: 0.482, fy: 0.638, drift: 1.0 });
const TEAR_B_T = P({ yaw: 82.7, pitch: 31, dist: 0.1123, target: [-0.0022, 0.0034, 0], fov: 24, fx: 0.5, fy: 0.578, drift: 0.3 });
const TALL = { on: false };
const SCENES = [
	{ id: 1, name: 'WEIRDUCK', h: [0.0, 0.55], pose: P({ yaw: 50, pitch: 9.0, dist: 0.385, target: [0.0, 0.051, 0], fov: 19, fx: 0.50, fy: 0.445, drift: 0 }), drag: true },
	{ id: 2, name: 'THE PROBLEM', h: [1.8, 3.0], pose: P({ yaw: -104, pitch: 6.5, dist: 0.62, target: [0.0, 0.034, 0], fov: 24, fx: 0.70, fy: 0.69, drift: -2.0 }) },
	{ id: 3, name: 'IT LISTENS', h: [4.2, 6.8], pose: P({ yaw: 48, pitch: 3.5, dist: 0.165, target: [0.012, 0.052, 0.0], fov: 21, fx: 0.635, fy: 0.47, roll: -5.5, drift: 3.0, distDrift: -0.012 }) },
	{ id: 4, name: 'SPECS', h: [7.8, 10.2], pose: P({ yaw: 15, pitch: 13, dist: 0.40, target: [0.002, 0.036, 0], fov: 20, fx: 0.585, fy: 0.55, drift: 55 }), drag: true },
	// two beats: A = the reveal (both halves and the squeaker), B = push-in on the squeaker
	{ id: 5, name: 'TEARDOWN', h: [11.4, B_END_OLD + B_EXTRA], pose: TEAR_A, keys: [[11.4, TEAR_A], [12.45, TEAR_A], [12.92, TEAR_B], [B_END_OLD + B_EXTRA, TEAR_B]] },
	{ id: 6, name: 'WATER TEST', h: [sh(14.6), sh(15.6) + W_EXTRA], pose: P({ yaw: 398, pitch: 10, dist: 0.40, target: [0.0, 0.045 + WATER_LIFT, 0], fov: 20, fx: 0.645, fy: 0.46, drift: 2.0 }) },
	{ id: 7, name: 'CLOSE', h: [sh(19.0), sh(20.0)], pose: P({ yaw: 394, pitch: 8, dist: 1.25, target: [0.0, 0.035, 0], fov: 19, fx: 0.5, fy: 0.74, drift: 1.5 }) },
];
const TALL_POSES = {
	1: P({ yaw: 50, pitch: 9.0, dist: 0.3174, target: [0.0, 0.036, 0], fov: 34, fx: 0.471, fy: 0.568 }),
	2: P({ yaw: -104, pitch: 6.5, dist: 0.62, target: [0.0, 0.034, 0], fov: 40, fx: 0.62, fy: 0.74, drift: -2.0 }),
	3: P({ yaw: 48, pitch: 3.5, dist: 0.165, target: [0.012, 0.052, 0.0], fov: 40, fx: 0.55, fy: 0.72, roll: -5.5, drift: 3.0, distDrift: -0.012 }),
	4: P({ yaw: 15, pitch: 13, dist: 0.3514, target: [0.002, 0.036, 0], fov: 36, fx: 0.482, fy: 0.468, drift: 55 }),
	// the bath duck sits lower and a little smaller (tall): its pop-up must stay clear of the task and result lines
	6: P({ yaw: 398, pitch: 10, dist: 0.44, target: [0.0, 0.045 + WATER_LIFT, 0], fov: 36, fx: 0.479, fy: 0.635, drift: 2.0 }),
	7: P({ yaw: 394, pitch: 8, dist: 1.25, target: [0.0, 0.035, 0], fov: 32, fx: 0.5, fy: 0.74, drift: 1.5 }),
};
for (const sc of SCENES) if (TALL_POSES[sc.id]) sc.tall = TALL_POSES[sc.id];
SCENES[4].keysT = [[11.4, TEAR_A_T], [12.45, TEAR_A_T], [12.92, TEAR_B_T], [B_END_OLD + B_EXTRA, TEAR_B_T]];
const U_END = sh(20.0);
// teardown: open during the arrival into beat A, close during the exit towards the water (before the water rises)
// the squeaker answers a press for as long as it is clearly in view: the last part of the move in (camera half-way to the
// close-up) to the start of the move out (until the halves begin to close, see inSqueakZone's s > 0.98)
const TEAR_OPEN = [11.3, 11.95], TEAR_CLOSE = [sh(13.45), sh(13.8)], SQUEAK_ZONE = [12.7, sh(13.55)];
const tearAt = (u) => Math.max(0, smooth(TEAR_OPEN[0], TEAR_OPEN[1], u) - smooth(TEAR_CLOSE[0], TEAR_CLOSE[1], u));
const HEADLINE_OUT = [0.5, 0.95];

const lerpPose = (a, b, t) => ({ yaw: lerp(a.yaw, b.yaw, t), pitch: lerp(a.pitch, b.pitch, t), dist: Math.exp(lerp(Math.log(a.dist), Math.log(b.dist), t)),
	target: a.target.clone().lerp(b.target, t), fov: lerp(a.fov, b.fov, t), roll: lerp(a.roll, b.roll, t), fx: lerp(a.fx, b.fx, t), fy: lerp(a.fy, b.fy, t) });
const flat = (p, e) => ({ yaw: p.yaw + p.drift * e, pitch: p.pitch + p.pitchDrift * e, dist: p.dist + p.distDrift * e, target: p.target, fov: p.fov, roll: p.roll, fx: p.fx, fy: p.fy });
function poseAt(sc, k) {   // pose inside a hold, k in [0, 1]
	const K = (TALL.on && sc.keysT) || sc.keys;
	if (K) {   // beats inside one scene: hold, ease to the next key, hold
		const u = sc.h[0] + k * (sc.h[1] - sc.h[0]);
		let i = 0; while (i < K.length - 2 && u > K[i + 1][0]) i++;
		const [u0, a] = K[i], [u1, b] = K[i + 1], t = clamp01((u - u0) / (u1 - u0));
		if (a === b) return flat(a, t);
		return lerpPose(flat(a, 1), flat(b, 0), smoother(t));
	}
	const p = (TALL.on && sc.tall) || sc.pose, e = k;   // specs orbits evenly through its range
	return { yaw: p.yaw + p.drift * e, pitch: p.pitch + p.pitchDrift * e, dist: p.dist + p.distDrift * e, target: p.target, fov: p.fov, roll: p.roll, fx: p.fx, fy: p.fy };
}
function cameraAt(u) {
	let i = SCENES.findIndex((s) => u <= s.h[1]);
	if (i < 0) return poseAt(SCENES.at(-1), 1);
	const sc = SCENES[i];
	if (u >= sc.h[0]) return poseAt(sc, (u - sc.h[0]) / Math.max(1e-6, sc.h[1] - sc.h[0]));
	const prev = SCENES[i - 1];
	const a = poseAt(prev, 1), b = poseAt(sc, 0), t = smoother((u - prev.h[1]) / (sc.h[0] - prev.h[1]));
	return {
		yaw: lerp(a.yaw, b.yaw, t), pitch: lerp(a.pitch, b.pitch, t) + Math.sin(Math.PI * t) * 4.0,   // a gentle crane over the arc
		dist: Math.exp(lerp(Math.log(a.dist), Math.log(b.dist), t)), target: a.target.clone().lerp(b.target, t),
		fov: lerp(a.fov, b.fov, t), roll: lerp(a.roll, b.roll, t), fx: lerp(a.fx, b.fx, t), fy: lerp(a.fy, b.fy, t),
	};
}
function sceneIndexAt(u) {   // the scene whose hold is nearest (for the index and the nav highlight)
	let best = 0, bd = 1e9;
	SCENES.forEach((s, i) => { const d = u < s.h[0] ? s.h[0] - u : u > s.h[1] ? u - s.h[1] : 0; if (d < bd) { bd = d; best = i; } });
	return best;
}

// ================================================================ input: scroll (native), pointer parallax, drag-orbit
const track = document.getElementById('track');
// vh = the LARGE viewport height (iOS lvh): the canvas covers it and the scroll unit u is measured in it, so the toolbar
// collapsing or expanding (a height-only change) moves nothing. It only follows a new width (rotation) or a taller viewport.
const lvhProbe = Object.assign(document.createElement('div'), { style: 'position:fixed;top:0;left:0;width:1px;height:100vh;height:100lvh;visibility:hidden;pointer-events:none' });
document.body.appendChild(lvhProbe);
let vh = window.innerHeight, vw = window.innerWidth;
function layoutTrack() {
	const w = window.innerWidth, h = Math.max(window.innerHeight, lvhProbe.offsetHeight || 0);
	if (w !== vw || h > vh || h < vh * 0.7) vh = h;
	vw = w;
	TALL.on = vw / vh < 1;
	track.style.height = `${(U_END + 1) * vh}px`;
	track.innerHTML = '';
	for (const [id, sc] of [['top', 1], ['story', 2], ['specs', 4], ['water', 6]]) {
		const a = document.createElement('div'); a.className = 'anchor'; a.id = id;
		a.style.top = `${goU(sc) * vh}px`; track.appendChild(a);
	}
}
const goU = (id) => { const s = SCENES[id - 1]; return id === 1 ? 0 : s.h[0] + Math.min(0.35, (s.h[1] - s.h[0]) * 0.3); };
document.querySelectorAll('[data-go]').forEach((a) => a.addEventListener('click', (e) => {
	e.preventDefault();
	if (G.on) { G.bypassUntil = performance.now() + 1600; if (G.lock && G.lock.id !== 1) gateUnlock(); }   // a nav jump is never held
	window.scrollTo({ top: goU(+a.dataset.go) * vh, behavior: 'smooth' });
}));

const st = { uTarget: 0, u: 0, px: 0, py: 0, ppx: 0, ppy: 0, dragYaw: 0, dragPitch: 0, vYaw: 0, vPitch: 0, dragging: false, releaseT: 0, time: 0 };
const readScroll = () => { st.uTarget = Math.min(U_END, gateFilter(window.scrollY / vh)); };
window.addEventListener('scroll', readScroll, { passive: true });
window.addEventListener('pointermove', (e) => {
	if (e.pointerType === 'touch') return;   // no pointer parallax (or hover wake) on touch screens
	st.px = e.clientX / vw * 2 - 1; st.py = e.clientY / vh * 2 - 1;
	if (water && !st.dragging) water.pointerAt(st.px, -st.py, true);
}, { passive: true });
let press = null;
const inSqueakZone = () => st.u >= SQUEAK_ZONE[0] && st.u <= SQUEAK_ZONE[1] && teardown.state.ready && teardown.state.s > 0.98;
let hoverQueued = null;
window.addEventListener('pointermove', (e) => { hoverQueued = e; }, { passive: true });
function updateHover() {   // at most once per frame: is the pointer on the squeaker?
	if (!hoverQueued) return;
	const e = hoverQueued; hoverQueued = null;
	const on = inSqueakZone() && hitSqueaker(e.clientX, e.clientY);
	teardown.state.hover = on;
	if (sqz.pointerId !== null) { gateCursor('PUSH'); return; }
	if (bp.id !== null) { gateCursor('HOLD'); return; }
	const duckOn = !on && e.pointerType !== 'touch' && !!pickDuck(e.clientX, e.clientY);
	const bathOn = !on && !duckOn && e.pointerType !== 'touch' && bathActive() && !!squeeze.pick(e.clientX, e.clientY);
	renderer.domElement.style.cursor = bathOn ? 'grab' : on || duckOn ? 'pointer' : '';
	gateCursor(bathOn ? 'DRAG' : on || duckOn ? 'PUSH' : null);
}
// the squeaker: the mesh, or at least a 44 px target around its screen box
function hitSqueaker(x, y) {
	if (teardown.hitSqueaker(x / vw * 2 - 1, -(y / vh * 2 - 1), cam)) return true;
	const b = teardown.squeakerScreen(cam, vw, vh); if (!b) return false;
	const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, hw = Math.max(22, (b.x1 - b.x0) / 2), hh = Math.max(22, (b.y1 - b.y0) / 2);
	return Math.abs(x - cx) <= hw && Math.abs(y - cy) <= hh;
}
renderer.domElement.addEventListener('pointerdown', (e) => {
	press = { x: e.clientX, y: e.clientY };
	// mouse: squeak on press. Touch: on the tap's release (iOS only unlocks audio inside touchend/click-like gestures)
	if (e.pointerType !== 'touch' && inSqueakZone() && hitSqueaker(e.clientX, e.clientY)) pressSqueaker();
});
let squeaks = 0;
// audio unlock: try on touchstart (some WebKit builds accept it) and again on touchend (the gesture iOS Safari trusts);
// a squeeze voice started while the context was still suspended plays on as soon as it runs
for (const ev of ['touchstart', 'touchend']) renderer.domElement.addEventListener(ev, () => {
	if (teardown.getAudio().state !== 'running') teardown.unlockAudio();
}, { passive: true });
renderer.domElement.addEventListener('pointerup', (e) => {
	if (e.pointerType === 'touch' && press && Math.hypot(e.clientX - press.x, e.clientY - press.y) < 10 && inSqueakZone() && hitSqueaker(e.clientX, e.clientY)) pressSqueaker();
	if (water && press && !press.squeezed && !press.grabbed && Math.hypot(e.clientX - press.x, e.clientY - press.y) < 6) {
		const hit = water.pointerAt(e.clientX / vw * 2 - 1, -(e.clientY / vh * 2 - 1), false);
		if (hit) { water.drop(hit[0], hit[1]); cta.poked = true; }
	}
	press = null;
});

// ================================================================ invitations: beat B (squeaker) and the water
// Until the first real press the squeaker squashes by itself (no sound) every 4 s of hold, with a ring on the floor;
// the water drops a ripple in front of the duck every 5 s until the first poke. Copy never moves: only its text changes.
const COARSE = matchMedia('(pointer: coarse)').matches;
const sqHint = document.getElementById('sq-hint'), wHint = document.getElementById('w-hint');
if (COARSE) sqHint.textContent = 'Tap it.';
wHint.textContent = 'Grab the duck.';
const cta = { bHold: 0, bNext: 1.2, ringT: -1, ringFade: 0, pressed: false, demos: 0, wHold: 0, wNext: 1.5, poked: false, wDemos: 0 };
const RING_T = 1.6, RING_GROW = 0.8, DEMO_B = 4, DEMO_W = 5;
function pressSqueaker() { teardown.squeak(); cta.pressed = true; addSqueak(); gateOnSqueak(); }
// one counter for every squeak on the page (squeaker and squeezed duck): beat B's line and the bottom row
const squeakEl = document.getElementById('squeaks');
function addSqueak() {
	squeaks++;
	if (cta.pressed) sqHint.textContent = `Squeaks: ${squeaks}`;
	squeakEl.textContent = `SQUEAKS: ${squeaks}`;
	document.documentElement.classList.add('squeaked');
}
const ringMat = new THREE.ShaderMaterial({
	uniforms: { uR: { value: 0.5 }, uPx: { value: 2 }, uA: { value: 0 }, uC: { value: new THREE.Color('#F5F1E6') } },
	vertexShader: `varying vec2 vP; void main() { vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
	fragmentShader: `uniform float uR, uPx, uA; uniform vec3 uC; varying vec2 vP;
	void main() {
		float l = length(vP), aa = max(fwidth(l), 1e-6);
		float a = 1.0 - smoothstep(0.5 * uPx - 0.5, 0.5 * uPx + 0.5, abs(l - uR) / aa);   // uPx = line width in drawing-buffer pixels
		if (a <= 0.0) discard;
		gl_FragColor = vec4(uC, a * uA);
	}`,
	transparent: true, depthWrite: false, depthTest: true, toneMapped: false,
});
const ring = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), ringMat);
ring.rotation.x = -Math.PI / 2; ring.renderOrder = 3; ring.visible = false; scene.add(ring);
const ringBox = new THREE.Box3(), ringC = new THREE.Vector3(), ringS = new THREE.Vector3();
let duckLen = null;
function bathHint() {   // the hint follows the visitor: grab -> hold it under -> nothing
	if (!bath || G.on) return;
	if (bath.S.dunks > 0) wHint.classList.add('gone');
	else if (bath.S.drags > 0 && wHint.textContent !== 'Now hold it under.') wHint.textContent = 'Now hold it under.';
}
function stepCTA(dt) {
	if (G.on) return;   // with the gates the one signal and the stops take over
	const u = st.u, settled = Math.abs(st.uTarget - u) < 0.01;
	// beat B
	const inB = inSqueakZone() && u >= 12.92 && settled;
	if (inB && !cta.pressed) {
		cta.bHold += dt;
		if (cta.bHold >= cta.bNext) { teardown.state.squash = 0; cta.ringT = 0; cta.ringFade = 1; cta.bNext += DEMO_B; cta.demos++; }
	} else if (!inB) { cta.bHold = 0; cta.bNext = 1.2; }
	if (cta.ringT >= 0) {
		cta.ringT += dt;
		if (cta.ringT >= RING_T) {   // another cycle only if it ends before the next self-demo (that one restarts the ring)
			const fits = inB && !cta.pressed && cta.bNext - cta.bHold >= RING_T - 1e-6;
			cta.ringT = fits ? cta.ringT - RING_T : -1;
		}
	}
	if (cta.pressed || !inB) cta.ringFade = Math.max(0, cta.ringFade - dt / 0.2);   // stops for good after the first press
	// water
	if (bath) {   // the bath: a small self-nudge every 5 s until the first grab
		const inB2 = bathActive() && settled && st.u >= SCENES[5].h[0] && st.u <= SCENES[5].h[1] && bath.S.grabs === 0;
		if (inB2) {
			cta.wHold += dt;
			if (cta.wHold >= cta.wNext) {
				const sgn = cta.wDemos % 2 ? -1 : 1;
				tmpR.setFromMatrixColumn(cam.matrixWorld, 0).setY(0).normalize();
				water.state.nudge = [sgn * 0.07 * tmpR.x, sgn * 0.07 * tmpR.z, sgn * 0.9];
				cta.wNext += DEMO_W; cta.wDemos++;
			}
		} else { cta.wHold = 0; cta.wNext = 1.5; }
		return;
	}
	const inW = water && !cta.poked && sceneIndexAt(u) === 5 && u >= SCENES[5].h[0] && u <= SCENES[5].h[1] && settled && water.state.H > WATER_FULL * 0.95;
	if (inW) {
		cta.wHold += dt;
		if (cta.wHold >= cta.wNext) {
			if (duckLen === null) { const b = new THREE.Box3().setFromObject(gltf.scene), sz = b.getSize(new THREE.Vector3()); duckLen = Math.max(sz.x, sz.z); }
			const dx = cam.position.x - duckRig.position.x, dz = cam.position.z - duckRig.position.z, n = Math.hypot(dx, dz) || 1;
			water.drop(duckRig.position.x + dx / n * duckLen, duckRig.position.z + dz / n * duckLen);
			cta.wNext += DEMO_W; cta.wDemos++;
		}
	} else { cta.wHold = 0; cta.wNext = 1.5; }
}
function updateRing() {   // per frame: place the ring around the squeaker's flange, on the floor
	const on = cta.ringT >= 0 && cta.ringFade > 0 && teardown.state.ready && teardown.state.group && teardown.state.group.visible;
	ring.visible = on; if (!on) return;
	ringBox.setFromObject(teardown.state.meshes.squeaker.mesh); ringBox.getCenter(ringC); ringBox.getSize(ringS);
	// flange radius from the mesh's own (local) box: the world box of a turned part is up to 1.4x too wide
	const sqm = teardown.state.meshes.squeaker.mesh; if (!sqm.geometry.boundingBox) sqm.geometry.computeBoundingBox();
	const lb = sqm.geometry.boundingBox.getSize(new THREE.Vector3()).multiply(sqm.getWorldScale(new THREE.Vector3()));
	const r0 = Math.max(lb.x, lb.y, lb.z) / 2, rMax = r0 * (1 + RING_GROW) * 1.08;
	const t = cta.ringT / RING_T, grow = 1 - Math.pow(1 - t, 2.2);
	ring.position.set(ringC.x, 0.0009, ringC.z); ring.scale.setScalar(rMax);
	ringMat.uniforms.uR.value = r0 * (1 + RING_GROW * grow) / rMax;
	ringMat.uniforms.uPx.value = 1.6 * pixelRatio;
	ringMat.uniforms.uA.value = cta.ringFade * smooth(0, 0.06, t) * Math.pow(1 - t, 1.4) * 0.9;
}

// ================================================================ the squeezable duck: input
// Press on the closed duck: dent under the pointer (GPU pick), drag slides it, release springs back. Touch: a vertical
// drag still scrolls (touch-action pan-y); the browser then sends pointercancel and the squeeze lets go.
const sqz = { pointerId: null, lastXY: null, moved: false, realDone: false, heroHold: 0, heroNext: 2.0, demoUpAt: -1, demos: 0 };
const squeezable = () => duckMesh.visible && duckRig.visible && !(teardown.state.group && teardown.state.group.visible);
function pickDuck(x, y) {
	if (!squeezable() || bathActive()) return null;   // in the bath a press grabs the duck instead (see below)
	const hit = squeeze.pick(x, y);
	if (hit && water && water.active && hit.world.y < water.state.H + 0.0004) return null;   // under the water line: that press is for the water
	return hit;
}
renderer.domElement.addEventListener('pointerdown', (e) => {
	if (e.button !== 0 || sqz.pointerId !== null) return;
	const hit = pickDuck(e.clientX, e.clientY);
	if (!hit) return;
	sqz.pointerId = e.pointerId; sqz.lastXY = [e.clientX, e.clientY];
	if (press) press.squeezed = true;
	try { renderer.domElement.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
	squeeze.down(hit);
	sqz.realDone = true; hintGone();
	addSqueak(); gateOnHeroPress();
	if (water && water.active && water.state.floating > 0.5) water.state.vbob -= 0.03;   // floating: the press pushes it down
	renderer.domElement.style.cursor = 'grabbing';
});
renderer.domElement.addEventListener('pointermove', (e) => { if (e.pointerId === sqz.pointerId) { sqz.lastXY = [e.clientX, e.clientY]; sqz.moved = true; } });
const sqRelease = (e) => {
	if (e.pointerId !== sqz.pointerId) return;
	sqz.pointerId = null; squeeze.up();
	if (water && water.active && water.state.floating > 0.5) water.state.vbob += 0.012;
	renderer.domElement.style.cursor = '';
	hoverQueued = e;
};
renderer.domElement.addEventListener('pointerup', sqRelease); renderer.domElement.addEventListener('pointercancel', sqRelease);
renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());
// hero invitation: after 2 s with no squeeze the duck dents itself on the back (no sound), every 5 s, until the first real
// squeeze; the "Squeeze it." callout points at the same spot and goes for good after the first real squeeze
const DUCK_BACK = { p: new THREE.Vector3(-0.0058, 0.0407, 0.0118), n: new THREE.Vector3(-0.21, 0.89, 0.41).normalize() };   // picked on the back, behind the neck
const hintWrap = document.getElementById('sqhint'), hintLine = hintWrap.querySelector('line'), hintDot = hintWrap.querySelector('circle'), hintLabel = hintWrap.querySelector('.callout');
function hintGone() { hintWrap.classList.add('gone'); }
function stepSqueezeDemo(dt) {
	if (sqz.demoUpAt >= 0) { sqz.demoUpAt -= dt; if (sqz.demoUpAt < 0) squeeze.up(); }
	if (sqz.realDone || G.on) return;
	const inHero = st.u <= SCENES[0].h[1] && Math.abs(st.uTarget - st.u) < 0.01 && squeezable();
	if (!inHero) { sqz.heroHold = 0; sqz.heroNext = 2.0; return; }
	sqz.heroHold += dt;
	if (sqz.heroHold >= sqz.heroNext && sqz.pointerId === null) { squeeze.down(DUCK_BACK, { demo: true }); sqz.demoUpAt = 0.42; sqz.heroNext += 5; sqz.demos++; }
}
function updateSqueezeHint() {   // the leader runs from the fixed label to the back of the duck (follows the duck, never the label)
	if (hintWrap.classList.contains('gone') && getComputedStyle(hintWrap).opacity === '0') return;
	const r = hintLabel.getBoundingClientRect(); if (!r.width) return;
	duckMesh.updateWorldMatrix(true, false);
	const A = DUCK_BACK.p.clone().applyMatrix4(duckMesh.matrixWorld).project(cam), ax = (A.x + 1) / 2 * vw, ay = (1 - A.y) / 2 * vh;
	const sx = ax < r.left ? r.left - 6 : ax > r.right ? r.right + 6 : (r.left + r.right) / 2, sy = ay > r.bottom ? r.bottom + 4 : ay < r.top ? r.top - 4 : (r.top + r.bottom) / 2;
	hintLine.setAttribute('x1', sx.toFixed(1)); hintLine.setAttribute('y1', sy.toFixed(1)); hintLine.setAttribute('x2', ax.toFixed(1)); hintLine.setAttribute('y2', ay.toFixed(1));
	hintDot.setAttribute('cx', ax.toFixed(1)); hintDot.setAttribute('cy', ay.toFixed(1));
}
function updateSqueezeDrag() {   // once per frame: the dent slides under a dragging pointer
	if (sqz.pointerId === null || !sqz.moved) return;
	sqz.moved = false;
	const hit = pickDuck(...sqz.lastXY);
	if (hit) squeeze.move(hit);
}

// The set is read from its manifest (tex/w/bath/yawset.json): the file list, the yaw of each map and the scale k.
const YAW_DIR = 'tex/w/bath/';
(async () => {
	try {
		const r = await fetch(YAW_DIR + 'yawset.json'); if (!r.ok) return;
		const m = await r.json();
		const list = [...m.files].sort((a, b) => a.yaw_deg - b.yaw_deg);
		const maps = await Promise.all(list.map((f) => loadTex(YAW_DIR + f.file, THREE.SRGBColorSpace, false)));
		for (const t of maps) renderer.initTexture(t);
		yawSet.yaws = list.map((f) => f.yaw_deg); yawSet.k = m.k ?? S.lightmap.k; yawSet.maps = maps;
	} catch (e) { console.warn('yaw light maps not loaded: one light map', e); }
})();
function updateYawLight() {
	const on = !!(bath && yawSet.maps && water.state.floating > 0);
	yawU.uYawOn.value = on ? Math.min(1, water.state.floating) : 0;
	if (!on) return;
	// the two neighbouring maps in the manifest's yaw list (wrapping at 360) and the linear weight between them
	const Y = yawSet.yaws, n = Y.length, deg = ((bath.S.yaw * 180 / Math.PI) % 360 + 360) % 360;
	let i = n - 1; for (let j = 0; j < n; j++) if (Y[j] <= deg) i = j;
	const j = (i + 1) % n, span = ((Y[j] - Y[i]) % 360 + 360) % 360 || 360;
	yawU.uYawA.value = yawSet.maps[i]; yawU.uYawB.value = yawSet.maps[j];
	yawU.uYawF.value = (((deg - Y[i]) % 360 + 360) % 360) / span; yawU.uYawK.value = yawSet.k;
}

// ================================================================ the bath (scene 6): grab, drag, flick, dunk, tilt
// A gesture that starts on the duck (GPU pick) moves the duck and does not scroll the page; any other gesture scrolls
// as before, and a tap on the water still makes a ring.
function bathActive() {
	return !!(bath && water.active && water.state.H > WATER_FULL * 0.9 && st.u >= SCENES[5].h[0] - 0.12 && st.u <= SCENES[5].h[1] + 0.12);
}
const rayV = new THREE.Vector3();
function planeAt(x, y, Hy = water.state.H) {   // CSS px -> [x, z] on the water plane
	rayV.set(x / vw * 2 - 1, -(y / vh * 2 - 1), 0.5).unproject(cam).sub(cam.position).normalize();
	if (rayV.y > -1e-4) return null;
	const t = (Hy - cam.position.y) / rayV.y; return [cam.position.x + rayV.x * t, cam.position.z + rayV.z * t];
}
const bp = { id: null, x0: 0, y0: 0, h: 0 };
let bathCamF = 0; const BATH_CAM_PITCH = 7;   // degrees
function bathGrab(x, y, pointerId = -1) {
	if (!bathActive()) return false;
	const hit = squeeze.pick(x, y); if (!hit) return false;
	// drag in the horizontal plane through the point that was grabbed (the water plane would sit behind it, and a ray
	// that grazes it turns small finger moves into large ones)
	bp.h = Math.max(water.state.H, hit.world.y);
	const pw = planeAt(x, y, bp.h); if (!pw) return false;
	bp.id = pointerId; bp.x0 = x; bp.y0 = y;
	bath.grab(pw); return true;
}
function bathMove(x, y) { if (bp.id === null) return; const pw = planeAt(x, y, bp.h); if (pw) bath.move(pw, Math.hypot(x - bp.x0, y - bp.y0)); }
function bathRelease() { if (bp.id === null) return; bp.id = null; bath.release(); renderer.domElement.style.cursor = ''; }
if (bath) {
	renderer.domElement.addEventListener('pointerdown', (e) => {
		if (e.button !== 0 || bp.id !== null) return;
		if (!bathGrab(e.clientX, e.clientY, e.pointerId)) return;
		if (press) press.grabbed = true;
		try { renderer.domElement.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
		renderer.domElement.style.cursor = 'grabbing'; gateCursor('HOLD');
	});
	renderer.domElement.addEventListener('pointermove', (e) => { if (e.pointerId === bp.id) bathMove(e.clientX, e.clientY); });
	const end = (e) => { if (e.pointerId === bp.id) { bathRelease(); hoverQueued = e; } };
	renderer.domElement.addEventListener('pointerup', end); renderer.domElement.addEventListener('pointercancel', end);
	// the one place where touch scrolling is blocked: a touch that began on the duck (pointerdown runs first and sets bp)
	renderer.domElement.addEventListener('touchstart', (e) => {
		if (!bathActive()) return;
		const t = e.changedTouches[0];
		if (bp.id !== null || squeeze.pick(t.clientX, t.clientY)) e.preventDefault();
	}, { passive: false });
	renderer.domElement.addEventListener('touchmove', (e) => { if (bp.id !== null) e.preventDefault(); }, { passive: false });
}
// the edges of the visible water: the duck (a sphere of HALF_LEN round its middle) stays inside a screen rectangle that
// keeps clear of the copy; the push and the wall normal come from the gradient of the screen position on the plane
const bnd = { x0: -0.92, x1: 0.92, y0: -0.8, y1: 0.82, obst: [] };
const PV = new THREE.Vector3(), camR = new THREE.Vector3(), camU = new THREE.Vector3();
const ndcOf = (x, y, z) => PV.set(x, y, z).project(cam);
function updateBathBounds() {
	if (!bath || !bathActive()) return;
	applyCamera(); cam.updateMatrixWorld();   // the walls come from this frame's camera
	let x0 = -0.92, x1 = 0.92, y0 = -1 + 2 * 0.11, y1 = 1 - 2 * 0.09;
	// the copy lines are obstacles of their own (each line's box, 10 px clear), so the duck can pass beside short lines
	const rng = document.createRange();
	bnd.obst = [...document.querySelectorAll('#s6 p, #s6 button')].filter((e) => !e.hidden).map((e) => { rng.selectNodeContents(e); const r = e.tagName === 'BUTTON' ? e.getBoundingClientRect() : rng.getBoundingClientRect(); return r; })
		.filter((r) => r.width > 0 && r.height > 0).map((r) => ({ l: 2 * (r.left - 10) / vw - 1, r: 2 * (r.right + 10) / vw - 1, t: 1 - 2 * (r.top - 10) / vh, b: 1 - 2 * (r.bottom + 10) / vh }));
	camR.setFromMatrixColumn(cam.matrixWorld, 0); camU.setFromMatrixColumn(cam.matrixWorld, 1);
	// the rest pose is always allowed (tall frames the duck large): widen the walls to hold it plus a small margin
	// (at the duck's present yaw too: a turned duck has its head elsewhere, and the walls must still hold it at rest)
	const r0 = duckExtent(0, 0), b1 = duckBoxes(0, 0, bath.S.yaw);
	const r = r0 && b1 ? [Math.min(r0[0], b1[0][0], b1[1][0]), Math.max(r0[1], b1[0][1], b1[1][1]), Math.max(r0[2], b1[0][2], b1[1][2]), Math.min(r0[3], b1[0][3])] : r0;
	if (r) {
		x0 = Math.min(x0, r[0] - 0.02); x1 = Math.max(x1, r[1] + 0.02); y1 = TALL.on ? r[2] : Math.max(y1, r[2] + 0.02); y0 = Math.min(y0, r[3] - 0.02);   // tall: the copy sits right above the resting duck, so it may come nearer but never higher
		const rb = [...duckBoxes(0, 0, 0), ...duckBoxes(0, 0, bath.S.yaw)];   // a copy line the rest pose already touches cannot be an obstacle (it would push the duck away for good)
		bnd.obst = bnd.obst.filter((o) => !rb.some(([l, rr, t, b]) => l < o.r && rr > o.l && t > o.b && b < o.t));
	}
	Object.assign(bnd, { x0, x1, y0, y1 });
}
// the duck on screen as two boxes: the body (tail to bill, up to the back) and the head (round the head, up to its top);
// both at the floating height, so a dunk never pushes it sideways
function duckBoxes(x, z, yaw = bath.S.yaw) {
	const H = water.state.H, c = ndcOf(x, H + 0.012, z), cx = c.x;
	if (!(c.z < 1 && c.z > -1)) return null;   // behind the camera or past the far plane
	const rB = Math.abs(ndcOf(x + camR.x * 0.047, H + 0.012, z + camR.z * 0.047).x - cx);
	const bt = ndcOf(x, H + 0.038, z).y, bb = ndcOf(x, H - 0.012, z).y;
	const hx = x + Math.cos(yaw) * 0.017, hz = z - Math.sin(yaw) * 0.017, hc = ndcOf(hx, H + 0.045, hz), hcx = hc.x;
	const rH = Math.abs(ndcOf(hx + camR.x * 0.022, H + 0.045, hz + camR.z * 0.022).x - hcx), ht = ndcOf(hx, H + 0.058, hz).y;
	return [[cx - rB, cx + rB, bt, bb], [hcx - rH, hcx + rH, ht, bb]];   // [l, r, top, bottom] in NDC
}
function duckExtent(x, z) { const b = duckBoxes(x, z, 0); return b && [Math.min(b[0][0], b[1][0]), Math.max(b[0][1], b[1][1]), Math.max(b[0][2], b[1][2]), b[0][3]]; }
if (bath) bath.S.bounds = (x, z) => {
	const e = 0.002, B0 = duckBoxes(x, z), Bx = duckBoxes(x + e, z), Bz = duckBoxes(x, z + e);
	if (!B0 || !Bx || !Bz) return null;
	let best = null;
	const test = (over, g, sign) => {
		if (over <= 0) return; const L = Math.hypot(g[0], g[1]); if (L < 1e-6) return;
		const push = over / L; if (!best || push > best[2]) best = [sign * g[0] / L, sign * g[1] / L, push];
	};
	for (let k = 0; k < 2; k++) {
		const [l, r, t, b] = B0[k], g = (i) => [(Bx[k][i] - B0[k][i]) / e, (Bz[k][i] - B0[k][i]) / e];
		test(r - bnd.x1, g(1), 1); test(bnd.x0 - l, g(0), -1); test(t - bnd.y1, g(2), 1); test(bnd.y0 - b, g(3), -1);
		for (const o of bnd.obst) {   // out of a copy line's box by the shortest way
			if (!(l < o.r && r > o.l && t > o.b && b < o.t)) continue;
			const pen = [[o.r - l, g(0), -1], [r - o.l, g(1), 1], [t - o.b, g(2), 1], [o.t - b, g(3), -1]].sort((p1, p2) => p1[0] - p2[0])[0];
			test(pen[0], pen[1], pen[2]);
		}
	}
	return best;
};
// tilt (phones, secure context, after one permission tap on iOS): the bath tips, the duck drifts downhill, the surface leans
const tilt = { on: false, g: [0, 0], base: null };
const tiltBtn = document.getElementById('tiltBtn');
const TILT_OK = !!(bath && tiltBtn && typeof window.DeviceOrientationEvent !== 'undefined' && window.isSecureContext && COARSE);
if (TILT_OK) {
	tiltBtn.hidden = false;
	tiltBtn.addEventListener('click', async () => {
		try {
			if (typeof DeviceOrientationEvent.requestPermission === 'function' && (await DeviceOrientationEvent.requestPermission()) !== 'granted') { tiltBtn.textContent = 'Tilt: no access'; return; }
			window.addEventListener('deviceorientation', (ev) => {
				if (ev.beta === null || ev.gamma === null) return;
				if (!tilt.base) tilt.base = [ev.beta, ev.gamma];   // the way the phone is held when tilt starts is level
				const clampD = (d) => Math.max(-1, Math.min(1, Math.sin(Math.max(-35, Math.min(35, d)) * Math.PI / 180) / Math.sin(35 * Math.PI / 180)));
				tilt.g = [clampD(ev.gamma - tilt.base[1]), clampD(-(ev.beta - tilt.base[0]))];
			});
			tilt.on = true; tiltBtn.textContent = 'Tilt: on';
		} catch (err) { tiltBtn.textContent = 'Tilt: off'; }
	});
}
const tmpR = new THREE.Vector3(), tmpF = new THREE.Vector3(), PV2 = new THREE.Vector2();
function updateTilt() {
	if (!bath) return;
	const g = tilt.on ? tilt.g : [0, 0], on = bathActive();
	tmpR.setFromMatrixColumn(cam.matrixWorld, 0).setY(0).normalize(); tmpF.setFromMatrixColumn(cam.matrixWorld, 2).negate().setY(0).normalize();
	const dx = g[0] * tmpR.x + g[1] * tmpF.x, dz = g[0] * tmpR.z + g[1] * tmpF.z;
	bath.S.tilt = on ? [2.6 * dx, 2.6 * dz] : [0, 0];
	const sl = water.uniforms.uSlope.value, k = 1 - Math.exp(-0.016 * 6);
	sl.x += ((on ? 0.05 * dx : 0) - sl.x) * k; sl.y += ((on ? 0.05 * dz : 0) - sl.y) * k;
}
// ================================================================ interaction gates: the three tests
// The page cannot be finished by scrolling alone. TEST 01: at scroll 0 the page opens with one press on the duck (or by
// itself after 6 s / on a scroll attempt). TEST 02 (squeaker) and TEST 03 (bath): scrolling DOWN into a stop that is not
// done holds the scene there; scrolling up is free; a done or skipped stop never holds again; arriving from below never
// holds. The scene's scroll value is clamped to the stop (nothing on screen passes it) and the native position is pulled
// back on every scroll event; wheel, keys and touch moves downwards are blocked while held. The gesture that arrives is
// absorbed; the next distinct one (wheel after a 250 ms gap, a new swipe that does not start on the object, a key press)
// makes the page do the action once by itself, then the stop opens ("skipped").
const GSTOP = { 2: 13.2, 3: sh(15.1) };   // inside beat B (camera settled at 12.92, "press" copy in by 13.12) and the bath hold (water full at 15.5, copy in by 16.02)
const GATE_IDS = bath ? [1, 2, 3] : [1, 2];
const GATE_DEMO_ID = -8;   // the bath's pointer id while the page dunks the duck itself
const FINE = matchMedia('(pointer: fine)').matches;
const G = {
	on: true, s: { 1: 'pending', 2: 'pending', 3: 'pending' }, lock: null, prevU: 0, ent: null, titleK: 0,
	presses: 0, sinkT: 0, sinkReady: false, sinkRel: -1, bypassUntil: 0, userInput: false, initAt: 0, tch: null, tapDone: {}, word: null,
};
const htmlEl = document.documentElement;
const gpress = document.getElementById('gpress'), gsig = document.getElementById('gsig'), gcur = document.getElementById('gcursor');
const SVGNS = 'http://www.w3.org/2000/svg';
const sigEls = {};
for (const id of GATE_IDS) {
	const g = document.createElementNS(SVGNS, 'g'); g.setAttribute('class', 'sig');
	const r = id === 2 ? 17 : 34, rd = id === 2 ? 7 : 11;   // the hero and bath ducks are large on screen: twice the squeaker's ring
	g.innerHTML = `<circle class="halo" r="${r}"></circle><circle class="base" r="${r}"></circle><circle class="pulse" r="${r}"></circle><circle class="dot" r="${rd}"></circle>`;
	gsig.appendChild(g); sigEls[id] = { g, on: false, x: -1, y: -1 };
}
// the task panels stand where the two hint lines were in the markup (one text area per stop)
const panels = {};
function buildPanel(id) {
	const host = document.getElementById(id === 2 ? 'sq-hint' : 'w-hint'); if (!host) return;
	const p = document.createElement('div');
	p.className = 'gate-panel fx'; p.dataset.in = host.dataset.in; p.dataset.out = host.dataset.out;
	// TEST 03's line has two texts in one cell ("Try to sink it." / "Now let go."): they cross-fade in place, no reflow
	p.innerHTML = `<p class="label">TEST 0${id}</p><div class="g-row"><p class="g-line">${id === 2 ? 'Squeak it.' : '<span class="alt"><span class="a">Try to sink it.</span><span class="b">Now let go.</span></span>'}</p>`
		+ (id === 2 ? '<p class="g-count">0 / 3</p>' : '<svg class="g-ring" viewBox="0 0 30 30"><circle class="bg" cx="15" cy="15" r="12"></circle><circle class="fill" cx="15" cy="15" r="12"></circle><circle class="fg" cx="15" cy="15" r="12"></circle></svg>')
		+ '</div><div class="g-row g-row2"><p class="g-res"></p><p class="g-cue">KEEP SCROLLING</p></div>';   // result and cue share one row (tall: the bath duck sits right under the copy)
	host.after(p); host.style.display = 'none';
	panels[id] = { el: p, count: p.querySelector('.g-count'), ring: p.querySelector('.fg'), ringSvg: p.querySelector('.g-ring'), line: p.querySelector('.g-line'), res: p.querySelector('.g-res'), cue: p.querySelector('.g-cue'), ringP: -1 };
}
function panelResult(id, kind) {
	const P = panels[id]; if (!P) return;
	P.res.textContent = kind === 'pass' ? (id === 3 ? 'It floats. PASSED' : 'PASSED') : 'SKIPPED';
	P.res.classList.add('on'); P.cue.classList.add('on');
}
function panelReset(id) {
	const P = panels[id]; if (!P) return;
	P.res.classList.remove('on'); P.cue.classList.remove('on'); P.res.textContent = '';
	if (P.count) P.count.textContent = '0 / 3';
	if (P.line) P.line.classList.remove('swap');
	if (P.ringSvg) P.ringSvg.classList.remove('full');
}
// the tally at the close
let tallyEl = null, tallyKey = '';
const TEST_NAMES = { 1: 'Squeeze', 2: 'Squeak', 3: 'Sink' };
{
	buildPanel(2); if (bath) buildPanel(3);
	htmlEl.classList.add('gates');
	tallyEl = document.createElement('div'); tallyEl.className = 'gate-tally fx'; tallyEl.dataset.in = '19.3'; tallyEl.dataset.out = '99';
	document.getElementById('fin').before(tallyEl);
	tallyEl.addEventListener('click', (e) => { const b = e.target.closest('button[data-id]'); if (b) gateRetry(+b.dataset.id); });
	for (const sel of ['header .wordmark', 'header nav', '#progress', '#index', '#squeaks', '.scroll-cue', '#s1-tag']) document.querySelectorAll(sel).forEach((n) => n.classList.add('gate-hide'));
	document.getElementById('sqhint').classList.add('gone');   // the one signal replaces the hero callout
}
// ================================================================ finale: the flood (flood.js, playback only) over the close scene
// Its own canvas on top: flood.js has its own tone mapping, light, shadow map and occlusion pass, and sharing this page's renderer
// would mean switching all of that every frame. The second context exists only near the end and draws only while ducks move.
const FIN_U = { load: 15.6, away: sh(19.45) };   // load from the bath hold on, in idle time; above `away` the ducks leave with the scroll
const FIN_LEAD = 0.3;   // s from the press to the first duck: the copy has faded by then
const FIN = { btn: document.getElementById('finBtn'), box: document.getElementById('flood'), api: null, loading: null, on: false, now: 0, press: 0 };
const firstOpen = () => GATE_IDS.find((id) => G.s[id] !== 'passed');
function finLabel() { FIN.btn.textContent = firstOpen() ? 'Finish the tests.' : 'Release the ducks.'; }
// the page's filtered studio light (three r187: a cube with one hand-made level per roughness), read back without waiting for the
// GPU: every face and level into one buffer, collected some frames later
async function readEnv() {
	const lv = envRT.texture.mipmaps.map((m) => m.width), size = envRT.width, bytes = (w) => w * w * 8, buf = gl.createBuffer(), at = [];
	const fb = renderer.properties.get(envRT).__webglFramebuffer; let total = 0;
	for (let f = 0; f < 6; f++) for (let l = 0; l < lv.length; l++) { at.push([f, l, total]); total += bytes(lv[l]); }
	gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf); gl.bufferData(gl.PIXEL_PACK_BUFFER, total, gl.STREAM_READ);
	for (const [f, l, o] of at) { renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, fb[f][l]); gl.readPixels(0, 0, lv[l], lv[l], gl.RGBA, gl.HALF_FLOAT, o); }
	renderer.state.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
	const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
	while (gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) await new Promise((r) => setTimeout(r, 8));
	const data = new Uint16Array(total / 2); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buf); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
	gl.deleteSync(sync); gl.deleteBuffer(buf);
	const faces = lv.map((w, l) => at.filter((a) => a[1] === l).map(([, , o]) => new THREE.DataTexture(data.subarray(o / 2, o / 2 + bytes(w) / 2), w, w, THREE.RGBAFormat, THREE.HalfFloatType)));
	return { size, faces };   // faces[level][face]
}
function loadFlood() {
	return FIN.loading = FIN.loading || (async () => {
		globalThis.__floodEmbed = { stage: FIN.box, env: readEnv, mobile: MOBILE, pixelRatio };
		FIN.api = (await import('./flood.js')).flood; FIN.api.setRatio(pixelRatio);
	})().catch((e) => { FIN.loading = null; throw e; });
}
FIN.btn.addEventListener('click', async () => {
	const id = firstOpen(); if (id) { gateRetry(id); return; }
	const ac = teardown.getAudio(), press = ++FIN.press;   // inside the gesture: the browser lets it start
	if (!FIN.api && globalThis.__floodEmbed) globalThis.__floodEmbed.hurry = true;
	await loadFlood();
	if (press !== FIN.press || st.u < FIN_U.away - 0.1) return;   // pressed again, or gone, while it was loading
	FIN.on = true; FIN.box.style.visibility = 'visible'; htmlEl.classList.add('flood'); finHide(true);
	FIN.api.press(FIN_LEAD, ac);
});
function finClear() { FIN.on = false; FIN.api.clear(); FIN.box.style.visibility = 'hidden'; FIN.box.style.transform = FIN.box.style.opacity = ''; finHide(false); htmlEl.classList.remove('flood'); }
// the copy and the button leave together on the press and come back together once the pile is still; hidden, the button is disabled
let finFocus = false;
function finHide(on) {
	if (on === FIN.btn.disabled) return;
	if (on) finFocus = document.activeElement === FIN.btn;
	htmlEl.classList.toggle('flood-fall', on); FIN.btn.disabled = on;
	if (!on && finFocus && document.activeElement === document.body) FIN.btn.focus({ preventScroll: true });   // a keyboard visitor can press again
}
function stepFinale() {
	if (st.u > FIN_U.load) loadFlood().catch((e) => { if (!FIN.failed) { FIN.failed = true; console.error('flood', e); } });
	if (!FIN.on) return;
	const t = FIN.api.simTime(), gone = Math.max(0, FIN_U.away - st.u), end = FIN.api.sound.plan ? FIN.api.sound.plan.lastLanding : 3.4;
	if (gone > 0.62) { finClear(); return; }   // the pile (under half a screen) has slid out below
	FIN.api.tick(FIN.now);
	// scrolling up: the pile slides down with the page; ducks still in the air fade as well, so the canvas edge never shows
	FIN.box.style.transform = gone > 0 ? `translateY(${(gone * vh).toFixed(1)}px)` : '';
	FIN.box.style.opacity = gone > 0 ? (1 - (1 - smooth(end, end + 0.5, t)) * smooth(0, 0.35, gone)).toFixed(3) : '';
	finHide(t < (FIN.api.sound.plan ? FIN.api.sound.plan.still : 5) + 0.1);
}
function updateTally() {
	if (!tallyEl) return;
	const key = GATE_IDS.map((id) => G.s[id]).join(',');
	if (key === tallyKey) return; tallyKey = key;
	const n = GATE_IDS.filter((id) => G.s[id] === 'passed').length;
	finLabel();
	tallyEl.innerHTML = `<p class="t-head">${n} of ${GATE_IDS.length} tests passed</p>` + GATE_IDS.map((id) => `<div class="t-row"><span><b>0${id}</b> ${TEST_NAMES[id]}</span>`
		+ (G.s[id] === 'passed' ? '<span>passed</span>' : `<button data-id="${id}">skipped</button>`) + '</div>').join('');
}

// ---------------------------------------------------------------- lock, release, attempts
function lockAt(id, u) {
	const now = performance.now();
	G.lock = { id, u, t0: now, last: now, demo: null }; G.prevU = u;
	window.addEventListener('wheel', onGateWheel, { passive: false });
	window.addEventListener('touchmove', onGateTouchMove, { passive: false });
}
function gateUnlock() {
	const L = G.lock; if (!L) return;
	G.lock = null; G.prevU = Math.max(G.prevU, L.u);
	window.removeEventListener('wheel', onGateWheel, { passive: false });
	window.removeEventListener('touchmove', onGateTouchMove, { passive: false });
}
function pullBack(u) { window.scrollTo({ top: u * vh, behavior: 'instant' }); }
// readScroll's filter: the scene's scroll value never passes a held stop
function gateFilter(raw) {
	if (!G.on) return raw;
	const L = G.lock, now = performance.now();
	if (G.ent && G.ent.phase === 'wait' && !G.userInput && now - G.initAt < 1500 && raw > 0.01) { entranceBypass(); G.prevU = raw; return raw; }   // the browser restored a scroll position
	if (L) {
		if (raw > L.u + 0.002) {
			pullBack(L.u); gateAttempt('scroll'); return L.u;
		}
		if (L.id !== 1 && raw < L.u - 0.01 && !L.demo) { gateUnlock(); G.prevU = raw; return raw; }   // scrolling up: free
		return Math.min(raw, L.u);
	}
	if (now >= G.bypassUntil) for (const id of [2, 3]) {
		const u = GSTOP[id];
		if (GATE_IDS.includes(id) && G.s[id] === 'pending' && G.prevU < u - 1e-3 && raw >= u - 1e-3) {
			lockAt(id, u);
			if (raw > u + 0.002) pullBack(u);
			return u;
		}
	}
	G.prevU = raw;
	return raw;
}
function gateAttempt(kind, fresh = false) {
	const L = G.lock; if (!L) return;
	const now = performance.now(), gap = now - L.last; L.last = now;
	if (L.id === 1) { if (G.ent && G.ent.phase === 'wait') entranceAuto(); return; }
	if (L.demo) return;
	const isNew = kind === 'key' || kind === 'touch' ? fresh : gap > 250;
	if (isNew) startSkipDemo(L.id);
}
function onGateWheel(e) {
	const L = G.lock; if (!L) return;
	if (e.deltaY > 0 || L.id === 1) { e.preventDefault(); if (e.deltaY > 0) gateAttempt('wheel'); }
}
function onObject(id, x, y) {
	if (id === 1) return !!pickDuck(x, y);
	if (id === 2) return inSqueakZone() && hitSqueaker(x, y);
	return !!(bath && bathActive() && squeeze.pick(x, y));
}
function onGateTouchMove(e) {
	const L = G.lock, T = G.tch; if (!L || !T || !e.touches.length) return;
	const y = e.touches[0].clientY;
	if (L.id === 1 || y < T.y - 2) {   // finger up = page down: held; finger down = page up: free (not at the entrance)
		if (e.cancelable) e.preventDefault();
		if (!T.on && y < T.y - 8) { gateAttempt('touch', T.fresh); T.fresh = false; }
	}
}
window.addEventListener('touchstart', (e) => {
	G.userInput = true;
	const L = G.lock; if (!L || !e.touches.length) { G.tch = null; return; }
	const t = e.touches[0]; G.tch = { y: t.clientY, on: onObject(L.id, t.clientX, t.clientY), fresh: true };
}, { passive: true });
window.addEventListener('pointerdown', () => { G.userInput = true; }, { passive: true });
window.addEventListener('keydown', (e) => {
	G.userInput = true;
	const L = G.lock; if (!L) return;
	const k = e.key, down = k === 'PageDown' || k === 'End' || k === 'ArrowDown' || (k === ' ' && !e.shiftKey);
	if (!down || (e.target && e.target.closest && e.target.closest('input, textarea, select, button, a'))) return;
	e.preventDefault(); gateAttempt('key', !e.repeat);
});

// ---------------------------------------------------------------- the page does it by itself (skip), passing
function startSkipDemo(id) {
	const L = G.lock; L.demo = { t: 0, grabbed: false, tg: 0 };
	if (id === 2) { if (teardown.audioState() === 'running') teardown.squeak(); else teardown.state.squash = 0; }
}
function gateFinishSkip(id) { G.s[id] = 'skipped'; panelResult(id, 'skip'); gateUnlock(); }
function gatePass(id) {
	if (!G.on || G.s[id] === 'passed') return;
	G.s[id] = 'passed'; if (id !== 1) panelResult(id, 'pass');
	if (id === 3 && panels[3]) panels[3].line.classList.remove('swap');   // "Now let go." gives way to the task line again, beside a full disc
	if (G.lock && G.lock.id === id && !G.lock.demo) gateUnlock();
}
function gateOnSqueak() {   // a real press on the squeaker
	if (!G.on || G.s[2] !== 'pending' || (G.lock && G.lock.demo)) return;
	G.presses++;
	if (panels[2]) panels[2].count.textContent = `${Math.min(3, G.presses)} / 3`;
	if (G.presses >= 3) gatePass(2);
}
function gateOnHeroPress() {   // a real squeeze on the duck
	if (!G.on) return;
	if (G.ent && G.ent.phase === 'wait') { G.ent.phase = 'pressed'; G.ent.revealAt = G.ent.t + 0.35; gpress.classList.remove('on'); }   // the line goes first, then the page opens
	gatePass(1);
}

// ---------------------------------------------------------------- the entrance (TEST 01)
function entranceStart() {
	G.ent = { t: 0, phase: 'wait', revealAt: 0 }; G.titleK = 0;
	htmlEl.classList.add('gate-in'); htmlEl.classList.remove('gate-reveal'); gpress.classList.add('on');
	lockAt(1, 0);
}
function entranceAuto() {   // no press for 6 s, or a scroll attempt: the duck presses itself once
	const E = G.ent; if (!E || E.phase !== 'wait') return;
	const run = teardown.audioState() === 'running';
	squeeze.down(DUCK_BACK, { demo: !run }); sqz.demoUpAt = 0.42;
	if (G.s[1] !== 'passed') G.s[1] = 'skipped';
	E.phase = 'pressed'; E.revealAt = E.t + 0.55; gpress.classList.remove('on');
}
function entranceReveal(instant = false) {
	const E = G.ent; if (!E) return;
	E.phase = 'open'; gpress.classList.remove('on');
	if (!instant) { htmlEl.classList.add('gate-reveal'); setTimeout(() => htmlEl.classList.remove('gate-reveal'), 900); } else G.titleK = 1;
	htmlEl.classList.remove('gate-in');
	if (G.lock && G.lock.id === 1) gateUnlock();
}
function entranceBypass() { if (G.s[1] !== 'passed') G.s[1] = 'skipped'; entranceReveal(true); }
function gateInit() {   // first frame
	if (!G.on) return;
	G.initAt = performance.now(); G.prevU = st.uTarget;
	if (window.scrollY / vh > 0.001) { G.s[1] = 'skipped'; G.titleK = 1; return; }
	entranceStart();
}
function gateRetry(id) {   // the tally's "skipped" button: back to that stop, held again
	if (!G.on) return;
	gateUnlock();
	G.s[id] = 'pending';
	if (id === 1) { pullBack(0); st.uTarget = 0; G.prevU = 0; entranceStart(); return; }
	if (id === 2) G.presses = 0;
	if (id === 3) { G.sinkT = 0; G.sinkReady = false; G.sinkRel = -1; }
	panelReset(id);
	const u = GSTOP[id]; pullBack(u); st.uTarget = u; lockAt(id, u);
}
// ---------------------------------------------------------------- per frame
function gateStep(dt) {
	if (!G.on) return;
	const E = G.ent, L = G.lock;
	if (E && E.phase === 'wait') { E.t += dt; if (E.t >= 6) entranceAuto(); }
	else if (E && E.phase === 'pressed') { E.t += dt; if (E.t >= E.revealAt) entranceReveal(); }
	if (G.titleK < 1 && (!E || E.phase === 'open')) G.titleK = Math.min(1, G.titleK + dt / 0.6);
	if (bath && G.s[3] === 'pending') {   // TEST 03: held under ~1.2 s (ring full) -> "Now let go." -> release -> pop-up -> PASSED
		const holding = bp.id !== null && bp.id !== GATE_DEMO_ID;
		if (G.sinkRel >= 0) { G.sinkRel += dt; if (G.sinkRel >= 0.6) { G.sinkRel = -1; gatePass(3); } }   // the pop-up is the proof
		else if (G.sinkReady) { if (!holding) G.sinkRel = 0; }
		else if (holding && bath.S.mode === 'dunk' && bath.submerged() > 0.055) {
			G.sinkT += dt;
			if (G.sinkT >= 1.2) { G.sinkT = 1.2; G.sinkReady = true; if (panels[3]) { panels[3].line.classList.add('swap'); panels[3].ringSvg.classList.add('full'); } }
		} else if (!holding) G.sinkT = 0;   // let go before the ring is full: it starts again
	}
	if (L && L.demo) {
		const D = L.demo; D.t += dt;
		if (L.id === 2 && D.t >= 0.9) gateFinishSkip(2);
		if (L.id === 3) {   // the page pushes the duck under (long press), holds it, lets go: the pop-up
			if (!D.grabbed && bp.id === null && bathActive()) {
				const d = ndcOf(duckRig.position.x, duckRig.position.y + 0.012, duckRig.position.z);
				D.grabbed = bathGrab((d.x + 1) / 2 * vw, (1 - d.y) / 2 * vh, GATE_DEMO_ID); D.tg = D.t;
			}
			if (D.grabbed && bp.id === GATE_DEMO_ID && D.t - D.tg >= 0.95) bathRelease();
			if ((D.grabbed && D.t - D.tg >= 1.45) || (!D.grabbed && D.t >= 2)) gateFinishSkip(3);
		}
	}
}
const SIG_P = new THREE.Vector3();
function placeSig(id, on, x, y) {
	const S = sigEls[id]; if (!S) return;
	if (on !== S.on) { S.on = on; S.g.classList.toggle('on', on);
		if (on && COARSE && !G.tapDone[id]) { G.tapDone[id] = true; S.g.classList.add('tap'); setTimeout(() => S.g.classList.remove('tap'), 1400); } }
	if (on && (Math.abs(x - S.x) > 0.25 || Math.abs(y - S.y) > 0.25)) { S.x = x; S.y = y; S.g.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`); }
}
function gateDom() {
	if (!G.on) return;
	updateTally();
	if (panels[3] && panels[3].ring) {
		const p = G.s[3] === 'passed' || G.sinkReady ? 1 : Math.min(1, G.sinkT / 1.2);
		if (Math.abs(p - panels[3].ringP) > 0.004) { panels[3].ringP = p; panels[3].ring.style.strokeDashoffset = (75.4 * (1 - p)).toFixed(2); panels[3].ringSvg.classList.toggle('full', p >= 1); }
	}
	// the one signal: hero duck (its back), squeaker, bath duck, while the action is available and not done
	const E = G.ent, settled = Math.abs(st.uTarget - st.u) < 0.02;
	const on1 = G.s[1] === 'pending' && settled && (!E || E.phase !== 'pressed') && st.u <= SCENES[0].h[1] && squeezable() && sqz.pointerId === null;
	if (on1) { duckMesh.updateWorldMatrix(true, false); SIG_P.copy(DUCK_BACK.p).applyMatrix4(duckMesh.matrixWorld).project(cam); }
	placeSig(1, on1, (SIG_P.x + 1) / 2 * vw, (1 - SIG_P.y) / 2 * vh);
	const on2 = G.s[2] === 'pending' && settled && inSqueakZone() && st.u >= 12.92 && !(G.lock && G.lock.demo);
	const b2 = on2 ? teardown.squeakerScreen(cam, vw, vh) : null;
	placeSig(2, !!b2, b2 ? (b2.x0 + b2.x1) / 2 : 0, b2 ? (b2.y0 + b2.y1) / 2 : 0);
	if (bath) {
		const on3 = G.s[3] === 'pending' && !G.sinkReady && G.sinkRel < 0 && !(G.lock && G.lock.demo) && settled && bathActive() && bp.id === null && bath.S.mode === 'float';
		if (on3) { const d = ndcOf(duckRig.position.x, duckRig.position.y + 0.02, duckRig.position.z); SIG_P.set(d.x, d.y, 0); }
		placeSig(3, on3, (SIG_P.x + 1) / 2 * vw, (1 - SIG_P.y) / 2 * vh);
	}
}
// desktop: over a touchable object the cursor is a circle with one word
function gateCursor(word) {
	if (!G.on || !FINE) return;
	if (word !== G.word) { G.word = word; if (word) gcur.textContent = word; gcur.classList.toggle('on', !!word); }
	if (word) renderer.domElement.style.cursor = 'none';
}
if (FINE) window.addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') gcur.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`; }, { passive: true });

// sounds of water (synthesised, quiet: peak about -18 dBFS): a low plop when the duck goes under, a splash on the way up
function plopGraph(ac, t, out) {
	const o = ac.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(240, t); o.frequency.exponentialRampToValueAtTime(70, t + 0.16);
	const g = ac.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.11, t + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
	// the bubble that closes behind it: a short rising chirp (Minnaert resonance of a shrinking air pocket)
	const o2 = ac.createOscillator(); o2.type = 'sine'; o2.frequency.setValueAtTime(420, t + 0.05); o2.frequency.exponentialRampToValueAtTime(1100, t + 0.11);
	const g2 = ac.createGain(); g2.gain.setValueAtTime(0.0001, t + 0.05); g2.gain.exponentialRampToValueAtTime(0.05, t + 0.06); g2.gain.exponentialRampToValueAtTime(0.0001, t + 0.13);
	o.connect(g).connect(out); o2.connect(g2).connect(out);
	o.start(t); o.stop(t + 0.25); o2.start(t + 0.05); o2.stop(t + 0.15);
}
function splashGraph(ac, t, power, out, rand) {
	const dur = 0.35 + 0.25 * Math.min(1, power);
	const b = ac.createBuffer(1, Math.floor(ac.sampleRate * dur), ac.sampleRate), d = b.getChannelData(0);
	for (let i = 0; i < d.length; i++) d[i] = (rand() * 2 - 1) * Math.pow(1 - i / d.length, 2.2);
	const n = ac.createBufferSource(); n.buffer = b;
	const bp1 = ac.createBiquadFilter(); bp1.type = 'bandpass'; bp1.Q.value = 0.7; bp1.frequency.setValueAtTime(2600, t); bp1.frequency.exponentialRampToValueAtTime(700, t + dur);
	const g = ac.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.16 * Math.min(1, 0.4 + power * 0.6), t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
	n.connect(bp1).connect(g).connect(out); n.start(t);
	// droplets falling back: a few tiny high blips
	for (let i = 0; i < 4; i++) {
		const tt = t + 0.12 + i * 0.05 + rand() * 0.04, o = ac.createOscillator(), gg = ac.createGain();
		o.type = 'sine'; o.frequency.setValueAtTime(900 + rand() * 800, tt); o.frequency.exponentialRampToValueAtTime(1800 + rand() * 900, tt + 0.03);
		gg.gain.setValueAtTime(0.0001, tt); gg.gain.exponentialRampToValueAtTime(0.025, tt + 0.004); gg.gain.exponentialRampToValueAtTime(0.0001, tt + 0.04);
		o.connect(gg).connect(out); o.start(tt); o.stop(tt + 0.05);
	}
}
function plopSound() { const ac = teardown.getAudio(); if (ac) plopGraph(ac, ac.currentTime + 0.005, ac.destination); }
function splashSound(power) { const ac = teardown.getAudio(); if (ac) splashGraph(ac, ac.currentTime + 0.005, power, ac.destination, bathRand); }
let bathEvt = 0;
function bathSounds() {
	if (!bath) return;
	const ev = bath.S.events;
	for (; bathEvt < ev.length; bathEvt++) {
		const [k, v] = ev[bathEvt];
		if (k === 'under' && bath.S.dunks > 0) plopSound();
		if (k === 'splash') splashSound(v);
	}
	if (ev.length > 200) { ev.splice(0, 100); bathEvt -= 100; }
}

const el = renderer.domElement;
let last = null;
const dragAllowed = () => !!SCENES[sceneIndexAt(st.u)].drag && (() => { const s = SCENES[sceneIndexAt(st.u)]; return st.u >= s.h[0] - 0.1 && st.u <= s.h[1] + 0.1; })();
el.addEventListener('pointerdown', (e) => {
	if (!dragAllowed() || e.button !== 0 || sqz.pointerId !== null || bp.id !== null) return;
	st.dragging = true; last = { x: e.clientX, y: e.clientY, t: performance.now() }; st.vYaw = st.vPitch = 0;
	el.setPointerCapture(e.pointerId); el.classList.add('dragging');
});
el.addEventListener('pointermove', (e) => {
	if (!st.dragging) return;
	const now = performance.now(), dt = Math.max((now - last.t) / 1000, 1 / 240), dx = e.clientX - last.x, dy = e.clientY - last.y;
	st.dragYaw -= dx * 0.25; st.dragPitch = Math.min(18, Math.max(-6, st.dragPitch + dy * 0.2));
	st.vYaw = 0.6 * st.vYaw + 0.4 * (-dx * 0.25 / dt); st.vPitch = 0.6 * st.vPitch + 0.4 * (dy * 0.2 / dt);
	last = { x: e.clientX, y: e.clientY, t: now };
});
const endDrag = () => { if (!st.dragging) return; st.dragging = false; st.releaseT = st.time; el.classList.remove('dragging'); };
el.addEventListener('pointerup', endDrag); el.addEventListener('pointercancel', endDrag);

function step(dt) {
	st.time += dt;
	teardown.update(tearAt(st.u), dt, duckMesh);
	stepCTA(dt); bathHint(); gateStep(dt);
	if (bath) { const want = bathActive() && (bath.S.mode === 'dunk' || bath.submerged() > 0.06) ? 1 : 0; bathCamF += (want - bathCamF) * (1 - Math.exp(-dt * 2.6)); }
	stepSqueezeDemo(dt); squeeze.step(dt);
	setUniforms.uSetMix.value = teardown.state.ready ? teardown.state.s : 0;   // the open-state back light also lights the set
	floorMat.uniforms.uSqShadow.value = teardown.state.ready ? smooth(0.67, 1.0, teardown.state.s) : 0;   // squeaker shadow lands with it
	if (water) { water.setLevel(waterLevelAt(st.u)); if (bath) { water.state.bathActive = bathActive(); updateBathBounds(); updateTilt(); } water.update(dt); bathSounds(); floorMat.uniforms.uLift.value = Math.max(0, water.state.H - DRAFT);
		// the bath's deep water hides the duck's floor shadow (<= 1/255 measured): fade it out while the water rises
		floorMat.uniforms.uShadowOn.value = bath ? 1 - smooth(0.4 * WATER_FULL, 0.9 * WATER_FULL, water.state.H) : 1; }
	// light smoothing toward the native scroll position; settles exactly (snaps below 1e-4 vh)
	const k = 1 - Math.exp(-dt * 9.0);
	st.u += (st.uTarget - st.u) * k;
	if (Math.abs(st.uTarget - st.u) < 1e-4) st.u = st.uTarget;
	stepFinale();
	// pointer parallax
	st.ppx += (st.px - st.ppx) * (1 - Math.exp(-dt * 3)); st.ppy += (st.py - st.ppy) * (1 - Math.exp(-dt * 3));
	// drag inertia, then an eased return to the choreography after 1.2 s
	if (!st.dragging) {
		st.dragYaw += st.vYaw * dt; st.dragPitch += st.vPitch * dt;
		const f = Math.exp(-dt * 3.2); st.vYaw *= f; st.vPitch *= f;
		if (st.time - st.releaseT > 1.2 || !dragAllowed()) {
			const r = 1 - Math.exp(-dt * 1.6);
			st.dragYaw -= st.dragYaw * r; st.dragPitch -= st.dragPitch * r;
		}
		st.dragPitch = Math.min(18, Math.max(-6, st.dragPitch));
	}
	if (water && sceneIndexAt(st.u) === 5) {   // water: no high views (they only show the softbox faces from above)
		st.dragPitch = Math.min(4, Math.max(-3, st.dragPitch));
	}
}

// ================================================================ camera from the timeline
function applyCamera() {
	const p = cameraAt(st.u);
	// pointer parallax is damped in the squeaker close-up: a long lens turns 1.4 deg into a shell entering the frame
	const pk = 1 - 0.8 * Math.min(smooth(12.6, 12.92, st.u), 1 - smooth(sh(13.42), sh(13.6), st.u));
	// bath: while the duck is held under, the camera rises a few degrees and follows it down a little (eased), so the
	// duck stays in frame and is seen through the surface more from above
	if (bath && bathCamF > 1e-4) { p.pitch += BATH_CAM_PITCH * bathCamF; p.target = p.target.clone(); p.target.y -= 0.55 * Math.max(0, bath.S.s) * bathCamF; }
	const yaw = (p.yaw + st.dragYaw + st.ppx * 1.4 * pk) * DEG, pitch = Math.max(1.0, p.pitch + st.dragPitch - st.ppy * 0.9 * pk) * DEG;
	cam.position.set(p.target.x + p.dist * Math.cos(pitch) * Math.sin(yaw), p.target.y + p.dist * Math.sin(pitch), p.target.z + p.dist * Math.cos(pitch) * Math.cos(yaw));
	cam.up.set(0, 1, 0); cam.lookAt(p.target); cam.rotateZ(p.roll * DEG);
	cam.fov = p.fov;
	// beat B on screens wider than 16:10 (phone landscape): keep the 16:10 horizontal angle, so no shell enters at the sides
	const wideB = Math.min(smooth(12.45, 12.92, st.u), 1 - smooth(sh(13.42), sh(13.6), st.u));
	if (!TALL.on && wideB > 0 && vw / vh > 1.6) {
		const t = Math.tan(p.fov * DEG / 2) * 1.6 / (vw / vh);
		cam.fov = lerp(p.fov, 2 * Math.atan(t) / DEG, wideB);
	}
	cam.setViewOffset(vw, vh, (0.5 - p.fx) * vw, (0.5 - p.fy) * vh, vw, vh);
	cam.updateProjectionMatrix();
}

// ================================================================ WEIRDUCK headline (hero), drawn in WebGL behind the duck
let textCanvas = null, textTex = null, textSize = '';
// The title is one image rendered once in Chrome and scaled here: live canvas text depended on
// canvas wdth support, which WebKit lacks (and a feature test on ctx breaks once ctx.fontStretch is assigned).
const titleMeta = await (await fetch('tex/title_weirduck.json')).json();
const titleImg = new Image(); titleImg.src = 'tex/title_weirduck.png'; await titleImg.decode();
async function drawHeadline(w, h) {
	if (!textCanvas) textCanvas = document.createElement('canvas');
	textCanvas.width = w; textCanvas.height = h;
	const ctx = textCanvas.getContext('2d');
	ctx.clearRect(0, 0, w, h);
	const M = titleMeta, adv100 = M.advance * 100 / M.ref_px, asc100 = M.ascent * 100 / M.ref_px;
	// wide: 94 % of the width, centred at 26 % height; tall: 92 % of the width, top at 20 %
	const px = TALL.on ? 100 * w * 0.92 / adv100 : Math.min(100 * w * 0.94 / adv100, 100 * h * 0.36 / asc100);
	const k = px / M.ref_px, adv = M.advance * k, asc = M.ascent * k;
	const x0 = (w - adv) / 2, base = TALL.on ? 0.20 * h + asc : 0.26 * h + asc / 2;
	ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
	ctx.drawImage(titleImg, x0 - M.origin_x * k, base - M.baseline_y * k, M.w * k, M.h * k);
	// three allocates immutable storage on the first upload: a canvas of a new size needs a new texture, or the old
	// pixels outside the new size stay
	if (textTex && textSize !== `${w}x${h}`) { textTex.dispose(); textTex = null; }
	if (!textTex) { textTex = new THREE.CanvasTexture(textCanvas); textTex.colorSpace = THREE.NoColorSpace; textTex.generateMipmaps = false; textTex.minFilter = THREE.LinearFilter; }
	textSize = `${w}x${h}`;
	textTex.needsUpdate = true; backdropMat.uniforms.uText.value = textTex;
}
// ================================================================ DOM copy: opacity only, from data-in / data-out (u)
const FADE = 0.12;
const faders = [...document.querySelectorAll('.fx')].map((e) => ({ e, a: sh(parseFloat(e.dataset.in)), b: sh(parseFloat(e.dataset.out)), o: -1 }));   // data-in / data-out are in the base scroll scale, see sh()
const progressBar = document.querySelector('#progress i'), indexEl = document.getElementById('index'), navLinks = [...document.querySelectorAll('header nav a')];
let lastIdx = -1, lastBand = -1, lastSqO = -1;
function updateDOM() {
	const u = st.u;
	for (const f of faders) {
		const o = Math.min(smooth(f.a, f.a + FADE, u), 1 - smooth(f.b - FADE, f.b, u));
		const oq = Math.round(o * 1000) / 1000;
		if (oq !== f.o) { f.o = oq; f.e.style.opacity = oq; f.e.style.visibility = oq > 0 ? 'visible' : 'hidden'; }
	}
	progressBar.style.transform = `scaleX(${(u / U_END).toFixed(4)})`;
	const i = sceneIndexAt(u);
	if (i !== lastIdx) {
		lastIdx = i;
		indexEl.innerHTML = `<b>${String(i + 1).padStart(2, '0')}</b> / ${String(SCENES.length).padStart(2, '0')} &nbsp; <span>${SCENES[i].name}</span>`;
		navLinks.forEach((a) => a.classList.toggle('on', +a.dataset.go === i + 1));
	}
	// the squeak counter: bottom row, right end, after the first squeak
	const sqO = squeaks > 0 ? 1 : 0;
	if (sqO !== lastSqO) { lastSqO = sqO; squeakEl.style.opacity = sqO.toFixed(3); }
	// tall scene 3: the close-up fills the bottom, so the counter row gets a navy band (fades with the scene; text stays put)
	const band = TALL.on ? 0.92 * Math.min(smooth(3.5, 4.1, u), 1 - smooth(6.9, 7.5, u)) : 0;
	if (band !== lastBand) { lastBand = band; indexEl.style.setProperty('--ixbg', band.toFixed(3)); squeakEl.style.setProperty('--ixbg', band.toFixed(3)); }
	el.classList.toggle('grab', dragAllowed());
}

// ================================================================ specs callouts: thin lines attached to points on the duck
// Anchors are surface points with outward normals (duck local = world, the duck never moves). Each frame: project the
// anchor; hide it when its normal turns away from the camera; place the label outward from the duck's screen centre
// along the anchor's direction, so the line leaves the silhouette instead of crossing the body; push it further out
// (up to 3 tries) when it would overlap a label already placed or a line would cross one; otherwise hide it.
const CALLOUTS = [
	{ html: '<b>0</b>parameters', p: [0.010, 0.071, 0.0], u: 8.02, len: 84 },
	{ html: '<b>0</b>tokens', p: [0.030, 0.020, 0.012], u: 8.32, len: 96 },
	{ html: '<b>0</b>hallucinations', p: [-0.018, 0.036, 0.027], u: 8.62, len: 90 },
	{ html: 'Latency: none. It never replies.', p: [0.047, 0.045, 0.0], u: 8.92, len: 80 },
	{ html: 'Power: 0 W', p: [0.004, 0.012, 0.027], u: 9.22, len: 84 },
	{ html: 'Updates: never', p: [-0.043, 0.044, 0.0], u: 9.52, len: 84 },
];
// snap each anchor to the nearest mesh vertex and take its normal
{
	const pos = duckMesh.geometry.attributes.position, nrm = duckMesh.geometry.attributes.normal, v = new THREE.Vector3();
	for (const c of CALLOUTS) {
		let best = 1e9, bi = 0;
		for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i); const d = v.distanceToSquared(new THREE.Vector3(...c.p)); if (d < best) { best = d; bi = i; } }
		c.pos = new THREE.Vector3().fromBufferAttribute(pos, bi); c.nrm = new THREE.Vector3().fromBufferAttribute(nrm, bi).normalize();
	}
}
// occlusion proxies (slightly inside the surface): body and head spheres
const PROXIES = [{ c: new THREE.Vector3(-0.003, 0.029, 0), r: 0.024 }, { c: new THREE.Vector3(0.013, 0.054, 0), r: 0.0145 }];
function occluded(p) {
	const o = cam.position, d = p.clone().sub(o), L = d.length(); d.divideScalar(L);
	for (const s of PROXIES) {
		const oc = o.clone().sub(s.c), b = oc.dot(d), c = oc.lengthSq() - s.r * s.r, h = b * b - c;
		if (h > 0) { const t = -b - Math.sqrt(h); if (t > 0 && t < L - 0.001) return true; }
	}
	return false;
}
const svg = document.querySelector('#callouts svg'), calloutLayer = document.getElementById('callouts');
const NS = 'http://www.w3.org/2000/svg';
for (const c of CALLOUTS) {
	c.line = document.createElementNS(NS, 'line'); c.dot = document.createElementNS(NS, 'circle'); c.dot.setAttribute('r', '2.5');
	svg.appendChild(c.line); svg.appendChild(c.dot);
	c.label = document.createElement('div'); c.label.className = 'callout'; c.label.innerHTML = c.html; calloutLayer.appendChild(c.label);
	c.vis = 0;
}
// screen box (CSS px) of the visible duck geometry: the solid duck or the split parts
function duckBoxNow(only = null) {
	const meshes = [];
	if (!only && duckMesh.visible && duckRig.visible) meshes.push(duckMesh);
	if (teardown.state.group && teardown.state.group.visible && duckRig.visible) for (const k of (only ? [only] : ['half_L', 'half_R', 'squeaker'])) meshes.push(teardown.state.meshes[k].mesh);
	if (!meshes.length) return null;
	cam.updateMatrixWorld(); duckRig.updateMatrixWorld(true);
	const v = new THREE.Vector3(); let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
	for (const m of meshes) {
		const pos = m.geometry.attributes.position;
		for (let i = 0; i < pos.count; i += 9) {
			v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld).project(cam);
			const x = (v.x + 1) / 2 * vw, y = (1 - v.y) / 2 * vh;
			x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
		}
	}
	return { x0, y0, x1, y1 };
}
const toScreen = (v) => { const p = v.clone().project(cam); return new THREE.Vector2((p.x + 1) / 2 * vw, (1 - p.y) / 2 * vh); };
function segRect(a, b, r) {   // does segment a-b cross rect r {x0,y0,x1,y1}? (sampled)
	for (let i = 0; i <= 24; i++) { const x = lerp(a.x, b.x, i / 24), y = lerp(a.y, b.y, i / 24); if (x > r.x0 && x < r.x1 && y > r.y0 && y < r.y1) return true; }
	return false;
}
// tall: two fixed slots (under the headline, right-aligned; under the duck, left-aligned); the callouts come in pairs that
// cross-fade along the hold. Labels never move; a short leader runs from the slot to the anchor, which follows the orbit.
const PAIRS = [[0, 1, 7.9, 8.7], [3, 2, 8.7, 9.45], [5, 4, 9.45, 10.25]];   // [top slot, bottom slot, u in, u out]
function updateCalloutsTall(sceneA) {
	const u = st.u, gut = 24;
	const head = document.querySelector('#s4 .display').getBoundingClientRect();
	const db = duckBoxNow();
	const topY = head.bottom + 22, botY = db ? db.y1 + 24 : vh * 0.8;
	for (const c of CALLOUTS) c.label.style.opacity = c.line.style.opacity = c.dot.style.opacity = 0;
	for (const [ti, bi, u0, u1] of PAIRS) {
		const pa = Math.min(smooth(u0 - 0.06, u0 + 0.08, u), 1 - smooth(u1 - 0.12, u1 + 0.02, u)) * sceneA;
		if (pa <= 0.003) continue;
		for (const [i, slot] of [[ti, 'top'], [bi, 'bottom']]) {
			const c = CALLOUTS[i], w = c.label.offsetWidth || 120, h = c.label.offsetHeight || 20;
			const x0 = slot === 'top' ? vw - gut - w : gut, y0 = slot === 'top' ? topY : botY;
			c.label.style.transform = `translate(${x0.toFixed(1)}px, ${y0.toFixed(1)}px)`;
			const camDir = cam.position.clone().sub(c.pos).normalize();
			const facing = occluded(c.pos) ? 0 : smooth(-0.4, -0.15, c.nrm.dot(camDir));
			const A = toScreen(c.pos);
			const E = slot === 'top' ? new THREE.Vector2(x0 + w * 0.5, y0 + h + 6) : new THREE.Vector2(x0 + w * 0.5, y0 - 6);
			c.label.style.opacity = pa;
			const lo = pa * facing;
			c.line.setAttribute('x1', A.x.toFixed(1)); c.line.setAttribute('y1', A.y.toFixed(1)); c.line.setAttribute('x2', E.x.toFixed(1)); c.line.setAttribute('y2', E.y.toFixed(1));
			c.dot.setAttribute('cx', A.x.toFixed(1)); c.dot.setAttribute('cy', A.y.toFixed(1));
			c.line.style.opacity = c.dot.style.opacity = lo;
			c.vis = pa;
		}
	}
}
function updateCallouts(dt) {
	const u = st.u, sc = SCENES[3];
	const sceneA = Math.min(smooth(sc.h[0] - 0.1, sc.h[0] + 0.02, u), 1 - smooth(sc.h[1] - 0.1, sc.h[1] + 0.02, u));
	calloutLayer.style.visibility = sceneA > 0 ? 'visible' : 'hidden';
	if (sceneA <= 0) return;
	if (TALL.on) { updateCalloutsTall(sceneA); return; }
	const centre = toScreen(new THREE.Vector3(0.002, 0.036, 0));
	const camDir = new THREE.Vector3();
	const placed = [];
	for (const c of CALLOUTS) {
		camDir.copy(cam.position).sub(c.pos).normalize();
		const occ = occluded(c.pos);
		// hidden when a body/head proxy blocks it; points on the silhouette (normal ~ perpendicular) stay visible
		const facing = occ ? -1 : smooth(-0.4, -0.15, c.nrm.dot(camDir));
		const A = toScreen(c.pos);
		let dir = A.clone().sub(centre); if (dir.length() < 1) dir.set(0, -1); dir.normalize();
		let L = null, box = null;
		const w = c.label.offsetWidth || 120, h = c.label.offsetHeight || 20;
		for (let tries = 0; tries < 4 && facing > 0; tries++) {
			const len = c.len + tries * 34;
			const E = A.clone().addScaledVector(dir, len);
			const left = dir.x < -0.15, right = dir.x > 0.15;
			const x0 = left ? E.x - w - 8 : right ? E.x + 8 : E.x - w / 2, y0 = (left || right) ? E.y - h / 2 : (dir.y < 0 ? E.y - h - 6 : E.y + 6);
			const b = { x0, y0, x1: x0 + w, y1: y0 + h };
			const inView = b.x0 > 24 && b.x1 < vw - 24 && b.y0 > 70 && b.y1 < vh - 50;
			const hits = placed.some((p) => !(b.x1 + 10 < p.box.x0 || b.x0 - 10 > p.box.x1 || b.y1 + 6 < p.box.y0 || b.y0 - 6 > p.box.y1) || segRect(A, E, p.box) || segRect(p.A, p.E, b));
			if (inView && !hits) { L = E; box = b; break; }
		}
		const want = (L && u >= c.u) ? smooth(c.u, c.u + 0.1, u) * facing : 0;
		c.vis += (want - c.vis) * (1 - Math.exp(-dt * 10));
		const o = c.vis * sceneA;
		if (L) { c.L = L; c.box = box; c.A = A; placed.push({ box, A, E: L }); }
		if (!c.L || o < 0.003) { c.line.style.opacity = c.dot.style.opacity = c.label.style.opacity = 0; continue; }
		// the line is revealed from the anchor outward, the label fades in place
		const grow = smooth(c.u, c.u + 0.08, u);
		const E2 = A.clone().lerp(L || c.L, grow);
		c.line.setAttribute('x1', A.x.toFixed(1)); c.line.setAttribute('y1', A.y.toFixed(1)); c.line.setAttribute('x2', E2.x.toFixed(1)); c.line.setAttribute('y2', E2.y.toFixed(1));
		c.dot.setAttribute('cx', A.x.toFixed(1)); c.dot.setAttribute('cy', A.y.toFixed(1));
		c.line.style.opacity = c.dot.style.opacity = o;
		c.label.style.opacity = o * smooth(c.u + 0.04, c.u + 0.12, u);
		c.label.style.transform = `translate(${c.box.x0.toFixed(1)}px, ${c.box.y0.toFixed(1)}px)`;
	}
}

// ================================================================ resize + frame
// step the pixel ratio down by 0.25 (floor 1.25 on the mobile tier, 1 on desktop), the flood's canvas with it, while the 30-frame average stays above 20 ms
const PR_MIN = MOBILE ? 1.25 : 1;
let prStep = 2, ftAvg = [];
let sized = '';
async function resize(force = false) {
	layoutTrack(); readScroll();
	pixelRatio = Math.min(window.devicePixelRatio || 1, 2, MOBILE ? Math.sqrt(MOBILE_MAX_PX / (vw * vh)) : 2, prStep);
	const key = `${vw}x${vh}@${pixelRatio.toFixed(3)}:${TALL.on}`;
	if (key === sized && !force) return;   // a height-only change of the small viewport: nothing to rebuild
	sized = key;
	if (FIN.api) FIN.api.setRatio(pixelRatio);
	renderer.setPixelRatio(pixelRatio);
	renderer.setSize(vw, vh, false);
	renderer.domElement.style.width = vw + 'px'; renderer.domElement.style.height = vh + 'px';
	const db = renderer.getDrawingBufferSize(new THREE.Vector2());
	rt.setSize(db.x, db.y); backdropMat.uniforms.uRes.value.copy(db); postMat.uniforms.uRes.value.copy(db);
	if (water) water.resize(db.x, db.y);
	cam.aspect = vw / vh;
	await drawHeadline(db.x, db.y);
}
window.addEventListener('resize', () => { resize(); });

function renderFrame() {
	applyCamera();
	updateRing();
	cam.updateMatrixWorld();
	backdropMat.uniforms.uProjInv.value.copy(cam.projectionMatrixInverse);
	backdropMat.uniforms.uCamWorld.value.copy(cam.matrixWorld);
	backdropMat.uniforms.uCamPos.value.copy(cam.position);
	backdropMat.uniforms.uTextA.value = (1 - smooth(HEADLINE_OUT[0], HEADLINE_OUT[1], st.u)) * G.titleK;
	postMat.uniforms.uTime.value = st.time;
	// the floor shadow follows the duck; a floating duck's shadow slides away from the key light
	const lift = Math.max(0, duckRig.position.y - DRAFT);
	floorMat.uniforms.uOffset.value.set(duckRig.position.x, duckRig.position.z - lift * 0.9);
	if (bath) floorMat.uniforms.uYawCS.value.set(Math.cos(bath.S.yaw), Math.sin(bath.S.yaw));
	underU.uUnderOn.value = water && water.active ? 1 : 0;
	underU.uWaterY.value = water ? water.state.H : 0;
	if (bath) bath.setPixelScale(renderer.getDrawingBufferSize(PV2).y / (2 * Math.tan(cam.fov * DEG / 2)));
	updateYawLight();
	renderer.setRenderTarget(rt); renderer.render(scene, cam);
	postMat.uniforms.tScene.value = water ? water.render() : rt.texture;
	renderer.setRenderTarget(null); renderer.render(postScene, postCam);
}

await resize();
st.u = st.uTarget;
let started = false, lastT = performance.now();
function loop(now) {
	const dt = Math.min((now - lastT) / 1000, 0.1);
	if (started && (MOBILE || now - lastT < 250)) {   // desktop: a longer gap is a load or a hidden tab, not the frame rate
		ftAvg.push(now - lastT); if (ftAvg.length > 30) ftAvg.shift();
		if (ftAvg.length === 30 && ftAvg.reduce((a, b) => a + b, 0) / 30 > 20 && pixelRatio > PR_MIN && (MOBILE || ftAvg.filter((d) => d > 20).length >= 8)) {   // desktop: really slow, not two or three loading hitches
			prStep = Math.max(PR_MIN, pixelRatio - 0.25); ftAvg.length = 0; resize(true);
		}
	}
	lastT = now;
	FIN.now = now;
	step(dt);
	updateHover(); updateSqueezeDrag(); updateDOM(); gateDom(); renderFrame(); updateCallouts(dt); updateSqueezeHint();
	if (!started) {
		gl.finish(); started = true; setTimeout(() => teardown.load(), 400);   // split duck after the hero is up
		setTimeout(() => teardown.prepareAudio(), 1500);   // the first squeeze then only resumes it (~100 ms saved on that press)
		gateInit();
	}
	requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
