// "harmonograph": a damped multi-pendulum ink plotter (WebGPU).
//
// The compound's four strongest peaks select near-harmonic frequency ratios
// and amplitudes for four coupled pendulums. Their motion weaves a luminous
// guilloché engraving onto a dark HDR ink plate over ~55 seconds of the
// pendulums' time (a dozen of ours) before fading into the next phase. Audio
// re-excites the pendulums and brightens the nib; dragging gently bends the
// pendulum off its path.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  PAGE_BG, PALETTE_WGSL,
  bandOf, createListener, createPointer,
  initWebGPU, voicedPeaks, watchCompound,
} from '/viz-common.js';

const MAX_SEGMENTS = 3200; // cap per frame (accommodates smooth initial pre-trace)
const CYCLE_SECONDS = 56;
// How fast the ink on the plate fades, for each second of the pendulums' time.
//
// The pen runs at four and more of the pendulums' seconds to one of ours,
// faster with the sound, and the plate used to fade by our seconds: a quarter
// as fast as the figure drawn at the start, which fades by the pendulums',
// was made for. A minute in, the ink of four or five figures lay on the plate at
// once, each begun from a different phase, and the lace the visual opens
// with had become a ball of yarn. A compound that had gone stayed in it for
// a minute more. The plate now fades as the pen moves: what shows is the last
// few swings, as at the start, and one figure gives way to the next.
const INK_FADE = 0.042;
// Classic harmonograph intervals: snapping peak ratios gently near small
// integer ratios produces intricate woven envelopes rather than chaotic loops.
const HARMONIC_RATIOS = [1.0, 1.25, 4 / 3, 1.5, 5 / 3, 2.0, 2.5, 3.0, 4.0];
// How far the pen can go from the middle of the plate. The pendulums swing
// SWING either way across and SWING up and down, and the sound makes that up
// to LOUDEST times as much: a square. The whole drawing turns slowly, so
// sooner or later a corner of that square points straight at the nearest
// edge of the screen.
//
// The plate was sized for the square standing upright and silent: its side
// 0.84 of the way to the edge, where a corner with the sound in it is half as
// far out again. Loops ran off the sides of a phone, and off the top and
// bottom of a wide window, and were cut flat there. The plate is now sized
// by REACH: the farthest the pen can go is the edge of the screen.
const SWING = 0.90;
const LOUDEST = 1.22; // the most evalPendulum adds: 0.14 for the band, 0.08 for a kick
const REACH = SWING * LOUDEST * Math.SQRT2;

