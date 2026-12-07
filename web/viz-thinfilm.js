// "thin-film": iridescent soap-film optical interference (WebGPU).
//
// Each voiced peak drives a surface capillary wave across a thin fluid film
// stirred by slow Marangoni convection. Film thickness in nanometres sets the
// optical path difference and produces real constructive and destructive
// interference fringes across visible wavelengths. Audio raises the waves and
// sends expanding interference rings; dragging thins and swirls the film.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  PAGE_BG,
  bandOf, createListener, createPointer,
  initWebGPU, voicedPeaks, watchCompound,
} from '/viz-common.js';

const MAX_WAVES = 20;
// A compound's waves, and beside them the waves of the one before while
// they die away.
const WAVE_SLOTS = 2 * MAX_WAVES;
const CHANGE_SECONDS = 4; // for one compound's waves to give way to the next
const MAX_RINGS = 6; // expanding kick / pointer capillary rings

const SHADER = /* wgsl */ `
struct Wave {
  dir: vec2f,     // propagation unit vector
  freq: f32,      // spatial frequency
  phase: f32,     // travelling phase
  amp: f32,       // thickness modulation (in nm)
  band: f32,      // audio band 0..1
  pad0: f32,
  pad1: f32,
};

struct Ring {
  origin: vec2f,  // aspect-corrected coords
  radius: f32,
  amp: f32,
};

struct Uniforms {
  view: vec2f,
  time: f32,
  baseThickness: f32, // mean thickness in nm
  swirl: f32,         // Marangoni warp amplitude
  glow: f32,
  level: f32,
  waveCount: f32,
  touch: vec4f,       // xy: pointer in aspect coords, z: strength, w: velocity scale
  bands: array<vec4f, 2>,
  words: vec4f,       // x, y: how far the words reach in from the top and bottom, z: how much they show
  waves: array<Wave, ${WAVE_SLOTS}>,
  rings: array<Ring, ${MAX_RINGS}>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

struct VertexOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vsMain(@builtin(vertex_index) vi: u32) -> VertexOut {
  var pts = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let p = pts[vi];
  var out: VertexOut;
  out.pos = vec4f(p, 0.0, 1.0);
  out.uv = p;
  return out;
}

fn bandEnergy(b: f32) -> f32 {
  let x = clamp(b, 0.0, 1.0) * 7.0;
  let i = u32(floor(x));
  let j = min(i + 1u, 7u);
  let lo = u.bands[i / 4u][i % 4u];
  let hi = u.bands[j / 4u][j % 4u];
  return mix(lo, hi, fract(x));
}

// Smooth divergence-free swirl field mimicking soap-film Marangoni convection.
fn marangoni(p: vec2f, t: f32) -> vec2f {
  let a = p * 1.45 + vec2f(t * 0.08, -t * 0.06);
  let b = p * 2.85 + vec2f(-t * 0.09, t * 0.07);
  let w1 = vec2f(sin(a.y * 1.7 + cos(a.x * 1.3)), cos(a.x * 1.6 - sin(a.y * 1.4)));
  let w2 = vec2f(cos(b.y * 1.5 - sin(b.x * 1.7)), sin(b.x * 1.5 + cos(b.y * 1.3)));
  return (w1 * 0.65 + w2 * 0.35);
}

fn thicknessAt(p: vec2f) -> f32 {
  let t = u.time;
  // Two-step organic domain warp so interference bands curl like a live soap film.
  var q = p + u.swirl * 0.32 * marangoni(p, t);
  q += u.swirl * 0.16 * marangoni(q * 1.35 + vec2f(1.7, -0.9), t * 1.15);

  // Subtle gravity drainage gradient (slightly thinner at the top, thicker below).
  var d = u.baseThickness - p.y * 95.0 + 70.0 * sin(q.x * 1.6 + q.y * 1.2 + t * 0.15);

  let count = u32(u.waveCount);
  for (var k = 0u; k < count; k++) {
    let w = u.waves[k];
    let e = bandEnergy(w.band);
    let drive = w.amp * (0.65 + 1.15 * e);
    d += drive * sin(dot(q, w.dir) * w.freq + w.phase);
  }

  // Expanding circular capillary waves from kicks and touches.
  for (var j = 0u; j < ${MAX_RINGS}u; j++) {
    let ring = u.rings[j];
    if (ring.amp < 0.5) {
      continue;
    }
    let dist = length(p - ring.origin);
    let uDist = dist - ring.radius;
    let env = exp(-uDist * uDist * 26.0);
    d += ring.amp * env * cos(uDist * 28.0);
  }

  // Gentle local thinning & swirl right under an active pointer.
  if (u.touch.z > 0.01) {
    let diff = p - u.touch.xy;
    let r2 = dot(diff, diff);
    let dimple = exp(-r2 * 10.0) * u.touch.z;
    d -= dimple * (140.0 + 85.0 * u.touch.w);
    d += dimple * 55.0 * sin(sqrt(r2) * 22.0 - t * 6.0);
  }

  // The film is never thinner than 80 nm. It used to stop dead there: where
  // the waves took it lower it was cut off flat, and the flat showed as a
  // dull grey patch with a hard, jagged edge, punched out of the brightest
  // part of the film. It now levels off towards 80 nm, so a thin place
  // fades into grey the way the rest of the film changes colour. Written so
  // that a very thick film does not overflow.
  let over = (d - 80.0) / 40.0;
  return 80.0 + 40.0 * (max(over, 0.0) + log(1.0 + exp(-abs(over))));
}

// Physical thin-film interference reflectance integrated across 6 visible
// wavelengths (640, 585, 535, 495, 460, 430 nm), giving true soap-film iridescence.
fn filmIridescence(opd: f32) -> vec3f {
  var lambdas = array<f32, 6>(640.0, 585.0, 535.0, 495.0, 460.0, 430.0);
  var rgbWeights = array<vec3f, 6>(
    vec3f(1.00, 0.14, 0.02),
    vec3f(0.86, 0.62, 0.04),
    vec3f(0.18, 0.96, 0.18),
    vec3f(0.04, 0.72, 0.72),
    vec3f(0.10, 0.34, 1.00),
    vec3f(0.28, 0.12, 0.95),
  );
  var sum = vec3f(0.0);
  for (var i = 0; i < 6; i = i + 1) {
    let ph = 3.14159265 * opd / lambdas[i];
    let s = sin(ph);
    sum += rgbWeights[i] * (s * s);
  }
  return sum / 2.25;
}

@fragment
fn fsMain(in: VertexOut) -> @location(0) vec4f {
  let aspect = u.view.x / max(u.view.y, 1.0);
  let p = vec2f(in.uv.x * aspect, in.uv.y) / min(aspect, 1.0);

  let eps = 0.008;
  let d0 = thicknessAt(p);
  let dx = thicknessAt(p + vec2f(eps, 0.0)) - d0;
  let dy = thicknessAt(p + vec2f(0.0, eps)) - d0;
  let grad = vec2f(dx, dy) / (eps * 550.0);
  let n = normalize(vec3f(-grad.x, -grad.y, 1.0));

  // Viewing angle across the curved film shifts optical path difference slightly.
  let viewDir = normalize(vec3f(-p.x * 0.25, -p.y * 0.25, 1.0));
  let cosTheta = clamp(dot(n, viewDir), 0.25, 1.0);
  let nFilm = 1.333;
  let sinTheta2 = 1.0 - cosTheta * cosTheta;
  let cosRefract = sqrt(max(0.1, 1.0 - sinTheta2 / (nFilm * nFilm)));
  let opd = 2.0 * nFilm * d0 * cosRefract;

  let irid = pow(max(filmIridescence(opd), vec3f(0.0)), vec3f(1.65));

  // Dark-field liquid-opal contrast: flat regions sink into deep #111 while
  // curved interference ridges gleam with saturated iridescence.
  let slopeMag = length(grad);
  let lDir = normalize(vec3f(0.35, 0.55, 0.76));
  let hVec = normalize(lDir + viewDir);
  let spec = pow(max(dot(n, hVec), 0.0), 36.0);
  let rim = smoothstep(0.08, 0.85, slopeMag);
  let fringeBand = 0.25 + 0.75 * smoothstep(0.15, 0.9, max(irid.r, max(irid.g, irid.b)));
  let filmLum = (0.14 + 0.82 * rim) * fringeBand * u.glow * (0.72 + 0.52 * u.level);

  var col = irid * filmLum + mix(irid, vec3f(0.95, 0.98, 1.0), 0.45) * spec * 0.28 * u.glow;

  // Dim behind the player and the status so the words stay crisp. The film
  // used to dim over the outer quarter of the height, whatever the words
  // took: on a phone held upright the status reaches a fifth of the way up,
  // where the film was back to four fifths of its brightness, and the grey
  // words over it could hardly be read. It is now dark as far in as the
  // words reach and comes up beyond them, and only while they are shown:
  // with the words faded away for watching, the film fills the screen.
  let fromWords = min(in.pos.y - u.words.x, u.view.y - u.words.y - in.pos.y) / max(u.view.y, 1.0);
  let clear = mix(1.0, mix(0.12, 1.0, smoothstep(0.0, 0.2, fromWords)), u.words.z);
  col *= clear;

  let mapped = (col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14);
  let bg = vec3f(0.0667);
  return vec4f(bg + mapped * 0.88, 1.0);
}
`;

