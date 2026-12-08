// "ridges": a 3D spectral topographic waterfall (WebGPU).
//
// The compound's mass spectrum carves a persistent mountain range across the
// frequency axis while live audio lifts the peaks and sends ripples marching
// backward into the horizon. Front ridgelines cleanly occlude the lines
// behind them, and a new compound glides in as the old hills recede. Dragging
// tilts and orbits the viewpoint; tapping sends a seismic wave across the
// front ridge.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  PAGE_BG, PALETTE_WGSL,
  bandOf, createListener, createPointer,
  initWebGPU, lookAt, multiply, perspective, voicedPeaks, watchCompound,
} from '/viz-common.js';

const ROWS = 68;
const COLS = 180;
const ROW_INTERVAL = 0.055; // seconds between recorded history slices
const RIPPLE_FULL = 0.12;   // a hill this high carries the whole ripple
const PLAIN = 0.02;         // a hill this low has half given its band up to the plain's
const CEILING = 1.15;       // no hill stands higher than this
const SHOULDER = 0.9;       // a hill lower than this is not held down at all

// Peaks that stand close together pile up into one hill, and a hill may only
// be so high. It used to be cut off at that height: a strong peak with a few
// neighbours made a table, flat across the top with a hard corner at either
// end, and every line over it was a straight bar, on the tallest and
// brightest hill of the range. A hill now leans over towards the ceiling and
// never reaches it, so the top of a pile is round like the top of any other
// hill. One peak standing by itself is a hundredth lower than it was.
function heldDown(h) {
  if (h <= SHOULDER) return h;
  const room = CEILING - SHOULDER;
  return SHOULDER + room * (1 - Math.exp(-(h - SHOULDER) / room));
}

