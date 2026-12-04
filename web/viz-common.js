// Shared helpers for the station's WebGPU visuals: voiced peak selection,
// eight-band audio listening, GPU setup with error checking, and subtle
// pointer/touch tracking on empty canvas space.

export const BANDS = 8; // log-spaced analyser bands, LOW_HZ .. LOW_HZ * SPAN
export const LOW_HZ = 40;
export const SPAN = 400;
export const MAX_PEAKS = 32; // the station voices at most this many peaks too
export const PEAK_FLOOR = 0.01;
export const PAGE_BG = { r: 0.0667, g: 0.0667, b: 0.0667, a: 1 }; // #111

// Warm for the lowest peaks, through green, to blue for the highest: the
// same spectral palette across all visuals.
export const PALETTE_WGSL = /* wgsl */ `
fn palette(h: f32) -> vec3f {
  let t = clamp(h, 0.0, 1.0);
  let low = vec3f(1.0, 0.28, 0.12);
  let mid = vec3f(0.22, 1.0, 0.4);
  let high = vec3f(0.18, 0.4, 1.0);
  return select(mix(mid, high, (t - 0.5) * 2.0), mix(low, mid, t * 2.0), t < 0.5);
}
`;

export function palette(h) {
  const t = Math.min(1, Math.max(0, h));
  const low = [1.0, 0.28, 0.12];
  const mid = [0.22, 1.0, 0.4];
  const high = [0.18, 0.4, 1.0];
  const [a, b, x] = t < 0.5 ? [low, mid, t * 2] : [mid, high, (t - 0.5) * 2];
  return a.map((v, i) => v + (b[i] - v) * x);
}

// Position of a frequency on the analyser's band axis, 0..1.
export function bandOf(hz) {
  return Math.min(1, Math.max(0, Math.log(hz / LOW_HZ) / Math.log(SPAN)));
}

// The peaks the station voices: at most MAX_PEAKS, strongest first, none
// more than 40 dB below the strongest. Same rule as piece.scd.
export function voicedPeaks(compound) {
  const freqs = compound && Array.isArray(compound.frequencies) ? compound.frequencies : [];
  const amps = compound && Array.isArray(compound.amplitudes) ? compound.amplitudes : [];
  let peaks = freqs.map((f, i) => ({ f, a: amps[i] })).filter((p) => p.f > 0 && p.a > 0);
  const top = Math.max(0, ...peaks.map((p) => p.a));
  if (!peaks.length || top <= 0) return null;
  peaks = peaks.filter((p) => p.a >= top * PEAK_FLOOR);
  if (peaks.length > MAX_PEAKS) {
    peaks = peaks.sort((p, q) => q.a - p.a).slice(0, MAX_PEAKS);
  }
  return peaks.sort((p, q) => p.f - q.f).map((p) => ({ f: p.f, a: p.a / top }));
}

export function compoundKey(compound) {
  if (!compound) return '';
  const freqs = Array.isArray(compound.frequencies) ? compound.frequencies : [];
  return [
    compound.name,
    compound.accession,
    compound.algorithm,
    compound.n_peaks,
    freqs[0],
    freqs[freqs.length - 1],
  ].join('|');
}

