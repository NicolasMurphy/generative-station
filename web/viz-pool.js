// "pool": caustics on the floor of a pool (WebGPU).
//
// Each voiced peak is a ripple on the water surface (higher peak = shorter
// wavelength, stronger peak = more amplitude and more directions). Light is
// refracted through the surface and accumulated where it lands, so
// brightness is how much it converges. Colour comes from which peaks'
// ripples are doing the focusing at each point. Touching or dragging across
// the water sends expanding caustic ripples from the pointer.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  PAGE_BG,
  bandOf, createListener, createPointer,
  initWebGPU, palette, voicedPeaks, watchCompound,
} from '/viz-common.js';

const SAMPLES = 4; // to a pixel, or the bright lines would be jagged

// Lengths are in floor units: the shorter side of the window is two.
const LONGEST = 1.0; // the ripple of a compound's lowest peak, crest to crest
const SHORTEST = 0.24; // and of its highest
const BEND = 0.95; // how strongly all the ripples together bend the light
const MARGIN = 0.3; // light from this far outside the window can land in it
const PIECE_PIXELS = 4.5; // the pieces the light is followed in: this many pixels across,
const PIECE_LEAST = 0.009; // and in floor units no smaller than this
const PIECE_MOST = 0.024; // nor larger, or the finest ripple would not fit in them
const MOST_SIDES = 6; // a strong peak's ripple crosses the pool from this many sides
const MAX_WAVES = 48; // all the ripples of all the peaks, at most
const MAX_TOUCH = 6; // expanding interactive ripples from pointer/touch

const SHADER = /* wgsl */ `
struct Wave {
  source: vec2f,   // where it comes from, well outside the window
  number: f32,     // crests to a floor unit, times two pi
  phase: f32,      // how far it has travelled, within one crest
  colour: vec3f,
  bend: f32,       // how much it bends the light
};

struct TouchWave {
  origin: vec2f,   // floor-space origin of the ripple
  radius: f32,     // how far the wave packet has expanded
  amp: f32,        // current refraction strength
  colour: vec3f,
  width: f32,      // Gaussian packet width
};

struct Uniforms {
  view: vec2f,     // the canvas, in pixels
  reach: vec2f,    // half the sheet of light that is followed down, in floor units
  cells: vec2f,    // the pieces it is followed in, across and down
  count: f32,      // ripples, counting each side a peak's ripple comes from
  glow: f32,
  still: vec3f,    // colour of light that no ripple has gathered (16-byte aligned)
  waves: array<Wave, ${MAX_WAVES}>,
  touches: array<TouchWave, ${MAX_TOUCH}>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

// ---- the light, followed down to the floor -----------------------------------

struct Piece {
  @builtin(position) pos: vec4f,
  @location(0) colour: vec3f,
  @location(1) spread: f32,
};

@vertex
fn drawVertex(@builtin(vertex_index) vi: u32) -> Piece {
  let across = u32(u.cells.x) + 1u;
  let corner = vec2f(f32(vi % across), f32(vi / across));
  let p = (2.0 * corner / u.cells - 1.0) * u.reach;

  var lean = vec2f(0.0);
  var xx = 0.0;
  var xy = 0.0;
  var yy = 0.0;
  var tint = vec3f(0.0);
  var share = 0.0;
  let count = u32(u.count);
  for (var k = 0u; k < count; k++) {
    let wave = u.waves[k];
    let off = p - wave.source;
    let far = length(off);
    let way = off / max(far, 0.001);
    let at = wave.number * far - wave.phase;
    let slope = wave.bend / wave.number;
    let along = -wave.bend * sin(at);
    let beside = slope * cos(at) / max(far, 0.05);
    lean += slope * cos(at) * way;
    xx += along * way.x * way.x + beside * way.y * way.y;
    xy += (along - beside) * way.x * way.y;
    yy += along * way.y * way.y + beside * way.x * way.x;
    let crest = wave.bend * max(sin(at), 0.0);
    let weight = crest * crest * crest * crest * 40.0;
    tint += weight * wave.colour;
    share += weight;
  }

  // Interactive pointer ripples: localized circular wave packets that refract
  // light through the same Jacobian caustics math.
  for (var j = 0u; j < ${MAX_TOUCH}u; j++) {
    let tw = u.touches[j];
    if (tw.amp < 0.001) {
      continue;
    }
    let off = p - tw.origin;
    let r = length(off);
    let way = off / max(r, 0.001);
    let uDist = r - tw.radius;
    let w2 = tw.width * tw.width;
    let env = exp(-0.5 * uDist * uDist / w2) * smoothstep(0.0, 0.06, r);
    if (env < 0.002) {
      continue;
    }
    let kNum = 26.0;
    let ph = kNum * uDist;
    let cPh = cos(ph);
    let sPh = sin(ph);
    let slope = tw.amp * env * cPh;
    let along = tw.amp * env * (-kNum * sPh - (uDist / w2) * cPh);
    let beside = slope / max(r, 0.08);
    lean += slope * way;
    xx += along * way.x * way.x + beside * way.y * way.y;
    xy += (along - beside) * way.x * way.y;
    yy += along * way.y * way.y + beside * way.x * way.x;
    let focus = max(-along, 0.0);
    let wCol = focus * focus * 1.8;
    tint += wCol * tw.colour;
    share += wCol;
  }

  // Light that no ripple gathers has the colour of them all together.
  let even = 0.0005 * u.count;
  let lands = p + lean;
  let least = min(u.view.x, u.view.y);
  var out: Piece;
  out.pos = vec4f(lands * least / u.view, 0.0, 1.0);
  out.colour = (tint + even * u.still) / max(share + even, 0.0001);
  out.spread = (1.0 + xx) * (1.0 + yy) - xy * xy;
  return out;
}

@fragment
fn drawFragment(piece: Piece) -> @location(0) vec4f {
  let gathered = 1.0 / max(abs(piece.spread), 1.0 / 60.0);
  return vec4f(piece.colour * gathered, 1.0);
}

// ---- the light that has landed, onto the page -------------------------------

@group(1) @binding(0) var landed: texture_multisampled_2d<f32>;

@vertex
fn showVertex(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corners[vi], 0.0, 1.0);
}

@fragment
fn showFragment(@builtin(position) at: vec4f) -> @location(0) vec4f {
  var lit = vec3f(0.0);
  for (var k = 0; k < ${SAMPLES}; k++) {
    let light = max(textureLoad(landed, vec2i(at.xy), k).rgb, vec3f(0.0));
    lit += 1.0 - exp(-0.16 * u.glow * pow(light, vec3f(1.7)));
  }
  lit /= ${SAMPLES}.0;
  let page = vec3f(0.0667);
  return vec4f(page + (1.0 - page) * lit, 1.0);
}
`;