const SHADER = /* wgsl */ `
struct Uniforms {
  scale: vec2f,     // drawing square half-side in clip space
  pixel: vec2f,     // (2 / width, 2 / height)
  fade: f32,        // per-frame multiplicative persistence of the ink plate
  widthPx: f32,     // base ink ribbon half-width in pixels
  glow: f32,        // overall brightness
  nibX: f32,        // current pen position in drawing coords (-1..1)
  nibY: f32,
  nibGlow: f32,
  nibHue: f32,
  pad: f32,
};

struct Segment {
  a: vec2f,
  b: vec2f,
  back: vec2f,      // where the segment before this one began (a, if there is none)
  hue: f32,
  alpha: f32,
  widthScale: f32,
  pad: f32,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> segments: array<Segment>;

${PALETTE_WGSL}

// ---- multiplicative fade pass on the persistent HDR ink plate ---------------

@vertex
fn quadVertex(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[vi], 0.0, 1.0);
}

@fragment
fn fadeFragment() -> @location(0) vec4f {
  return vec4f(0.0, 0.0, 0.0, u.fade);
}

// ---- ink segments -----------------------------------------------------------
//
// Each segment used to be a capsule, a stroke with a round cap at both ends,
// and the ink plate adds up whatever is drawn on it. Where one segment met
// the next, the two caps lay on top of each other and the ink there was laid
// twice: every line was a string of beads, one at each joint, and read as
// dotted. Now every point of the line is inked by one segment only. A segment
// ends square at its far point, and begins where the one before it ended: on
// the outside of a turn that leaves a wedge between the two, which it fills
// with a round joint. The ink the caps laid is still laid ("pooled"), spread
// along the segment: a slow stroke is as heavy as it was, and the line as
// bright.
//
// Where one segment ends and the next begins is one line across the joint,
// and both work it out from the same two points in the same way (toPixels,
// heading), then ask on which side of it the pixel lies. Left to the edge of
// the drawn quad on one side and to arithmetic on the other, the two would
// disagree by a hair, and here and there a pixel would be inked twice or not
// at all.

struct StrokeOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) a: vec2f,       // the segment's two points, in pixels
  @location(1) @interpolate(flat) b: vec2f,
  @location(2) @interpolate(flat) dir: vec2f,     // its direction
  @location(3) @interpolate(flat) before: vec2f,  // the direction of the segment before it, if any
  @location(4) @interpolate(flat) radius: f32,
  @location(5) @interpolate(flat) colour: vec3f,
};

// Drawing coordinates to the pixel coordinates a fragment is given.
fn toPixels(p: vec2f) -> vec2f {
  let clip = p * u.scale;
  return vec2f((clip.x + 1.0) / u.pixel.x, (1.0 - clip.y) / u.pixel.y);
}

// Which way a segment runs. One with no length runs no way: (0, 0).
fn heading(fromPx: vec2f, toPx: vec2f) -> vec2f {
  let delta = toPx - fromPx;
  let far = length(delta);
  return select(vec2f(0.0), delta / max(far, 0.0001), far > 0.0001);
}

@vertex
fn strokeVertex(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> StrokeOut {
  var corners = array<vec2f, 6>(
    vec2f(0.0, -1.0), vec2f(1.0, -1.0), vec2f(0.0, 1.0),
    vec2f(0.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let c = corners[vi];
  let seg = segments[ii];
  let a = toPixels(seg.a);
  let b = toPixels(seg.b);
  let segLen = length(b - a);
  let dir = heading(a, b);
  let perp = vec2f(-dir.y, dir.x);
  let before = heading(toPixels(seg.back), a);
  let radius = max(1.2, u.widthPx * seg.widthScale);
  let pad = radius + 1.6;

  // A quad with room to spare around the ink; the fragments cut it to size.
  // A segment with no length has no direction, and its quad no area.
  let at = a + dir * select(-pad, segLen + 1.0, c.x > 0.5) + perp * (c.y * pad);
  let pooled = 1.0 + 1.4 * radius / max(segLen, 1.0);

  var out: StrokeOut;
  out.pos = vec4f(at.x * u.pixel.x - 1.0, 1.0 - at.y * u.pixel.y, 0.0, 1.0);
  out.a = a;
  out.b = b;
  out.dir = dir;
  out.before = before;
  out.radius = radius;
  out.colour = mix(palette(seg.hue), vec3f(1.0), 0.12) * seg.alpha * u.glow * pooled;
  return out;
}

@fragment
fn strokeFragment(in: StrokeOut) -> @location(0) vec4f {
  let p = in.pos.xy;
  // Short of the end of the segment before: that one's to ink. With no
  // segment before it (0, 0), a stroke begins round.
  if (dot(in.before, in.before) > 0.0 && dot(p - in.a, in.before) <= 0.0) {
    discard;
  }
  // Past this one's end: the next one's.
  if (dot(p - in.b, in.dir) > 0.0) {
    discard;
  }
  let rel = p - in.a;
  let across = abs(dot(rel, vec2f(-in.dir.y, in.dir.x)));
  let d = select(length(rel), across, dot(rel, in.dir) >= 0.0);
  let core = exp(-(d * d) / max(0.4, in.radius * in.radius * 0.45));
  let halo = 0.28 * exp(-d / max(0.9, in.radius * 1.4));
  let ink = (core + halo) * (1.0 - smoothstep(in.radius + 0.5, in.radius + 1.6, d));
  return vec4f(in.colour * ink, 1.0);
}

// ---- present HDR ink plate + live glowing pen nib onto #111 -----------------

@group(1) @binding(0) var inkTex: texture_2d<f32>;

@fragment
fn showFragment(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let raw = max(textureLoad(inkTex, vec2i(at.xy), 0).rgb, vec3f(0.0));
  var lit = 1.0 - exp(-raw * 1.35);

  let view = vec2f(2.0) / u.pixel;
  let clip = vec2f(at.x / view.x * 2.0 - 1.0, 1.0 - at.y / view.y * 2.0);
  let nibClip = vec2f(u.nibX, u.nibY) * u.scale;
  let nibDistPx = length((clip - nibClip) / u.pixel);
  let nibCol = mix(palette(u.nibHue), vec3f(1.0), 0.6);
  let nib = (exp(-nibDistPx * nibDistPx * 0.04) + 0.32 * exp(-nibDistPx * 0.085)) * u.nibGlow;
  lit = min(vec3f(1.0), lit + nibCol * nib);

  let page = vec3f(0.0667);
  return vec4f(page + (1.0 - page) * lit, 1.0);
}
`;

