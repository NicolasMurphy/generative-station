// "crystal": a raymarched procedural crystal / folded lattice (KIFS SDF, WebGPU).
//
// A pure fragment shader that folds 3D space recursively (kaleidoscopic IFS)
// into a faceted crystalline lattice. The current compound's mass spectrum
// sets the fold angles, offset proportions, and symmetry character, and the
// crystal morphs smoothly whenever a new compound arrives. Dragging gently
// nudges the camera orbit; tapping sends a brief luminescence pulse through
// the facets.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. It throws where WebGPU is not available.

import {
  BANDS, MAX_PEAKS, PAGE_BG, PALETTE_WGSL,
  bandOf, createListener, createPointer,
  initWebGPU, voicedPeaks, watchCompound,
} from '/viz-common.js';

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

${PALETTE_WGSL}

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

fn sdOctahedron(p: vec3f, s: f32) -> f32 {
  let q = abs(p);
  return (q.x + q.y + q.z - s) * 0.57735027;
}

fn sdRoundBox(p: vec3f, b: vec3f, r: f32) -> f32 {
  let q = abs(p) - b;
  return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

struct MapResult {
  dist: f32,
  trap: vec2f,
  hue: f32,
};

fn mapCrystal(pos: vec3f) -> MapResult {
  let t = u.resTime.z;
  let kick = u.audio.y;
  let level = u.audio.x;
  let lowE = 0.5 * (u.bands[0].x + u.bands[0].y);
  let midE = 0.5 * (u.bands[0].w + u.bands[1].x);
  let highE = 0.5 * (u.bands[1].z + u.bands[1].w);

  var p = pos;
  let ry = rot2(p.xz, t * 0.07);
  p = vec3f(ry.x, p.y, ry.y);
  let rx = rot2(p.yz, sin(t * 0.043) * 0.35);
  p = vec3f(p.x, rx.x, rx.y);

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

    p = abs(p);
    if (p.x - p.y < 0.0) { p = p.yxz; }
    if (p.x - p.z < 0.0) { p = p.zyx; }
    if (p.y - p.z < 0.0) { p = p.xzy; }

    // The folds only meet in one body while the second turn is large
    // enough for the first. A compound could set the first wide and the
    // second near nothing (one strong peak can do it), and the crystal was
    // then no crystal: a haze of orange specks, or lumps drifting apart, for
    // as long as the compound stayed. Others fell apart only when the slow
    // sway of the angles or a loud passage carried them over. The first
    // turn now stops short of where no second turn holds the body together,
    // and the second is never less than the first needs. A compound whose
    // angles were sound to begin with is folded as before.
    let a1 = min(angleA + twist * fi + 0.08 * be * (0.4 + pw), 0.75);
    let a2 = max(angleB - twist * 0.6 * fi + 0.06 * be, 0.66 * (a1 - 0.29));
    let r1 = rot2(p.xy, a1);
    p = vec3f(r1.x, r1.y, p.z);
    let r2 = rot2(p.yz, a2);
    p = vec3f(p.x, r2.x, r2.y);

    let s = baseScale + 0.04 * be * pw;
    p = p * s - off * (s - 1.0);
    scaleAcc *= s;

    trap = min(trap, abs(p.xy));
  }

  let dOct = sdOctahedron(p, 1.05);
  let dBox = sdRoundBox(p, vec3f(0.62, 0.56, 0.72), u.offset.w);
  let baseD = mix(dOct, dBox, u.compound.z);

  let ripple = 0.012 * highE * sin(p.x * 5.0 + t * 2.0) * sin(p.y * 5.0 - t * 1.7) * sin(p.z * 5.0);
  let dist = (baseD + ripple) / scaleAcc * 0.78;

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
  let p = vec2f(in.uv.x * aspect, in.uv.y) / min(aspect, 1.0);

  let ro = u.camPos.xyz;
  let forward = normalize(-ro);
  let right = normalize(cross(forward, vec3f(0.0, 1.0, 0.0)));
  let up = cross(right, forward);
  let rd = normalize(forward * u.camPos.w + right * p.x + up * p.y);

  let boundR = 2.85;
  let bDot = dot(ro, rd);
  let cDot = dot(ro, ro) - boundR * boundR;
  let disc = bDot * bDot - cDot;

  let bg = vec3f(0.0667, 0.0667, 0.0667);
  if (disc < 0.0) {
    return vec4f(bg, 1.0);
  }

  // Pixel angular width at unit distance so sub-pixel facets shade cleanly instead of boiling.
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

    let lKey = normalize(vec3f(0.65, 0.85, 0.55));
    let lRim = normalize(vec3f(-0.75, -0.35, -0.6));
    let diff = max(dot(n, lKey), 0.0);
    let backDiff = max(dot(n, lRim), 0.0);
    let hRaw = lKey + v;
    let hLen = length(hRaw);
    let hKey = select(n, hRaw / max(hLen, 0.0001), hLen > 0.001);
    let spec = select(0.0, pow(max(dot(n, hKey), 0.0), 42.0), diff > 0.0);
    let fres = pow(clamp(1.0 - dot(n, v), 0.0, 1.0), 3.2);

    let surfHue = clamp(
      resMap.hue +
      0.15 * sin(dot(n, v) * 4.5 + u.resTime.z * 0.25),
      0.0,
      1.0
    );
    let specCol = palette(surfHue);
    let vein = exp(-min(resMap.trap.x, resMap.trap.y) * 9.0);
    let bandE = bandEnergy(surfHue);

    let obsidian = vec3f(0.045, 0.05, 0.06);
    var surf = obsidian * (0.45 + 0.9 * diff) * ao;
    surf += specCol * (0.28 + 0.65 * bandE) * diff * ao;
    surf += specCol * vein * (0.45 + 1.15 * bandE + 0.7 * kick) * (0.35 + 0.65 * ao);
    surf += mix(specCol, vec3f(0.95, 0.97, 1.0), 0.55) * spec * (0.65 + 0.5 * level);
    surf += specCol * fres * (0.55 + 0.85 * level + 0.6 * kick);
    surf += palette(surfHue + 0.18) * backDiff * (1.0 - ao) * (0.35 + 0.5 * level);

    let fog = smoothstep(3.4, 7.6, t);
    col = mix(surf, bg, fog * 0.65);
  }

  col += glow * u.audio.z * (1.0 + 0.9 * u.audio.w);

  let lift = max(col - bg, vec3f(0.0));
  let mapped = (lift * (2.51 * lift + 0.03)) / (lift * (2.43 * lift + 0.59) + 0.14);
  col = bg + mapped * 0.94;

  let vig = 1.0 - 0.18 * dot(in.uv, in.uv);
  col = mix(bg, col, clamp(vig, 0.0, 1.0));

  return vec4f(col, 1.0);
}
`;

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

  const maxW = Math.max(0.001, ...peakWeights);
  for (let b = 0; b < BANDS; b++) peakWeights[b] /= maxW;

  const sigA = wSum > 0 ? hashA / wSum : 0;
  const sigB = wSum > 0 ? hashB / wSum : 0;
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

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const uniformData = new Float32Array(40);
  const uniformBuffer = device.createBuffer({
    size: uniformData.byteLength,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const module = await gpu.compileShader(SHADER);

  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  });
  const pipeline = await device.createRenderPipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: 'vsMain' },
    fragment: {
      module,
      entryPoint: 'fsMain',
      targets: [{ format }],
    },
    primitive: { topology: 'triangle-list' },
  }).catch((e) => gpu.giveUp('the GPU refused: ' + e.message));

  const bindGroup = device.createBindGroup({
    layout,
    entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
  });

  await gpu.finishSetup();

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
  let changed = 0;

  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    target = describeCrystal(compound);
    if (initial) {
      current.angleA = target.angleA;
      current.angleB = target.angleB;
      current.scale = target.scale;
      current.twist = target.twist;
      current.offset = [...target.offset];
      current.chamfer = target.chamfer;
      current.centroid = target.centroid;
      current.spread = target.spread;
      current.octaMix = target.octaMix;
      current.peakWeights.set(target.peakWeights);
    } else {
      changed = 1;
    }
  });
  gpu.onCleanup(stopWatching);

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

  const listener = createListener(analyser);
  const pointer = createPointer(canvas);
  gpu.onCleanup(() => pointer.destroy());

  const askedScale = Number(new URLSearchParams(location.search).get('scale'));
  const fixedScale = askedScale > 0 ? Math.min(1.5, Math.max(0.35, askedScale)) : null;
  let resScale = fixedScale || 1.0;
  const minScale = 0.45;
  let last = 0;
  let width = 0;
  let height = 0;
  let busy = false;
  let slowness = 0;
  let waited = 0;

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
      if (!fixedScale && real > 0 && !document.hidden) {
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
      morphTowardTarget(dt);
      changed *= Math.exp(-dt * 2.2);

      const orbit = time * 0.085 + ptr.orbitYaw;
      const lift = Math.max(-1.1, Math.min(1.1, Math.sin(time * 0.05) * 0.55 + ptr.orbitPitch));
      const pulseKick = Math.max(kick, ptr.tap * 0.55);
      const dist = 4.6 - 0.18 * pulseKick;
      const eyeX = Math.sin(orbit) * dist * Math.cos(lift);
      const eyeY = Math.sin(lift) * dist;
      const eyeZ = Math.cos(orbit) * dist * Math.cos(lift);

      uniformData.set([width, height, time, dt], 0);
      uniformData.set([eyeX, eyeY, eyeZ, 2.05], 4);
      uniformData.set([current.angleA, current.angleB, current.scale, current.twist], 8);
      uniformData.set([current.offset[0], current.offset[1], current.offset[2], current.chamfer], 12);
      uniformData.set([level, pulseKick, 0.85, Math.max(changed, ptr.tap * 0.7)], 16);
      uniformData.set([current.centroid, current.spread, current.octaMix, 0], 20);
      uniformData.set(bands, 24);
      uniformData.set(current.peakWeights, 32);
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
  requestAnimationFrame(frame);

  return {
    stop() {
      gpu.stop();
    },
  };
}
