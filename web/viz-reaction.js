// "reaction": Gray-Scott reaction-diffusion, drawn as contour lines (WebGPU).
//
// The compound sets the two parameters: the spectrum's centroid (low vs
// high) sets the feed rate, its spread sets the kill rate. So different
// compounds grow spots, stripes or unstable patterns. Parameters vary
// slowly across the dish so the pattern never settles, and patches are
// occasionally cleared and regrow. Dragging seeds bare regions or carves a
// living wake through dense growth.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  PAGE_BG,
  bandOf, createListener, createPointer,
  initWebGPU, voicedPeaks, watchCompound,
} from '/viz-common.js';

const MAX_DROPS = 8; // at work in the dish at one time

const SHADER = /* wgsl */ `
struct Uniforms {
  grid: vec2f,     // cells across and down
  view: vec2f,     // the canvas, in pixels
  cell: f32,       // pixels to a cell
  time: f32,
  feed: f32,
  kill: f32,
  wander: vec4f,   // how far feed and kill stray across the dish, and where the straying has got to
  parts: vec4f,    // where the low part gives way to the middle (from, to) and the middle to the high
  shine: vec4f,    // xyz: how bright each part's lines are just now; w: the whole dish
  dropCount: f32,
  drops: array<vec4f, ${MAX_DROPS}>, // x, y, radius (in cells), and 0 to seed or 1 to clear
  touch: vec4f,    // x, y (in cells), radius, strength
};

@group(0) @binding(0) var<uniform> u: Uniforms;

// A cell holds the food (x) and the feeder (y).
@group(1) @binding(0) var<storage, read> before: array<vec2f>;
@group(1) @binding(1) var<storage, read_write> after: array<vec2f>;
@group(1) @binding(2) var<storage, read> shown: array<vec2f>;

// The dish has no edge: what leaves one side comes back on the other.
fn wrap(at: i32, size: i32) -> i32 {
  return select(select(at, at + size, at < 0), at - size, at >= size);
}

// ---- simulation ------------------------------------------------------------

@compute @workgroup_size(8, 8)
fn react(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u32(u.grid.x) || id.y >= u32(u.grid.y)) {
    return;
  }
  let w = i32(u.grid.x);
  let h = i32(u.grid.y);
  let x = i32(id.x);
  let left = wrap(x - 1, w);
  let right = wrap(x + 1, w);
  let row = i32(id.y) * w;
  let above = wrap(i32(id.y) - 1, h) * w;
  let below = wrap(i32(id.y) + 1, h) * w;
  let c = before[row + x];
  // Both substances spread into the cells around, the food twice as fast.
  let around = 0.2 * (before[row + left] + before[row + right] + before[above + x] + before[below + x])
    + 0.05 * (before[above + left] + before[above + right] + before[below + left] + before[below + right]);
  let spread = around - c;

  // Feed and kill stray from the compound's by whole turns of sine over the
  // dish, so the straying has no edge either.
  let p = 6.2831853 * (vec2f(id.xy) / u.grid + u.wander.zw);
  let feed = u.feed + u.wander.x * sin(p.x + 1.3 * sin(p.y));
  let kill = u.kill + u.wander.y * sin(p.y - 1.1 * sin(p.x));

  // The feeder turns food into more feeder where two of it meet.
  let eaten = c.x * c.y * c.y;
  var next = vec2f(
    c.x + spread.x - eaten + feed * (1.0 - c.x),
    c.y + 0.5 * spread.y + eaten - (feed + kill) * c.y);

  let count = u32(u.dropCount);
  for (var k = 0u; k < count; k++) {
    let d = u.drops[k];
    var off = abs(vec2f(id.xy) - d.xy);
    off = min(off, u.grid - off);
    let near = 1.0 - dot(off, off) / (d.z * d.z);
    if (near > 0.0) {
      if (d.w > 0.5) {
        next.y *= 1.0 - 0.06 * near; // cleared, a little every step
      } else if (next.y < 0.02) {
        next = vec2f(0.5, 0.25); // seeded, where the dish is bare
      }
    }
  }

  // Pointer brushstroke: seeds bare patches or gently parts dense growth.
  if (u.touch.w > 0.05) {
    var off = abs(vec2f(id.xy) - u.touch.xy);
    off = min(off, u.grid - off);
    let near = 1.0 - dot(off, off) / (u.touch.z * u.touch.z);
    if (near > 0.0) {
      if (next.y < 0.05) {
        next = mix(next, vec2f(0.5, 0.26), min(1.0, near * u.touch.w));
      } else {
        next.y *= 1.0 - 0.07 * near * u.touch.w;
      }
    }
  }
  after[row + x] = clamp(next, vec2f(0.0), vec2f(1.0));
}

// ---- drawing ---------------------------------------------------------------

@vertex
fn drawVertex(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[vi], 0.0, 1.0);
}

// The dish at a point between cells.
fn look(g: vec2f) -> vec2f {
  let f = floor(g - 0.5);
  let t = g - 0.5 - f;
  let w = i32(u.grid.x);
  let h = i32(u.grid.y);
  let left = wrap(i32(f.x), w);
  let right = wrap(left + 1, w);
  let upper = wrap(i32(f.y), h) * w;
  let lower = wrap(i32(f.y) + 1, h) * w;
  return mix(
    mix(shown[upper + left], shown[upper + right], t.x),
    mix(shown[lower + left], shown[lower + right], t.x),
    t.y);
}

fn contour(feeder: f32, height: f32, steep: f32, wide: f32) -> f32 {
  return 1.0 - smoothstep(0.45 * wide, wide, abs(feeder - height) / steep);
}

@fragment
fn drawFragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let g = (pos.xy - 0.5 * u.view) / u.cell + 0.5 * u.grid;
  let c = look(g);
  let feeder = c.y;
  let slope = 0.5 * vec2f(
    look(g + vec2f(1.0, 0.0)).y - look(g - vec2f(1.0, 0.0)).y,
    look(g + vec2f(0.0, 1.0)).y - look(g - vec2f(0.0, 1.0)).y);
  let steep = length(slope) + 0.0005;

  let q = (pos.xy - 0.5 * u.view) / min(u.view.x, u.view.y);
  let turn = 0.021 * u.time;
  let wave = 0.55 * dot(q, vec2f(cos(turn), sin(turn)))
    + 0.28 * sin(3.1 * q.y + 0.13 * u.time) + 0.28 * sin(2.7 * q.x - 0.11 * u.time)
    + 0.017 * u.time;
  let place = abs(fract(wave) * 2.0 - 1.0);
  let isLow = 1.0 - smoothstep(u.parts.x, u.parts.y, place);
  let isHigh = smoothstep(u.parts.z, u.parts.w, place);
  let isMid = 1.0 - isLow - isHigh;

  let low = vec3f(1.0, 0.28, 0.12);
  let mid = vec3f(0.22, 1.0, 0.4);
  let high = vec3f(0.18, 0.4, 1.0);
  var tint = isLow * low + isMid * mid + isHigh * high;
  tint = mix(tint, vec3f(dot(tint, vec3f(0.33))), 0.25);
  let fromEdge = min(pos.y, u.view.y - pos.y) / u.view.y;
  let clear = u.shine.w * mix(0.3, 1.0, smoothstep(0.0, 0.22, fromEdge));
  let bright = clear * dot(vec3f(isLow, isMid, isHigh), u.shine.xyz);

  let lines = contour(feeder, 0.09, steep, 0.6)
    + 0.5 * contour(feeder, 0.19, steep, 0.5)
    + 0.3 * contour(feeder, 0.29, steep, 0.5);
  let body = smoothstep(0.07, 0.24, feeder);
  let halo = (1.0 - c.x) * (1.0 - c.x);
  let color = tint * (bright * 0.85 * min(lines, 1.0) + clear * (0.07 * body + 0.05 * halo));

  return vec4f(vec3f(0.0667) + color, 1.0);
}
`;

