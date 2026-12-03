// "crystal": a raymarched procedural crystal / folded lattice (KIFS SDF, WebGPU).
//
// A pure fragment shader that folds 3D space recursively (kaleidoscopic IFS)
// into a faceted crystalline lattice. The current compound's mass spectrum
// sets the fold angles, offset proportions, and symmetry character, and the
// crystal morphs smoothly whenever a new compound arrives. Live band energy
// breathes through the facets from core (lows) to tips (highs) in the
// station's warm-to-green-to-blue palette, while kicks pulse the recursion
// scale and internal crevice glow.
//
// Where the page cannot hear the stream (iOS gives none for a live stream,
// or while paused), a slow autonomous swell drives the bands, as in "bloom"
// and "sand".
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. It throws where WebGPU is not available.

const BANDS = 8; // log-spaced analyser bands, LOW_HZ .. LOW_HZ * SPAN
const LOW_HZ = 40;
const SPAN = 400;
const MAX_PEAKS = 32; // the station voices at most this many peaks too
const PEAK_FLOOR = 0.01;

const SHADER = /* wgsl */ `
struct Uniforms {
  resTime: vec4f,              // (width, height, time, dt)
  camPos: vec4f,               // (eye.xyz, fovScale)
  fold: vec4f,                 // (angleA, angleB, scale, twist)
  offset: vec4f,               // (offset.xyz, chamfer)
  audio: vec4f,                // (level, kick, glow, changed)
  compound: vec4f,             // (centroid, spread, octaMix, harmonic)
  bands: array<vec4f, 2>,      // 8 live analyser bands
  peakWeights: array<vec4f, 2>,// 8 compound spectral weights
};

@group(0) @binding(0) var<uniform> u: Uniforms;

struct VertexOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vsMain(@builtin(vertex_index) vi: u32) -> VertexOut {
  // Full-screen triangle: covers clip space with a single primitive.
  var pts = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  let p = pts[vi];
  var out: VertexOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = p;
  return out;
}

// Warm for the lowest peaks, through green, to blue for the highest: the
// same spectral palette as the other visuals.
fn palette(h: f32) -> vec3f {
  let t = clamp(h, 0.0, 1.0);
  let low = vec3f(1.0, 0.28, 0.12);
  let mid = vec3f(0.22, 1.0, 0.4);
  let high = vec3f(0.18, 0.4, 1.0);
  return select(mix(mid, high, (t - 0.5) * 2.0), mix(low, mid, t * 2.0), t < 0.5);
}

fn bandEnergy(b: f32) -> f32 {
  let x = clamp(b, 0.0, 1.0) * 7.0;
  let i = u32(floor(x));
  let j = min(i + 1u, 7u);
  let lo = u.bands[i / 4u][i % 4u];
  let hi = u.bands[j / 4u][j % 4u];
  return mix(lo, hi, fract(x));
}

fn peakWeight(b: f32) -> f32 {
  let x = clamp(b, 0.0, 1.0) * 7.0;
  let i = u32(floor(x));
  let j = min(i + 1u, 7u);
  let lo = u.peakWeights[i / 4u][i % 4u];
  let hi = u.peakWeights[j / 4u][j % 4u];
  return mix(lo, hi, fract(x));
}

fn rot2(p: vec2f, a: f32) -> vec2f {
  let c = cos(a);
  let s = sin(a);
  return vec2f(c * p.x - s * p.y, s * p.x + c * p.y);
}

// Exact octahedron SDF (Inigo Quilez), gives crisp faceted crystal geometry.
fn sdOctahedron(p: vec3f, s: f32) -> f32 {
  let q = abs(p);
  return (q.x + q.y + q.z - s) * 0.57735027;
}

// Chamfered box SDF for prismatic crystal habits.
fn sdRoundBox(p: vec3f, b: vec3f, r: f32) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

struct MapResult {
  dist: f32,
  trap: vec2f, // (minPlaneX, minPlaneY)
  hue: f32,
};

// Kaleidoscopic Iterated Function System (KIFS) crystal SDF.
fn mapCrystal(pos: vec3f) -> MapResult {
  let t = u.resTime.z;
  let kick = u.audio.y;
  let level = u.audio.x;
  let lowE = 0.5 * (u.bands[0].x + u.bands[0].y);
  let midE = 0.5 * (u.bands[0].w + u.bands[1].x);
  let highE = 0.5 * (u.bands[1].z + u.bands[1].w);

  // Slow continuous rotation of the crystal body itself.
  var p = pos;
  let ry = rot2(p.xz, t * 0.07);
  p = vec3f(ry.x, p.y, ry.y);
  let rx = rot2(p.yz, sin(t * 0.043) * 0.35);
  p = vec3f(p.x, rx.x, rx.y);

  // Fold parameters driven by compound + audio.
  let baseScale = u.fold.z + 0.085 * kick + 0.03 * level;
  let angleA = u.fold.x + sin(t * 0.13) * 0.09 + 0.14 * midE;
  let angleB = u.fold.y + cos(t * 0.11) * 0.09 + 0.14 * highE;
  let twist = u.fold.w;
  let off = u.offset.xyz * (1.0 + 0.07 * lowE + 0.06 * kick);

  var scaleAcc = 1.0;
  var trap = vec2f(1e5, 1e5);

  const ITERS: i32 = 7;
  for (var i: i32 = 0; i < ITERS; i = i + 1) {
    let fi = f32(i) / f32(ITERS - 1);
    let be = bandEnergy(fi);
    let pw = peakWeight(fi);

    // Octahedral kaleidoscopic reflection folds (48-fold symmetry).
    p = abs(p);
    if (p.x - p.y < 0.0) { p = p.yxz; }
    if (p.x - p.z < 0.0) { p = p.zyx; }
    if (p.y - p.z < 0.0) { p = p.xzy; }

    // Per-level rotation: energy ripples outward from inner to outer folds.
    let a1 = angleA + twist * fi + 0.08 * be * (0.4 + pw);
    let a2 = angleB - twist * 0.6 * fi + 0.06 * be;
    let r1 = rot2(p.xy, a1);
    p = vec3f(r1.x, r1.y, p.z);
    let r2 = rot2(p.yz, a2);
    p = vec3f(p.x, r2.x, r2.y);

    // Scale and shift outward to grow nested crystalline facets.
    let s = baseScale + 0.04 * be * pw;
    p = p * s - off * (s - 1.0);
    scaleAcc *= s;

    // Track orbit traps for internal veins.
    trap = min(trap, abs(p.xy));
  }

  // Blend octahedral and prismatic base crystal habits per compound.
  let dOct = sdOctahedron(p, 1.05);
  let dBox = sdRoundBox(p, vec3f(0.62, 0.56, 0.72), u.offset.w);
  let baseD = mix(dOct, dBox, u.compound.z);

  // Subtle harmonic surface ripple on fine facets during active highs.
  let ripple = 0.012 * highE * sin(p.x * 5.0 + t * 2.0) * sin(p.y * 5.0 - t * 1.7) * sin(p.z * 5.0);

  // Lipschitz safety factor keeps thin folded shards artifact-free.
  let dist = (baseD + ripple) / scaleAcc * 0.78;

  // Warm in the recesses, through green, to blue at the tips. The size of
  // the crystal follows the fold offset, so the radius is measured against
  // that. A low compound is a little warmer all over, a high one bluer.
  let reach = length(pos) / length(off);
  let hue = clamp((reach - 0.72) / 0.21 + 0.3 * (u.compound.x - 0.45), 0.0, 1.0);

  return MapResult(dist, trap, hue);
}

fn calcNormal(p: vec3f, e: f32) -> vec3f {
  // Tetrahedral 4-tap finite difference normal, taken over a distance of e.
  let k0 = vec3f(1.0, -1.0, -1.0);
  let k1 = vec3f(-1.0, -1.0, 1.0);
  let k2 = vec3f(-1.0, 1.0, -1.0);
  let k3 = vec3f(1.0, 1.0, 1.0);
  return normalize(
    k0 * mapCrystal(p + k0 * e).dist +
    k1 * mapCrystal(p + k1 * e).dist +
    k2 * mapCrystal(p + k2 * e).dist +
    k3 * mapCrystal(p + k3 * e).dist
  );
}

fn calcAO(p: vec3f, n: vec3f) -> f32 {
  var occ = 0.0;
  var sca = 1.0;
  for (var i: i32 = 1; i <= 4; i = i + 1) {
    let h = 0.03 + 0.11 * f32(i);
    let d = mapCrystal(p + n * h).dist;
    occ += (h - d) * sca;
    sca *= 0.65;
  }
  return clamp(1.0 - 2.4 * occ, 0.0, 1.0);
}

@fragment
fn fsMain(in: VertexOut) -> @location(0) vec4f {
  let res = u.resTime.xy;
  let aspect = res.x / max(res.y, 1.0);
  // The field of view is top to bottom in a wide window and side to side in
  // one held upright, so the whole crystal fits a phone's width.
  let p = vec2f(in.uv.x * aspect, in.uv.y) / min(aspect, 1.0);

  // Camera basis looking at the origin.
  let ro = u.camPos.xyz;
  let forward = normalize(-ro);
  let right = normalize(cross(forward, vec3f(0.0, 1.0, 0.0)));
  let up = cross(right, forward);
  let rd = normalize(forward * u.camPos.w + right * p.x + up * p.y);

  // Bounding sphere intersection skips empty rays quickly.
  let boundR = 2.85;
  let bDot = dot(ro, rd);
  let cDot = dot(ro, ro) - boundR * boundR;
  let disc = bDot * bDot - cDot;

  let bg = vec3f(0.0667, 0.0667, 0.0667); // matches page #111
  if (disc < 0.0) {
    return vec4f(bg, 1.0);
  }

  // How wide a pixel is, one unit of distance away. The folds go on down
  // to facets smaller than a pixel on all but the largest screens. The
  // surface was found, and its slope measured, far more finely than that,
  // so every pixel landed on a facet of its own, facing its own way: the
  // crystal was a ball of static that boiled as it turned. A ray now stops
  // within a pixel of the surface and the slope is taken across three, so
  // what is too fine to draw is shaded as the face it is a part of.
  let pixel = 2.0 / (u.camPos.w * min(res.x, res.y));

  let sqrtDisc = sqrt(disc);
  var t = max(0.05, -bDot - sqrtDisc);
  let tMax = min(8.5, -bDot + sqrtDisc);

  var hit = false;
  var resMap = MapResult(1e5, vec2f(1.0), 0.5);
  var glow = vec3f(0.0);
  let kick = u.audio.y;
  let level = u.audio.x;

  const MAX_STEPS: i32 = 76;
  for (var i: i32 = 0; i < MAX_STEPS; i = i + 1) {
    let pos = ro + rd * t;
    resMap = mapCrystal(pos);
    let d = resMap.dist;

    // Accumulate soft internal luminescence near crystal edges & cavities.
    let bandE = bandEnergy(resMap.hue);
    let crevice = exp(-max(d, 0.0) * 14.0);
    let glowCol = palette(resMap.hue);
    glow += glowCol * crevice * (0.011 + 0.026 * bandE + 0.022 * kick);

    if (d < max(0.0012 * (1.0 + t * 0.25), pixel * t)) {
      hit = true;
      break;
    }
    t += max(d, 0.004);
    if (t > tMax) {
      break;
    }
  }

  var col = bg;

  if (hit) {
    let pos = ro + rd * t;
    let n = calcNormal(pos, max(0.0014, 3.0 * pixel * t));
    let v = -rd;
    let ao = calcAO(pos, n);

    // Key, rim, and subtle under-fill lights.
    let lKey = normalize(vec3f(0.65, 0.85, 0.55));
    let lRim = normalize(vec3f(-0.75, -0.35, -0.6));
    let diff = max(dot(n, lKey), 0.0);
    let backDiff = max(dot(n, lRim), 0.0);
    let hKey = normalize(lKey + v);
    let spec = pow(max(dot(n, hKey), 0.0), 42.0);
    let fres = pow(1.0 - max(dot(n, v), 0.0), 3.2);

    // Spectral colouring from the radius + viewing angle iridescence.
    let surfHue = clamp(
      resMap.hue +
      0.15 * sin(dot(n, v) * 4.5 + u.resTime.z * 0.25),
      0.0,
      1.0
    );
    let specCol = palette(surfHue);
    let vein = exp(-min(resMap.trap.x, resMap.trap.y) * 9.0);
    let bandE = bandEnergy(surfHue);

    // Dark obsidian crystal core with luminous veins, sharp speculars, and
    // iridescent Fresnel rim.
    let obsidian = vec3f(0.045, 0.05, 0.06);
    var surf = obsidian * (0.45 + 0.9 * diff) * ao;
    surf += specCol * (0.28 + 0.65 * bandE) * diff * ao;
    surf += specCol * vein * (0.45 + 1.15 * bandE + 0.7 * kick) * (0.35 + 0.65 * ao);
    surf += mix(specCol, vec3f(0.95, 0.97, 1.0), 0.55) * spec * (0.65 + 0.5 * level);
    surf += specCol * fres * (0.55 + 0.85 * level + 0.6 * kick);
    // Subtle backlit transmission on thin crystal tips (low AO).
    surf += palette(surfHue + 0.18) * backDiff * (1.0 - ao) * (0.35 + 0.5 * level);

    // Distance fog blends cleanly into the page's #111.
    let fog = smoothstep(3.4, 7.6, t);
    col = mix(surf, bg, fog * 0.65);
  }

  // Add volumetric crevice glow and a brief flash when a new compound lands.
  col += glow * u.audio.z * (1.0 + 0.9 * u.audio.w);

  // Soft filmic tone-map while keeping the #111 background intact.
  let lift = max(col - bg, vec3f(0.0));
  let mapped = (lift * (2.51 * lift + 0.03)) / (lift * (2.43 * lift + 0.59) + 0.14);
  col = bg + mapped * 0.94;

  // Gentle vignette so the crystal floats cleanly inside the HUD.
  let vig = 1.0 - 0.18 * dot(in.uv, in.uv);
  col = mix(bg, col, clamp(vig, 0.0, 1.0));

  return vec4f(col, 1.0);
}
`;