// Polls getCompound() once a second and calls onChange(compound, isInitial)
// whenever the compound changes.
export function watchCompound(getCompound, onChange) {
  let shownKey = null;
  let stopped = false;
  function check() {
    if (stopped) return;
    const compound = getCompound();
    const key = compoundKey(compound);
    if (key !== shownKey) {
      const initial = shownKey === null;
      shownKey = key;
      onChange(compound, initial);
    }
  }
  check();
  const timer = setInterval(check, 1000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// Hand out indices in proportion to each item's share. Walking the shares
// with the golden ratio spreads every group evenly along the buffer, so
// drawing only the first part of it thins every group instead of dropping some.
export function assignByShare(shares, count) {
  const total = shares.reduce((sum, s) => sum + s, 0) || 1;
  const upTo = [];
  shares.reduce((sum, s) => {
    upTo.push((sum + s) / total);
    return sum + s;
  }, 0);
  const assign = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const at = ((i + 0.5) * 0.6180339887498949) % 1;
    let group = 0;
    while (group < upTo.length - 1 && at > upTo[group]) group++;
    assign[i] = group;
  }
  return assign;
}

// Eight log-spaced audio bands plus loudness and bass-onset kick detection.
// Where the browser gives silence (iOS live streams or paused audio), a slow
// autonomous swell stands in after two seconds.
//
// The swell used to come on all at once, and the bass leaping up from nothing
// was taken for a kick at full strength: two seconds after a visual started
// with no sound, and two seconds after a pause, the sand jumped, the bloom
// burst and the film threw a ring, for a beat that was never played. A
// visual that starts with no sound now starts in the swell, a sound that
// stops gives way to it over a few seconds, and the swell is never a kick.
const SWELL_AFTER = 2; // seconds of silence
const SWELL_IN = 3;    // seconds for the swell to come up
export function createListener(analyser) {
  const spectrum = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
  const nyquist = analyser ? analyser.context.sampleRate / 2 : 24000;
  const bands = new Float32Array(BANDS);
  const fresh = new Float32Array(BANDS);
  let level = 0;
  let kick = 0;
  let slowBass = 0;
  let silentFor = SWELL_AFTER + SWELL_IN; // nothing heard yet: no silence to wait out

  function listen(time, dt) {
    let heard = false;
    fresh.fill(0);
    if (spectrum && spectrum.length > 1) {
      analyser.getByteFrequencyData(spectrum);
      for (let b = 0; b < BANDS; b++) {
        const from = Math.min(
          spectrum.length - 1,
          Math.max(1, Math.floor((LOW_HZ * Math.pow(SPAN, b / BANDS)) / nyquist * spectrum.length)),
        );
        const to = Math.min(
          spectrum.length,
          Math.max(from + 1, Math.floor((LOW_HZ * Math.pow(SPAN, (b + 1) / BANDS)) / nyquist * spectrum.length)),
        );
        let sum = 0;
        for (let i = from; i < to; i++) sum += spectrum[i];
        fresh[b] = sum / Math.max(1, to - from) / 255;
        if (sum > 0) heard = true;
      }
    }
    silentFor = heard ? 0 : Math.min(silentFor + dt, SWELL_AFTER + SWELL_IN);
    const swelling = silentFor > SWELL_AFTER;
    if (swelling) {
      const x = (silentFor - SWELL_AFTER) / SWELL_IN;
      const risen = x * x * (3 - 2 * x);
      for (let b = 0; b < BANDS; b++) {
        fresh[b] = risen * (0.22 + 0.16 * Math.sin(time * (0.17 + 0.05 * b) + b * 1.9));
      }
    }
    let sum = 0;
    for (let b = 0; b < BANDS; b++) {
      const rate = fresh[b] > bands[b] ? 18 : 3; // quick to rise, slow to fall
      bands[b] += (fresh[b] - bands[b]) * Math.min(1, dt * rate);
      sum += bands[b];
    }
    level = sum / BANDS;
    const bass = (bands[0] + bands[1]) / 2;
    slowBass += (bass - slowBass) * Math.min(1, dt * 2);
    const onset = swelling ? 0 : Math.min(1, Math.max(0, bass - slowBass) * 5);
    kick = Math.max(kick * Math.exp(-dt * 7), onset);
    return { level, kick, bands };
  }

  function bandEnergy(b) {
    const x = Math.min(1, Math.max(0, b)) * (BANDS - 1);
    const i = Math.floor(x);
    const j = Math.min(i + 1, BANDS - 1);
    return bands[i] + (bands[j] - bands[i]) * (x - i);
  }

  return {
    bands,
    listen,
    bandEnergy,
    get level() { return level; },
    get kick() { return kick; },
  };
}

// Acquires a WebGPU device, configures the canvas, watches for device loss,
// opens a validation error scope, and manages teardown callbacks cleanly so
// startup failures or device loss never leak timers or event listeners.
export async function initWebGPU(canvas, { onLost = () => {} } = {}) {
  if (!navigator.gpu) throw new Error('WebGPU is not available in this browser');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  const context = canvas.getContext('webgpu');
  if (!context) {
    device.destroy();
    throw new Error('no WebGPU canvas context');
  }
  const format = navigator.gpu.getPreferredCanvasFormat();
  try {
    context.configure({ device, format, alphaMode: 'opaque' });
  } catch (e) {
    device.destroy();
    throw e;
  }

  let running = true;
  const cleanups = [];

  function runCleanups() {
    while (cleanups.length) {
      try { cleanups.pop()(); } catch (e) {}
    }
  }

  device.lost.then((info) => {
    if (!running) return;
    running = false;
    runCleanups();
    onLost(info);
  });

  function onCleanup(fn) {
    if (!running) {
      try { fn(); } catch (e) {}
      return;
    }
    cleanups.push(fn);
  }

  function giveUp(why) {
    running = false;
    runCleanups();
    device.destroy();
    throw new Error(why);
  }

  device.pushErrorScope('validation');

  async function compileShader(code) {
    const module = device.createShaderModule({ code });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((m) => m.type === 'error');
    if (errors.length) {
      giveUp('shader: ' + errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('; '));
    }
    return module;
  }

  async function finishSetup() {
    const refused = await device.popErrorScope();
    if (refused) giveUp('the GPU refused: ' + refused.message);
    if (!running) giveUp('the GPU device was lost');
  }

  function canvasSize(ratio) {
    const largest = device.limits.maxTextureDimension2D;
    const w = Math.min(largest, Math.max(1, Math.floor(canvas.clientWidth * ratio)));
    const h = Math.min(largest, Math.max(1, Math.floor(canvas.clientHeight * ratio)));
    return [w, h];
  }

  function stop() {
    running = false;
    runCleanups();
    device.destroy();
  }

  return {
    device,
    context,
    format,
    isRunning: () => running,
    onCleanup,
    giveUp,
    compileShader,
    finishSetup,
    canvasSize,
    stop,
  };
}

// Tracks gentle pointer/touch drags and taps on empty background space,
// ignoring the audio player, compound label, controls, credit link, and dialogs.
export function createPointer(canvas, { onTap, onMove } = {}) {
  const state = {
    x: 0.5,
    y: 0.5,
    clipX: 0,
    clipY: 0,
    vx: 0,
    vy: 0,
    down: false,
    strength: 0,   // 0..1 active presence while dragging or gently hovering
    tap: 0,        // 0..1 tap impulse, decays smoothly
    orbitYaw: 0,   // spring-damped camera nudge for 3D visuals
    orbitPitch: 0,
    dragX: 0,
    dragY: 0,
  };

  let activeId = null;
  let hasLast = false;
  let lastX = 0.5;
  let lastY = 0.5;
  let pendingDx = 0;
  let pendingDy = 0;
  let pendingMoveX = 0;
  let pendingMoveY = 0;
  let targetStrength = 0;
  let lastMoveTime = 0;

  function onUi(target) {
    if (document.querySelector('dialog[open]')) return true;
    return target instanceof Element && Boolean(target.closest('audio, #compound, #status, #credit, dialog, button, a'));
  }

  function coords(e) {
    const rect = canvas.getBoundingClientRect();
    const w = rect.width || window.innerWidth || 1;
    const h = rect.height || window.innerHeight || 1;
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / w));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / h));
    return { x, y, clipX: x * 2 - 1, clipY: 1 - y * 2 };
  }

  function release() {
    activeId = null;
    state.down = false;
    hasLast = false;
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && (e.button !== 0 || e.ctrlKey)) return;
    if (onUi(e.target)) return;
    if (activeId !== null && activeId !== e.pointerId) return;
    const c = coords(e);
    activeId = e.pointerId;
    state.down = true;
    hasLast = true;
    state.x = lastX = c.x;
    state.y = lastY = c.y;
    state.clipX = c.clipX;
    state.clipY = c.clipY;
    state.tap = 1;
    targetStrength = 1;
    lastMoveTime = performance.now();
    if (onTap) onTap(c);
  }

  function onPointerMove(e) {
    if (state.down && e.pointerType === 'mouse' && e.buttons === 0) {
      release();
    }
    if (state.down && e.pointerId !== activeId) return;
    if (!state.down && (e.pointerType !== 'mouse' || onUi(e.target))) {
      hasLast = false;
      return;
    }
    const c = coords(e);
    const dx = hasLast ? c.x - lastX : 0;
    const dy = hasLast ? c.y - lastY : 0;
    hasLast = true;
    lastX = c.x;
    lastY = c.y;
    state.x = c.x;
    state.y = c.y;
    state.clipX = c.clipX;
    state.clipY = c.clipY;
    const dist = Math.hypot(dx, dy);
    if (state.down) {
      pendingDx += dx;
      pendingDy += dy;
      pendingMoveX += dx;
      pendingMoveY += dy;
      targetStrength = 1;
    } else if (dist > 0.0005) {
      // Gentle hover wake on desktop: lighter than an active drag.
      pendingMoveX += dx * 0.45;
      pendingMoveY += dy * 0.45;
      targetStrength = Math.max(targetStrength, Math.min(0.45, dist * 16));
    }
    lastMoveTime = performance.now();
    if (onMove && (state.down || dist > 0.002)) {
      onMove({ ...c, dx, dy, speed: dist, down: state.down });
    }
  }

  function onPointerUp(e) {
    if (e.pointerId !== activeId) return;
    release();
  }

  function onVisibility() {
    if (document.hidden) release();
  }

  window.addEventListener('pointerdown', onPointerDown, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerup', onPointerUp, { passive: true });
  window.addEventListener('pointercancel', onPointerUp, { passive: true });
  document.documentElement.addEventListener('pointerleave', release, { passive: true });
  window.addEventListener('blur', release);
  window.addEventListener('contextmenu', release);
  document.addEventListener('visibilitychange', onVisibility);

  function step(dt) {
    const idleMs = performance.now() - lastMoveTime;
    if (!state.down && idleMs > 120) targetStrength *= Math.exp(-dt * 4);
    const rise = targetStrength > state.strength ? 14 : 4;
    state.strength += (targetStrength - state.strength) * Math.min(1, dt * rise);
    state.tap *= Math.exp(-dt * 3.5);

    state.dragX = pendingDx;
    state.dragY = pendingDy;
    state.vx += (pendingMoveX / Math.max(dt, 0.008) - state.vx) * Math.min(1, dt * 10);
    state.vy += (pendingMoveY / Math.max(dt, 0.008) - state.vy) * Math.min(1, dt * 10);

    // Camera orbit nudge: drags turn the view smoothly, and releasing lets it
    // drift gently back to the autonomous camera.
    state.orbitYaw += pendingDx * 3.0;
    state.orbitPitch = Math.max(-0.75, Math.min(0.75, state.orbitPitch + pendingDy * 2.0));
    if (!state.down) {
      const spring = Math.exp(-dt * 0.85);
      state.orbitYaw *= spring;
      state.orbitPitch *= spring;
    }

    pendingDx = 0;
    pendingDy = 0;
    pendingMoveX = 0;
    pendingMoveY = 0;
    return state;
  }

  function destroy() {
    window.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
    document.documentElement.removeEventListener('pointerleave', release);
    window.removeEventListener('blur', release);
    window.removeEventListener('contextmenu', release);
    document.removeEventListener('visibilitychange', onVisibility);
  }

  return { state, step, destroy };
}

// ---- small 3D matrix helpers (column-major, WebGPU clip space 0..1 Z) ------

export function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  return [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, far / (near - far), -1,
    0, 0, (near * far) / (near - far), 0,
  ];
}

export function lookAt(eye, center) {
  const norm = (v) => {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
  ];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const z = norm([eye[0] - center[0], eye[1] - center[1], eye[2] - center[2]]);
  const x = norm(cross([0, 1, 0], z));
  const y = cross(z, x);
  return [
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -dot(x, eye), -dot(y, eye), -dot(z, eye), 1,
  ];
}

export function multiply(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}