function idlePeaks() {
  return [{ f: 160, a: 1, idle: true }, { f: 320, a: 1, idle: true }, { f: 640, a: 1, idle: true }];
}

function describeReaction(compound) {
  const peaks = voicedPeaks(compound) || idlePeaks();
  const logs = peaks.map((p) => Math.log(p.f));
  const lo = Math.min(...logs);
  const span = Math.max(...logs) - lo;
  const mean = logs.reduce((sum, l) => sum + l, 0) / logs.length;

  const parts = [0, 1, 2].map(() => ({ share: 0, band: 0, weight: 0 }));
  peaks.forEach((p, k) => {
    const x = span > 0 ? (logs[k] - lo) / span : 0.5;
    const part = parts[Math.min(2, Math.floor(x * 3))];
    const strength = Math.sqrt(p.a);
    part.share += strength + 0.08;
    part.band += bandOf(p.f) * strength;
    part.weight += strength;
  });
  parts.forEach((part) => {
    part.band = part.weight > 0 ? part.band / part.weight : 0.5;
  });

  const centre = Math.min(1, Math.max(0, (mean - Math.log(80)) / Math.log(50)));
  const width = Math.min(1, span / Math.LN2 / 4);
  const feed = 0.021 + 0.029 * centre;
  const room = 0.003 - 0.002 * Math.max(0, (feed - 0.042) / 0.008);
  const kill = Math.sqrt(feed) / 2 - feed + room * width;
  return { parts, feed, kill, idle: !!peaks[0].idle };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const uniformData = new Float32Array(24 + MAX_DROPS * 4 + 4);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const sharedLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const reactLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  });
  const drawLayout = device.createBindGroupLayout({
    entries: [{ binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } }],
  });

  const [reactPipeline, drawPipeline] = await Promise.all([
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharedLayout, reactLayout] }),
      compute: { module, entryPoint: 'react' },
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
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  await gpu.finishSetup();

  let reaction = describeReaction(null);
  let shower = 0;
  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    if (!initial) shower = 40;
    reaction = describeReaction(compound);
  });
  gpu.onCleanup(stopWatching);

  function dishFor(cssWidth, cssHeight) {
    const shrink = Math.max(2.5, Math.sqrt((cssWidth * cssHeight) / 200000));
    return {
      w: Math.max(48, Math.round(cssWidth / shrink)),
      h: Math.max(48, Math.round(cssHeight / shrink)),
    };
  }

  let dish = null;

  function buildDish(w, h) {
    if (dish) dish.buffers.forEach((b) => b.destroy());
    const cells = new Float32Array(w * h * 2);
    for (let i = 0; i < w * h; i++) cells[i * 2] = 1;
    const seeds = Math.max(8, Math.round((w * h) / 700));
    for (let s = 0; s < seeds; s++) {
      const cx = Math.floor(Math.random() * w);
      const cy = Math.floor(Math.random() * h);
      const r = 2 + Math.floor(Math.random() * 3);
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (dx * dx + dy * dy > r * r) continue;
          const i = (((cy + dy) % h + h) % h) * w + ((cx + dx) % w + w) % w;
          cells[i * 2] = 0.5;
          cells[i * 2 + 1] = 0.25;
        }
      }
    }
    const buffers = [0, 1].map(() => device.createBuffer({
      size: cells.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }));
    device.queue.writeBuffer(buffers[0], 0, cells);
    dish = {
      w,
      h,
      buffers,
      now: 0,
      step: [0, 1].map((from) => device.createBindGroup({
        layout: reactLayout,
        entries: [
          { binding: 0, resource: { buffer: buffers[from] } },
          { binding: 1, resource: { buffer: buffers[1 - from] } },
        ],
      })),
      draw: buffers.map((buffer) => device.createBindGroup({
        layout: drawLayout,
        entries: [{ binding: 2, resource: { buffer } }],
      })),
      drops: [],
    };
  }

  const listener = createListener(analyser);
  const pointer = createPointer(canvas);
  gpu.onCleanup(() => pointer.destroy());

  let last = 0;
  let width = 0;
  let height = 0;
  let busy = false;
  let most = 12;
  let sharp = 1.5;
  let owed = 0;
  let slowness = 0;
  let waited = 0;
  let feed = reaction.feed;
  let kill = reaction.kill;
  let glow = 0;

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, sharp);
    const [w, h] = gpu.canvasSize(ratio);
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
    }
    const want = dishFor(canvas.clientWidth, canvas.clientHeight);
    if (!dish || Math.abs(want.w - dish.w) > 0.15 * dish.w || Math.abs(want.h - dish.h) > 0.15 * dish.h) {
      buildDish(want.w, want.h);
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
        if (slowness > 0.045 && most > 1) {
          most = Math.max(1, Math.floor(most * 0.7));
          slowness = 0.03;
        } else if (slowness > 0.045 && sharp > 1) {
          sharp = 1;
          slowness = 0.03;
        } else if (slowness < 0.02 && most < 12) {
          most += 1;
        }
      }
      fit();
      const { level, kick } = listener.listen(time, dt);
      const ptr = pointer.step(dt);

      const glide = Math.min(1, dt * 0.5);
      feed += (reaction.feed - feed) * glide;
      kill += (reaction.kill - kill) * glide;
      glow += ((reaction.idle ? 0.55 : 1) - glow) * Math.min(1, dt * 0.8);

      const energy = reaction.parts.map((part) => listener.bandEnergy(part.band));
      const sizes = reaction.parts.map((part, k) => part.share * (0.5 + 2 * energy[k]));
      const whole = sizes[0] + sizes[1] + sizes[2];
      const lowEnds = sizes[0] / whole;
      const highStarts = 1 - sizes[2] / whole;
      const edge = (at, there) => (there ? [at - 0.17, at + 0.17] : [at - 0.001, at]);

      owed = Math.min(most, owed + dt * (260 + 520 * level));
      const steps = Math.floor(owed);
      owed -= steps;

      // Only expire single-frame seed drops once a step actually runs.
      dish.drops = dish.drops.filter((d) => (d.clear ? d.until > time : !d.applied));
      const drop = (clear) => {
        if (dish.drops.length >= MAX_DROPS) return;
        dish.drops.push({
          x: Math.random() * dish.w,
          y: Math.random() * dish.h,
          r: clear ? 3 + 6 * Math.random() : 2.5 + 2 * Math.random(),
          clear,
          until: time + 0.5,
          applied: false,
        });
      };
      for (let s = 0; s < 3 && shower > 0; s++, shower--) drop(false);
      if (Math.random() < dt * 0.7 * (dish.w * dish.h / 50000) * (0.5 + 2 * level)) drop(true);
      if (Math.random() < dt * 0.5) drop(false);
      dish.drops.forEach((d, k) => {
        uniformData.set([d.x, d.y, d.r, d.clear ? 1 : 0], 24 + k * 4);
        if (steps > 0) d.applied = true;
      });

      const cell = Math.max(width / dish.w, height / dish.h);
      const touchX = ((ptr.x - 0.5) * width) / cell + 0.5 * dish.w;
      const touchY = ((ptr.y - 0.5) * height) / cell + 0.5 * dish.h;
      const touchRadius = 4.2 + 3.0 * ptr.strength;
      const touchStrength = ptr.down ? 1.0 : ptr.strength * 0.55;

      uniformData.set([
        dish.w, dish.h, width, height,
        cell, time, feed, kill,
        0.003, 0.001, time * 0.02, time * 0.013,
        ...edge(lowEnds, sizes[0] > 0), ...edge(highStarts, sizes[2] > 0),
        0.55 + 1.5 * energy[0], 0.55 + 1.5 * energy[1], 0.55 + 1.5 * energy[2], glow * (1 + 0.5 * kick),
        dish.drops.length,
      ], 0);
      uniformData.set([touchX, touchY, touchRadius, touchStrength], 24 + MAX_DROPS * 4);
      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      const encoder = device.createCommandEncoder();
      if (steps > 0) {
        const compute = encoder.beginComputePass();
        compute.setPipeline(reactPipeline);
        compute.setBindGroup(0, sharedGroup);
        for (let s = 0; s < steps; s++) {
          compute.setBindGroup(1, dish.step[dish.now]);
          compute.dispatchWorkgroups(Math.ceil(dish.w / 8), Math.ceil(dish.h / 8));
          dish.now = 1 - dish.now;
        }
        compute.end();
      }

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
      pass.setBindGroup(1, dish.draw[dish.now]);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
      const done = () => { busy = false; };
      device.queue.onSubmittedWorkDone().then(done, done);
    } catch (e) {
      busy = false;
    }
  }
  requestAnimationFrame(frame);

  return {
    stop() {
      gpu.stop();
    },
  };
}
