// "magnet": a magnetic-sector mass spectrometer, seen from above (WebGPU).
//
// Each voiced peak is a beam of ions leaving a slit and bending through a
// 180° arc (radius grows with frequency) onto a detector plate, where a bar
// builds up to the peak's strength. Ions leave with a small angular spread,
// which the half circle refocuses, so beams are crescents. Dragging nudges
// the magnetic field strength, sweeping the arcs wider or tighter; tapping
// sends an ion pulse from the slit.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  MAX_PEAKS, PAGE_BG, PALETTE_WGSL,
  assignByShare, bandOf, createListener, createPointer,
  initWebGPU, voicedPeaks, watchCompound,
} from '/viz-common.js';

const MAX_BEAMS = MAX_PEAKS;
const SLOTS = 256; // how much of what was sent is remembered, in steps
const SLOT_RATE = 30; // steps to a second
const NARROWEST = 0.3; // the lowest peak's circle, the highest's being 1
const ROUND = 3.4; // seconds from the slit to the plate on the widest circle

const SHADER = /* wgsl */ `
struct Uniforms {
  origin: vec2f,   // the slit, on the canvas (clip space)
  along: vec2f,    // one widest-circle radius along the plate
  away: vec2f,     // and one away from it, into the magnet
  pixel: vec2f,    // one pixel of the canvas
  slot: f32,       // where now is, in the ring of what was sent
  spread: f32,     // how far from straight the ions leave the slit
  glow: f32,       // of one ion
  long: f32,       // an ion's streak, in pixels
  wide: f32,
  beams: f32,      // how many there are
  bars: f32,       // the reach of the tallest line on the plate
  shine: f32,      // the plate itself
};

struct Beam {
  radius: f32,
  time: f32,       // seconds from the slit to the plate
  phase: f32,      // how far round its ions have come, as a part of the way
  hue: f32,
  gain: f32,
  bar: f32,        // its line on the plate, as a part of the tallest
  lands: f32,      // how much is landing just now
  pad: f32,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> beams: array<Beam>;
@group(0) @binding(2) var<storage, read> sent: array<f32>;
@group(0) @binding(3) var<storage, read> assign: array<u32>;

const PI = 3.14159265;

fn pcg(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn chance(ion: u32, which: u32) -> f32 {
  return f32(pcg(ion * 16u + which) >> 8u) / 16777216.0;
}

${PALETTE_WGSL}

fn place(p: vec2f) -> vec2f {
  return u.origin + u.along * p.x + u.away * p.y;
}

fn sentThen(beam: u32, ago: f32) -> f32 {
  var s = u.slot - ago * ${SLOT_RATE}.0;
  s = s - floor(s / ${SLOTS}.0) * ${SLOTS}.0;
  let i = u32(floor(s)) % ${SLOTS}u;
  let j = (i + 1u) % ${SLOTS}u;
  return mix(sent[beam * ${SLOTS}u + i], sent[beam * ${SLOTS}u + j], fract(s));
}

// ---- the ions ----------------------------------------------------------------

struct Ion {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) colour: vec3f,
};

@vertex
fn ionVertex(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Ion {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[vi];
  let k = assign[ii];
  let b = beams[k];

  let side = chance(ii, 0u) + chance(ii, 1u) + chance(ii, 2u) - 1.5;
  let lean = u.spread * side * select(1.0, 0.09, chance(ii, 3u) < 0.6);
  let radius = b.radius * (1.0 + 0.006 * (chance(ii, 4u) + chance(ii, 8u) - 1.0));
  let part = fract(chance(ii, 5u) + b.phase);
  let turned = part * (PI - 2.0 * lean);
  let p = radius * vec2f(cos(lean) - cos(lean + turned), sin(lean + turned) - sin(lean));
  let heading = vec2f(sin(lean + turned), cos(lean + turned));

  let forward = normalize((u.along * heading.x + u.away * heading.y) / u.pixel);
  let aside = vec2f(-forward.y, forward.x);
  let streak = 0.7 + 0.6 * chance(ii, 6u);
  let offset = forward * corner.x * u.long * streak + aside * corner.y * u.wide;

  let level = sentThen(k, part * b.time);
  let sparkle = 0.35 + 1.3 * chance(ii, 7u) * chance(ii, 6u);
  let strikes = 1.0 + 1.5 * smoothstep(0.965, 1.0, part);

  var out: Ion;
  out.pos = vec4f(place(p) + offset * u.pixel, 0.0, 1.0);
  out.uv = corner;
  out.colour = mix(palette(b.hue), vec3f(1.0), 0.12) * (b.gain * level * sparkle * strikes * u.glow);
  return out;
}

@fragment
fn ionFragment(ion: Ion) -> @location(0) vec4f {
  let d = dot(ion.uv, ion.uv);
  let a = exp(-d * 3.2) * step(d, 1.0);
  return vec4f(ion.colour * a, 1.0);
}

// ---- the plate, and what has landed on it -------------------------------------

struct Mark {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) colour: vec3f,
  @location(2) kind: f32,
};

@vertex
fn markVertex(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Mark {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let corner = corners[vi];
  let kind = ii / ${MAX_BEAMS}u;
  let k = ii % ${MAX_BEAMS}u;
  let b = beams[k];
  let alongPx = normalize(u.along / u.pixel);
  let awayPx = normalize(u.away / u.pixel);
  let unit = length(u.along / u.pixel);

  var out: Mark;
  out.kind = f32(kind);
  out.uv = corner;
  out.colour = vec3f(0.0);
  out.pos = vec4f(2.0, 2.0, 0.0, 1.0);
  if (kind == 2u) {
    if (k == 0u) {
      let middle = place(vec2f(1.0, 0.0));
      let offset = alongPx * corner.x * 1.07 * unit + awayPx * corner.y * 1.5;
      out.pos = vec4f(middle + offset * u.pixel, 0.0, 1.0);
      out.colour = vec3f(u.shine);
    }
    return out;
  }
  if (f32(k) >= u.beams) {
    return out;
  }
  let foot = place(vec2f(2.0 * b.radius, 0.0));
  let colour = mix(palette(b.hue), vec3f(1.0), 0.15);
  if (kind == 0u) {
    let tall = max(u.bars * b.bar * unit, 0.001);
    let half = clamp(0.008 * unit, 2.2, 4.5);
    let offset = alongPx * corner.x * half - awayPx * (0.5 + 0.5 * corner.y) * tall;
    out.pos = vec4f(foot + offset * u.pixel, 0.0, 1.0);
    out.colour = colour * b.gain * min(1.0, 4.0 * b.bar) * (0.9 + 2.4 * b.lands);
  } else {
    let size = clamp(0.03 * unit, 7.0, 16.0) * (0.7 + 0.5 * min(b.lands, 1.5));
    out.pos = vec4f(foot + (alongPx * corner.x + awayPx * corner.y) * size * u.pixel, 0.0, 1.0);
    out.colour = mix(colour, vec3f(1.0), 0.35) * b.gain * b.lands * 1.3;
  }
  return out;
}

@fragment
fn markFragment(mark: Mark) -> @location(0) vec4f {
  var a = 0.0;
  if (mark.kind < 0.5) {
    let up = 0.5 + 0.5 * mark.uv.y;
    a = exp(-3.0 * mark.uv.x * mark.uv.x) * (1.0 - 0.6 * up) * (1.0 - smoothstep(0.9, 1.0, up));
  } else if (mark.kind < 1.5) {
    let d = dot(mark.uv, mark.uv);
    a = exp(-d * 4.0) * step(d, 1.0);
  } else {
    let x = 1.0 + 1.07 * mark.uv.x;
    a = exp(-3.0 * mark.uv.y * mark.uv.y) * smoothstep(0.012, 0.03, abs(x))
      * (1.0 - smoothstep(0.96, 1.0, abs(mark.uv.x)));
  }
  return vec4f(mark.colour * a, 1.0);
}

// ---- the light that has gathered, onto the page ------------------------------

@group(1) @binding(0) var gathered: texture_2d<f32>;

@vertex
fn showVertex(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[vi], 0.0, 1.0);
}

@fragment
fn showFragment(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let lit = 1.0 - exp(-textureLoad(gathered, vec2i(at.xy), 0).rgb);
  let page = vec3f(0.0667);
  return vec4f(page + (1.0 - page) * lit, 1.0);
}
`;

