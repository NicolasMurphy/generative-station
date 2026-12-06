// "chromatograph": capillary separation and diffusion on a porous plate (WebGPU).
//
// Each voiced peak is spotted along a baseline origin line by frequency and
// migrates upward by capillary action at its own retention speed (R_f),
// fanning through fine silica grain with organic curl eddies. Audio pulses
// the baseline injections and accelerates elution; dragging stirs the fluid
// plumes across the plate.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  MAX_PEAKS, PAGE_BG, PALETTE_WGSL,
  bandOf, createListener, createPointer,
  initWebGPU, palette, voicedPeaks, watchCompound,
} from '/viz-common.js';

const SHADER = /* wgsl */ `
struct Peak {
  pos: f32,      // horizontal lane position 0..1
  rf: f32,       // relative capillary climb speed
  width: f32,    // spot half-width in normalized plate width
  inject: f32,   // current live injection intensity
  colour: vec3f,
  pad: f32,
};

struct Uniforms {
  grid: vec2f,     // cells across and down
  view: vec2f,     // canvas pixels
  time: f32,
  dt: f32,
  flow: f32,       // global upward capillary speed
  flush: f32,      // extra upward flush during compound change
  peakCount: f32,
  glow: f32,
  baseline: f32,   // baseline height as fraction of grid height
  kick: f32,
  touchPos: vec4f, // xy: grid coords, z: radius in cells, w: strength
  touchVel: vec4f, // xy: velocity in cells/sec, z: hue, w: tap impulse
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> peaks: array<Peak>;

// Each cell holds linear HDR pigment RGB and local solvent intensity in A.
@group(1) @binding(0) var<storage, read> before: array<vec4f>;
@group(1) @binding(1) var<storage, read_write> after: array<vec4f>;
@group(1) @binding(2) var<storage, read> shown: array<vec4f>;

fn hash2(p: vec2f) -> f32 {
  let h = dot(p, vec2f(127.1, 311.7));
  return fract(sin(h) * 43758.5453123);
}

${PALETTE_WGSL}

fn sampleBefore(pos: vec2f) -> vec4f {
  // Out-of-bounds below row 0 is clean solvent (zero pigment) so downward drags
  // never smear edge pigment upward indefinitely.
  if (pos.y < 0.0) {
    return vec4f(0.0);
  }
  let w = i32(u.grid.x);
  let h = i32(u.grid.y);
  let clamped = clamp(pos, vec2f(0.0), u.grid - vec2f(1.001));
  let f = floor(clamped);
  let t = clamped - f;
  let x0 = i32(f.x);
  let y0 = i32(f.y);
  let x1 = min(x0 + 1, w - 1);
  let y1 = min(y0 + 1, h - 1);
  let r0 = y0 * w;
  let r1 = y1 * w;
  return mix(
    mix(before[r0 + x0], before[r0 + x1], t.x),
    mix(before[r1 + x0], before[r1 + x1], t.x),
    t.y
  );
}

fn sampleShown(pos: vec2f) -> vec4f {
  let w = i32(u.grid.x);
  let h = i32(u.grid.y);
  let clamped = clamp(pos, vec2f(0.0), u.grid - vec2f(1.001));
  let f = floor(clamped);
  let t = clamped - f;
  let x0 = i32(f.x);
  let y0 = i32(f.y);
  let x1 = min(x0 + 1, w - 1);
  let y1 = min(y0 + 1, h - 1);
  let r0 = y0 * w;
  let r1 = y1 * w;
  return mix(
    mix(shown[r0 + x0], shown[r0 + x1], t.x),
    mix(shown[r1 + x0], shown[r1 + x1], t.x),
    t.y
  );
}

// ---- simulation ------------------------------------------------------------

@compute @workgroup_size(8, 8)
fn stepPlate(@builtin(global_invocation_id) id: vec3u) {
  let w = u32(u.grid.x);
  let h = u32(u.grid.y);
  if (id.x >= w || id.y >= h) {
    return;
  }
  let pos = vec2f(f32(id.x), f32(id.y));
  let uv = pos / u.grid;

  // Static silica micro-porosity: subtle variation makes elution edges feathery.
  let grain = hash2(floor(pos * 0.5)) * 0.32 + hash2(pos) * 0.16;

  // Retention velocity varies smoothly with horizontal frequency lane and rises
  // slightly through solvent surges; curl noise adds delicate lateral drift.
  let rfCurve = 0.58 + 0.85 * uv.x;
  let t = u.time;
  let curlX = sin(uv.y * 11.0 - t * 0.55 + uv.x * 5.2) * 0.32
    + cos(uv.y * 23.0 + uv.x * 13.0 - t * 0.9) * 0.15;
  let curlY = cos(uv.x * 9.5 + uv.y * 4.5 - t * 0.45) * 0.14;

  // The drift is counted in cells, and a plate held upright is far fewer
  // cells across than a wide one, so the same drift carried every plume
  // most of the way over it: the lanes ran together into slanting bands
  // and the highest peaks could hardly be made out. On a plate narrower than
  // 16:10 the drift is cut down in step, so a plume sways by the same share
  // of the width at any shape. Wide plates drift as before.
  let narrow = min(1.0, u.grid.x / u.grid.y / 1.6);
  var vel = vec2f(
    curlX * (3.2 + 2.0 * u.flow) * narrow,
    (u.flow * (1.0 + 2.6 * u.flush) * rfCurve * (0.85 + grain) + curlY * 4.0) * (0.85 + 0.55 * u.kick)
  );

  // Dragging across the plate pushes the fluid plumes smoothly along the stroke.
  if (u.touchPos.w > 0.02) {
    let diff = pos - u.touchPos.xy;
    let r2 = dot(diff, diff);
    let rad2 = u.touchPos.z * u.touchPos.z;
    let fall = exp(-r2 / max(rad2, 1.0)) * u.touchPos.w;
    vel += u.touchVel.xy * fall * 0.75;
    // Gentle swirl around the touch point.
    let perp = vec2f(-diff.y, diff.x) / max(sqrt(r2), 1.0);
    vel += perp * fall * (6.0 + 14.0 * u.touchVel.w);
  }

  // Semi-Lagrangian backward advection.
  let src = pos - vel * u.dt;
  var c = sampleBefore(src);

  // Anisotropic Fickian diffusion: tighter laterally so neighbouring peaks stay distinct.
  let spread = 0.16 + 0.14 * uv.y;
  let left = sampleBefore(src + vec2f(-1.0, 0.0));
  let right = sampleBefore(src + vec2f(1.0, 0.0));
  let down = sampleBefore(src + vec2f(0.0, -1.0));
  let up = sampleBefore(src + vec2f(0.0, 1.0));
  let avg = 0.22 * (left + right) + 0.28 * (down + up);
  c = mix(c, avg, min(0.26, spread * u.dt * 11.0));

  // Gentle evaporation / attenuation as bands approach the upper edge.
  let topFade = smoothstep(0.76, 1.0, uv.y);
  let decay = exp(-u.dt * (0.065 + 0.45 * topFade + 0.85 * u.flush));
  c *= decay;

  // Baseline origin injection for each compound peak.
  let baseY = u.baseline * u.grid.y;
  let dy = pos.y - baseY;
  if (abs(dy) < 9.0) {
    let yEnv = exp(-(dy * dy) / 7.5);
    let count = u32(u.peakCount);
    for (var k = 0u; k < count; k++) {
      let pk = peaks[k];
      let dx = (uv.x - pk.pos) / max(pk.width, 0.008);
      if (abs(dx) < 3.5) {
        let spot = exp(-dx * dx * 1.35) * yEnv;
        // Subtle pulsing elution waves make distinct ascending bands instead of flat bars.
        let pulse = 0.55 + 0.45 * sin(t * (1.2 + 0.9 * pk.rf) + f32(k) * 2.1);
        let amount = spot * pk.inject * (0.45 + 0.75 * pulse) * u.dt * 4.2;
        c = vec4f(c.rgb + pk.colour * amount, min(1.5, c.a + amount * 0.6));
      }
    }
  }

  // Subtle luminous spark under a tap/drag.
  if (u.touchPos.w > 0.05) {
    let d2 = dot(pos - u.touchPos.xy, pos - u.touchPos.xy);
    let touchSpot = exp(-d2 / max(u.touchPos.z * u.touchPos.z * 0.16, 1.0));
    let deposit = touchSpot * (0.14 * u.touchPos.w + 0.75 * u.touchVel.w) * u.dt * 3.5;
    c = vec4f(c.rgb + palette(u.touchVel.z) * deposit, min(1.5, c.a + deposit));
  }

  after[id.y * w + id.x] = min(c, vec4f(6.0, 6.0, 6.0, 2.0));
}

// ---- drawing ---------------------------------------------------------------

@vertex
fn drawVertex(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[vi], 0.0, 1.0);
}

@fragment
fn drawFragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let uv = vec2f(pos.x / max(u.view.x, 1.0), 1.0 - pos.y / max(u.view.y, 1.0));
  let gPos = uv * (u.grid - vec2f(1.0));
  let c = sampleShown(gPos);

  // Subtle porous silica texture and meniscus edge highlights.
  let gx = sampleShown(gPos + vec2f(1.0, 0.0)).rgb - sampleShown(gPos - vec2f(1.0, 0.0)).rgb;
  let gy = sampleShown(gPos + vec2f(0.0, 1.0)).rgb - sampleShown(gPos - vec2f(0.0, 1.0)).rgb;
  let edge = length(gx) + length(gy);
  let paper = 0.94 + 0.08 * hash2(floor(pos.xy * 0.5));

  var col = (c.rgb * (1.0 + 0.45 * edge)) * paper * u.glow;

  // Faint origin baseline rule where the sample is spotted.
  let baseDist = abs(uv.y - u.baseline) * u.view.y;
  let xFade = smoothstep(0.04, 0.12, uv.x) * (1.0 - smoothstep(0.88, 0.96, uv.x));
  let rule = exp(-baseDist * baseDist * 0.35) * xFade * 0.085 * u.glow;
  col += vec3f(rule);

  // Soft vertical margin fade so page header & status stay crisp.
  let topClear = 1.0 - smoothstep(0.82, 0.98, uv.y);
  let botClear = smoothstep(0.03, 0.13, uv.y);
  col *= mix(0.25, 1.0, topClear * botClear);

  let mapped = (col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14);
  let bg = vec3f(0.0667);
  return vec4f(bg + mapped * 0.93, 1.0);
}
`;

