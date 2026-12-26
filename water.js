// WATER TEST: the studio floods. A heightfield wave simulation (ping-pong render targets) drives the normals of a flat
// water sheet that is ray-traced per pixel in one full-screen pass: Fresnel mix of a reflection (the lit sweep, the
// softbox faces, and a planar reflection of the duck) and a refraction (the scene behind, re-projected along the refracted
// ray, absorbed and tinted by the path length under water), plus a meniscus line where water meets the vinyl.
// The duck floats on a damped oscillator driven by the same ring events the simulation receives (no GPU read-back).
import * as THREE from 'three';

const SIM_N = 256;          // simulation grid (cells per side)
const SIM_SIZE = 0.5;       // metres covered by the grid, centred on the duck
const SIM_HZ = 120;         // fixed simulation rate (frame-rate independent)
const DRAFT = 0.0708 / 4;   // hollow vinyl duck riding at about a quarter of its height
const MAX_DROPS = 8;

export function createWater({ renderer, scene, cam, duckRig, duckMesh, rt, SET_CHUNK, setUniforms, lean = false }) {
	const fsGeo = new THREE.PlaneGeometry(2, 2);
	const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

	// ---------------------------------------------------------------- duck footprint at the waterline (from the mesh)
	const fp = (() => {
		const pos = duckMesh.geometry.attributes.position, v = new THREE.Vector3();
		let x0 = 1, x1 = -1, z0 = 1, z1 = -1;
		for (let i = 0; i < pos.count; i++) { v.fromBufferAttribute(pos, i); if (Math.abs(v.y - DRAFT) < 0.0015) { x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x); z0 = Math.min(z0, v.z); z1 = Math.max(z1, v.z); } }
		return { cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, rx: (x1 - x0) / 2, rz: (z1 - z0) / 2 };
	})();

	// ---------------------------------------------------------------- simulation
	const simOpts = { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping };
	let simA = new THREE.WebGLRenderTarget(SIM_N, SIM_N, simOpts), simB = new THREE.WebGLRenderTarget(SIM_N, SIM_N, simOpts);
	const simMat = new THREE.ShaderMaterial({
		uniforms: {
			tPrev: { value: null }, uTexel: { value: 1 / SIM_N }, uC: { value: 0.55 }, uDamp: { value: 0.9965 },
			uDrops: { value: Array.from({ length: MAX_DROPS }, () => new THREE.Vector4()) }, uNumDrops: { value: 0 },
			uEllipse: { value: new THREE.Vector4(0.5, 0.5, 0.1, 0.1) }, uEllRot: { value: new THREE.Vector2(1, 0) }, uDuckVel: { value: 0 }, uReset: { value: 0 },
		},
		vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
		fragmentShader: /* glsl */`
		varying vec2 vUv; uniform sampler2D tPrev; uniform float uTexel, uC, uDamp, uDuckVel, uReset; uniform vec4 uDrops[${MAX_DROPS}]; uniform int uNumDrops; uniform vec4 uEllipse; uniform vec2 uEllRot;
		void main() {
			vec4 c = texture2D(tPrev, vUv);
			float h = c.r, v = c.g;
			float avg = 0.25 * (texture2D(tPrev, vUv + vec2(uTexel, 0.0)).r + texture2D(tPrev, vUv - vec2(uTexel, 0.0)).r
				+ texture2D(tPrev, vUv + vec2(0.0, uTexel)).r + texture2D(tPrev, vUv - vec2(0.0, uTexel)).r);
			v += (avg - h) * 2.0 * uC;
			v *= uDamp;
			h += v;
			for (int i = 0; i < ${MAX_DROPS}; i++) {
				if (i >= uNumDrops) break;
				float d = length(vUv - uDrops[i].xy) / uDrops[i].z;
				if (d < 1.0) h += uDrops[i].w * (0.5 + 0.5 * cos(d * 3.14159265));
			}
			vec2 dq = vUv - uEllipse.xy; dq = vec2(uEllRot.x * dq.x - uEllRot.y * dq.y, uEllRot.y * dq.x + uEllRot.x * dq.y);   // into the duck's frame
			float e = uEllipse.z > 1e-5 ? length(dq / uEllipse.zw) : 9.0;
			if (e < 1.0) { h = 0.0; v = 0.0; }                                   // the hull: rings reflect off it
			else if (e < 1.35) h += uDuckVel * (1.0 - (e - 1.0) / 0.35);       // the bobbing hull pushes water: its own rings
			vec2 m = min(vUv, 1.0 - vUv); float edge = smoothstep(0.0, 0.12, min(m.x, m.y));
			h *= mix(0.97, 1.0, edge); v *= mix(0.9, 1.0, edge);                  // absorbing border: no reflections from the grid edge
			gl_FragColor = vec4(h * (1.0 - uReset), v * (1.0 - uReset), 0.0, 1.0);
		}`,
		depthTest: false, depthWrite: false,
	});
	const simScene = new THREE.Scene(); simScene.add(new THREE.Mesh(fsGeo, simMat));

	// ---------------------------------------------------------------- planar reflection of the duck
	const reflRT = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: lean ? 0 : 4 });   // lean (mobile tier): half resolution, no MSAA
	const reflCam = new THREE.PerspectiveCamera();
	const texMatrix = new THREE.Matrix4();
	const clipPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
	duckMesh.layers.enable(1);
	reflCam.layers.set(1);

	// ---------------------------------------------------------------- water surface pass (full screen)
	const outRT = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, depthBuffer: false });
	const waterMat = new THREE.ShaderMaterial({
		uniforms: {
			...setUniforms,
			tScene: { value: rt.texture }, tDepth: { value: rt.depthTexture }, tSim: { value: null }, tRefl: { value: reflRT.texture },
			uRes: { value: new THREE.Vector2(1, 1) }, uProjInv: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() },
			uViewProj: { value: new THREE.Matrix4() }, uCamPos: { value: new THREE.Vector3() }, uTexMatrix: { value: texMatrix },
			uH: { value: 0 }, uSimSize: { value: SIM_SIZE }, uSimTexel: { value: 1 / SIM_N },
			uAbs: { value: new THREE.Vector3(12, 8.5, 6.5) }, uInScatter: { value: new THREE.Vector3(0.0012, 0.0024, 0.0085) },
			uRefrK: { value: 1.0 }, uDuckRefr: { value: 0.06 }, uDunk: { value: 0 }, uUnderF: { value: 0.25 }, uUnderTop: { value: 0.72 }, uUnderTint: { value: new THREE.Vector3(0.93, 1.0, 0.86) }, uUnderCaus: { value: 1.0 }, uReflOn: { value: 1 }, uReflDistort: { value: 1.2 }, uWet: { value: 0.0026 }, uCaustic: { value: 0.9 },
			uTime: { value: 0 }, uSwell: { value: 1.0 }, uHull: { value: new THREE.Vector4(0, 0, 0.04, 0.03) }, uHullRot: { value: new THREE.Vector2(1, 0) }, uSlope: { value: new THREE.Vector2() }, uBlur: { value: 1 }, uFog: { value: 22 }, uDeep: { value: new THREE.Vector3(0.0022, 0.0045, 0.016) },
			// the light pool on the sweep as the water sees it: a broad soft lobe towards the lit part of the backdrop
			uPool: { value: new THREE.Vector3(-0.574, 0.11, -0.482) }, uGlow: { value: new THREE.Vector3(0.012, 0.022, 0.075) }, uGlowW: { value: 0.35 }, uGlowEl: { value: 0.45 },
		},
		vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
		fragmentShader: /* glsl */`
		varying vec2 vUv;
		uniform sampler2D tScene, tDepth, tSim, tRefl; uniform vec2 uRes; uniform mat4 uProjInv, uCamWorld, uViewProj, uTexMatrix;
		uniform float uReflOn, uTime, uSwell, uGlowW, uGlowEl, uFog, uBlur; uniform vec4 uHull; uniform vec2 uHullRot, uSlope; uniform vec3 uDeep; uniform vec3 uPool, uGlow; uniform float uH, uSimSize, uSimTexel, uRefrK, uDuckRefr, uDunk, uUnderF, uUnderTop, uUnderCaus; uniform vec3 uUnderTint; uniform float uReflDistort, uWet, uCaustic; uniform vec3 uAbs, uInScatter, uCamPos;
		${SET_CHUNK}
		float simH(vec2 xz) { vec2 s = xz / uSimSize + 0.5; return texture2D(tSim, s).r; }
		float simFade(vec2 xz) { vec2 s = xz / uSimSize + 0.5; vec2 m = min(s, 1.0 - s); return smoothstep(0.0, 0.14, min(m.x, m.y)); }
		vec3 waterNormal(vec2 xz, out float lap) {
			float e = uSimSize * uSimTexel;
			float c = simH(xz), l = simH(xz - vec2(e, 0.0)), r = simH(xz + vec2(e, 0.0)), b = simH(xz - vec2(0.0, e)), t = simH(xz + vec2(0.0, e));
			float f = simFade(xz);
			lap = (l + r + b + t - 4.0 * c) * f;
			// heights are in millimetres; slope = dh / dx
			vec2 g = vec2(r - l, t - b) * 0.001 / (2.0 * e) * f;
			// a constant, very low, slow swell (three long waves, sub-millimetre), so still water still breathes
			vec3 W1 = vec3(normalize(vec2(0.8, 0.6)), 6.2831853 / 0.115), W2 = vec3(normalize(vec2(-0.35, 0.94)), 6.2831853 / 0.078), W3 = vec3(normalize(vec2(0.97, -0.24)), 6.2831853 / 0.165);
			float sw = uSwell * 0.001;
			g += sw * 0.30 * W1.z * W1.xy * cos(dot(xz, W1.xy) * W1.z - uTime * W1.z * 0.055 + 0.3);
			g += sw * 0.18 * W2.z * W2.xy * cos(dot(xz, W2.xy) * W2.z - uTime * W2.z * 0.045 + 1.7);
			g += sw * 0.32 * W3.z * W3.xy * cos(dot(xz, W3.xy) * W3.z - uTime * W3.z * 0.065 + 4.1);
			g += uSlope;   // a tilted bath: the whole surface leans (sloshing)
			return normalize(vec3(-g.x, 1.0, -g.y));
		}
		vec3 waterNormalLow(vec2 xz, float k, out float lap) {   // the same surface, gradients over k cells (smooth, low frequency)
			float e = uSimSize * uSimTexel * k;
			float l = simH(xz - vec2(e, 0.0)), r = simH(xz + vec2(e, 0.0)), b = simH(xz - vec2(0.0, e)), t = simH(xz + vec2(0.0, e));
			float f = simFade(xz); lap = 0.0;
			vec2 g = vec2(r - l, t - b) * 0.001 / (2.0 * e) * f + uSlope;
			return normalize(vec3(-g.x, 1.0, -g.y));
		}
		// light focused by the surface onto a point D metres below it: a thin refracting sheet bends the light by
		// (1 - 1/n) of the slope, so the beam area scales by J = 1 + 0.25 D curvature; bright lines where J nears 0.
		// The curvature comes from the simulated heights over 2 cells; the slow swell adds a faint shimmer at rest.
		float causticAt(vec2 xz, float D) {
			float e = uSimSize * uSimTexel * 2.0;
			float c = simH(xz), l = simH(xz - vec2(e, 0.0)), r = simH(xz + vec2(e, 0.0)), b = simH(xz - vec2(0.0, e)), t = simH(xz + vec2(0.0, e));
			float kap = (l + r + b + t - 4.0 * c) * 0.001 / (e * e) * simFade(xz);
			vec3 W1 = vec3(normalize(vec2(0.8, 0.6)), 6.2831853 / 0.115), W3 = vec3(normalize(vec2(0.97, -0.24)), 6.2831853 / 0.165);
			float sw = uSwell * 0.001;
			kap -= 14.0 * sw * (0.30 * W1.z * W1.z * sin(dot(xz, W1.xy) * W1.z - uTime * W1.z * 0.055 + 0.3)
			                  + 0.32 * W3.z * W3.z * sin(dot(xz, W3.xy) * W3.z - uTime * W3.z * 0.065 + 4.1));
			float J = 1.0 + 0.25 * D * kap * uUnderCaus;
			return clamp(1.0 / max(J, 0.22) - 1.0, -0.35, 2.6);
		}
		// the surface normal of the height field box-filtered over 4x4 points s apart (a true low-pass: a central difference
		// over a wide spacing alone still aliases a fine ripple)
		vec3 waterNormalBox(vec2 xz, float s) {
			float gx = 0.0, gz = 0.0;
			for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
				float h = simH(xz + (vec2(float(i), float(j)) - 1.5) * s);
				gx += i >= 2 ? h : -h; gz += j >= 2 ? h : -h;
			}
			vec2 g = vec2(gx, gz) * 0.001 / (16.0 * s) * simFade(xz) + uSlope;
			return normalize(vec3(-g.x, 1.0, -g.y));
		}
		vec3 worldFromDepth(vec2 uv, float z) {
			vec4 v = uProjInv * vec4(uv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0); v /= v.w;
			return (uCamWorld * v).xyz;
		}
		void main() {
			vec2 uv = vUv;
			vec4 sc = texture2D(tScene, uv);
			if (uH <= 0.0002) { gl_FragColor = sc; return; }
			vec4 vv = uProjInv * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
			vec3 O = uCamPos, d = normalize((uCamWorld * vec4(vv.xyz / vv.w, 0.0)).xyz);
			float dz = texture2D(tDepth, uv).r;
			bool duck = dz < 0.99999;
			float tS; vec3 Ps;
			if (duck) { Ps = worldFromDepth(uv, dz); tS = length(Ps - O); }
			else { setRadiance(O, d, tS); Ps = O + d * min(tS, 50.0); }
			float tW = d.y < 0.0 ? (uH - O.y) / d.y : 1e9;
			// above the water: a thin wet band on the vinyl just above the waterline
			vec4 scA = sc;
			if (duck && Ps.y > uH && Ps.y < uH + uWet) scA.rgb *= mix(0.5, 1.0, smoothstep(0.0, uWet, Ps.y - uH));
			// the waterline on the duck is blended over +-1.2 mm along the view ray: a hard test showed stair steps where
			// the hull is seen at a grazing angle (depth precision), most on the mobile tier
			float wW = duck ? smoothstep(-0.0012, 0.0012, tS - tW) : 1.0;
			if (O.y <= uH || tW <= 0.0 || (!duck && tW >= tS) || wW <= 0.0) { gl_FragColor = scA; return; }
			vec3 Pw = O + d * min(tW, tS);
			float lap; vec3 N = waterNormal(Pw.xz, lap);
			// over the part of the duck that is under the water (art-directed, see the refraction below): the surface there
			// is read with low-passed normals (no ripple-frequency stripes) and reflects at most a quarter of the light
			bool underDuck = duck && Ps.y < uH - 0.0003;
			// the outline of a duck held under is bent by the full ripple normals, outward too: a water pixel whose bent
			// sample lands on the submerged duck shows the duck (strong right after the push, a pixel or two once calm)
			// at a grazing view one pixel row spans several sim cells: widen the low-pass with the pixel's footprint on the
			// surface, or the offsets alternate from row to row (horizontal tears in the outline)
			// (only on the duck's own submerged pixels, and on water pixels while the duck is held under: nothing at rest)
			float fpC = max(length(dFdx(Pw.xz)), length(dFdy(Pw.xz))) / (uSimSize * uSimTexel);
			bool bend = duck || uDunk > 0.5;
			vec3 NL = N; vec2 ruvD = uv; float dzD = dz; vec3 Pd = Ps;
			if (bend) {
				NL = waterNormalBox(Pw.xz, uSimSize * uSimTexel * max(3.0, 2.0 * fpC));   // smooth wobble (no tearing)
				ruvD = clamp(uv + NL.xz * uDuckRefr, 0.001, 0.999);
				dzD = texture2D(tDepth, ruvD).r;
				if (!duck && dzD < 0.99999) { vec3 Q = worldFromDepth(ruvD, dzD); if (Q.y < uH - 0.0015) { underDuck = true; Pd = Q; } }
			}
			if (underDuck) N = NL;
			vec3 V = -d;
			float cosi = max(dot(N, V), 0.0);
			float F = 0.02 + 0.98 * pow(1.0 - cosi, 5.0);
			// over a submerged duck the sheen follows the view angle only (a ripple crest changed it in a hard band)
			if (underDuck) { float c0 = max(V.y, 0.0); F = min(0.02 + 0.98 * pow(1.0 - c0, 5.0), uUnderF); }
			// reflection: the lit set, the softbox faces, then the duck from the mirrored camera on top
			vec3 r = reflect(d, N); if (r.y < 0.002) r = normalize(vec3(r.x, 0.002, r.z));
			// over a submerged duck the set's hard edges (softbox faces, the sweep's rim) drew a band across it: there only the
			// smooth backdrop glow below reflects (a faint broad sheen)
			float tR; vec3 refl = underDuck ? vec3(0.0) : setRadiance(Pw, r, tR) + emitters(Pw, r);
			float sj = 0.22 + sqrt(2.0 * 1.0 * uH);   // where the sweep's curve rises out of the water
			float farFade = smoothstep(0.0, 0.16, sj - dot(Pw, uBack));
			// the backdrop's glow as the water sees it: strongest towards the light pool and close to the horizon, falling off
			// slowly with elevation, so even small ripples tilt the reflected ray across a visible gradient
			vec2 pd = normalize((uPool - Pw).xz), rd = normalize(r.xz + 1e-6);
			float glow = exp((dot(rd, pd) - 1.0) / uGlowW) * exp(-max(r.y, 0.0) / uGlowEl) * smoothstep(-0.005, 0.03, r.y);
			refl += uGlow * glow * farFade;
			vec4 rc = uTexMatrix * vec4(Pw, 1.0);
			// the reflected point lies further from the surface the further this water point is from the hull, so the ripple
			// displacement of the duck's reflection grows from zero at the waterline (no sideways shift of the hull's mirror image)
			vec2 hq = Pw.xz - uHull.xy; hq = vec2(uHullRot.x * hq.x - uHullRot.y * hq.y, uHullRot.y * hq.x + uHullRot.x * hq.y);
			float hullD = uHull.z > 1e-5 ? max(0.0, length(hq / uHull.zw) - 1.0) * 0.5 * (uHull.z + uHull.w) : 1.0;
			vec2 ruv = rc.xy / rc.w + N.xz * uReflDistort * clamp(hullD / 0.03, 0.0, 1.0);
			vec4 dr = texture2D(tRefl, ruv);
			// (not on the duck's own part under the surface: there the mirror sample sits on the mirror image's clipped
			// waterline, which the half-size mirror target draws as stair steps)
			refl = mix(refl, dr.rgb, clamp(dr.a, 0.0, 1.0) * uReflOn * (underDuck ? 0.0 : 1.0));
			float L = clamp(tS - tW, 0.0, 0.25);
			vec3 refr;
			if (underDuck) {
				// the duck below the surface, drawn at its apparent depth (vertices compressed 0.75 toward the surface), seen
				// where it is, bent by the low-passed surface normals (a few px), softly blurred (~2.5 px at 720p) so the eye
				// and the bill survive, and wet-dim: half or more of its brightness, shifted toward blue-green, a little
				// contrast lost; the base keeps >= 60 % of what the top keeps
				vec2 ruv2 = ruvD;
				if (dzD >= 0.99999 || worldFromDepth(ruv2, dzD).y > uH - 0.0003) ruv2 = uv;
				refr = texture2D(tScene, ruv2).rgb;
				float br = uBlur * 2.5 / 720.0;
				vec3 acc = refr; float wsum = 1.0;
				for (int i = 0; i < 6; i++) {
					float a = float(i) * 1.0472 + uTime * 0.5; vec2 tu = clamp(ruv2 + vec2(cos(a), sin(a) * uRes.x / uRes.y) * br, 0.001, 0.999);
					float tz = texture2D(tDepth, tu).r;
					if (tz >= 0.99999 || worldFromDepth(tu, tz).y < uH - 0.0015) { acc += texture2D(tScene, tu).rgb; wsum += 1.0; }
				}
				refr = acc / wsum;
				float depth01 = clamp((uH - Pd.y) / 0.055, 0.0, 1.0);
				float keep = mix(uUnderTop, uUnderTop * 0.62, depth01);                      // value: top .. base
				refr = refr * keep * uUnderTint + uDeep * (0.04 + 0.12 * depth01);           // yellow kept (hue a touch greener), little navy
				// light from the moving surface on the duck's upward-facing parts (strongest right after the push)
				vec3 nS = normalize(cross(dFdx(Pd), dFdy(Pd) + 1e-7)); if (nS.y < 0.0) nS = -nS;
				float caus = causticAt(Pd.xz, uH - Pd.y) * smoothstep(0.2, 0.8, nS.y);
				refr *= 1.0 + 0.5 * caus;
			} else {
				// refraction: continue along the refracted ray for the same distance, re-project, sample the scene there
				vec3 tdir = refract(d, N, 1.0 / 1.333);
				vec3 Pr = Pw + tdir * min(L, 0.018) * uRefrK;
				vec4 pc = uViewProj * vec4(Pr, 1.0); vec2 ruv2 = clamp(pc.xy / pc.w * 0.5 + 0.5, 0.001, 0.999);
				// a re-projected sample that lands on something above the water (the duck's upper body) is not what lies under
				// this point: fall back to the straight-through sample
				float dz2 = texture2D(tDepth, ruv2).r;
				if (dz2 < 0.99999) {
					if (!duck) ruv2 = uv;   // the water and floor here must not show a sample of the duck (no yellow-green fringe)
					else { vec3 Q = worldFromDepth(ruv2, dz2); if (Q.y > uH - 0.0005 || length(Q - O) < tW) ruv2 = uv; }
				}
				refr = texture2D(tScene, ruv2).rgb;
			}
			// caustic-like shimmer on what lies under a curved patch of surface (focusing where the surface is concave)
			if (!underDuck) {   // (the duck under water has its own art-directed look above)
				refr *= 1.0 + clamp(-lap * uCaustic, -0.45, 0.9) * smoothstep(0.004, 0.02, L);
				vec3 T = exp(-uAbs * L);
				refr = refr * T + uInScatter * (1.0 - T);
				refr = mix(refr, uDeep, 1.0 - exp(-uFog * clamp(uH - Ps.y, 0.0, 0.05)));   // a little murk: darker and navy with depth below the surface
			}
			vec3 col = refr * (1.0 - F) + refl * F;
			// meniscus: where the water climbs the vinyl the surface curls up and darkens in a thin line
			if (duck && uHull.z > 1e-5) { float m = 1.0 - smoothstep(0.0, 0.0028, tS - tW); col *= 1.0 - 0.6 * m; }   // only where the duck pierces the surface
			gl_FragColor = vec4(mix(scA.rgb, col, wW), 1.0);
		}`,
		depthTest: false, depthWrite: false,
	});
	const waterScene = new THREE.Scene(); waterScene.add(new THREE.Mesh(fsGeo, waterMat));

	// ---------------------------------------------------------------- state
	const W = {
		H: 0, floating: 0, simTime: 0, acc: 0, drops: [], arrivals: [],
		bob: 0, vbob: 0, tx: 0, vtx: 0, tz: 0, vtz: 0, nextIdle: 3.0, seed: 1234567, lastPtr: null,
		fp, DRAFT, SIM_N, SIM_SIZE,
	};
	const rand = () => { W.seed = (W.seed * 1664525 + 1013904223) >>> 0; return W.seed / 4294967296; };

	let bath = null;
	// the hull at the waterline: turned with the duck's yaw; it shrinks as the duck goes under (no hull once it is below)
	const hullYaw = () => (bath ? bath.S.yaw : 0);
	const hullScale = () => { if (!bath) return 1; const d = bath.submerged(); return d >= 0.0705 ? 0 : Math.min(1, Math.sqrt(Math.max(0, 1 - Math.max(0, d - 0.03) / 0.041))); };
	function addDrop(x, z, amp, radius) {
		W.drops.push([x, z, amp, radius]);
		// the same ring reaches the duck later and nudges it (no read-back from the GPU)
		const dx = x - duckRig.position.x, dz = z - duckRig.position.z, dist = Math.hypot(dx, dz);
		W.arrivals.push({ t: W.simTime + Math.max(0, dist - 0.04) / 0.16, amp, dist, dx: dx / (dist || 1), dz: dz / (dist || 1) });
	}

	function stepSim(n) {
		for (let i = 0; i < n; i++) {
			const batch = W.drops.splice(0, MAX_DROPS);
			simMat.uniforms.uNumDrops.value = batch.length;
			batch.forEach(([x, z, amp, r], k) => simMat.uniforms.uDrops.value[k].set(x / SIM_SIZE + 0.5, z / SIM_SIZE + 0.5, r / SIM_SIZE, amp));
			const p = duckRig.position;
			const hs = hullScale(), cy = Math.cos(hullYaw()), sy = Math.sin(hullYaw());
			const hx = p.x + cy * fp.cx + sy * fp.cz, hz = p.z - sy * fp.cx + cy * fp.cz;   // footprint centre turned with the duck
			simMat.uniforms.uEllipse.value.set(hx / SIM_SIZE + 0.5, hz / SIM_SIZE + 0.5, fp.rx * 0.97 * hs / SIM_SIZE, fp.rz * 0.97 * hs / SIM_SIZE);
			simMat.uniforms.uEllRot.value.set(Math.cos(hullYaw()), Math.sin(hullYaw()));   // world -> duck frame: lx = c dx - s dz, lz = s dx + c dz
			simMat.uniforms.uDuckVel.value = W.floating * W.vbob * 1000 * 0.006;   // mm per step from the hull's vertical speed
			simMat.uniforms.uReset.value = W.H < 0.0005 ? 1 : 0;
			simMat.uniforms.tPrev.value = simA.texture;
			renderer.setRenderTarget(simB); renderer.render(simScene, orthoCam);
			[simA, simB] = [simB, simA];
		}
		renderer.setRenderTarget(null);
	}

	// one simulation-time step of the duck (damped springs), dt fixed
	function stepDuck(dt) {
		const t = W.simTime;
		if (bath) {   // the bath owns the duck; ring arrivals push and lift it a little
			for (let i = W.arrivals.length - 1; i >= 0; i--) {
				const a = W.arrivals[i]; if (a.t > t) continue;
				const k = Math.exp(-a.dist / 0.09) * a.amp;
				if (a.dist > 0.03) { bath.S.vx -= 0.012 * k * a.dx; bath.S.vz -= 0.012 * k * a.dz; bath.S.vs -= 0.02 * k; bath.S.wr += 0.8 * k * a.dz; bath.S.wp -= 0.8 * k * a.dx; }
				W.arrivals.splice(i, 1);
			}
			bath.step(dt, { active: W.bathActive, H: W.H, nudge: W.nudge }); W.nudge = null;
			W.vbob = -bath.S.vs;
			return;
		}
		for (let i = W.arrivals.length - 1; i >= 0; i--) {
			const a = W.arrivals[i]; if (a.t > t) continue;
			const k = Math.exp(-a.dist / 0.09) * a.amp;
			W.vbob += 0.006 * k; W.vtx += 0.10 * k * a.dz; W.vtz -= 0.10 * k * a.dx;
			W.arrivals.splice(i, 1);
		}
		const spring = (x, v, w, z, drive) => { const acc = -w * w * (x - drive) - 2 * z * w * v; return [x + (v + acc * dt) * dt, v + acc * dt]; };
		[W.bob, W.vbob] = spring(W.bob, W.vbob, 2 * Math.PI / 1.15, 0.22, 0.0011 * Math.sin(t * 2 * Math.PI / 3.6));
		[W.tx, W.vtx] = spring(W.tx, W.vtx, 2 * Math.PI / 1.5, 0.28, 0.006 * Math.sin(t * 2 * Math.PI / 4.3 + 0.7));
		[W.tz, W.vtz] = spring(W.tz, W.vtz, 2 * Math.PI / 1.7, 0.28, 0.005 * Math.sin(t * 2 * Math.PI / 5.1 + 2.1));
		const lim = 4 * Math.PI / 180;
		W.tx = Math.max(-lim, Math.min(lim, W.tx)); W.tz = Math.max(-lim, Math.min(lim, W.tz));
		// a rare small ring somewhere on the water, so the hold never looks frozen
		if (t >= W.nextIdle) {
			const a = rand() * Math.PI * 2, r = 0.07 + rand() * 0.12;
			addDrop(Math.cos(a) * r, Math.sin(a) * r, 0.35 + rand() * 0.2, 0.005);
			W.nextIdle = t + 5 + rand() * 4;
		}
	}

	function applyDuck() {
		const lift = Math.max(0, W.H - DRAFT);
		W.floating = Math.min(1, lift / 0.004);
		const f = W.floating, t = W.simTime;
		if (bath) { bath.apply(W.H, [0.0024 * Math.sin(t * 2 * Math.PI / 17) * f, 0.0018 * Math.sin(t * 2 * Math.PI / 23 + 1) * f]); duckRig.position.y = Math.max(DRAFT, duckRig.position.y); return; }   // never below the floor
		duckRig.position.set(0.0024 * Math.sin(t * 2 * Math.PI / 17) * f, lift + DRAFT + W.bob * f, 0.0018 * Math.sin(t * 2 * Math.PI / 23 + 1) * f);
		duckRig.rotation.set(W.tx * f, 0, W.tz * f);
	}

	// ---------------------------------------------------------------- public
	return {
		state: W,
		attachBath(b) { bath = b; },
		addDrop: (x, z, amp, r) => addDrop(x, z, amp, r),
		get active() { return W.H > 0.0002; },
		setLevel(H) { W.H = H; waterMat.uniforms.uH.value = H; },
		update(dt) {
			if (!this.active) { W.bob = W.vbob = W.tx = W.vtx = W.tz = W.vtz = 0; applyDuck(); if (W.acc !== -1) { stepSim(1); W.acc = -1; } return; }
			if (W.acc < 0) W.acc = 0;
			W.acc += dt;
			let n = 0;
			while (W.acc >= 1 / SIM_HZ - 1e-9 && n < 8) { W.acc -= 1 / SIM_HZ; W.simTime += 1 / SIM_HZ; stepDuck(1 / SIM_HZ); n++; }
			applyDuck();
			if (n) stepSim(n);
		},
		drop(x, z, amp = 1.2, radius = 0.007) { if (this.active) addDrop(x, z, amp, radius); },
		// pointer over the water: a wake of small drops along the path, strength from speed
		pointerAt(ndcX, ndcY, moving = true) {
			if (!this.active) { W.lastPtr = null; return null; }
			const p = new THREE.Vector3(ndcX, ndcY, 0.5).unproject(cam), d = p.sub(cam.position).normalize();
			if (d.y >= -1e-4) { W.lastPtr = null; return null; }
			const t = (W.H - cam.position.y) / d.y, x = cam.position.x + d.x * t, z = cam.position.z + d.z * t;
			if (Math.abs(x) > SIM_SIZE * 0.42 || Math.abs(z) > SIM_SIZE * 0.42) { W.lastPtr = null; return null; }
			if (moving) {
				if (W.lastPtr) {
					const dist = Math.hypot(x - W.lastPtr[0], z - W.lastPtr[1]);
					if (dist > 0.004) {
						const n = Math.min(6, Math.ceil(dist / 0.006));
						for (let i = 1; i <= n; i++) addDrop(W.lastPtr[0] + (x - W.lastPtr[0]) * i / n, W.lastPtr[1] + (z - W.lastPtr[1]) * i / n, Math.min(0.6, 0.15 + dist * 14) / Math.sqrt(n), 0.005);
						W.lastPtr = [x, z];
					}
				} else W.lastPtr = [x, z];
			}
			return [x, z];
		},
		resize(w, h) { reflRT.setSize(lean ? Math.max(2, w >> 1) : w, lean ? Math.max(2, h >> 1) : h); outRT.setSize(w, h); waterMat.uniforms.uRes.value.set(w, h); },
		// call after the main scene is rendered into rt; returns the texture the post pass should read
		render() {
			if (!this.active) return rt.texture;
			const H = W.H;
			// mirrored camera (as in three's Reflector), only the duck (layer 1), clipped to the part above the water
			const cw = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld), n = new THREE.Vector3(0, 1, 0), P0 = new THREE.Vector3(0, H, 0);
			const rot = new THREE.Matrix4().extractRotation(cam.matrixWorld);
			const view = P0.clone().sub(cw).reflect(n).negate().add(P0);
			const look = new THREE.Vector3(0, 0, -1).applyMatrix4(rot).add(cw);
			const target = P0.clone().sub(look).reflect(n).negate().add(P0);
			reflCam.position.copy(view); reflCam.up.set(0, 1, 0).applyMatrix4(rot).reflect(n); reflCam.lookAt(target);
			reflCam.far = cam.far; reflCam.near = cam.near; reflCam.updateMatrixWorld(); reflCam.projectionMatrix.copy(cam.projectionMatrix);
			reflCam.projectionMatrixInverse.copy(cam.projectionMatrixInverse);
			texMatrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1).multiply(reflCam.projectionMatrix).multiply(reflCam.matrixWorldInverse);
			clipPlane.constant = -H;
			const bg = scene.background; scene.background = null;
			renderer.clippingPlanes = [clipPlane];
			renderer.setClearColor(0x000000, 0);
			renderer.setRenderTarget(reflRT); renderer.clear(); renderer.render(scene, reflCam);
			renderer.clippingPlanes = [];
			scene.background = bg;
			// water pass
			const u = waterMat.uniforms;
			u.tSim.value = simA.texture; u.uTime.value = W.simTime;
			u.uDunk.value = bath && bath.submerged() > 0.055 ? 1 : 0;   // mostly under: the held-under look
			{ const hs = hullScale(), cy = Math.cos(hullYaw()), sy = Math.sin(hullYaw());
				u.uHull.value.set(duckRig.position.x + cy * fp.cx + sy * fp.cz, duckRig.position.z - sy * fp.cx + cy * fp.cz, fp.rx * hs, fp.rz * hs);
				u.uHullRot.value.set(Math.cos(hullYaw()), Math.sin(hullYaw())); }
			u.uProjInv.value.copy(cam.projectionMatrixInverse); u.uCamWorld.value.copy(cam.matrixWorld); u.uCamPos.value.copy(cw);
			u.uViewProj.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
			renderer.setRenderTarget(outRT); renderer.render(waterScene, orthoCam); renderer.setRenderTarget(null);
			return outRT.texture;
		},
		uniforms: waterMat.uniforms,
	};
}
