// "orbitals": volumetric raymarched quantum electron clouds (WebGPU).
//
// Superpositions of real hydrogenic spherical harmonics (3d, 4f, 5g lobes
// with concentric radial nodes) are selected from the compound's mass
// spectrum and morphed smoothly on transitions. Opposite wavefunction phases
// glow warm amber vs electric cobalt across translucent probability shells.
// Dragging orbits around the cloud; tapping excites a radial shell wave.
//
// start(canvas, analyser, { getCompound, onLost }) draws until the returned
// stop() is called. Throws if WebGPU is unavailable.

import {
  MAX_PEAKS, PAGE_BG, PALETTE_WGSL,
  bandOf, createListener, createPointer,
  initWebGPU, voicedPeaks, watchCompound,
} from '/viz-common.js';

const SHADER = /* wgsl */ `
struct Uniforms {
  resTime: vec4f,         // (width, height, time, dt)
  camPos: vec4f,          // (eye.xyz, fovScale)
  weightsA: vec4f,        // (d_z2, d_xz, d_x2y2, p_z)
  weightsB: vec4f,        // (f_z3, f_xyz, f_x3, f_zxy)
  audio: vec4f,           // (level, kick, glow, pulse)
  compound: vec4f,        // (centroid, spread, radialNodes, twist)
  bands: array<vec4f, 2>, // 8 live analyser bands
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

${PALETTE_WGSL}

fn bandEnergy(b: f32) -> f32 {
  let x = clamp(b, 0.0, 1.0) * 7.0;
  let i = u32(floor(x));
  let j = min(i + 1u, 7u);
  let lo = u.bands[i / 4u][i % 4u];
  let hi = u.bands[j / 4u][j % 4u];
  return mix(lo, hi, fract(x));
}

fn rot2(p: vec2f, a: f32) -> vec2f {
  let c = cos(a);
  let s = sin(a);
  return vec2f(c * p.x - s * p.y, s * p.x + c * p.y);
}

fn ign(px: vec2f) -> f32 {
  return fract(52.9829189 * fract(0.06711056 * px.x + 0.00583715 * px.y));
}

struct PsiSample {
  val: f32,
  radiusNorm: f32,
};

// Real hydrogenic orbital wavefunction with crisp radial and angular nodal surfaces.
fn evalPsi(pos: vec3f) -> PsiSample {
  let t = u.resTime.z;
  let kick = u.audio.y;
  let pulse = u.audio.w;
  let lowE = 0.5 * (u.bands[0].x + u.bands[0].y);
  let midE = 0.5 * (u.bands[0].w + u.bands[1].x);
  let highE = 0.5 * (u.bands[1].z + u.bands[1].w);

  var p = pos;
  let ry = rot2(p.xz, t * 0.10);
  p = vec3f(ry.x, p.y, ry.y);
  let rx = rot2(p.yz, 0.35 + sin(t * 0.061) * 0.25);
  p = vec3f(p.x, rx.x, rx.y);

  let r = length(p);
  let d = p / max(r, 0.0001);

  let twistAngle = u.compound.w * r * 0.25 + 0.14 * sin(t * 0.32 + r * 1.8) * highE;
  let dTwist = rot2(d.xy, twistAngle);
  let dir = vec3f(dTwist.x, dTwist.y, d.z);

  // Compact radial envelopes so the full cloud fits well inside the bounding sphere.
  //
  // The f envelope did not. It was r^3 e^(-1.52 r): strongest 1.43 out, and
  // still nearly three quarters of that 2.2 out, where the cloud has been
  // faded away to nothing. The f shapes (the eight-lobed star, the crown and
  // the rosette, about one compound in three) were three to five times too
  // strong there for either glass shell to form, so each was a ball of light
  // sliced by its nodal planes and cut off by a sphere, and the crown seen
  // end-on was a plain ball. It now falls away as a Gaussian. At its
  // strongest, 0.85 out, it is as strong as it was, and where the fade
  // begins, 1.67 out, the strongest of the shapes is down to the outer
  // shell's level: the lobes close inside the cloud, as the d shapes' do.
  let breathe = 1.0 / (1.0 + 0.09 * kick + 0.07 * pulse + 0.05 * lowE);
  let rr = r * 1.38 * breathe;
  let nodeFactor = 0.36 + 0.28 * u.compound.z;
  let rP = rr * exp(-rr * 1.15) * (1.0 - nodeFactor * rr);
  let rD = (rr * rr) * exp(-rr * 1.28) * (1.0 - nodeFactor * 0.72 * rr);
  let rF = 1.07 * (rr * rr * rr) * exp(-1.1 * rr * rr);

  // Real spherical harmonics with strong, clean lobe separation.
  let yP = dir.z * 1.6;
  let yDz2 = 0.85 * (3.0 * dir.z * dir.z - 1.0);
  let yDxz = 2.6 * dir.x * dir.z;
  let yDx2y2 = 1.55 * (dir.x * dir.x - dir.y * dir.y);
  let yFz3 = 0.95 * dir.z * (5.0 * dir.z * dir.z - 3.0);
  let yFxyz = 5.4 * dir.x * dir.y * dir.z;
  let yFx3 = 1.65 * dir.x * (dir.x * dir.x - 3.0 * dir.y * dir.y);
  let yFzxy = 3.2 * dir.z * (dir.x * dir.x - dir.y * dir.y);

  let modMid = 0.85 + 0.55 * midE;
  let modHigh = 0.85 + 0.65 * highE;
  let modLow = 0.85 + 0.50 * lowE;

  var psi = rP * (u.weightsA.w * yP * modLow)
    + rD * (u.weightsA.x * yDz2 + u.weightsA.y * yDxz + u.weightsA.z * yDx2y2) * modMid * 1.45
    + rF * (u.weightsB.x * yFz3 + u.weightsB.y * yFxyz + u.weightsB.z * yFx3 + u.weightsB.w * yFzxy) * modHigh * 2.15;

  // Radial excitation shell on kicks or taps.
  let ringWave = sin(rr * 5.2 - t * 5.5) * exp(-rr * 0.65) * (0.15 * kick + 0.22 * pulse);
  psi += ringWave * (rD + rF * 1.5);

  return PsiSample(psi, clamp(r / 2.2, 0.0, 1.0));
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

  let boundR = 2.45;
  let bDot = dot(ro, rd);
  let cDot = dot(ro, ro) - boundR * boundR;
  let disc = bDot * bDot - cDot;

  let bg = vec3f(0.0667, 0.0667, 0.0667);
  if (disc < 0.0) {
    return vec4f(bg, 1.0);
  }

  let sqrtDisc = sqrt(disc);
  let tNear = max(0.05, -bDot - sqrtDisc);
  let tFar = -bDot + sqrtDisc;

  const STEPS: i32 = 72;
  let stepLen = (tFar - tNear) / f32(STEPS);
  let jitter = ign(in.pos.xy + vec2f(fract(u.resTime.z) * 19.0));
  var t = tNear + stepLen * jitter;

  var accum = vec3f(0.0);
  var transmittance = 1.0;
  let level = u.audio.x;
  let kick = u.audio.y;
  let glow = u.audio.z;

  for (var i: i32 = 0; i < STEPS; i = i + 1) {
    let pos = ro + rd * t;
    let s = evalPsi(pos);
    let amp = abs(s.val);

    // Crisp translucent iso-probability glass shells + luminous core clouds.
    // Avoid pow(negative, 2.0) — WGSL pow is undefined for negative bases.
    let prob = pow(max(amp, 0.0), 2.35) * 3.4;
    let dOut = (amp - 0.24) * 26.0;
    let dIn = (amp - 0.50) * 18.0;
    let shellOuter = exp(-(dOut * dOut));
    let shellInner = exp(-(dIn * dIn));
    let edgeFade = 1.0 - smoothstep(0.76, 1.0, s.radiusNorm);
    let density = (prob + 0.42 * shellOuter + 0.30 * shellInner) * edgeFade;

    if (density > 0.003) {
      // Positive wavefunction phase glows warm amber-emerald; negative phase
      // glows emerald-cobalt, giving unmistakable quantum phase contrast.
      let posHue = clamp(0.06 + 0.30 * s.radiusNorm + 0.14 * (u.compound.x - 0.5), 0.0, 0.52);
      let negHue = clamp(0.56 + 0.42 * s.radiusNorm + 0.14 * (u.compound.x - 0.5), 0.48, 1.0);
      let hue = select(negHue, posHue, s.val >= 0.0);
      let be = bandEnergy(s.radiusNorm);
      let baseCol = palette(hue);
      let shellTint = mix(baseCol, vec3f(0.95, 0.98, 1.0), 0.48 * shellOuter + 0.28 * shellInner);
      let emit = shellTint * density * (0.72 + 1.25 * be + 0.45 * level + 0.45 * kick) * glow;
      accum += transmittance * emit * stepLen;
      transmittance *= exp(-density * stepLen * 0.95);
      if (transmittance < 0.03) {
        break;
      }
    }
    t += stepLen;
  }

  // Tiny sharp atomic nucleus glint at the center.
  let closest = max(0.0, -bDot);
  let coreDist = length(ro + rd * closest);
  let nucleus = exp(-coreDist * coreDist * 95.0) * (0.55 + 0.45 * level + 0.5 * kick) * glow;
  accum += mix(palette(u.compound.x), vec3f(1.0), 0.65) * nucleus * transmittance;

  let mapped = (accum * (2.51 * accum + 0.03)) / (accum * (2.43 * accum + 0.59) + 0.14);
  var col = bg + mapped * 0.94;
  let vig = 1.0 - 0.14 * dot(in.uv, in.uv);
  col = mix(bg, col, clamp(vig, 0.0, 1.0));
  return vec4f(col, 1.0);
}
`;