function idlePeaks() {
  return [
    { f: 160, a: 1.0, idle: true },
    { f: 340, a: 0.75, idle: true },
    { f: 680, a: 0.6, idle: true },
    { f: 1200, a: 0.45, idle: true },
  ];
}

function describeFilm(compound) {
  const peaks = voicedPeaks(compound) || idlePeaks();
  const idle = !!peaks[0].idle;
  const logs = peaks.map((p) => Math.log(p.f));
  const lo = Math.min(...logs);
  const span = Math.max(...logs) - lo;
  const mean = logs.reduce((s, l) => s + l, 0) / logs.length;
  const centroid = Math.min(1, Math.max(0, (mean - Math.log(80)) / Math.log(50)));
  const spread = Math.min(1, span / Math.LN2 / 4);

  // Pick up to MAX_WAVES strongest peaks so dense spectra remain sleek.
  const selected = peaks.length > MAX_WAVES
    ? peaks.slice().sort((a, b) => b.a - a.a).slice(0, MAX_WAVES).sort((a, b) => a.f - b.f)
    : peaks;

  const strengths = selected.map((p) => Math.sqrt(p.a));
  const norm = Math.sqrt(strengths.reduce((s, v) => s + v * v, 0)) || 1;

  const waves = selected.map((p, k) => {
    const x = span > 0 ? (Math.log(p.f) - lo) / span : 0.5;
    const angle = 0.65 + k * 2.399963 + 0.2 * Math.sin(k * 4.1);
    const freq = 2.0 + 6.5 * x;
    return {
      dirX: Math.cos(angle),
      dirY: Math.sin(angle),
      freq,
      phase: (k * 1.73205) % (Math.PI * 2),
      speed: (k % 2 ? -1 : 1) * (0.28 + 0.32 * Math.sqrt(freq)),
      amp: (210 * strengths[k]) / norm,
      band: bandOf(p.f),
    };
  });

  return {
    idle,
    baseThickness: 320 + 460 * centroid,
    swirl: 0.55 + 0.65 * spread,
    waves,
  };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  // 8 (header) + 4 (touch) + 8 (bands) + 4 (words) + 8*40 (waves) + 4*6 (rings) = 368 floats
  const uniformData = new Float32Array(24 + 8 * WAVE_SLOTS + 4 * MAX_RINGS);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const layout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
  });
  const pipeline = await device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: 'vsMain' },
    fragment: { module, entryPoint: 'fsMain', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  }).catch((e) => gpu.giveUp('the GPU refused: ' + e.message));

  const bindGroup = device.createBindGroup({
    layout,
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  await gpu.finishSetup();

  let target = describeFilm(null);
  let activeFilm = target;
  let baseThickness = target.baseThickness;
  let swirl = target.swirl;
  let width = 0;
  let height = 0;
  const rings = [];

  // The waves on the film. A new compound's waves used to take the old one's
  // place between two frames, and the whole screen cut from one pattern to
  // another every few minutes. The old waves now die away as the new ones
  // rise, and the film flows from one pattern into the next. The two go by
  // sine and cosine, so the film is as rough halfway as at either end.
  let live = [];
  function takeUp(film, atOnce) {
    // Waves that were on their way in but never drawn (the tab was hidden)
    // have nothing to fade from.
    const leaving = atOnce ? [] : live.filter((w) => w.gain > 0);
    leaving.forEach((w) => {
      w.from = w.gain;
      w.rising = false;
      w.age = 0;
    });
    live = leaving.concat(film.waves.map((w) => ({
      ...w, gain: atOnce ? 1 : 0, from: 0, rising: true, age: atOnce ? CHANGE_SECONDS : 0,
    })));
    // Only if compounds come seconds apart: the oldest go first.
    if (live.length > WAVE_SLOTS) live.splice(0, live.length - WAVE_SLOTS);
  }

  function spawnRing(ox, oy, amp, speed = 0.72) {
    if (rings.length >= MAX_RINGS) rings.shift();
    rings.push({ x: ox, y: oy, radius: 0.04, amp, speed });
  }

  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    target = describeFilm(compound);
    activeFilm = target;
    takeUp(target, initial);
    if (initial) {
      baseThickness = target.baseThickness;
      swirl = target.swirl;
    } else {
      spawnRing(0, 0, 210, 0.85);
    }
  });
  gpu.onCleanup(stopWatching);

  const listener = createListener(analyser);
  let lastRingMs = 0;
  let lastKickMs = 0;

  function clipToAspect(clipX, clipY) {
    const aspect = width / Math.max(height, 1);
    const s = Math.min(aspect, 1);
    return [(clipX * aspect) / s, clipY / s];
  }

  const pointer = createPointer(canvas, {
    onTap: ({ clipX, clipY }) => {
      if (!width || !height) return;
      const [ax, ay] = clipToAspect(clipX, clipY);
      lastRingMs = performance.now();
      spawnRing(ax, ay, 195, 0.78);
    },
    onMove: ({ clipX, clipY, down, speed }) => {
      if (!width || !height) return;
      const now = performance.now();
      if (now - lastRingMs < (down ? 130 : 260)) return;
      if (!down && speed < 0.01) return;
      lastRingMs = now;
      const [ax, ay] = clipToAspect(clipX, clipY);
      spawnRing(ax, ay, down ? 120 : 65, 0.65);
    },
  });
  gpu.onCleanup(() => pointer.destroy());

  // Where the page's words are: how far the player and the compound's name
  // reach down from the top, how far the status and the credit reach up from
  // the bottom, as parts of the height, and how much of them shows (they fade
  // away while watching and behind the about box). Never more than three
  // tenths either way, so the open list of visuals does not put out the
  // film it is there to change.
  const WORDS_MOST = 0.3;
  const above = [document.querySelector('audio'), document.getElementById('compound')].filter(Boolean);
  const below = [document.getElementById('status'), document.getElementById('credit')].filter(Boolean);
  function wordsReach() {
    const box = canvas.getBoundingClientRect();
    const tall = box.height || 1;
    let top = 0;
    let bottom = 0;
    let shown = 0;
    above.concat(below).forEach((words) => {
      const at = words.getBoundingClientRect();
      if (!at.width || !at.height) return;
      if (above.includes(words)) top = Math.max(top, (at.bottom - box.top) / tall);
      else bottom = Math.max(bottom, (box.bottom - at.top) / tall);
      shown = Math.max(shown, Number(getComputedStyle(words).opacity) || 0);
    });
    const part = (x) => Math.min(WORDS_MOST, Math.max(0, x));
    return [part(top), part(bottom), Math.min(1, shown)];
  }

  const askedScale = Number(new URLSearchParams(location.search).get('scale'));
  const fixedScale = askedScale > 0 ? Math.min(1.5, Math.max(0.35, askedScale)) : null;
  let resScale = fixedScale || 1.0;
  const minScale = 0.5;
  let last = 0;
  let busy = false;
  let slowness = 0;
  let waited = 0;
  let run = Math.random() * 500;
  let glow = 0.8;

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5) * resScale;
    const [w, h] = gpu.canvasSize(ratio);
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
    }
  }

  function frame(ms) {
    if (!gpu.isRunning()) return;
    requestAnimationFrame(frame);
    if (busy) return;
    busy = true;
    try {
      const time = ms / 1000;
      const real = time - (last || time);
      const dt = Math.min(0.05, Math.max(0.001, real));
      last = time;
      // Not while two compounds' waves are drawn at once: those few seconds
      // cost more than the film does, and are not what the device is like.
      const changing = live.length > target.waves.length;
      if (!fixedScale && real > 0 && !document.hidden && !changing) {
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
      const { level, kick, bands } = listener.listen(time, dt);
      const ptr = pointer.step(dt);

      // Kicks send a subtle concentric interference ripple from near center.
      if (kick > 0.42 && ms - lastKickMs > 420) {
        lastKickMs = ms;
        spawnRing((Math.random() - 0.5) * 0.35, (Math.random() - 0.5) * 0.35, 130 * kick, 0.72);
      }

      const glide = Math.min(1, dt * 0.9);
      baseThickness += (target.baseThickness - baseThickness) * glide;
      swirl += (target.swirl - swirl) * glide;
      glow += ((activeFilm.idle ? 0.62 : 1.0) - glow) * Math.min(1, dt * 0.9);
      run += dt * (0.55 + 1.15 * level);

      for (let i = live.length - 1; i >= 0; i--) {
        const w = live[i];
        if (w.age >= CHANGE_SECONDS) continue;
        w.age = Math.min(CHANGE_SECONDS, w.age + dt);
        const x = w.age / CHANGE_SECONDS;
        const turn = x * x * (3 - 2 * x) * Math.PI / 2;
        w.gain = w.rising ? Math.sin(turn) : w.from * Math.cos(turn);
        if (!w.rising && w.age >= CHANGE_SECONDS) live.splice(i, 1);
      }

      for (let i = rings.length - 1; i >= 0; i--) {
        rings[i].radius += rings[i].speed * dt;
        rings[i].amp *= Math.exp(-dt * 1.15);
        if (rings[i].amp < 1 || rings[i].radius > 3.5) rings.splice(i, 1);
      }

      const [tx, ty] = clipToAspect(ptr.clipX, ptr.clipY);
      const ptrSpeed = Math.min(1.5, Math.hypot(ptr.vx, ptr.vy));

      uniformData.set([
        width, height, run, baseThickness,
        swirl, glow, level, live.length,
        tx, ty, ptr.strength, ptrSpeed,
      ], 0);
      uniformData.set(bands, 12);
      const [wordsTop, wordsBottom, wordsShown] = wordsReach();
      uniformData.set([wordsTop * height, wordsBottom * height, wordsShown, 0], 20);

      const waveBase = 24;
      uniformData.fill(0, waveBase);
      live.forEach((w, k) => {
        const at = waveBase + k * 8;
        uniformData[at] = w.dirX;
        uniformData[at + 1] = w.dirY;
        uniformData[at + 2] = w.freq;
        uniformData[at + 3] = (w.phase + w.speed * run) % (Math.PI * 2);
        uniformData[at + 4] = w.amp * w.gain;
        uniformData[at + 5] = w.band;
      });

      const ringBase = waveBase + 8 * WAVE_SLOTS;
      rings.forEach((r, j) => {
        const at = ringBase + j * 4;
        uniformData[at] = r.x;
        uniformData[at + 1] = r.y;
        uniformData[at + 2] = r.radius;
        uniformData[at + 3] = r.amp;
      });

      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          clearValue: PAGE_BG,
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
    } catch (e) {
      busy = false;
    }
  }

  fit();
  requestAnimationFrame(frame);

  return {
    stop() {
      gpu.stop();
    },
  };
}