// ---- compound -> procedural crystal parameters ------------------------------

function bandOf(hz) {
  return Math.min(1, Math.max(0, Math.log(hz / LOW_HZ) / Math.log(SPAN)));
}

// Same 32-peak, 40 dB rule as piece.scd, bloom, and sand.
function voicedPeaks(compound) {
  const freqs = (compound && compound.frequencies) || [];
  const amps = (compound && compound.amplitudes) || [];
  let peaks = freqs.map((f, i) => ({ f, a: amps[i] })).filter((p) => p.f > 0 && p.a >= 0);
  const top = Math.max(0, ...peaks.map((p) => p.a));
  if (!peaks.length || top <= 0) return null;
  peaks = peaks.filter((p) => p.a >= top * PEAK_FLOOR);
  if (peaks.length > MAX_PEAKS) {
    peaks = peaks.sort((p, q) => q.a - p.a).slice(0, MAX_PEAKS);
  }
  return peaks.sort((p, q) => p.f - q.f).map((p) => ({ f: p.f, a: p.a / top }));
}

function describeCrystal(compound) {
  const peaks = voicedPeaks(compound);
  const peakWeights = new Float32Array(BANDS);
  if (!peaks) {
    peakWeights.fill(0.45);
    return {
      angleA: 0.42,
      angleB: 0.28,
      scale: 1.82,
      twist: 0.16,
      offset: [1.02, 0.88, 0.96],
      chamfer: 0.06,
      centroid: 0.45,
      spread: 0.5,
      octaMix: 0.3,
      peakWeights,
    };
  }

  let wSum = 0;
  let logSum = 0;
  let hashA = 0;
  let hashB = 0;
  for (let k = 0; k < peaks.length; k++) {
    const p = peaks[k];
    const b = bandOf(p.f);
    const w = Math.sqrt(p.a);
    wSum += w;
    logSum += b * w;
    const bi = Math.min(BANDS - 1, Math.floor(b * BANDS));
    peakWeights[bi] += w;
    hashA += Math.sin(Math.log(p.f) * 3.7 + k * 1.1) * w;
    hashB += Math.cos(Math.log(p.f) * 5.3 - k * 0.7) * w;
  }
  const centroid = wSum > 0 ? logSum / wSum : 0.5;
  let varSum = 0;
  for (let k = 0; k < peaks.length; k++) {
    const d = bandOf(peaks[k].f) - centroid;
    varSum += d * d * Math.sqrt(peaks[k].a);
  }
  const spread = Math.min(1, Math.sqrt(varSum / (wSum || 1)) * 2.6);

  // Normalize per-band peak weights into 0..1.
  const maxW = Math.max(0.001, ...peakWeights);
  for (let b = 0; b < BANDS; b++) peakWeights[b] /= maxW;

  const sigA = wSum > 0 ? hashA / wSum : 0; // -1..1
  const sigB = wSum > 0 ? hashB / wSum : 0; // -1..1
  const density = Math.min(1, peaks.length / MAX_PEAKS);

  return {
    angleA: 0.25 + 0.55 * centroid + 0.22 * sigA,
    angleB: 0.18 + 0.48 * spread + 0.22 * sigB,
    scale: 1.72 + 0.26 * (1 - 0.5 * spread) + 0.08 * density,
    twist: 0.08 + 0.26 * sigA * (0.5 + spread),
    offset: [
      0.86 + 0.32 * (0.5 + 0.5 * sigA),
      0.78 + 0.36 * spread,
      0.84 + 0.30 * (0.5 + 0.5 * sigB),
    ],
    chamfer: 0.03 + 0.09 * (1 - density),
    centroid,
    spread,
    octaMix: 0.15 + 0.65 * (0.5 + 0.5 * sigB),
    peakWeights,
  };
}