const SHADER = /* wgsl */ `
struct Uniforms {
  viewProj: mat4x4f,
  pixel: vec2f,     // (2 / width, 2 / height)
  headRow: f32,     // newest row index in the ring buffer (0..ROWS-1)
  rowFrac: f32,     // sub-row scroll fraction (0..1) for silk-smooth motion
  glow: f32,
  lineWidth: f32,   // crest line half-width in pixels
  time: f32,
  kick: f32,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
// Each entry stores (elevation, energyGlow) at (row, col).
@group(0) @binding(1) var<storage, read> field: array<vec2f>;

${PALETTE_WGSL}

fn sampleField(ageRow: u32, col: u32) -> vec2f {
  let head = u32(u.headRow);
  let ringRow = (head + ${ROWS}u - (ageRow % ${ROWS}u)) % ${ROWS}u;
  return field[ringRow * ${COLS}u + min(col, ${COLS - 1}u)];
}

// The range is seen from the front, and the outer side of its first and last
// hill is hidden behind the same hill a row nearer. Past the hill the ground
// came back into view, and each line ended in a short dash of its own there,
// cut off from the rest: a little flight of steps lying loose at either foot
// of the range. The lines now fade out over the last of their length at each
// side, as they do into the distance, and the glow under them with them.
fn sides(uX: f32) -> f32 {
  return smoothstep(0.02, 0.07, uX) * smoothstep(0.02, 0.07, 1.0 - uX);
}

fn worldPoint(ageRow: u32, col: u32, height: f32) -> vec3f {
  let uX = f32(col) / f32(${COLS - 1}u);
  let x = (uX * 2.0 - 1.0) * 2.55;
  let z = 3.1 - (f32(ageRow) + u.rowFrac) * 0.095;
  return vec3f(x, height, z);
}

// ---- opaque #111 terrain skirts (write depth so front peaks occlude back) ---

struct SkirtOut {
  @builtin(position) pos: vec4f,
  @location(0) hue: f32,
  @location(1) edge: f32,   // 1 at the crest, 0 at the bottom of the skirt
  @location(2) energy: f32,
  @location(3) fog: f32,
};

@vertex
fn skirtVertex(@builtin(vertex_index) vi: u32, @builtin(instance_index) row: u32) -> SkirtOut {
  let col = vi / 2u;
  let isTop = (vi % 2u) == 0u;
  let s = sampleField(row, col);
  let h = select(-0.42, s.x, isTop);
  let wp = worldPoint(row, col, h);

  let ageNorm = (f32(row) + u.rowFrac) / f32(${ROWS}u);
  var out: SkirtOut;
  out.pos = u.viewProj * vec4f(wp, 1.0);
  out.hue = f32(col) / f32(${COLS - 1}u);
  out.edge = select(0.0, 1.0, isTop);
  out.energy = s.y;
  out.fog = (1.0 - smoothstep(0.45, 0.98, ageNorm)) * smoothstep(0.0, 0.04, ageNorm) * sides(out.hue);
  return out;
}

@fragment
fn skirtFragment(in: SkirtOut) -> @location(0) vec4f {
  let bg = vec3f(0.0667);
  // Subtle coloured underglow just beneath each ridge crest.
  let under = pow(max(in.edge, 0.0), 5.5) * (0.11 + 0.16 * in.energy) * in.fog * u.glow;
  let col = bg + palette(in.hue) * under;
  return vec4f(col, 1.0);
}

// ---- glowing ridge crest ribbons (depth-tested against the skirts) ----------
//
// A crest is drawn as a ribbon of short pieces, one from each column to the
// next. Each piece used to be a rectangle of its own, square to its own
// direction, so where the crest bent two pieces lay over each other on the
// inside of the bend and left a wedge of nothing on the outside. The light
// adds up, so the one was a pixel lit twice and the other a pixel not lit at
// all: the ridges were peppered with white and black specks, most of all
// along the tops of the peaks and the bottoms of the valleys, where a crest
// turns the most.
//
// The pieces now meet in a mitre. The corners at a column are set out along
// the line that halves the bend there, and the piece before and the piece
// after work them out from the same three points in the same way, so they
// share that edge exactly: no pixel is lit twice, none is left out. Where a
// crest all but doubles back, at the point of a needle of a peak or the foot
// of a cleft, a mitre would pinch the ribbon to nothing, so there the pieces
// still end square.

struct CrestOut {
  @builtin(position) pos: vec4f,
  @location(0) across: f32, // -1 .. 1 across the ribbon width
  @location(1) colour: vec3f,
};

// Where a column of a row's crest falls on the screen, in pixels.
fn crestPx(row: u32, col: u32) -> vec2f {
  let p = u.viewProj * vec4f(worldPoint(row, col, sampleField(row, col).x), 1.0);
  return p.xy / max(p.w, 0.0001) / u.pixel;
}

@vertex
fn crestVertex(@builtin(vertex_index) vi: u32, @builtin(instance_index) row: u32) -> CrestOut {
  let seg = vi / 6u;
  let corner = vi % 6u;
  // Two triangles forming a screen-space-width quad from col=seg to col=seg+1.
  let isEnd = (corner == 1u) || (corner == 4u) || (corner == 5u);
  let side = select(-1.0, 1.0, (corner == 2u) || (corner == 3u) || (corner == 5u));

  let colIdx = select(seg, seg + 1u, isEnd);
  let s = sampleField(row, colIdx);
  let base = u.viewProj * vec4f(worldPoint(row, colIdx, s.x), 1.0);

  // The crest's direction into this column and out of it. The first column
  // has nothing before it and the last nothing after: each has the one.
  let here = base.xy / max(base.w, 0.0001) / u.pixel;
  let dirIn = here - crestPx(row, max(colIdx, 1u) - 1u);
  let dirOut = crestPx(row, min(colIdx + 1u, ${COLS - 1}u)) - here;
  let lenIn = length(dirIn);
  let lenOut = length(dirOut);
  let out1 = select(vec2f(1.0, 0.0), dirOut / max(lenOut, 0.0001), lenOut > 0.0001);
  let tIn = select(out1, dirIn / max(lenIn, 0.0001), lenIn > 0.0001);
  let tOut = select(tIn, out1, lenOut > 0.0001);
  let both = tIn + tOut;
  let halved = both / max(length(both), 0.0001);
  let bend = dot(halved, tOut); // 1 where the crest runs straight on, 0 where it doubles back
  let own = select(tOut, tIn, isEnd);
  let square = vec2f(-own.y, own.x);
  // Longer along the mitre, so the ribbon is as wide as it was across itself.
  let mitred = vec2f(-halved.y, halved.x) / max(bend, 0.5);
  let normal = mix(square, mitred, smoothstep(0.34, 0.5, bend));

  let hue = f32(colIdx) / f32(${COLS - 1}u);
  let ageNorm = (f32(row) + u.rowFrac) / f32(${ROWS}u);
  let fog = (1.0 - smoothstep(0.35, 0.98, ageNorm)) * smoothstep(0.0, 0.02, ageNorm) * sides(hue);

  let widthPx = u.lineWidth * (0.72 + 0.55 * (1.0 - ageNorm)) * (0.85 + 0.35 * s.y);
  var clip = base;
  clip = vec4f(
    clip.xy + normal * side * widthPx * u.pixel * clip.w,
    clip.z,
    clip.w
  );

  let lift = smoothstep(0.02, 0.45, s.x);
  let tint = mix(palette(hue), vec3f(0.96, 0.98, 1.0), 0.22 * lift * s.y);
  let bright = (0.28 + 0.85 * lift + 0.65 * s.y) * fog * u.glow;

  var out: CrestOut;
  out.pos = clip;
  out.across = side;
  out.colour = tint * bright;
  return out;
}

@fragment
fn crestFragment(in: CrestOut) -> @location(0) vec4f {
  let a = exp(-in.across * in.across * 3.8);
  return vec4f(in.colour * a, a);
}
`;