function idlePeaks() {
  return [120, 260, 520, 1100, 2200].map((f, i) => ({
    f,
    a: 0.55 + 0.35 * ((i % 2) ? 0.6 : 1.0),
    idle: true,
  }));
}

function describeBands(compound) {
  const peaks = voicedPeaks(compound) || idlePeaks();
  const idle = !!peaks[0].idle;
  const logs = peaks.map((p) => Math.log(p.f));
  const lo = Math.min(...logs);
  const span = Math.max(...logs) - lo;

  // Tighter lanes keep distinct chromatographic plumes separated per peak.
  const baseWidth = Math.min(0.028, Math.max(0.007, 0.072 / Math.sqrt(peaks.length)));

  const bands = peaks.map((p, k) => {
    const x = span > 0 ? (logs[k] - lo) / span : 0.5;
    const strength = Math.sqrt(p.a);
    return {
      pos: 0.10 + 0.80 * x,
      rf: 0.35 + 0.65 * x,
      width: baseWidth * (0.7 + 0.6 * strength),
      strength,
      colour: palette(x),
      band: bandOf(p.f),
    };
  });
  return { idle, bands };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const uniformData = new Float32Array(20);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const peakData = new Float32Array(MAX_PEAKS * 8);
  const peakBuffer = device.createBuffer({
    size: peakData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const sharedLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  });
  const simLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  });
  const drawLayout = device.createBindGroupLayout({
    entries: [{ binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } }],
  });

  const [stepPipeline, drawPipeline] = await Promise.all([
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharedLayout, simLayout] }),
      compute: { module, entryPoint: 'stepPlate' },
    }),
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharedLayout, drawLayout] }),
      vertex: { module, entryPoint: 'drawVertex' },
      fragment: { module, entryPoint: 'drawFragment', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    }),
  ]).catch((e) => gpu.giveUp('the GPU refused: ' + e.message));

  const sharedGroup = device.createBindGroup({
    layout: sharedLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: peakBuffer } },
    ],
  });

  let plateInfo = describeBands(null);
  let flush = 0;

  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    plateInfo = describeBands(compound);
    if (!initial) flush = 1.0;
  });
  gpu.onCleanup(stopWatching);

  const listener = createListener(analyser);
  const pointer = createPointer(canvas);
  gpu.onCleanup(() => pointer.destroy());

  // The origin line lay 0.16 of the way up the plate whatever its size, and
  // the words at the foot of the page are as tall on a small screen as on a
  // large one. On a phone, and in a short window on a laptop, the line and
  // the spots along it, the brightest thing on the plate, lay behind the
  // words: the rule went through a line of them like a line struck out.
  // There the origin is lifted to stand just clear of the words. On a tall
  // screen it is where it was. The picker opens above the words and is not
  // counted: opening it does not move the plate.
  const BASELINE = 0.16;
  const HIGHEST = 0.4;  // in a very short window the plate is still a plate
  const CLEAR = 14;     // CSS pixels between the words and the spots
  function originLine() {
    const words = document.getElementById('status');
    const tall = canvas.clientHeight;
    if (!words || !tall) return BASELINE;
    const list = document.getElementById('visual-list');
    const box = words.getBoundingClientRect();
    if (!box.height) return BASELINE;
    const top = box.top + (list && !list.hidden ? list.offsetHeight : 0);
    const above = canvas.getBoundingClientRect().bottom - top + CLEAR;
    return Math.min(HIGHEST, Math.max(BASELINE, above / tall));
  }
  let baseline = originLine();
  let wanted = baseline;
  let measured = 0; // when the words were last measured, in seconds

  function gridFor(cssWidth, cssHeight) {
    const shrink = Math.max(2.6, Math.sqrt((cssWidth * cssHeight) / 160000));
    return {
      w: Math.max(64, Math.round(cssWidth / shrink)),
      h: Math.max(64, Math.round(cssHeight / shrink)),
    };
  }

  let plate = null;

  // Pre-seed ascending starter plumes so the chromatograph is immediately rich on load.
  function buildPlate(w, h) {
    if (plate) plate.buffers.forEach((b) => b.destroy());
    const cells = new Float32Array(w * h * 4);
    const baseRow = Math.floor(baseline * h);
    plateInfo.bands.forEach((b, k) => {
      const cx = b.pos * w;
      const hw = Math.max(2, b.width * w);
      const maxRise = Math.min(h - baseRow - 4, Math.floor((0.26 + 0.44 * b.rf) * h));
      const x0 = Math.max(0, Math.floor(cx - hw * 2.5));
      const x1 = Math.min(w - 1, Math.ceil(cx + hw * 2.5));
      for (let y = baseRow; y < baseRow + maxRise; y++) {
        const riseT = (y - baseRow) / Math.max(maxRise, 1);
        const yEnv = Math.sin(riseT * Math.PI) * (0.55 + 0.45 * Math.sin(riseT * 9 + k));
        const swirl = Math.sin(riseT * 6 + k * 1.7) * hw * 0.45;
        for (let x = x0; x <= x1; x++) {
          const dx = (x - (cx + swirl)) / (hw * (1 + 0.55 * riseT));
          const v = Math.exp(-dx * dx * 1.4) * Math.max(0, yEnv) * b.strength * 0.55;
          const idx = (y * w + x) * 4;
          cells[idx] += b.colour[0] * v;
          cells[idx + 1] += b.colour[1] * v;
          cells[idx + 2] += b.colour[2] * v;
          cells[idx + 3] = Math.min(1, cells[idx + 3] + v);
        }
      }
    });

    const buffers = [0, 1].map(() => device.createBuffer({
      size: cells.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }));
    device.queue.writeBuffer(buffers[0], 0, cells);
    plate = {
      w,
      h,
      buffers,
      now: 0,
      step: [0, 1].map((from) => device.createBindGroup({
        layout: simLayout,
        entries: [
          { binding: 0, resource: { buffer: buffers[from] } },
          { binding: 1, resource: { buffer: buffers[1 - from] } },
        ],
      })),
      draw: buffers.map((buffer) => device.createBindGroup({
        layout: drawLayout,
        entries: [{ binding: 2, resource: { buffer } }],
      })),
    };
  }

  let last = 0;
  let width = 0;
  let height = 0;
  let busy = false;
  let sharp = 1.5;
  let slowness = 0;
  let waited = 0;
  let glow = 0.85;

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, sharp);
    const [w, h] = gpu.canvasSize(ratio);
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
    }
    const want = gridFor(canvas.clientWidth, canvas.clientHeight);
    if (!plate || Math.abs(want.w - plate.w) > 0.18 * plate.w || Math.abs(want.h - plate.h) > 0.18 * plate.h) {
      // A new plate is spotted where its origin will be, not where the last one's was.
      baseline = wanted = originLine();
      buildPlate(want.w, want.h);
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
      // The words grow and shrink (a line wraps, the window is turned), so
      // they are measured again now and then, and the origin eases over.
      if (time - measured > 0.5) {
        measured = time;
        wanted = originLine();
      }
      baseline += (wanted - baseline) * Math.min(1, dt * 3);
      fit();
      const { level, kick } = listener.listen(time, dt);
      const ptr = pointer.step(dt);

      flush *= Math.exp(-dt * 1.15);
      glow += ((plateInfo.idle ? 0.65 : 1.0) - glow) * Math.min(1, dt * 0.9);

      peakData.fill(0);
      plateInfo.bands.forEach((b, k) => {
        const e = listener.bandEnergy(b.band);
        const inject = b.strength * (0.35 + 1.35 * e + 0.95 * kick);
        peakData.set([b.pos, b.rf, b.width, inject, b.colour[0], b.colour[1], b.colour[2], 0], k * 8);
      });
      device.queue.writeBuffer(peakBuffer, 0, peakData);

      const flow = 16 + 24 * level;
      const tx = ptr.x * plate.w;
      const ty = (1 - ptr.y) * plate.h;
      const tvx = Math.max(-180, Math.min(180, ptr.vx * plate.w));
      const tvy = Math.max(-180, Math.min(180, -ptr.vy * plate.h));
      const tRadius = Math.max(8, Math.min(plate.w, plate.h) * 0.085);
      const tHue = Math.min(1, Math.max(0, (ptr.x - 0.1) / 0.8));

      uniformData.set([
        plate.w, plate.h, width, height,
        time, dt, flow, flush,
        plateInfo.bands.length, glow, baseline, kick,
        tx, ty, tRadius, ptr.strength,
        tvx, tvy, tHue, ptr.tap,
      ], 0);
      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      const encoder = device.createCommandEncoder();
      const compute = encoder.beginComputePass();
      compute.setPipeline(stepPipeline);
      compute.setBindGroup(0, sharedGroup);
      compute.setBindGroup(1, plate.step[plate.now]);
      compute.dispatchWorkgroups(Math.ceil(plate.w / 8), Math.ceil(plate.h / 8));
      compute.end();
      plate.now = 1 - plate.now;

      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          clearValue: PAGE_BG,
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      pass.setPipeline(drawPipeline);
      pass.setBindGroup(0, sharedGroup);
      pass.setBindGroup(1, plate.draw[plate.now]);
      pass.draw(3);
      pass.end();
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