function idlePeaks() {
  return [100, 200, 400, 800].map((f) => ({ f, a: 1, idle: true }));
}

function describeBeams(compound) {
  const peaks = voicedPeaks(compound) || idlePeaks();
  const logs = peaks.map((p) => Math.log(p.f));
  const lo = Math.min(...logs);
  const span = Math.max(...logs) - lo;
  const idle = !!peaks[0].idle;
  return {
    idle,
    spread: Math.min(0.15, Math.max(0.06, 0.3 / Math.sqrt(peaks.length))),
    beams: peaks.map((p, k) => {
      const x = span > 0 ? (logs[k] - lo) / span : 0.5;
      const radius = NARROWEST + (1 - NARROWEST) * x;
      const strength = Math.sqrt(p.a);
      return {
        radius,
        time: ROUND * radius,
        hue: x,
        band: bandOf(p.f),
        strength,
        gain: idle ? 0.4 : 0.4 + 0.6 * strength,
        share: (idle ? 1 : strength + 0.08) * (0.4 + 0.6 * radius),
      };
    }),
  };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const asked = Math.floor(Number(new URLSearchParams(location.search).get('particles')));
  const modest = Math.min(window.innerWidth, window.innerHeight) < 700
    || (navigator.hardwareConcurrency || 4) <= 4;
  const count = asked >= 1 ? Math.min(asked, 400000) : (modest ? 50000 : 110000);

  const uniformData = new Float32Array(16);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const beamData = new Float32Array(MAX_BEAMS * 8);
  const beamBuffer = device.createBuffer({
    size: beamData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const sent = new Float32Array(MAX_BEAMS * SLOTS);
  const sentBuffer = device.createBuffer({
    size: sent.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const assignBuffer = device.createBuffer({
    size: count * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const sharedLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  const showLayout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }],
  });

  const GATHERED = 'rgba16float';
  const additive = { srcFactor: 'one', dstFactor: 'one', operation: 'add' };
  const gatherLayout = device.createPipelineLayout({ bindGroupLayouts: [sharedLayout] });
  const [ionPipeline, markPipeline, showPipeline] = await Promise.all([
    device.createRenderPipelineAsync({
      layout: gatherLayout,
      vertex: { module, entryPoint: 'ionVertex' },
      fragment: {
        module,
        entryPoint: 'ionFragment',
        targets: [{ format: GATHERED, blend: { color: additive, alpha: additive } }],
      },
      primitive: { topology: 'triangle-list' },
    }),
    device.createRenderPipelineAsync({
      layout: gatherLayout,
      vertex: { module, entryPoint: 'markVertex' },
      fragment: {
        module,
        entryPoint: 'markFragment',
        targets: [{ format: GATHERED, blend: { color: additive, alpha: additive } }],
      },
      primitive: { topology: 'triangle-list' },
    }),
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharedLayout, showLayout] }),
      vertex: { module, entryPoint: 'showVertex' },
      fragment: { module, entryPoint: 'showFragment', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    }),
  ]).catch((e) => gpu.giveUp('the GPU refused: ' + e.message));

  const sharedGroup = device.createBindGroup({
    layout: sharedLayout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: beamBuffer } },
      { binding: 2, resource: { buffer: sentBuffer } },
      { binding: 3, resource: { buffer: assignBuffer } },
    ],
  });

  let shown = null;
  let waiting = null;
  let shut = 0;
  const phase = new Float64Array(MAX_BEAMS);
  const bar = new Float32Array(MAX_BEAMS);

  function load(described) {
    shown = described;
    sent.fill(0);
    bar.fill(0);
    for (let k = 0; k < MAX_BEAMS; k++) phase[k] = Math.random();
    device.queue.writeBuffer(assignBuffer, 0, assignByShare(described.beams.map((b) => b.share), count));
  }

  const stopWatching = watchCompound(getCompound, (compound) => {
    const described = describeBeams(compound);
    if (!shown) {
      load(described);
      return;
    }
    if (!waiting) shut = Math.max(...shown.beams.map((b) => b.time)) + 2.2;
    waiting = described;
  });
  gpu.onCleanup(stopWatching);

  const listener = createListener(analyser);
  const pointer = createPointer(canvas);
  gpu.onCleanup(() => pointer.destroy());

  let written = null;
  let fieldShift = 0; // magnetic field tweak while dragging, springs back to 0

  function sentThen(k, slot, ago) {
    let s = (slot - ago * SLOT_RATE) % SLOTS;
    if (s < 0) s += SLOTS;
    const i = Math.floor(s) % SLOTS;
    const j = (i + 1) % SLOTS;
    return sent[k * SLOTS + i] + (sent[k * SLOTS + j] - sent[k * SLOTS + i]) * (s - Math.floor(s));
  }

  function send(time, dt, passed, kick, ptr) {
    if (waiting) {
      shut -= passed;
      if (shut <= 0) {
        load(waiting);
        waiting = null;
      }
    }
    // Dragging nudges the magnetic field strength, bending all ion arcs wider or tighter.
    fieldShift = Math.max(-0.24, Math.min(0.14, fieldShift + (ptr.dragX - ptr.dragY) * 0.45));
    if (!ptr.down) fieldShift *= Math.exp(-dt * 1.8);
    const fieldScale = 1 + fieldShift;

    const open = waiting ? 0 : 1;
    const now = time * SLOT_RATE;
    const step = Math.floor(now);
    const from = written === null ? step : Math.max(written + 1, step + 1 - SLOTS);
    shown.beams.forEach((b, k) => {
      const sending = open * (0.3 + 1.5 * listener.bandEnergy(b.band) + 0.7 * kick + 1.1 * ptr.tap);
      for (let s = from; s <= step + 1; s++) sent[k * SLOTS + (s % SLOTS)] = sending;
      phase[k] = (phase[k] + passed / b.time) % 1;
      const lands = sentThen(k, now, b.time);
      bar[k] += ((lands > 0.02 ? 1 : 0) - bar[k]) * Math.min(1, dt * 1.6);
      const radius = Math.min(1.03, Math.max(0.16, b.radius * fieldScale));
      beamData.set([
        radius, b.time, phase[k], b.hue,
        b.gain, bar[k] * (0.12 + 0.88 * b.strength), lands, 0,
      ], k * 8);
    });
    written = step + 1;
    device.queue.writeBuffer(beamBuffer, 0, beamData);
    device.queue.writeBuffer(sentBuffer, 0, sent);
    return now % SLOTS;
  }

  let last = 0;
  let width = 0;
  let height = 0;
  let gathered = null;
  let showGroup = null;
  let busy = false;
  let active = count;
  let slowness = 0;
  let waited = 0;
  const fewest = Math.min(count, 4000);
  let shine = 0;

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    const largest = device.limits.maxTextureDimension2D;
    const w = Math.min(largest, Math.max(1, Math.floor(canvas.clientWidth * ratio)));
    const h = Math.min(largest, Math.max(1, Math.floor(canvas.clientHeight * ratio)));
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
      if (gathered) gathered.destroy();
      gathered = device.createTexture({
        size: [w, h],
        format: GATHERED,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      showGroup = device.createBindGroup({
        layout: showLayout,
        entries: [{ binding: 0, resource: gathered.createView() }],
      });
    }
    return ratio;
  }

  function stand(ratio) {
    const css = (n) => n * ratio;
    const reach = 1.13;
    if (width >= height) {
      const bars = 0.26;
      const top = css(84);
      const foot = css(36);
      let unit = Math.max(1, Math.min((0.9 * width) / 2.14, (height - top - foot) / (reach + bars)));
      const plateFor = (u) => top + (height - top - foot - (reach + bars) * u) / 2 + reach * u;
      let plate = plateFor(unit);
      let left = (width - 2.14 * unit) / 2;
      const words = height - css(110); // the top of the words at the foot of the page
      if (plate > words) {
        left = Math.max(left, Math.min(css(372), width - 2.14 * unit - css(12)));
      } else if (plate + bars * unit > words && width > css(960)) {
        // The bars hang from the plate down among the words. In a wide window
        // they all come down to the right of the clocks. In one about a
        // thousand pixels wide, a tablet on its side, the first of them, the
        // lowest peak's, came down through the seconds of the on-air clock
        // and the last figure of the visitor counter. There the instrument
        // stands a little to the right, so that its first bar is clear of
        // the clocks, and where the window has no room for that it is drawn
        // a few per cent smaller. Not in a window of 960 pixels or less,
        // where the words are laid out differently.
        const first = 0.07 + 2 * NARROWEST; // from the instrument's left edge, in units
        unit = Math.max(1, Math.min(unit, (width - css(390)) / (2.14 - first)));
        plate = plateFor(unit);
        left = Math.max((width - 2.14 * unit) / 2, css(378) - first * unit);
      }
      return { slit: [left + 0.07 * unit, plate], along: [unit, 0], away: [0, -unit], unit, bars };
    }
    const bars = 0.2;
    const side = css(10);
    const top = css(150);
    const foot = css(width <= css(640) ? 160 : 84);
    const unit = Math.max(1, Math.min((width - 2 * side) / (reach + bars), (height - top - foot) / 2.14));
    const plate = width - side - bars * unit - (width - 2 * side - (reach + bars) * unit) / 2;
    const slit = height - foot - (height - top - foot - 2.14 * unit) / 2 - 0.07 * unit;
    return { slit: [plate, slit], along: [0, -unit], away: [-unit, 0], unit, bars };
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
        if (slowness > 0.045 && active > fewest) {
          active = Math.max(fewest, Math.floor(active * 0.8));
          slowness = 0.03;
        } else if (slowness < 0.02 && active < count) {
          active = Math.min(count, Math.ceil(active * 1.05));
        }
      }
      const ratio = fit();
      const { kick } = listener.listen(time, dt);
      const ptr = pointer.step(dt);
      const slot = send(time, dt, Math.min(Math.max(real, 0), 1), kick, ptr);
      shine += ((shown.idle ? 0.6 : 1) - shine) * Math.min(1, dt * 0.8);

      const at = stand(ratio);
      const toClip = (v) => [(2 * v[0]) / width, (-2 * v[1]) / height];
      const long = Math.min(11, Math.max(4.5, 0.02 * at.unit));
      const wide = Math.min(2.6, Math.max(1.3, 0.0045 * at.unit));
      const glow = 4.5 * shine * (at.unit * at.unit) / (active * long * wide);
      uniformData.set([
        (2 * at.slit[0]) / width - 1, 1 - (2 * at.slit[1]) / height,
        ...toClip(at.along),
        ...toClip(at.away),
        2 / width, 2 / height,
        slot, shown.spread, glow, long,
        wide, shown.beams.length, at.bars, 0.09 * shine,
      ], 0);
      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      const encoder = device.createCommandEncoder();
      const gather = encoder.beginRenderPass({
        colorAttachments: [{
          view: gathered.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      gather.setBindGroup(0, sharedGroup);
      gather.setPipeline(ionPipeline);
      gather.draw(6, active);
      gather.setPipeline(markPipeline);
      gather.draw(6, 2 * MAX_BEAMS + 1);
      gather.end();

      const show = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          clearValue: PAGE_BG,
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      show.setPipeline(showPipeline);
      show.setBindGroup(0, sharedGroup);
      show.setBindGroup(1, showGroup);
      show.draw(3);
      show.end();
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