function idlePeaks() {
  return [{ f: 160, a: 1, idle: true }, { f: 320, a: 1, idle: true }, { f: 640, a: 1, idle: true }];
}

function fraction(x) {
  const y = Math.sin(x) * 43758.5453;
  return y - Math.floor(y);
}

function describeWaves(compound) {
  const peaks = voicedPeaks(compound) || idlePeaks();
  const logs = peaks.map((p) => Math.log(p.f));
  const lo = Math.min(...logs);
  const span = Math.max(...logs) - lo;
  const strengths = peaks.map((p) => Math.sqrt(p.a));
  let most = MOST_SIDES;
  let sides = [];
  do {
    sides = strengths.map((s) => Math.max(1, Math.min(most, Math.round(MOST_SIDES * s))));
    most -= 1;
  } while (most > 0 && sides.reduce((sum, n) => sum + n, 0) > MAX_WAVES);
  const whole = Math.sqrt(strengths.reduce((sum, s) => sum + s * s, 0));
  const waves = [];
  peaks.forEach((p, k) => {
    const x = span > 0 ? (logs[k] - lo) / span : 0.5;
    const length = LONGEST * Math.pow(SHORTEST / LONGEST, x);
    const n = sides[k];
    for (let j = 0; j < n && waves.length < MAX_WAVES; j++) {
      const a = fraction(k * 12.9898 + j * 78.233);
      const b = fraction(k * 39.3468 + j * 11.135);
      const c = fraction(k * 73.156 + j * 52.235);
      const number = (2 * Math.PI) / (length * (0.86 + 0.28 * a));
      waves.push({
        number,
        angle: 0.9 + k * 2.39996 + (j + 0.5 * (b - 0.5)) * ((2 * Math.PI) / n),
        distance: 1.5 + 1.2 * c,
        speed: 0.3 * Math.sqrt(number),
        phase: 2 * Math.PI * fraction(a + b + c),
        bend: (BEND * strengths[k]) / whole / Math.sqrt(n),
        colour: palette(x),
        band: bandOf(p.f),
      });
    }
  });
  // Colour of still water: all its ripples' colours, evenly.
  const still = [0, 1, 2].map((i) => waves.reduce((sum, wave) => sum + wave.colour[i], 0) / waves.length);
  return { idle: !!peaks[0].idle, waves, still };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const uniformData = new Float32Array(12 + 8 * MAX_WAVES + 8 * MAX_TOUCH);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const sharedLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const showLayout = device.createBindGroupLayout({
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.FRAGMENT,
      texture: { sampleType: 'unfilterable-float', multisampled: true },
    }],
  });

  const LANDED = 'rgba16float';
  const additive = { srcFactor: 'one', dstFactor: 'one', operation: 'add' };
  const [drawPipeline, showPipeline] = await Promise.all([
    device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [sharedLayout] }),
      vertex: { module, entryPoint: 'drawVertex' },
      fragment: {
        module,
        entryPoint: 'drawFragment',
        targets: [{ format: LANDED, blend: { color: additive, alpha: additive } }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      multisample: { count: SAMPLES },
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
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  let water = describeWaves(null);
  let next = null;
  let rise = 0;
  let still = null; // gradually shifts still-water tint when a new compound arrives
  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    if (initial) water = describeWaves(compound);
    else next = describeWaves(compound);
  });
  gpu.onCleanup(stopWatching);

  const listener = createListener(analyser);

  // Expanding interactive ripples spawned by taps and drags.
  const touches = [];
  let lastDropAt = 0;
  let width = 0;
  let height = 0;

  function dropRipple(clipX, clipY, strength) {
    if (!width || !height) return;
    const least = Math.min(width, height);
    const ox = clipX * (width / least);
    const oy = clipY * (height / least);
    const hue = Math.min(1, Math.max(0, 0.5 + 0.45 * clipX));
    if (touches.length >= MAX_TOUCH) touches.shift();
    touches.push({
      x: ox,
      y: oy,
      radius: 0.04,
      amp: 0.038 * strength,
      speed: 0.58 + 0.16 * strength,
      width: 0.11,
      colour: palette(hue),
    });
  }

  const pointer = createPointer(canvas, {
    onTap: ({ clipX, clipY }) => {
      lastDropAt = performance.now();
      dropRipple(clipX, clipY, 1.0);
    },
    onMove: ({ clipX, clipY, down, speed }) => {
      const now = performance.now();
      const gap = down ? 90 : 180;
      if (now - lastDropAt < gap) return;
      if (!down && speed < 0.008) return;
      lastDropAt = now;
      dropRipple(clipX, clipY, down ? 0.72 : 0.38);
    },
  });
  gpu.onCleanup(() => pointer.destroy());

  let last = 0;
  let landed = null;
  let showGroup = null;
  let busy = false;
  let sharp = 1.5;
  let slowness = 0;
  let waited = 0;
  let run = Math.random() * 1000;
  let glow = 0;

  function fit() {
    const ratio = Math.min(window.devicePixelRatio || 1, sharp);
    const largest = device.limits.maxTextureDimension2D;
    const w = Math.min(largest, Math.max(1, Math.floor(canvas.clientWidth * ratio)));
    const h = Math.min(largest, Math.max(1, Math.floor(canvas.clientHeight * ratio)));
    if (w !== width || h !== height) {
      width = canvas.width = w;
      height = canvas.height = h;
      if (landed) landed.destroy();
      landed = device.createTexture({
        size: [w, h],
        format: LANDED,
        sampleCount: SAMPLES,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      showGroup = device.createBindGroup({
        layout: showLayout,
        entries: [{ binding: 0, resource: landed.createView() }],
      });
    }
  }

  let reachX = 1;
  let reachY = 1;
  let cols = 0;
  let rows = 0;
  let corners = null;

  function lay() {
    const least = Math.min(width, height);
    reachX = width / least + MARGIN;
    reachY = height / least + MARGIN;
    const across = Math.min(canvas.clientWidth, canvas.clientHeight) || least;
    const piece = Math.min(PIECE_MOST, Math.max(PIECE_LEAST, PIECE_PIXELS * 2 / across)) * (1.5 / sharp);
    const c = Math.ceil((2 * reachX) / piece);
    const r = Math.ceil((2 * reachY) / piece);
    if (c === cols && r === rows) return;
    cols = c;
    rows = r;
    const list = new Uint32Array(6 * cols * rows);
    let i = 0;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const a = y * (cols + 1) + x;
        const b = a + cols + 1;
        list[i++] = a; list[i++] = a + 1; list[i++] = b;
        list[i++] = a + 1; list[i++] = b + 1; list[i++] = b;
      }
    }
    if (corners) corners.destroy();
    corners = device.createBuffer({ size: list.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(corners, 0, list);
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
        if (slowness > 0.045 && sharp > 0.75) {
          sharp = sharp > 1 ? 1 : 0.75;
          slowness = 0.03;
        }
      }
      fit();
      const { level, kick } = listener.listen(time, dt);
      pointer.step(dt);

      const passed = Math.min(0.25, Math.max(0.001, real));
      if (next) {
        rise -= passed / 1.5;
        if (rise <= 0) {
          rise = 0;
          water = next;
          next = null;
        }
      } else {
        rise = Math.min(1, rise + passed / 3);
      }
      const risen = rise * rise * (3 - 2 * rise);
      const towards = (next || water).still;
      still = still ? still.map((v, i) => v + (towards[i] - v) * Math.min(1, passed * 1.2)) : towards.slice();
      run += dt * (0.4 + 1.1 * level);
      glow += ((water.idle ? 0.5 : 1) - glow) * Math.min(1, dt * 0.8);

      lay();
      const corner = Math.hypot(width, height) / Math.min(width, height);

      uniformData.set([width, height, reachX, reachY, cols, rows, water.waves.length, glow], 0);
      uniformData.set(still, 8);
      water.waves.forEach((wave, k) => {
        const at = 12 + 8 * k;
        const far = wave.distance * corner;
        uniformData[at] = Math.cos(wave.angle) * far;
        uniformData[at + 1] = Math.sin(wave.angle) * far;
        uniformData[at + 2] = wave.number;
        uniformData[at + 3] = (wave.phase + wave.speed * run) % (2 * Math.PI);
        uniformData.set(wave.colour, at + 4);
        uniformData[at + 7] = wave.bend * risen * (0.55 + 1.3 * listener.bandEnergy(wave.band)) * (1 + 0.25 * kick);
      });

      // Advance and pack interactive ripples.
      const touchBase = 12 + 8 * MAX_WAVES;
      uniformData.fill(0, touchBase);
      for (let i = touches.length - 1; i >= 0; i--) {
        const tw = touches[i];
        tw.radius += tw.speed * dt;
        tw.width += 0.06 * dt;
        tw.amp *= Math.exp(-dt * 1.15);
        if (tw.amp < 0.001 || tw.radius > 3.2) touches.splice(i, 1);
      }
      touches.forEach((tw, j) => {
        const at = touchBase + 8 * j;
        uniformData[at] = tw.x;
        uniformData[at + 1] = tw.y;
        uniformData[at + 2] = tw.radius;
        uniformData[at + 3] = tw.amp;
        uniformData.set(tw.colour, at + 4);
        uniformData[at + 7] = tw.width;
      });
      device.queue.writeBuffer(uniformBuffer, 0, uniformData);

      const encoder = device.createCommandEncoder();
      const draw = encoder.beginRenderPass({
        colorAttachments: [{
          view: landed.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        }],
      });
      draw.setPipeline(drawPipeline);
      draw.setBindGroup(0, sharedGroup);
      draw.setIndexBuffer(corners, 'uint32');
      draw.drawIndexed(6 * cols * rows);
      draw.end();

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
  lay();
  await gpu.finishSetup();
  requestAnimationFrame(frame);

  return {
    stop() {
      gpu.stop();
    },
  };
}