function idlePeaks() {
  return [
    { f: 110, a: 0.7, idle: true },
    { f: 240, a: 1.0, idle: true },
    { f: 480, a: 0.8, idle: true },
    { f: 960, a: 0.65, idle: true },
    { f: 1920, a: 0.5, idle: true },
  ];
}

function describeSkyline(compound) {
  const peaks = voicedPeaks(compound) || idlePeaks();
  const idle = !!peaks[0].idle;
  const logs = peaks.map((p) => Math.log(p.f));
  const lo = Math.min(...logs);
  const span = Math.max(...logs) - lo;

  const sigma = Math.min(0.048, Math.max(0.012, 0.09 / Math.sqrt(peaks.length)));
  const mountains = peaks.map((p, k) => {
    const x = span > 0 ? (logs[k] - lo) / span : 0.5;
    const strength = Math.sqrt(p.a);
    return {
      x: 0.08 + 0.84 * x,
      amp: (0.26 + 0.72 * strength),
      sigma: sigma * (0.75 + 0.45 * strength),
      band: bandOf(p.f),
    };
  });
  return { idle, mountains };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const uniformData = new Float32Array(24);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const fieldData = new Float32Array(ROWS * COLS * 2);
  const fieldBuffer = device.createBuffer({
    size: fieldData.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const DEPTH = 'depth24plus';
  const additive = { srcFactor: 'one', dstFactor: 'one', operation: 'add' };

  const [skirtPipeline, crestPipeline] = await Promise.all([
    device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex: { module, entryPoint: 'skirtVertex' },
      fragment: { module, entryPoint: 'skirtFragment', targets: [{ format }] },
      primitive: { topology: 'triangle-strip' },
      // Hardware depth bias pushes each skirt back by a tiny fraction of a depth
      // unit so its own crest renders cleanly without letting back rows bleed through.
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less', depthBias: 3, depthBiasSlopeScale: 1.0 },
    }),
    device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex: { module, entryPoint: 'crestVertex' },
      fragment: {
        module,
        entryPoint: 'crestFragment',
        targets: [{ format, blend: { color: additive, alpha: additive } }],
      },
      primitive: { topology: 'triangle-list' },
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'less-equal' },
    }),
  ]).catch((e) => gpu.giveUp('the GPU refused: ' + e.message));

  const bindGroup = device.createBindGroup({
    layout,
    entries: [
      { binding: 0, resource: { buffer: uniformBuffer } },
      { binding: 1, resource: { buffer: fieldBuffer } },
    ],
  });

  let skyline = describeSkyline(null);
  let targetProfile = new Float32Array(COLS);
  let currentProfile = new Float32Array(COLS);
  let targetBands = new Float32Array(COLS);

  function rebuildProfile(info, snap) {
    targetProfile.fill(0);
    targetBands.fill(0.5);
    for (let c = 0; c < COLS; c++) {
      const u = c / (COLS - 1);
      // Taper cleanly to flat plains at the left and right borders.
      const border = Math.sin(Math.min(1, u / 0.07) * Math.PI * 0.5)
        * Math.sin(Math.min(1, (1 - u) / 0.07) * Math.PI * 0.5);
      let h = 0;
      let bw = 0;
      let bSum = 0;
      for (let m = 0; m < info.mountains.length; m++) {
        const mt = info.mountains[m];
        const d = (u - mt.x) / mt.sigma;
        const g = Math.exp(-0.5 * d * d) * mt.amp;
        if (g > 0.001) h = Math.max(h, g) + 0.18 * Math.min(h, g);
        bSum += mt.band * g;
        bw += g;
      }
      targetProfile[c] = heldDown(h) * border;
      // A hill listens to the band its peak sounds in, and the plain to the
      // band it lies under. The one used to give way to the other all at once,
      // where the hill had sunk to a thousandth of its height: the two bands
      // are seldom equally loud, so a line ran along the ground at the foot of
      // every hill, brighter on one side than on the other. The plain's band
      // now comes in by degrees as the hill dies away.
      targetBands[c] = (bSum + PLAIN * u) / (bw + PLAIN);
    }
    if (snap) currentProfile.set(targetProfile);
  }

  let headRow = 0;
  let rowAccum = 0;
  let tapPos = 0.5;
  let tapWave = 0;

  function writeRow(rowIdx, time, level, kick, listener) {
    const base = rowIdx * COLS * 2;
    for (let c = 0; c < COLS; c++) {
      const u = c / (COLS - 1);
      const prof = currentProfile[c];
      const e = listener.bandEnergy(targetBands[c]);
      // Subtle organic ridge modulation so quiet sections stay alive. It is
      // for the hills and leaves the plain flat. It used to come on whole
      // where a hill had risen a little way, as high there as the hill itself,
      // and every line had a step in it at the foot of every hill, up or down
      // as the ripple went. It now grows with the hill from nothing.
      const rise = Math.min(1, prof / RIPPLE_FULL);
      const ripple = 0.025 * rise * rise * (3 - 2 * rise)
        * Math.sin(u * 26 + time * 1.3) * Math.cos(u * 11 - time * 0.8);
      const tapLift = tapWave * Math.exp(-Math.pow((u - tapPos) / 0.085, 2)) * 0.42;
      const elevation = Math.max(0, prof * (0.45 + 0.95 * e + 0.35 * kick) + ripple + tapLift);
      const energyGlow = Math.min(1.6, 0.2 + 1.15 * e + 0.6 * kick + 0.9 * tapLift + 0.25 * level);
      fieldData[base + c * 2] = elevation;
      fieldData[base + c * 2 + 1] = energyGlow;
    }
  }

  const listener = createListener(analyser);

  // Seed all historical rows with the initial compound so the full landscape
  // stretches to the horizon on the very first frame.
  function seedHistory() {
    for (let r = 0; r < ROWS; r++) {
      const fakeTime = (r - ROWS) * ROW_INTERVAL;
      writeRow(r, fakeTime, 0.25, 0, { bandEnergy: () => 0.26 });
    }
    headRow = ROWS - 1;
    device.queue.writeBuffer(fieldBuffer, 0, fieldData);
  }

  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    skyline = describeSkyline(compound);
    rebuildProfile(skyline, initial);
    if (initial) seedHistory();
  });
  gpu.onCleanup(stopWatching);

  const pointer = createPointer(canvas, {
    onTap: ({ x }) => {
      tapPos = x;
      tapWave = 1.0;
    },
  });
  gpu.onCleanup(() => pointer.destroy());

  let last = 0;
  let width = 0;
  let height = 0;
  let depthTex = null;
  let busy = false;
  let sharp = 1.5;
  let slowness = 0;
  let waited = 0;
  let glow = 0.85;

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, sharp);
    const largest = device.limits.maxTextureDimension2D;
    const w = Math.min(largest, Math.max(1, Math.floor(canvas.clientWidth * ratio)));
    const h = Math.min(largest, Math.max(1, Math.floor(canvas.clientHeight * ratio)));
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
      if (depthTex) depthTex.destroy();
      depthTex = device.createTexture({
        size: [w, h],
        format: DEPTH,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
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

      // Smoothly morph skyline profile toward the active compound.
      const morph = 1 - Math.exp(-dt * 1.5);
      for (let c = 0; c < COLS; c++) {
        currentProfile[c] += (targetProfile[c] - currentProfile[c]) * morph;
      }
      tapWave *= Math.exp(-dt * 2.8);
      glow += ((skyline.idle ? 0.65 : 1.0) - glow) * Math.min(1, dt * 0.9);

      // Advance scrolling terrain ring buffer.
      rowAccum += dt * (0.9 + 0.65 * level);
      let dirty = false;
      while (rowAccum >= ROW_INTERVAL) {
        rowAccum -= ROW_INTERVAL;
        headRow = (headRow + 1) % ROWS;
        writeRow(headRow, time, level, kick, listener);
        dirty = true;
      }
      if (dirty) {
        device.queue.writeBuffer(fieldBuffer, 0, fieldData);
      }

      const aspect = width / Math.max(height, 1);
      // Widen vertical FOV on portrait phones so the whole skyline fits horizontally.
      const baseFov = (44 * Math.PI) / 180;
      const fovy = aspect < 1
        ? 2 * Math.atan(Math.tan(baseFov / 2) / Math.max(aspect, 0.45))
        : baseFov;

      const yaw = Math.sin(time * 0.07) * 0.14 + Math.max(-0.55, Math.min(0.55, ptr.orbitYaw * 0.45));
      const pitch = 0.46 + Math.sin(time * 0.05) * 0.05 + Math.max(-0.22, Math.min(0.32, ptr.orbitPitch * 0.35));
      // The range is 5.1 across at its front. In an upright or square window
      // the view was narrower than that where the front stands, and the ridges
      // ran off both sides. The camera stands back until it takes in the whole
      // width with some room to spare. Wide windows already do, and are as before.
      const across = Math.tan(fovy / 2) * aspect; // half the view's width, one unit away
      const camDist = Math.max(4.75, (2.55 * 1.15) / across - 0.38);
      const eye = [
        Math.sin(yaw) * camDist * Math.cos(pitch),
        0.35 + Math.sin(pitch) * camDist,
        3.35 + Math.cos(yaw) * camDist * Math.cos(pitch),
      ];
      const center = [0, 0.22, 0.35];
      const viewProj = multiply(perspective(fovy, aspect, 1.5, 30), lookAt(eye, center));

      uniformData.set(viewProj, 0);
      uniformData[16] = 2 / width;
      uniformData[17] = 2 / height;
      uniformData[18] = headRow;
      uniformData[19] = rowAccum / ROW_INTERVAL;
      uniformData[20] = glow;
      uniformData[21] = Math.max(1.25, Math.min(width, height) * 0.0022);
      uniformData[22] = time;
      uniformData[23] = kick;
      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: context.getCurrentTexture().createView(),
          clearValue: PAGE_BG,
          loadOp: 'clear',
          storeOp: 'store',
        }],
        depthStencilAttachment: {
          view: depthTex.createView(),
          depthClearValue: 1.0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      });
      pass.setBindGroup(0, bindGroup);
      pass.setPipeline(skirtPipeline);
      pass.draw(COLS * 2, ROWS);
      pass.setPipeline(crestPipeline);
      pass.draw((COLS - 1) * 6, ROWS);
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