function idlePeaks() {
  return [
    { f: 220, a: 1.0, idle: true },
    { f: 330, a: 0.85, idle: true },
    { f: 440, a: 0.65, idle: true },
    { f: 275, a: 0.55, idle: true },
  ];
}

function nearestHarmonic(rawRatio) {
  let r = Math.max(0.05, rawRatio);
  while (r > 4.0) r *= 0.5;
  while (r < 1.0) r *= 2.0;
  let best = HARMONIC_RATIOS[0];
  let bestDiff = Math.abs(r - best);
  for (let i = 1; i < HARMONIC_RATIOS.length; i++) {
    const d = Math.abs(r - HARMONIC_RATIOS[i]);
    if (d < bestDiff) {
      bestDiff = d;
      best = HARMONIC_RATIOS[i];
    }
  }
  return best;
}

function describePendulums(compound) {
  const peaks = voicedPeaks(compound) || idlePeaks();
  const idle = !!peaks[0].idle;
  const logs = peaks.map((p) => Math.log(p.f));
  const lo = Math.min(...logs);
  const span = Math.max(...logs) - lo;

  const ranked = peaks
    .map((p, k) => ({
      f: p.f,
      a: p.a,
      hue: span > 0 ? (logs[k] - lo) / span : 0.5,
      band: bandOf(p.f),
    }))
    .sort((p, q) => q.a - p.a);

  const baseFreq = ranked[0].f;
  const pick = (idx, fallbackRatio) => {
    if (idx < ranked.length) return ranked[idx];
    const f = baseFreq * fallbackRatio;
    return { f, a: 0.45 / (idx + 1), hue: (idx * 0.28 + 0.15) % 1, band: bandOf(f) };
  };

  const chosen = [
    pick(0, 1.0),
    pick(1, 1.5),
    pick(2, 2.0),
    pick(3, 1.25),
  ];

  const seed = chosen.reduce((s, p, i) => s + Math.log(p.f) * (i + 1.37), 0);
  const detune = (i) => {
    const h = Math.sin(seed * (3.1 + i * 2.7)) * 43758.5453;
    const frac = (h - Math.floor(h)) * 2 - 1;
    // Slight mistuning from an exact rational ratio creates classic precessing lace.
    return (frac >= 0 ? 1 : -1) * (0.005 + 0.008 * Math.abs(frac));
  };

  const baseOmega = 2.0;
  const usedRatios = new Set();
  const pendulums = chosen.map((p, i) => {
    let baseR = i === 0 ? 1.0 : nearestHarmonic(p.f / baseFreq);
    // Avoid degenerate identical ratios on X/Y pairs when peaks sit close together.
    if (i === 1 && baseR === 1.0) baseR = 1.5;
    if (i >= 2 && usedRatios.has(baseR)) baseR = HARMONIC_RATIOS[(i * 2 + Math.floor(Math.abs(seed))) % HARMONIC_RATIOS.length];
    usedRatios.add(baseR);

    const ratio = baseR + detune(i);
    const weight = i < 2 ? (0.56 + 0.16 * Math.sqrt(p.a)) : (0.20 + 0.24 * Math.sqrt(p.a));
    return {
      omega: baseOmega * ratio,
      amp: weight,
      phase: (i * 1.5707963 + Math.sin(seed + i * 4.3) * 0.65) % (Math.PI * 2),
      damp: 0.011 + 0.004 * (i % 2) + 0.002 * Math.min(1, span / Math.LN2 / 4),
      hue: p.hue,
      band: p.band,
    };
  });

  const normX = pendulums[0].amp + pendulums[2].amp;
  const normY = pendulums[1].amp + pendulums[3].amp;
  pendulums[0].amp = (pendulums[0].amp / normX) * SWING;
  pendulums[2].amp = (pendulums[2].amp / normX) * SWING;
  pendulums[1].amp = (pendulums[1].amp / normY) * SWING;
  pendulums[3].amp = (pendulums[3].amp / normY) * SWING;

  const rotSpeed = (Math.sin(seed * 1.9) >= 0 ? 1 : -1) * (0.018 + 0.02 * Math.min(1, peaks.length / 20));
  const hueOffset = Math.abs(Math.sin(seed * 0.73));
  return { idle, pendulums, rotSpeed, hueOffset };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const uniformData = new Float32Array(12);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const SEGMENT_FLOATS = 10; // the Segment struct in the shader
  const segmentData = new Float32Array(MAX_SEGMENTS * SEGMENT_FLOATS);
  const segmentBuffer = device.createBuffer({
    size: segmentData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const sharedLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  const showLayout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }],
  });

  const INK = 'rgba16float';
  const inkLayout = device.createPipelineLayout({ bindGroupLayouts: [sharedLayout] });
  const additive = { srcFactor: 'one', dstFactor: 'one', operation: 'add' };
  const multiplyFade = {
    color: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
  };

  const [fadePipeline, strokePipeline, showPipeline] = await Promise.all([
    device.createRenderPipelineAsync({
      layout: inkLayout,
      vertex: { module, entryPoint: 'quadVertex' },
      fragment: {
        module,
        entryPoint: 'fadeFragment',
        targets: [{ format: INK, blend: multiplyFade }],
      },
      primitive: { topology: 'triangle-list' },
    }),
    device.createRenderPipelineAsync({
      layout: inkLayout,
      vertex: { module, entryPoint: 'strokeVertex' },
      fragment: {
        module,
        entryPoint: 'strokeFragment',
        targets: [{ format: INK, blend: { color: additive, alpha: additive } }],
      },
      primitive: { topology: 'triangle-list' },
    }),
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharedLayout, showLayout] }),
      vertex: { module, entryPoint: 'quadVertex' },
      fragment: { module, entryPoint: 'showFragment', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    }),
  ]).catch((e) => gpu.giveUp('the GPU refused: ' + e.message));

  const sharedGroup = device.createBindGroup({
    layout: sharedLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: segmentBuffer } },
    ],
  });

  let rig = describePendulums(null);
  let simTime = 0;
  let cycleAge = 0;
  let phaseShift = 0;
  let needsClear = true;
  let needsPretrace = true;
  let fadeBoost = 0;
  let prevPt = null;
  let backPt = null; // the point before prevPt: where the last segment began
  let nibHue = 0.5;

  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    rig = describePendulums(compound);
    if (initial) {
      needsClear = true;
      needsPretrace = true;
    } else {
      fadeBoost = 1.0;
      cycleAge = 0;
      phaseShift += 0.6180339887 * Math.PI * 2;
      prevPt = null;
      needsPretrace = true;
    }
  });
  gpu.onCleanup(stopWatching);

  const listener = createListener(analyser);
  const pointer = createPointer(canvas);
  gpu.onCleanup(() => pointer.destroy());

  // Smooth spring-damped bob deflection so pointer drags bend the ink gracefully.
  let targetNudgeX = 0;
  let targetNudgeY = 0;
  let nudgeX = 0;
  let nudgeY = 0;
  let nudgeVx = 0;
  let nudgeVy = 0;

  function evalPendulum(t, age, energies, kickAmt, defX, defY) {
    const p = rig.pendulums;
    const e0 = Math.exp(-p[0].damp * age);
    const e1 = Math.exp(-p[1].damp * age);
    const e2 = Math.exp(-p[2].damp * age);
    const e3 = Math.exp(-p[3].damp * age);

    const a0 = p[0].amp * e0 * (1 + 0.14 * energies[0] + 0.08 * kickAmt);
    const a1 = p[1].amp * e1 * (1 + 0.14 * energies[1] + 0.08 * kickAmt);
    const a2 = p[2].amp * e2 * (1 + 0.16 * energies[2]);
    const a3 = p[3].amp * e3 * (1 + 0.16 * energies[3]);

    const x0 = a0 * Math.sin(p[0].omega * t + p[0].phase + phaseShift)
      + a2 * Math.sin(p[2].omega * t + p[2].phase - phaseShift * 0.5);
    const y0 = a1 * Math.sin(p[1].omega * t + p[1].phase + phaseShift * 0.7)
      + a3 * Math.sin(p[3].omega * t + p[3].phase + phaseShift * 0.3);

    const rot = t * rig.rotSpeed;
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const x = x0 * c - y0 * s + defX;
    const y = x0 * s + y0 * c + defY;

    // Sweep cleanly across the warm -> green -> blue spectral palette from
    // outer rim inward and along the harmonic cycle.
    const radius = Math.min(1, Math.hypot(x0, y0) / 0.92);
    const cycleSweep = 0.5 + 0.5 * Math.sin(age * 0.14 + rig.hueOffset * Math.PI * 2);
    const hue = Math.min(1, Math.max(0, 0.12 + 0.82 * (0.55 * (1 - radius) + 0.45 * cycleSweep)));
    return { x, y, hue };
  }

  let last = 0;
  let width = 0;
  let height = 0;
  let inkTex = null;
  let showGroup = null;
  let busy = false;
  let sharp = 1.5;
  let slowness = 0;
  let waited = 0;
  let glow = 0.9;
  let fadeDebt = 0; // accumulated fade exponent so fp16 blending never stalls at 120Hz+

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, sharp);
    const [w, h] = gpu.canvasSize(ratio);
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
      if (inkTex) inkTex.destroy();
      inkTex = device.createTexture({
        size: [w, h],
        format: INK,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      showGroup = device.createBindGroup({
        layout: showLayout,
        entries: [{ binding: 0, resource: inkTex.createView() }],
      });
      needsClear = true;
      needsPretrace = true;
      cycleAge = 0;
      fadeDebt = 0;
      prevPt = null;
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
      if (real > 0 && !document.hidden) {
        slowness += (Math.min(real, waited, 0.5) - slowness) * 0.1;
        waited = real;
        if (slowness > 0.045 && sharp > 0.85) {
          sharp = sharp > 1 ? 1 : 0.85;
          slowness = 0.03;
        }
      }
      fit();
      const { level, kick } = listener.listen(time, dt);
      const ptr = pointer.step(dt);
      fadeBoost *= Math.exp(-dt * 1.4);
      glow += ((rig.idle ? 0.65 : 1.0) - glow) * Math.min(1, dt * 1.2);

      // Dragging gently bends the target pendulum center; releasing lets it spring back.
      if (ptr.down) {
        targetNudgeX = Math.max(-0.28, Math.min(0.28, targetNudgeX + ptr.dragX * 0.65));
        targetNudgeY = Math.max(-0.28, Math.min(0.28, targetNudgeY - ptr.dragY * 0.65));
      } else {
        const ret = Math.exp(-dt * 2.4);
        targetNudgeX *= ret;
        targetNudgeY *= ret;
      }
      const stiffness = 18;
      const damping = 5.5;
      nudgeVx += (stiffness * (targetNudgeX - nudgeX) - damping * nudgeVx) * dt;
      nudgeVy += (stiffness * (targetNudgeY - nudgeY) - damping * nudgeVy) * dt;
      nudgeX += nudgeVx * dt;
      nudgeY += nudgeVy * dt;

      const energies = rig.pendulums.map((p) => listener.bandEnergy(p.band));
      const pulseKick = Math.max(kick, ptr.tap * 0.75);

      if (cycleAge >= CYCLE_SECONDS) {
        cycleAge = 0;
        phaseShift += 0.6180339887 * Math.PI * 2;
        prevPt = null;
      }

      let segCount = 0;
      const subDt = 0.012;
      let totalAdvance;
      let isPretrace = false;
      if (needsPretrace) {
        // Pre-weave a delicate rosette immediately so the plate opens rich and legible.
        needsPretrace = false;
        isPretrace = true;
        totalAdvance = 36.0;
      } else {
        totalAdvance = dt * (4.2 + 3.4 * level + 2.4 * pulseKick);
      }
      const steps = Math.min(MAX_SEGMENTS, Math.max(1, Math.ceil(totalAdvance / subDt)));
      const stepDt = totalAdvance / steps;

      if (!prevPt) {
        prevPt = evalPendulum(simTime, cycleAge, energies, pulseKick, nudgeX, nudgeY);
        backPt = prevPt; // a new stroke: no segment before its first
      }

      for (let i = 0; i < steps; i++) {
        simTime += stepDt;
        cycleAge += stepDt;
        const cur = evalPendulum(simTime, cycleAge, energies, pulseKick, nudgeX, nudgeY);
        const speed = Math.hypot(cur.x - prevPt.x, cur.y - prevPt.y) / stepDt;
        const ageFade = isPretrace ? Math.exp(-INK_FADE * (totalAdvance - i * stepDt)) : 1.0;
        const inkWeight = (0.20 + 0.16 * level + 0.22 * pulseKick) * ageFade / (0.65 + 0.35 * speed);
        const widthScale = 0.95 + 0.45 * pulseKick + 0.25 * level;
        segmentData.set([
          prevPt.x, prevPt.y, cur.x, cur.y,
          backPt.x, backPt.y,
          cur.hue, Math.min(0.55, inkWeight), widthScale, 0,
        ], segCount * SEGMENT_FLOATS);
        segCount++;
        backPt = prevPt;
        prevPt = cur;
        nibHue = cur.hue;
      }
      device.queue.writeBuffer(segmentBuffer, 0, segmentData.subarray(0, segCount * SEGMENT_FLOATS));

      const side = Math.min(width, height) / REACH;
      const scaleX = side / width;
      const scaleY = side / height;
      // Accumulate fade until >= 0.008 (~8 fp16 ULPs) so high-refresh displays
      // (120/144/240 Hz) never stall against rgba16float rounding. The figure
      // drawn all at once is laid over the plate as it is, already faded.
      fadeDebt += INK_FADE * (isPretrace ? 0 : totalAdvance) + 0.85 * fadeBoost * dt;
      const doFade = !needsClear && fadeDebt >= 0.008;
      const fadeFactor = doFade ? Math.exp(-fadeDebt) : 1.0;
      if (doFade) fadeDebt = 0;

      uniformData.set([
        scaleX, scaleY,
        2 / width, 2 / height,
        fadeFactor,
        Math.max(1.3, Math.min(width, height) * 0.0018),
        glow,
        prevPt.x, prevPt.y,
        glow * (0.55 + 0.7 * level + 0.8 * pulseKick),
        nibHue, 0,
      ], 0);
      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      const encoder = device.createCommandEncoder();
      const inkPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: inkTex.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: needsClear ? 'clear' : 'load',
          storeOp: 'store',
        }],
      });
      needsClear = false;
      inkPass.setBindGroup(0, sharedGroup);
      if (doFade) {
        inkPass.setPipeline(fadePipeline);
        inkPass.draw(3);
      }
      if (segCount > 0) {
        inkPass.setPipeline(strokePipeline);
        inkPass.draw(6, segCount);
      }
      inkPass.end();

      const showPass = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          clearValue: PAGE_BG,
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      showPass.setBindGroup(0, sharedGroup);
      showPass.setBindGroup(1, showGroup);
      showPass.setPipeline(showPipeline);
      showPass.draw(3);
      showPass.end();

      device.queue.submit([encoder.finish()]);
      const done = () => { busy = false; };
      device.queue.onSubmittedWorkDone().then(done, done);
    } catch (e) {
      busy = false;
    }
  }

  fit();
  await gpu.finishSetup();
  requestAnimationFrame(frame);

  return {
    stop() {
      gpu.stop();
    },
  };
}