// Curated pure/hybrid quantum orbital archetypes so each compound takes on a
// sharp, recognizable 3D symmetry rather than an indistinct spherical blur.
const ARCHETYPES = [
  { a: [1.05, 0.0, 0.0, 0.15], b: [0.0, 0.25, 0.0, 0.0] },   // 3d_z2 torus & axial lobes
  { a: [0.0, 0.0, 0.95, 0.10], b: [0.0, 0.35, 0.0, 0.0] },   // 3d_x2-y2 four-leaf clover
  { a: [0.0, 0.0, 0.0, 0.12],  b: [0.0, 1.05, 0.0, 0.15] },  // 4f_xyz cubic eight-lobe star
  { a: [0.25, 0.0, 0.0, 0.0],  b: [1.05, 0.0, 0.0, 0.0] },   // 4f_z3 double-ring crown
  { a: [0.0, 0.22, 0.0, 0.0],  b: [0.0, 0.0, 1.05, 0.20] },  // 4f_x3 six-petal rosette
  { a: [0.0, 0.92, 0.0, 0.12], b: [0.0, 0.0, 0.0, 0.42] },   // 3d_xz + 4f_z(x2-y2) hybrid
];

function describeOrbitals(compound) {
  const peaks = voicedPeaks(compound);
  if (!peaks) {
    return {
      weightsA: [...ARCHETYPES[0].a],
      weightsB: [...ARCHETYPES[0].b],
      centroid: 0.45,
      spread: 0.45,
      radialNodes: 0.55,
      twist: 0.12,
      idle: true,
    };
  }

  let wSum = 0;
  let logSum = 0;
  let hash = 0;
  for (let k = 0; k < peaks.length; k++) {
    const p = peaks[k];
    const b = bandOf(p.f);
    const w = Math.sqrt(p.a);
    wSum += w;
    logSum += b * w;
    hash += Math.sin(Math.log(p.f) * 4.3 + k * 1.7) * w;
  }
  const centroid = wSum > 0 ? logSum / wSum : 0.5;
  let varSum = 0;
  for (let k = 0; k < peaks.length; k++) {
    const d = bandOf(peaks[k].f) - centroid;
    varSum += d * d * Math.sqrt(peaks[k].a);
  }
  const spread = Math.min(1, Math.sqrt(varSum / (wSum || 1)) * 2.5);
  const density = Math.min(1, peaks.length / MAX_PEAKS);
  const sig = 0.5 + 0.5 * Math.sin(hash * 7.1 + peaks.length * 1.3);

  const primaryIdx = Math.floor(sig * ARCHETYPES.length) % ARCHETYPES.length;
  const secondaryIdx = (primaryIdx + 1 + Math.floor(spread * (ARCHETYPES.length - 1))) % ARCHETYPES.length;
  const mixAmt = 0.16 + 0.18 * spread;
  const A = ARCHETYPES[primaryIdx];
  const B = ARCHETYPES[secondaryIdx];

  const weightsA = A.a.map((v, i) => v * (1 - mixAmt) + B.a[i] * mixAmt);
  const weightsB = A.b.map((v, i) => v * (1 - mixAmt) + B.b[i] * mixAmt);

  return {
    weightsA,
    weightsB,
    centroid,
    spread,
    radialNodes: 0.35 + 0.65 * density,
    twist: (sig - 0.5) * 0.45,
    idle: false,
  };
}