// ---- the visual -------------------------------------------------------------

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  if (!navigator.gpu) throw new Error('WebGPU is not available in this browser');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  const context = canvas.getContext('webgpu');
  if (!context) throw new Error('no WebGPU canvas context');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });

  let running = true;
  device.lost.then((info) => {
    if (running) {
      running = false;
      onLost(info);
    }
  });

  // Anything the GPU will not do is asked about once everything is set up,
  // so that the page can turn to another visual instead of an empty one.
  const giveUp = (why) => {
    running = false;
    device.destroy();
    throw new Error(why);
  };
  device.pushErrorScope('validation');

  const uniformData = new Float32Array(40); // 10 * vec4f
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const module = device.createShaderModule({ code: SHADER });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length) {
    giveUp('shader: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('; '));
  }

  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  // Made asynchronously: that also fails when the driver cannot build the
  // shader, which the error scope does not hear about.
  const pipeline = await device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: 'vsMain' },
    fragment: {
      module,
      entryPoint: 'fsMain',
      targets: [{ format }],
    },
    primitive: { topology: 'triangle-list' },
  }).catch((e) => giveUp('the GPU refused: ' + e.message));
  const bindGroup = device.createBindGroup({
    layout,
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });
  const refused = await device.popErrorScope();
  if (refused) giveUp('the GPU refused: ' + refused.message);
  // Lost while setting up: the page ignores onLost until start() is done.
  if (!running) giveUp('the GPU device was lost');

  // ---- smooth morphing between compounds ----

  let target = describeCrystal(null);
  const current = {
    angleA: target.angleA,
    angleB: target.angleB,
    scale: target.scale,
    twist: target.twist,
    offset: [...target.offset],
    chamfer: target.chamfer,
    centroid: target.centroid,
    spread: target.spread,
    octaMix: target.octaMix,
    peakWeights: new Float32Array(target.peakWeights),
  };
  let shownKey = null;
  let changed = 0;

  function followCompound() {
    const compound = getCompound();
    const key = compound
      ? [compound.name, compound.accession, compound.n_peaks, compound.frequencies && compound.frequencies[0]].join('|')
      : '';
    if (key !== shownKey) {
      if (shownKey !== null) changed = 1;
      shownKey = key;
      target = describeCrystal(compound);
    }
  }
  followCompound();
  const followTimer = setInterval(followCompound, 1000);

  function morphTowardTarget(dt) {
    const k = 1 - Math.exp(-dt * 1.4);
    current.angleA += (target.angleA - current.angleA) * k;
    current.angleB += (target.angleB - current.angleB) * k;
    current.scale += (target.scale - current.scale) * k;
    current.twist += (target.twist - current.twist) * k;
    for (let i = 0; i < 3; i++) {
      current.offset[i] += (target.offset[i] - current.offset[i]) * k;
    }
    current.chamfer += (target.chamfer - current.chamfer) * k;
    current.centroid += (target.centroid - current.centroid) * k;
    current.spread += (target.spread - current.spread) * k;
    current.octaMix += (target.octaMix - current.octaMix) * k;
    for (let b = 0; b < BANDS; b++) {
      current.peakWeights[b] += (target.peakWeights[b] - current.peakWeights[b]) * k;
    }
  }

  // ---- what the stream is doing ----

  const spectrum = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
  const nyquist = analyser ? analyser.context.sampleRate / 2 : 24000;
  const bands = new Float32Array(BANDS);
  let level = 0;
  let kick = 0;
  let slowBass = 0;
  let silentFor = 0;

  function listen(time, dt) {
    let heard = false;
    const fresh = new Float32Array(BANDS);
    if (spectrum) {
      analyser.getByteFrequencyData(spectrum);
      for (let b = 0; b < BANDS; b++) {
        const from = Math.max(1, Math.floor((LOW_HZ * Math.pow(SPAN, b / BANDS)) / nyquist * spectrum.length));
        const to = Math.min(spectrum.length, Math.max(from + 1, Math.floor((LOW_HZ * Math.pow(SPAN, (b + 1) / BANDS)) / nyquist * spectrum.length)));
        let sum = 0;
        for (let i = from; i < to; i++) sum += spectrum[i];
        fresh[b] = sum / (to - from) / 255;
        if (sum > 0) heard = true;
      }
    }
    silentFor = heard ? 0 : silentFor + dt;
    if (silentFor > 2) {
      for (let b = 0; b < BANDS; b++) {
        fresh[b] = 0.22 + 0.16 * Math.sin(time * (0.17 + 0.05 * b) + b * 1.9);
      }
    }
    let sum = 0;
    for (let b = 0; b < BANDS; b++) {
      const rate = fresh[b] > bands[b] ? 18 : 3;
      bands[b] += (fresh[b] - bands[b]) * Math.min(1, dt * rate);
      sum += bands[b];
    }
    level = sum / BANDS;
    const bass = (bands[0] + bands[1]) / 2;
    slowBass += (bass - slowBass) * Math.min(1, dt * 2);
    kick = Math.max(kick * Math.exp(-dt * 7), Math.min(1, Math.max(0, bass - slowBass) * 5));
  }

  // ---- frame loop with adaptive render resolution ----

  const askedScale = Number(new URLSearchParams(location.search).get('scale'));
  const fixedScale = askedScale > 0 ? Math.min(1.5, Math.max(0.35, askedScale)) : null;
  let resScale = fixedScale || 1.0;
  const minScale = 0.45;
  let last = 0;
  let width = 0;
  let height = 0;
  let busy = false;
  let slowness = 0;
  let waited = 0; // seconds between the two frames before this one

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5) * resScale;
    const w = Math.max(1, Math.floor(canvas.clientWidth * ratio));
    const h = Math.max(1, Math.floor(canvas.clientHeight * ratio));
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
    }
  }

  function frame(ms) {
    if (!running) return;
    requestAnimationFrame(frame);
    if (busy) return;
    busy = true;
    const time = ms / 1000;
    const real = time - (last || time);
    const dt = Math.min(0.05, Math.max(0.001, real));
    last = time;
    if (!fixedScale && real > 0 && !document.hidden) {
      // A slow GPU is slow frame after frame. One long wait between two
      // ordinary frames is something else: the tab was in the background, or
      // the page was busy for a moment. It was counted as a slow frame all
      // the same: the crystal went soft and then sharpened again. So a wait
      // counts for no more than the one before it, and the frames a browser
      // still asks for now and then from a hidden tab are not counted.
      slowness += (Math.min(real, waited, 0.5) - slowness) * 0.1;
      waited = real;
      if (slowness > 0.045 && resScale > minScale) {
        resScale = Math.max(minScale, resScale * 0.88);
        slowness = 0.03;
      } else if (slowness < 0.02 && resScale < 1.0) {
        resScale = Math.min(1.0, resScale * 1.03);
      }
    }
    fit();
    listen(time, dt);
    morphTowardTarget(dt);
    changed *= Math.exp(-dt * 2.2);

    // Slow meditative camera orbit, matching bloom and rings.
    const orbit = time * 0.085;
    const lift = Math.sin(time * 0.05) * 0.55;
    const dist = 4.6 - 0.18 * kick;
    const eyeX = Math.sin(orbit) * dist * Math.cos(lift);
    const eyeY = Math.sin(lift) * dist;
    const eyeZ = Math.cos(orbit) * dist * Math.cos(lift);

    // Pack uniforms (10 * vec4f).
    uniformData.set([width, height, time, dt], 0);
    uniformData.set([eyeX, eyeY, eyeZ, 2.05], 4);
    uniformData.set([current.angleA, current.angleB, current.scale, current.twist], 8);
    uniformData.set([current.offset[0], current.offset[1], current.offset[2], current.chamfer], 12);
    uniformData.set([level, kick, 0.85, changed], 16);
    uniformData.set([current.centroid, current.spread, current.octaMix, 0], 20);
    uniformData.set(bands, 24);
    uniformData.set(current.peakWeights, 32);
    device.queue.writeBuffer(uniformBuffer, 0, uniformData);

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: context.getCurrentTexture().createView(),
        clearValue: { r: 0.0667, g: 0.0667, b: 0.0667, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3, 1);
    pass.end();
    device.queue.submit([encoder.finish()]);
    const done = () => { busy = false; };
    device.queue.onSubmittedWorkDone().then(done, done);
  }
  requestAnimationFrame(frame);

  return {
    stop() {
      running = false;
      clearInterval(followTimer);
      device.destroy();
    },
  };
}