export async function start(canvas, analyser, { getCompound = () => null, onLost = () => {} } = {}) {
  const gpu = await initWebGPU(canvas, { onLost });
  const { device, context, format } = gpu;

  const uniformData = new Float32Array(32); // 8 * vec4f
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

  let target = describeOrbitals(null);
  const current = {
    weightsA: [...target.weightsA],
    weightsB: [...target.weightsB],
    centroid: target.centroid,
    spread: target.spread,
    radialNodes: target.radialNodes,
    twist: target.twist,
  };
  let pulse = 0;

  const stopWatching = watchCompound(getCompound, (compound, initial) => {
    target = describeOrbitals(compound);
    if (initial) {
      current.weightsA = [...target.weightsA];
      current.weightsB = [...target.weightsB];
      current.centroid = target.centroid;
      current.spread = target.spread;
      current.radialNodes = target.radialNodes;
      current.twist = target.twist;
    } else {
      pulse = 1.0;
    }
  });
  gpu.onCleanup(stopWatching);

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
  let glow = 0.9;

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

      const k = 1 - Math.exp(-dt * 1.3);
      for (let i = 0; i < 4; i++) {
        current.weightsA[i] += (target.weightsA[i] - current.weightsA[i]) * k;
        current.weightsB[i] += (target.weightsB[i] - current.weightsB[i]) * k;
      }
      current.centroid += (target.centroid - current.centroid) * k;
      current.spread += (target.spread - current.spread) * k;
      current.radialNodes += (target.radialNodes - current.radialNodes) * k;
      current.twist += (target.twist - current.twist) * k;
      pulse *= Math.exp(-dt * 2.0);
      glow += ((target.idle ? 0.72 : 1.0) - glow) * Math.min(1, dt * 0.9);

      const orbit = time * 0.09 + ptr.orbitYaw;
      const lift = Math.max(-1.1, Math.min(1.1, 0.25 + Math.sin(time * 0.055) * 0.4 + ptr.orbitPitch));
      // Pull camera back so the entire orbital cloud floats cleanly inside the HUD.
      const dist = 6.2 - 0.18 * kick;
      const eyeX = Math.sin(orbit) * dist * Math.cos(lift);
      const eyeY = Math.sin(lift) * dist;
      const eyeZ = Math.cos(orbit) * dist * Math.cos(lift);

      uniformData.set([width, height, time, dt], 0);
      uniformData.set([eyeX, eyeY, eyeZ, 2.05], 4);
      uniformData.set(current.weightsA, 8);
      uniformData.set(current.weightsB, 12);
      uniformData.set([level, kick, glow, Math.max(pulse, ptr.tap)], 16);
      uniformData.set([current.centroid, current.spread, current.radialNodes, current.twist], 20);
      uniformData.set(bands, 24);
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
