import type { RemoteDesktopEncodedVideoFrame } from "@memento/core";
import {
  detectMobileViewport,
  type WebCodecsPipelineMetrics,
  type WebCodecsVideoPipelineOptions,
} from "./webcodecs-player";

const DEFAULT_MAX_DECODE_QUEUE = 12;
const DEFAULT_KEYFRAME_THROTTLE_MS = 250;
const DEFAULT_MAX_RECOVERIES_BEFORE_FATAL = 3;

/**
 * Self-contained Dedicated Worker script running hardware WebCodecs `VideoDecoder` + WebGL2
 * 5-tap Catmull-Rom bicubic / CAS sharpening off the main UI thread on an `OffscreenCanvas`.
 */
export const WEBCODECS_WORKER_SOURCE = `"use strict";
(function () {
  var DECODER_RECOVERY_WINDOW_MS = 15000;
  var MAX_SUBMIT_TRACK_ENTRIES = 64;
  var MAX_PACING_QUEUE = 6;
  var PACING_TRIM_TARGET = 4;
  var PACING_HIGH_WATER_DEPTH = 4;
  var PACING_HIGH_WATER_TICKS = 10;
  var RAF_KEEPALIVE_EMPTY_TICKS = 12;
  var METRICS_INTERVAL_MS = 250;
  var IDLE_METRICS_PAUSE_MS = 2000;

  var WEBGL2_VERTEX_SHADER = [
    "#version 300 es",
    "out vec2 v_uv;",
    "void main() {",
    "  vec2 pos = vec2(",
    "    (gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : -1.0,",
    "    (gl_VertexID >= 2) ? 1.0 : -1.0",
    "  );",
    "  v_uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);",
    "  gl_Position = vec4(pos, 0.0, 1.0);",
    "}"
  ].join("\\n");

  var WEBGL2_FRAGMENT_SHADER = [
    "#version 300 es",
    "precision mediump float;",
    "uniform sampler2D u_tex;",
    "uniform float u_sharpness;",
    "uniform float u_bicubic;",
    "in vec2 v_uv;",
    "out vec4 outColor;",
    "vec3 sampleCatmullRom5(vec2 uv, vec2 texSize, vec2 invTexSize) {",
    "  vec2 samplePos = uv * texSize;",
    "  vec2 texPos1 = floor(samplePos - 0.5) + 0.5;",
    "  vec2 f = samplePos - texPos1;",
    "  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));",
    "  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);",
    "  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));",
    "  vec2 w3 = f * f * (-0.5 + 0.5 * f);",
    "  vec2 w12 = w1 + w2;",
    "  vec2 offset12 = w2 / max(w12, vec2(0.0001));",
    "  vec2 texPos0 = (texPos1 - 1.0) * invTexSize;",
    "  vec2 texPos3 = (texPos1 + 2.0) * invTexSize;",
    "  vec2 texPos12 = (texPos1 + offset12) * invTexSize;",
    "  vec3 result = vec3(0.0);",
    "  result += texture(u_tex, vec2(texPos12.x, texPos0.y)).rgb * (w12.x * w0.y);",
    "  result += texture(u_tex, vec2(texPos0.x, texPos12.y)).rgb * (w0.x * w12.y);",
    "  result += texture(u_tex, vec2(texPos12.x, texPos12.y)).rgb * (w12.x * w12.y);",
    "  result += texture(u_tex, vec2(texPos3.x, texPos12.y)).rgb * (w3.x * w12.y);",
    "  result += texture(u_tex, vec2(texPos12.x, texPos3.y)).rgb * (w12.x * w3.y);",
    "  float weightSum = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;",
    "  return clamp(result / max(weightSum, 0.0001), 0.0, 1.0);",
    "}",
    "void main() {",
    "  vec2 texSize = max(vec2(textureSize(u_tex, 0)), vec2(1.0));",
    "  vec2 invTexSize = 1.0 / texSize;",
    "  if (u_bicubic > 0.5) {",
    "    outColor = vec4(sampleCatmullRom5(v_uv, texSize, invTexSize), 1.0);",
    "    return;",
    "  }",
    "  vec3 e = texture(u_tex, v_uv).rgb;",
    "  if (u_sharpness <= 0.001) {",
    "    outColor = vec4(e, 1.0);",
    "    return;",
    "  }",
    "  vec3 b = texture(u_tex, v_uv + vec2(0.0, -invTexSize.y)).rgb;",
    "  vec3 d = texture(u_tex, v_uv + vec2(-invTexSize.x, 0.0)).rgb;",
    "  vec3 f = texture(u_tex, v_uv + vec2(invTexSize.x, 0.0)).rgb;",
    "  vec3 h = texture(u_tex, v_uv + vec2(0.0, invTexSize.y)).rgb;",
    "  vec3 mn = min(min(min(b, d), min(f, h)), e);",
    "  vec3 mx = max(max(max(b, d), max(f, h)), e);",
    "  vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(0.0001)), 0.0, 1.0));",
    "  float peak = -mix(0.08, 0.18, clamp(u_sharpness, 0.0, 1.0));",
    "  vec3 w = amp * peak;",
    "  vec3 sharpened = clamp((e + (b + d + f + h) * w) / (1.0 + 4.0 * w), 0.0, 1.0);",
    "  outColor = vec4(sharpened, 1.0);",
    "}"
  ].join("\\n");

  function nowMs() {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  function bytesEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    for (var i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function copyBytes(src) {
    var out = new Uint8Array(new ArrayBuffer(src.byteLength));
    out.set(src);
    return out;
  }

  function parseAnnexBNalus(data) {
    var len = data.byteLength;
    if (len < 4) return [];
    var nalus = [];
    var naluStart = -1;
    var i = 0;
    while (i < len) {
      var startCodeLen = 0;
      if (data[i] === 0 && i + 2 < len && data[i + 1] === 0) {
        if (i + 3 < len && data[i + 2] === 0 && data[i + 3] === 1) {
          startCodeLen = 4;
        } else if (data[i + 2] === 1) {
          startCodeLen = 3;
        }
      }
      if (startCodeLen > 0) {
        if (naluStart >= 0 && i > naluStart) {
          nalus.push(data.subarray(naluStart, i));
        }
        naluStart = i + startCodeLen;
        i = naluStart;
      } else {
        i += 1;
      }
    }
    if (naluStart >= 0 && naluStart < len) {
      nalus.push(data.subarray(naluStart, len));
    }
    return nalus;
  }

  function extractH264ParamSets(nalus) {
    var sps = null;
    var pps = null;
    var vclNalus = [];
    var hasIdr = false;
    for (var i = 0; i < nalus.length; i++) {
      var nalu = nalus[i];
      if (!nalu || nalu.byteLength === 0) continue;
      var nalType = nalu[0] & 0x1f;
      if (nalType === 7) {
        sps = nalu;
      } else if (nalType === 8) {
        pps = nalu;
      } else if (nalType === 9) {
        continue;
      } else {
        if (nalType === 5) hasIdr = true;
        vclNalus.push(nalu);
      }
    }
    return { sps: sps, pps: pps, vclNalus: vclNalus, hasIdr: hasIdr };
  }

  function codecStringFromSps(sps) {
    if (!sps || sps.byteLength < 4) return "avc1.4d0032";
    function hex(b) {
      return b.toString(16).padStart(2, "0");
    }
    return "avc1." + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
  }

  function buildAvcCDescription(sps, pps) {
    if (sps.byteLength < 4) throw new Error("Invalid H.264 SPS: expected at least 4 bytes");
    if (pps.byteLength < 1) throw new Error("Invalid H.264 PPS: expected at least 1 byte");
    if (sps.byteLength > 0xffff || pps.byteLength > 0xffff) {
      throw new Error("Invalid H.264 parameter set: exceeds 16-bit length limit");
    }
    var totalLen = 11 + sps.byteLength + pps.byteLength;
    var out = new Uint8Array(new ArrayBuffer(totalLen));
    var offset = 0;
    out[offset++] = 0x01;
    out[offset++] = sps[1];
    out[offset++] = sps[2];
    out[offset++] = sps[3];
    out[offset++] = 0xff;
    out[offset++] = 0xe1;
    out[offset++] = (sps.byteLength >> 8) & 0xff;
    out[offset++] = sps.byteLength & 0xff;
    out.set(sps, offset);
    offset += sps.byteLength;
    out[offset++] = 0x01;
    out[offset++] = (pps.byteLength >> 8) & 0xff;
    out[offset++] = pps.byteLength & 0xff;
    out.set(pps, offset);
    return out;
  }

  function nalusToAvcc(nalus) {
    var totalLen = 0;
    for (var i = 0; i < nalus.length; i++) {
      if (nalus[i].byteLength > 0) totalLen += 4 + nalus[i].byteLength;
    }
    if (totalLen === 0) return new Uint8Array(new ArrayBuffer(0));
    var out = new Uint8Array(new ArrayBuffer(totalLen));
    var view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    var offset = 0;
    for (var j = 0; j < nalus.length; j++) {
      var nalu = nalus[j];
      if (nalu.byteLength === 0) continue;
      view.setUint32(offset, nalu.byteLength, false);
      offset += 4;
      out.set(nalu, offset);
      offset += nalu.byteLength;
    }
    return out;
  }

  function extractHevcParamSets(nalus) {
    var vps = null;
    var sps = null;
    var pps = null;
    var vclNalus = [];
    var hasIdr = false;
    for (var i = 0; i < nalus.length; i++) {
      var nalu = nalus[i];
      if (!nalu || nalu.byteLength < 2) continue;
      var nalType = (nalu[0] >> 1) & 0x3f;
      if (nalType === 32) {
        vps = nalu;
      } else if (nalType === 33) {
        sps = nalu;
      } else if (nalType === 34) {
        pps = nalu;
      } else if (nalType === 35) {
        continue;
      } else {
        if (nalType === 19 || nalType === 20 || nalType === 21) hasIdr = true;
        vclNalus.push(nalu);
      }
    }
    return { vps: vps, sps: sps, pps: pps, vclNalus: vclNalus, hasIdr: hasIdr };
  }

  function stripEmulationPreventionBytes(src) {
    var out = new Uint8Array(src.byteLength);
    var outLen = 0;
    var zeroCount = 0;
    for (var i = 0; i < src.byteLength; i++) {
      var b = src[i];
      if (zeroCount === 2 && b === 0x03) {
        zeroCount = 0;
        continue;
      }
      out[outLen++] = b;
      zeroCount = b === 0x00 ? zeroCount + 1 : 0;
    }
    return out.subarray(0, outLen);
  }

  function reverseBits32(v) {
    var x = v >>> 0;
    x = ((x >>> 1) & 0x55555555) | ((x & 0x55555555) << 1);
    x = ((x >>> 2) & 0x33333333) | ((x & 0x33333333) << 2);
    x = ((x >>> 4) & 0x0f0f0f0f) | ((x & 0x0f0f0f0f) << 4);
    x = ((x >>> 8) & 0x00ff00ff) | ((x & 0x00ff00ff) << 8);
    return ((x >>> 16) | (x << 16)) >>> 0;
  }

  function extractHevcProfileTierLevelBytes(sps) {
    if (!sps || sps.byteLength < 15) return null;
    var rbsp = stripEmulationPreventionBytes(sps.subarray(2));
    if (rbsp.byteLength < 13) return null;
    return rbsp.subarray(1, 13);
  }

  function codecStringFromHevcSps(sps) {
    var ptl = extractHevcProfileTierLevelBytes(sps);
    if (!ptl) return "hvc1.1.6.L120.90";
    var profileSpace = (ptl[0] >> 6) & 0x03;
    var tierFlag = (ptl[0] >> 5) & 0x01;
    var profileIdc = ptl[0] & 0x1f;
    var spacePrefix = profileSpace === 1 ? "A" : profileSpace === 2 ? "B" : profileSpace === 3 ? "C" : "";
    var compatRaw = (((ptl[1] << 24) | (ptl[2] << 16) | (ptl[3] << 8) | ptl[4]) >>> 0);
    var compatReversedHex = reverseBits32(compatRaw).toString(16).toUpperCase();
    var tierChar = tierFlag ? "H" : "L";
    var levelIdc = ptl[11];
    var lastConstraintIdx = 5;
    while (lastConstraintIdx > 0 && ptl[5 + lastConstraintIdx] === 0) {
      lastConstraintIdx -= 1;
    }
    var constraintParts = [];
    for (var i = 0; i <= lastConstraintIdx; i++) {
      constraintParts.push(ptl[5 + i].toString(16).toUpperCase());
    }
    return "hvc1." + spacePrefix + profileIdc + "." + compatReversedHex + "." + tierChar + levelIdc + "." + constraintParts.join(".");
  }

  function buildHvcCDescription(vps, sps, pps) {
    if (vps.byteLength < 2 || sps.byteLength < 2 || pps.byteLength < 2) {
      throw new Error("Invalid HEVC parameter sets: VPS/SPS/PPS must each be at least 2 bytes");
    }
    if (vps.byteLength > 0xffff || sps.byteLength > 0xffff || pps.byteLength > 0xffff) {
      throw new Error("Invalid HEVC parameter set: exceeds 16-bit length limit");
    }
    var ptl = extractHevcProfileTierLevelBytes(sps) || new Uint8Array([0x01, 0x60, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x78]);
    var arrays = [
      { type: 32, data: vps },
      { type: 33, data: sps },
      { type: 34, data: pps }
    ];
    var headerLen = 23;
    var arraysLen = 0;
    for (var i = 0; i < arrays.length; i++) {
      arraysLen += 5 + arrays[i].data.byteLength;
    }
    var out = new Uint8Array(new ArrayBuffer(headerLen + arraysLen));
    var offset = 0;
    out[offset++] = 0x01;
    out.set(ptl, offset);
    offset += 12;
    out[offset++] = 0xf0;
    out[offset++] = 0x00;
    out[offset++] = 0xfc;
    out[offset++] = 0xfd;
    out[offset++] = 0xf8;
    out[offset++] = 0xf8;
    out[offset++] = 0x00;
    out[offset++] = 0x00;
    out[offset++] = 0x0f;
    out[offset++] = arrays.length;
    for (var j = 0; j < arrays.length; j++) {
      var item = arrays[j];
      out[offset++] = 0x80 | (item.type & 0x3f);
      out[offset++] = 0x00;
      out[offset++] = 0x01;
      out[offset++] = (item.data.byteLength >> 8) & 0xff;
      out[offset++] = item.data.byteLength & 0xff;
      out.set(item.data, offset);
      offset += item.data.byteLength;
    }
    return out;
  }

  function computeCanvasBackingScale(rawDpr, zoomScale) {
    var safeDpr = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
    var clampedDpr = Math.max(1, Math.min(3, safeDpr));
    var safeZoom = Number.isFinite(zoomScale) && zoomScale > 1 ? Math.min(8, zoomScale) : 1;
    return clampedDpr * safeZoom;
  }

  var canvas = null;
  var gl = null;
  var glProgram = null;
  var glTexture = null;
  var glSharpnessLoc = null;
  var glBicubicLoc = null;
  var glContextLost = false;
  var hasGlFrame = false;
  var glStateBound = false;
  var lastGlViewportWidth = 0;
  var lastGlViewportHeight = 0;
  var lastGlSharpness = NaN;
  var lastGlBicubic = NaN;
  var ctx = null;

  var cssWidth = 0;
  var cssHeight = 0;
  var dpr = 1;
  var isMobileViewport = false;
  var zoomScale = 1;
  var sharpnessOverride = null;
  var maxQueueSize = 12;
  var keyframeRequestIntervalMs = 250;
  var maxRecoveriesBeforeFatal = 3;

  var decoder = null;
  var configured = false;
  var awaitingKeyFrame = true;
  var activeCodec = null;
  var useAnnexBFallback = false;
  var preferHardwareFailed = false;
  var lastSps = null;
  var lastPps = null;
  var pendingSps = null;
  var pendingPps = null;
  var lastHevcVps = null;
  var lastHevcSps = null;
  var lastHevcPps = null;
  var pendingHevcVps = null;
  var pendingHevcSps = null;
  var pendingHevcPps = null;
  var configuredWidth = 0;
  var configuredHeight = 0;

  var frameQueue = [];
  var pacingHighWaterTicks = 0;
  var rafEmptyTicks = 0;
  var maxBurst = 0;
  var prevMaxBurst = 0;
  var lastFeedAt = 0;
  var windowRxGapMs = 0;
  var prevRxGapMs = 0;
  var lastRafTickAt = 0;
  var windowRafGapMs = 0;
  var prevRafGapMs = 0;
  var gapWindowResetAt = 0;
  var rafTimestamps = [];
  var rafId = null;
  var fallbackTimerId = null;
  var metricsTimerId = null;
  var lastFrameActivityAt = 0;
  var idleMetricsSent = false;
  var disposed = false;
  var fatalTriggered = false;

  var width = 0;
  var height = 0;
  var lastFrameId = 0;
  var lastDecodedFrameId = null;
  var droppedFrames = 0;
  var coalescedFrames = 0;
  var totalRecoveries = 0;
  var decodeMs = 0;
  var lastKeyframeRequestAt = -Infinity;
  var recoveryTimestamps = [];
  var renderTimestamps = [];
  var submitTimes = [];
  var snapshotWaiters = [];

  function resetGlStateCache() {
    glStateBound = false;
    lastGlViewportWidth = 0;
    lastGlViewportHeight = 0;
    lastGlSharpness = NaN;
    lastGlBicubic = NaN;
  }

  function closeFrameSafely(frame) {
    try {
      frame.close();
    } catch (_err) {
      // Frame already closed
    }
  }

  function pruneRenderTimestamps(now) {
    var cutoff = now - 1000;
    while (renderTimestamps.length > 0 && renderTimestamps[0] < cutoff) {
      renderTimestamps.shift();
    }
    while (rafTimestamps.length > 0 && rafTimestamps[0] < cutoff) {
      rafTimestamps.shift();
    }
  }

  function rotateGapWindowIfNeeded(now) {
    if (gapWindowResetAt === 0) {
      gapWindowResetAt = now;
      return;
    }
    if (now - gapWindowResetAt >= 2000) {
      prevMaxBurst = maxBurst;
      maxBurst = 0;
      prevRxGapMs = windowRxGapMs;
      windowRxGapMs = 0;
      prevRafGapMs = windowRafGapMs;
      windowRafGapMs = 0;
      gapWindowResetAt = now;
    }
  }

  function buildMetrics() {
    var now = nowMs();
    pruneRenderTimestamps(now);
    rotateGapWindowIfNeeded(now);
    var queueSize = decoder && decoder.state === "configured" ? decoder.decodeQueueSize : 0;
    return {
      renderFps: renderTimestamps.length,
      decodeMs: Math.round(decodeMs * 10) / 10,
      queueSize: queueSize,
      droppedFrames: droppedFrames,
      coalescedFrames: coalescedFrames,
      recoveries: totalRecoveries,
      width: width,
      height: height,
      lastFrameId: lastFrameId,
      rafHz: rafTimestamps.length,
      maxBurst: Math.max(prevMaxBurst, maxBurst),
      rxGapMs: Math.round(Math.max(prevRxGapMs, windowRxGapMs)),
      rafGapMs: Math.round(Math.max(prevRafGapMs, windowRafGapMs))
    };
  }

  function postMetrics() {
    if (disposed || fatalTriggered) return;
    self.postMessage({ type: "metrics", metrics: buildMetrics(), configured: configured });
  }

  function stopMetricsInterval() {
    if (metricsTimerId !== null) {
      clearInterval(metricsTimerId);
      metricsTimerId = null;
    }
  }

  function onMetricsTick() {
    if (disposed || fatalTriggered) {
      stopMetricsInterval();
      return;
    }
    var now = nowMs();
    if (lastFrameActivityAt > 0 && now - lastFrameActivityAt >= IDLE_METRICS_PAUSE_MS) {
      if (!idleMetricsSent) {
        idleMetricsSent = true;
        renderTimestamps.length = 0;
        var settled = buildMetrics();
        settled.renderFps = 0;
        settled.queueSize = 0;
        self.postMessage({ type: "metrics", metrics: settled, configured: configured });
      }
      stopMetricsInterval();
      return;
    }
    postMetrics();
  }

  function startMetricsInterval() {
    if (disposed || fatalTriggered || metricsTimerId !== null) return;
    metricsTimerId = setInterval(onMetricsTick, METRICS_INTERVAL_MS);
  }

  function markFrameActivity(nowOverride) {
    lastFrameActivityAt = typeof nowOverride === "number" ? nowOverride : nowMs();
    idleMetricsSent = false;
    startMetricsInterval();
  }

  function requestKeyframeThrottled() {
    var now = nowMs();
    if (now - lastKeyframeRequestAt < keyframeRequestIntervalMs) return;
    lastKeyframeRequestAt = now;
    self.postMessage({ type: "keyframe" });
  }

  function disposeGlResources() {
    if (gl) {
      try {
        if (glTexture) gl.deleteTexture(glTexture);
        if (glProgram) gl.deleteProgram(glProgram);
      } catch (_err) {
        // Ignore lost context cleanup errors
      }
    }
    glTexture = null;
    glProgram = null;
    glSharpnessLoc = null;
    glBicubicLoc = null;
    hasGlFrame = false;
    resetGlStateCache();
  }

  function tryInitWebGL2() {
    if (!canvas) return false;
    try {
      var candidate = canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance"
      });
      if (
        !candidate ||
        typeof candidate.createShader !== "function" ||
        typeof candidate.createProgram !== "function" ||
        typeof candidate.createTexture !== "function" ||
        typeof candidate.texImage2D !== "function" ||
        typeof candidate.drawArrays !== "function"
      ) {
        return false;
      }
      var vs = candidate.createShader(candidate.VERTEX_SHADER);
      var fs = candidate.createShader(candidate.FRAGMENT_SHADER);
      if (!vs || !fs) return false;
      candidate.shaderSource(vs, WEBGL2_VERTEX_SHADER);
      candidate.compileShader(vs);
      if (!candidate.getShaderParameter(vs, candidate.COMPILE_STATUS)) {
        candidate.deleteShader(vs);
        candidate.deleteShader(fs);
        return false;
      }
      candidate.shaderSource(fs, WEBGL2_FRAGMENT_SHADER);
      candidate.compileShader(fs);
      if (!candidate.getShaderParameter(fs, candidate.COMPILE_STATUS)) {
        candidate.deleteShader(vs);
        candidate.deleteShader(fs);
        return false;
      }
      var program = candidate.createProgram();
      if (!program) {
        candidate.deleteShader(vs);
        candidate.deleteShader(fs);
        return false;
      }
      candidate.attachShader(program, vs);
      candidate.attachShader(program, fs);
      candidate.linkProgram(program);
      candidate.deleteShader(vs);
      candidate.deleteShader(fs);
      if (!candidate.getProgramParameter(program, candidate.LINK_STATUS)) {
        candidate.deleteProgram(program);
        return false;
      }
      var texture = candidate.createTexture();
      if (!texture) {
        candidate.deleteProgram(program);
        return false;
      }
      candidate.useProgram(program);
      candidate.activeTexture(candidate.TEXTURE0);
      candidate.bindTexture(candidate.TEXTURE_2D, texture);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_WRAP_S, candidate.CLAMP_TO_EDGE);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_WRAP_T, candidate.CLAMP_TO_EDGE);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_MIN_FILTER, candidate.LINEAR);
      candidate.texParameteri(candidate.TEXTURE_2D, candidate.TEXTURE_MAG_FILTER, candidate.LINEAR);
      var uTex = candidate.getUniformLocation(program, "u_tex");
      if (uTex !== null) candidate.uniform1i(uTex, 0);
      glSharpnessLoc = candidate.getUniformLocation(program, "u_sharpness");
      glBicubicLoc = candidate.getUniformLocation(program, "u_bicubic");
      gl = candidate;
      glProgram = program;
      glTexture = texture;
      glContextLost = false;
      resetGlStateCache();
      glStateBound = true;
      return true;
    } catch (_err) {
      disposeGlResources();
      gl = null;
      return false;
    }
  }

  function onContextLost(event) {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    glContextLost = true;
    hasGlFrame = false;
    resetGlStateCache();
  }

  function onContextRestored() {
    if (disposed || fatalTriggered || !canvas) return;
    glContextLost = false;
    disposeGlResources();
    if (!tryInitWebGL2()) {
      gl = null;
      ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
    }
    requestKeyframeThrottled();
  }

  function computeCanvasBackingSize(videoWidth, videoHeight) {
    if (videoWidth <= 0 || videoHeight <= 0) {
      return { width: videoWidth, height: videoHeight, downscaled: false };
    }
    if (cssWidth <= 0 || cssHeight <= 0) {
      return { width: videoWidth, height: videoHeight, downscaled: false };
    }
    var effectiveScale = computeCanvasBackingScale(dpr, zoomScale);
    var fitScale = Math.min(cssWidth / videoWidth, cssHeight / videoHeight);
    var physW = Math.round(videoWidth * fitScale * effectiveScale);
    var physH = Math.round(videoHeight * fitScale * effectiveScale);
    if (physW >= 64 && physH >= 64 && (physW + 8 < videoWidth || physH + 8 < videoHeight)) {
      return {
        width: Math.min(videoWidth, physW),
        height: Math.min(videoHeight, physH),
        downscaled: true
      };
    }
    return { width: videoWidth, height: videoHeight, downscaled: false };
  }

  function resolveEffectiveSharpness(videoWidth, videoHeight, bicubicDownscaled) {
    if (sharpnessOverride !== null) return sharpnessOverride;
    if (bicubicDownscaled) return 0.28;
    var effectiveScale = computeCanvasBackingScale(dpr, zoomScale);
    if (cssWidth > 0 && cssHeight > 0 && videoWidth > 0 && videoHeight > 0) {
      var displayPhysW = cssWidth * effectiveScale;
      var displayPhysH = cssHeight * effectiveScale;
      var isScaled = Math.abs(displayPhysW - videoWidth) > 24 || Math.abs(displayPhysH - videoHeight) > 24;
      return isScaled ? 0.36 : 0.22;
    }
    return 0.28;
  }

  function drawCurrentGlTexture(videoWidth, videoHeight, backingWidth, backingHeight, downscaled) {
    if (!gl || !glTexture || !glProgram || glContextLost || !canvas) return;
    if (!glStateBound) {
      gl.useProgram(glProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, glTexture);
      glStateBound = true;
    }
    var vpW = canvas.width || backingWidth || videoWidth;
    var vpH = canvas.height || backingHeight || videoHeight;
    if (vpW !== lastGlViewportWidth || vpH !== lastGlViewportHeight) {
      gl.viewport(0, 0, vpW, vpH);
      lastGlViewportWidth = vpW;
      lastGlViewportHeight = vpH;
    }
    var nextSharpness = resolveEffectiveSharpness(videoWidth, videoHeight, downscaled);
    if (glSharpnessLoc !== null && typeof gl.uniform1f === "function" && nextSharpness !== lastGlSharpness) {
      gl.uniform1f(glSharpnessLoc, nextSharpness);
      lastGlSharpness = nextSharpness;
    }
    var nextBicubic = downscaled ? 1.0 : 0.0;
    if (glBicubicLoc !== null && typeof gl.uniform1f === "function" && nextBicubic !== lastGlBicubic) {
      gl.uniform1f(glBicubicLoc, nextBicubic);
      lastGlBicubic = nextBicubic;
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function syncBackingBufferAndRedraw(commit, forceRedraw) {
    if (
      disposed ||
      fatalTriggered ||
      !canvas ||
      !gl ||
      !glTexture ||
      !glProgram ||
      glContextLost ||
      !hasGlFrame ||
      width <= 0 ||
      height <= 0
    ) {
      return;
    }
    var backing = computeCanvasBackingSize(width, height);
    var curW = canvas.width || 0;
    var curH = canvas.height || 0;
    var dimsSame = backing.width === curW && backing.height === curH;
    if (dimsSame && !forceRedraw) return;
    if (!dimsSame && !commit && curW > 0 && curH > 0 && backing.width !== width && backing.height !== height) {
      var relW = Math.abs(backing.width - curW) / curW;
      var relH = Math.abs(backing.height - curH) / curH;
      if (relW < 0.12 && relH < 0.12) return;
    }
    if (!dimsSame) {
      canvas.width = backing.width;
      canvas.height = backing.height;
    }
    drawCurrentGlTexture(width, height, backing.width, backing.height, backing.downscaled);
  }

  function exportOffscreenToBlob(targetCanvas, mime, quality) {
    if (!targetCanvas || typeof targetCanvas.convertToBlob !== "function") {
      return Promise.resolve(null);
    }
    try {
      return targetCanvas.convertToBlob({ type: mime, quality: quality }).catch(function () {
        return null;
      });
    } catch (_err) {
      return Promise.resolve(null);
    }
  }

  function flushSnapshotWaitersWithFrame(frame, w, h) {
    if (snapshotWaiters.length === 0) return;
    var waiters = snapshotWaiters.splice(0, snapshotWaiters.length);
    for (var i = 0; i < waiters.length; i++) {
      clearTimeout(waiters[i].timer);
    }
    if (typeof OffscreenCanvas === "undefined" || w <= 0 || h <= 0) {
      for (var j = 0; j < waiters.length; j++) {
        self.postMessage({ type: "snapshot", id: waiters[j].id, blob: null });
      }
      return;
    }
    try {
      var tmp = new OffscreenCanvas(w, h);
      var ctx2d = tmp.getContext("2d");
      if (!ctx2d) {
        for (var k = 0; k < waiters.length; k++) {
          self.postMessage({ type: "snapshot", id: waiters[k].id, blob: null });
        }
        return;
      }
      ctx2d.drawImage(frame, 0, 0, w, h);
      waiters.forEach(function (wItem) {
        exportOffscreenToBlob(tmp, wItem.mime, wItem.quality).then(function (blob) {
          if (!disposed) {
            self.postMessage({ type: "snapshot", id: wItem.id, blob: blob });
          }
        });
      });
    } catch (_err) {
      for (var m = 0; m < waiters.length; m++) {
        self.postMessage({ type: "snapshot", id: waiters[m].id, blob: null });
      }
    }
  }

  function handleSnapshotRequest(msg) {
    if (disposed || fatalTriggered) {
      self.postMessage({ type: "snapshot", id: msg.id, blob: null });
      return;
    }
    var mime = msg.mime === "image/jpeg" ? "image/jpeg" : "image/png";
    var quality = typeof msg.quality === "number" ? Math.max(0.1, Math.min(1, msg.quality)) : 0.92;
    var timeoutMs = Math.max(50, Math.min(2000, typeof msg.timeoutMs === "number" ? msg.timeoutMs : 350));
    var waiter = {
      id: msg.id,
      mime: mime,
      quality: quality,
      timer: null
    };
    waiter.timer = setTimeout(function () {
      var idx = snapshotWaiters.indexOf(waiter);
      if (idx >= 0) snapshotWaiters.splice(idx, 1);
      if (disposed || fatalTriggered || !canvas) {
        self.postMessage({ type: "snapshot", id: waiter.id, blob: null });
        return;
      }
      // Redraw existing GPU texture in the same turn so preserveDrawingBuffer:false never snapshots black
      if (gl && glTexture && glProgram && hasGlFrame && !glContextLost && width > 0 && height > 0) {
        var backing = computeCanvasBackingSize(width, height);
        drawCurrentGlTexture(width, height, backing.width, backing.height, backing.downscaled);
      }
      exportOffscreenToBlob(canvas, waiter.mime, waiter.quality).then(function (blob) {
        if (!disposed) {
          self.postMessage({ type: "snapshot", id: waiter.id, blob: blob });
        }
      });
    }, timeoutMs);
    snapshotWaiters.push(waiter);
    self.postMessage({ type: "keyframe" });
  }

  function recordSubmitTime(ts) {
    submitTimes.push({ ts: ts, submittedAt: nowMs() });
    if (submitTimes.length > MAX_SUBMIT_TRACK_ENTRIES) {
      submitTimes.splice(0, submitTimes.length - MAX_SUBMIT_TRACK_ENTRIES);
    }
  }

  function recordDecodeLatency(ts) {
    var now = nowMs();
    var idx = -1;
    for (var i = 0; i < submitTimes.length; i++) {
      if (submitTimes[i].ts === ts) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      var entry = submitTimes[idx];
      submitTimes.splice(0, idx + 1);
      var elapsed = Math.max(0, now - entry.submittedAt);
      decodeMs = decodeMs === 0 ? elapsed : decodeMs * 0.8 + elapsed * 0.2;
    }
  }

  function scheduleRender() {
    if (disposed || fatalTriggered) return;
    if (rafId !== null || fallbackTimerId !== null) return;
    if (typeof self.requestAnimationFrame === "function") {
      rafId = self.requestAnimationFrame(function () {
        rafId = null;
        renderLatestFrame();
      });
    } else {
      fallbackTimerId = setTimeout(function () {
        fallbackTimerId = null;
        renderLatestFrame();
      }, 0);
    }
  }

  function clearFrameQueue() {
    while (frameQueue.length > 0) {
      closeFrameSafely(frameQueue.shift());
    }
    pacingHighWaterTicks = 0;
    rafEmptyTicks = 0;
  }

  function renderLatestFrame() {
    var tickNow = nowMs();
    rotateGapWindowIfNeeded(tickNow);
    if (lastRafTickAt > 0 && frameQueue.length > 0) {
      var rafGap = tickNow - lastRafTickAt;
      if (rafGap >= 0 && rafGap < 1000 && rafGap > windowRafGapMs) {
        windowRafGapMs = rafGap;
      }
    }
    lastRafTickAt = tickNow;
    rafTimestamps.push(tickNow);
    pruneRenderTimestamps(tickNow);

    if (frameQueue.length === 0) {
      pacingHighWaterTicks = 0;
      rafEmptyTicks += 1;
      // Keep VSync warm for ~12 ticks (~100-200ms) during active streaming so Chromium Viz never
      // toggles SetNeedsBeginFrame(false -> true) between 60Hz frames and drops a VSync, then go 0% idle.
      if (rafEmptyTicks < RAF_KEEPALIVE_EMPTY_TICKS && !disposed && !fatalTriggered) {
        scheduleRender();
      }
      return;
    }
    rafEmptyTicks = 0;

    // Self-draining anti-lag check: only shed 1 oldest frame if the queue stays pinned >= 4 frames
    // for 10 consecutive VSyncs (~166ms on 60Hz / ~83ms on 120Hz), absorbing 4-6 frame 53ms WAN SCTP
    // bursts cleanly without dropping frames while preventing clock-drift latency buildup.
    if (frameQueue.length >= PACING_HIGH_WATER_DEPTH) {
      pacingHighWaterTicks += 1;
      if (pacingHighWaterTicks >= PACING_HIGH_WATER_TICKS) {
        closeFrameSafely(frameQueue.shift());
        coalescedFrames += 1;
        pacingHighWaterTicks = 0;
      }
    } else if (frameQueue.length <= 1) {
      pacingHighWaterTicks = 0;
    }

    var frame = frameQueue.shift();
    if (!frame) return;

    // Pre-arm the next VSync BEFORE GPU texImage2D/drawArrays so Viz never misses a BeginFrame deadline.
    if (!disposed && !fatalTriggered) {
      scheduleRender();
    }

    try {
      if (disposed || fatalTriggered || !canvas) return;
      var w = frame.displayWidth || frame.codedWidth || configuredWidth || width;
      var h = frame.displayHeight || frame.codedHeight || configuredHeight || height;
      var dimsChanged = false;
      var useWebGl = Boolean(gl && glTexture && glProgram && !glContextLost);
      var backing = useWebGl
        ? computeCanvasBackingSize(w, h)
        : { width: w, height: h, downscaled: false };

      if (w > 0 && h > 0) {
        if (canvas.width !== backing.width || canvas.height !== backing.height) {
          canvas.width = backing.width;
          canvas.height = backing.height;
        }
        if (width !== w || height !== h) {
          width = w;
          height = h;
          dimsChanged = true;
        }
      }

      if (gl && glTexture && glProgram) {
        if (glContextLost) return;
        if (!glStateBound) {
          gl.useProgram(glProgram);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, glTexture);
          glStateBound = true;
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
        hasGlFrame = true;
        drawCurrentGlTexture(w, h, backing.width, backing.height, backing.downscaled);
      } else if (ctx) {
        ctx.drawImage(frame, 0, 0);
      }

      if (snapshotWaiters.length > 0) {
        flushSnapshotWaitersWithFrame(frame, canvas.width || w, canvas.height || h);
      }

      var now = nowMs();
      renderTimestamps.push(now);
      pruneRenderTimestamps(now);
      markFrameActivity(now);

      if (dimsChanged) {
        self.postMessage({ type: "dimensions", width: width, height: height, configured: configured });
      }
    } catch (err) {
      var msg = err instanceof Error ? err.message : String(err);
      handleFatalError("Canvas render error: " + msg);
    } finally {
      closeFrameSafely(frame);
    }
  }

  function handleDecodedFrame(frame) {
    if (disposed || fatalTriggered) {
      closeFrameSafely(frame);
      return;
    }
    recordDecodeLatency(frame.timestamp);
    frameQueue.push(frame);
    if (frameQueue.length > maxBurst) {
      maxBurst = frameQueue.length;
    }
    // Keep up to 6 decoded frames so 50ms+ WAN SCTP retransmit bursts (4-5 frames arriving together)
    // drain smoothly across consecutive 60Hz/120Hz VSyncs with ZERO dropped frames; trim immediately
    // down to 4 frames if a real stall piles up >=7 frames so latency stays strictly bounded.
    if (frameQueue.length > MAX_PACING_QUEUE) {
      while (frameQueue.length > PACING_TRIM_TARGET) {
        closeFrameSafely(frameQueue.shift());
        coalescedFrames += 1;
      }
      pacingHighWaterTicks = 0;
    }
    rafEmptyTicks = 0;
    scheduleRender();
  }

  function ensureDecoder() {
    if (decoder && decoder.state !== "closed") return decoder;
    decoder = new VideoDecoder({
      output: function (frame) {
        handleDecodedFrame(frame);
      },
      error: function (err) {
        var msg = err instanceof Error ? err.message : String(err);
        handleRecoverableDecoderError("VideoDecoder error: " + msg);
      }
    });
    return decoder;
  }

  function configureDecoder(baseConfig) {
    var dec = ensureDecoder();
    var withColorSpace = Object.assign(
      {
        colorSpace: {
          primaries: "bt709",
          transfer: "bt709",
          matrix: "bt709",
          fullRange: false
        }
      },
      baseConfig
    );
    if (!preferHardwareFailed) {
      try {
        dec.configure(Object.assign({}, withColorSpace, { hardwareAcceleration: "prefer-hardware" }));
        return;
      } catch (_err) {
        preferHardwareFailed = true;
      }
    }
    var retryDec = ensureDecoder();
    retryDec.configure(Object.assign({}, withColorSpace, { hardwareAcceleration: "no-preference" }));
  }

  function markConfigured() {
    if (!configured) {
      configured = true;
      self.postMessage({ type: "configured", configured: true });
    }
  }

  function handleFeedFrame(msg) {
    if (disposed || fatalTriggered) return;
    var data = msg.buffer ? new Uint8Array(msg.buffer) : null;
    if (!data || data.byteLength === 0) return;

    markFrameActivity();

    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
      handleFatalError("WebCodecs VideoDecoder is not available");
      return;
    }
    if (!gl && !ctx) {
      handleFatalError("Canvas 2D context is unavailable");
      return;
    }

    lastFrameId = msg.frameId;
    var feedNow = nowMs();
    rotateGapWindowIfNeeded(feedNow);
    if (lastFeedAt > 0) {
      var feedGap = feedNow - lastFeedAt;
      if (feedGap >= 0 && feedGap < 1000 && feedGap > windowRxGapMs) {
        windowRxGapMs = feedGap;
      }
    }
    lastFeedAt = feedNow;

    if ((!configured || awaitingKeyFrame) && !msg.isKeyFrame) {
      droppedFrames += 1;
      requestKeyframeThrottled();
      return;
    }

    if (!msg.isKeyFrame && lastDecodedFrameId !== null && msg.frameId > 0) {
      var expectedNext = lastDecodedFrameId === 0xffffffff ? 1 : lastDecodedFrameId + 1;
      if (msg.frameId !== expectedNext) {
        awaitingKeyFrame = true;
        droppedFrames += 1;
        requestKeyframeThrottled();
        return;
      }
    }

    if (decoder && decoder.state === "configured" && decoder.decodeQueueSize > maxQueueSize && !msg.isKeyFrame) {
      awaitingKeyFrame = true;
      droppedFrames += 1;
      requestKeyframeThrottled();
      return;
    }

    try {
      var chunkData;
      var isKey = Boolean(msg.isKeyFrame);
      var isAnnexB = msg.isAnnexB !== false;
      var frameWidth = msg.width || 0;
      var frameHeight = msg.height || 0;

      if (msg.codec === "h264" && isAnnexB) {
        var nalus = parseAnnexBNalus(data);
        var extracted = extractH264ParamSets(nalus);
        if (extracted.sps) pendingSps = copyBytes(extracted.sps);
        if (extracted.pps) pendingPps = copyBytes(extracted.pps);
        if (extracted.hasIdr) isKey = true;

        var effectiveSps = extracted.sps || pendingSps;
        var effectivePps = extracted.pps || pendingPps;
        var dimsChanged =
          frameWidth > 0 &&
          frameHeight > 0 &&
          configuredWidth > 0 &&
          configuredHeight > 0 &&
          (frameWidth !== configuredWidth || frameHeight !== configuredHeight);

        if (effectiveSps && effectivePps) {
          var paramChanged = !bytesEqual(effectiveSps, lastSps) || !bytesEqual(effectivePps, lastPps);
          var needsCfg = !configured || activeCodec !== "h264" || useAnnexBFallback || paramChanged || dimsChanged;
          if (needsCfg) {
            if (!isKey) {
              awaitingKeyFrame = true;
              droppedFrames += 1;
              requestKeyframeThrottled();
              return;
            }
            var avcC = buildAvcCDescription(effectiveSps, effectivePps);
            var cfg = {
              codec: codecStringFromSps(effectiveSps),
              description: avcC,
              optimizeForLatency: true
            };
            if (frameWidth > 0) cfg.codedWidth = frameWidth;
            if (frameHeight > 0) cfg.codedHeight = frameHeight;
            configureDecoder(cfg);
            lastSps = copyBytes(effectiveSps);
            lastPps = copyBytes(effectivePps);
            activeCodec = "h264";
            useAnnexBFallback = false;
            configuredWidth = frameWidth;
            configuredHeight = frameHeight;
            markConfigured();
          }
          if (extracted.vclNalus.length === 0) return;
          chunkData = nalusToAvcc(extracted.vclNalus);
        } else {
          var needsAnnexCfg = !configured || activeCodec !== "h264" || !useAnnexBFallback || dimsChanged;
          if (needsAnnexCfg) {
            if (!isKey) {
              awaitingKeyFrame = true;
              droppedFrames += 1;
              requestKeyframeThrottled();
              return;
            }
            var annexCfg = {
              codec: "avc1.4d0032",
              avc: { format: "annexb" },
              optimizeForLatency: true
            };
            if (frameWidth > 0) annexCfg.codedWidth = frameWidth;
            if (frameHeight > 0) annexCfg.codedHeight = frameHeight;
            configureDecoder(annexCfg);
            activeCodec = "h264";
            useAnnexBFallback = true;
            configuredWidth = frameWidth;
            configuredHeight = frameHeight;
            markConfigured();
          }
          chunkData = data;
        }
      } else if (msg.codec === "hevc" && isAnnexB) {
        var hNalus = parseAnnexBNalus(data);
        var hExtracted = extractHevcParamSets(hNalus);
        if (hExtracted.vps) pendingHevcVps = copyBytes(hExtracted.vps);
        if (hExtracted.sps) pendingHevcSps = copyBytes(hExtracted.sps);
        if (hExtracted.pps) pendingHevcPps = copyBytes(hExtracted.pps);
        if (hExtracted.hasIdr) isKey = true;

        var effVps = hExtracted.vps || pendingHevcVps;
        var effSps = hExtracted.sps || pendingHevcSps;
        var effPps = hExtracted.pps || pendingHevcPps;
        var hDimsChanged =
          frameWidth > 0 &&
          frameHeight > 0 &&
          configuredWidth > 0 &&
          configuredHeight > 0 &&
          (frameWidth !== configuredWidth || frameHeight !== configuredHeight);

        if (effVps && effSps && effPps) {
          var hParamChanged =
            !bytesEqual(effVps, lastHevcVps) ||
            !bytesEqual(effSps, lastHevcSps) ||
            !bytesEqual(effPps, lastHevcPps);
          var hNeedsCfg = !configured || activeCodec !== "hevc" || useAnnexBFallback || hParamChanged || hDimsChanged;
          if (hNeedsCfg) {
            if (!isKey) {
              awaitingKeyFrame = true;
              droppedFrames += 1;
              requestKeyframeThrottled();
              return;
            }
            var hvcC = buildHvcCDescription(effVps, effSps, effPps);
            var hCfg = {
              codec: codecStringFromHevcSps(effSps),
              description: hvcC,
              optimizeForLatency: true
            };
            if (frameWidth > 0) hCfg.codedWidth = frameWidth;
            if (frameHeight > 0) hCfg.codedHeight = frameHeight;
            configureDecoder(hCfg);
            lastHevcVps = copyBytes(effVps);
            lastHevcSps = copyBytes(effSps);
            lastHevcPps = copyBytes(effPps);
            activeCodec = "hevc";
            useAnnexBFallback = false;
            configuredWidth = frameWidth;
            configuredHeight = frameHeight;
            markConfigured();
          }
          if (hExtracted.vclNalus.length === 0) return;
          chunkData = nalusToAvcc(hExtracted.vclNalus);
        } else {
          var hAnnexNeedsCfg = !configured || activeCodec !== "hevc" || !useAnnexBFallback || hDimsChanged;
          if (hAnnexNeedsCfg) {
            if (!isKey) {
              awaitingKeyFrame = true;
              droppedFrames += 1;
              requestKeyframeThrottled();
              return;
            }
            var hAnnexCfg = {
              codec: "hvc1.1.6.L120.90",
              hevc: { format: "annexb" },
              optimizeForLatency: true
            };
            if (frameWidth > 0) hAnnexCfg.codedWidth = frameWidth;
            if (frameHeight > 0) hAnnexCfg.codedHeight = frameHeight;
            configureDecoder(hAnnexCfg);
            activeCodec = "hevc";
            useAnnexBFallback = true;
            configuredWidth = frameWidth;
            configuredHeight = frameHeight;
            markConfigured();
          }
          chunkData = data;
        }
      } else if (msg.codec === "hevc") {
        var preHevcDimsChanged =
          frameWidth > 0 &&
          frameHeight > 0 &&
          configuredWidth > 0 &&
          configuredHeight > 0 &&
          (frameWidth !== configuredWidth || frameHeight !== configuredHeight);
        if (!configured || activeCodec !== "hevc" || preHevcDimsChanged) {
          if (!isKey) {
            awaitingKeyFrame = true;
            droppedFrames += 1;
            requestKeyframeThrottled();
            return;
          }
          var preHevcCfg = {
            codec: pendingHevcSps ? codecStringFromHevcSps(pendingHevcSps) : "hvc1.1.6.L120.90",
            optimizeForLatency: true
          };
          if (pendingHevcVps && pendingHevcSps && pendingHevcPps) {
            preHevcCfg.description = buildHvcCDescription(pendingHevcVps, pendingHevcSps, pendingHevcPps);
          }
          if (frameWidth > 0) preHevcCfg.codedWidth = frameWidth;
          if (frameHeight > 0) preHevcCfg.codedHeight = frameHeight;
          configureDecoder(preHevcCfg);
          activeCodec = "hevc";
          useAnnexBFallback = false;
          configuredWidth = frameWidth;
          configuredHeight = frameHeight;
          markConfigured();
        }
        chunkData = data;
      } else {
        if (!configured) {
          if (!isKey) {
            awaitingKeyFrame = true;
            droppedFrames += 1;
            requestKeyframeThrottled();
            return;
          }
          var preAvcCfg = {
            codec: pendingSps ? codecStringFromSps(pendingSps) : "avc1.4d0032",
            optimizeForLatency: true
          };
          if (pendingSps && pendingPps) {
            preAvcCfg.description = buildAvcCDescription(pendingSps, pendingPps);
          }
          if (frameWidth > 0) preAvcCfg.codedWidth = frameWidth;
          if (frameHeight > 0) preAvcCfg.codedHeight = frameHeight;
          configureDecoder(preAvcCfg);
          activeCodec = "h264";
          useAnnexBFallback = false;
          configuredWidth = frameWidth;
          configuredHeight = frameHeight;
          markConfigured();
        }
        chunkData = data;
      }

      if (!chunkData || chunkData.byteLength === 0 || !decoder || decoder.state !== "configured") {
        return;
      }

      var timestamp = Number.isFinite(msg.timestampUs) ? Math.max(0, Math.round(msg.timestampUs)) : 0;
      recordSubmitTime(timestamp);
      var chunk = new EncodedVideoChunk({
        type: isKey ? "key" : "delta",
        timestamp: timestamp,
        data: chunkData
      });
      decoder.decode(chunk);
      lastDecodedFrameId = msg.frameId;
      if (isKey) awaitingKeyFrame = false;
    } catch (err) {
      var errMsg = err instanceof Error ? err.message : String(err);
      handleRecoverableDecoderError("WebCodecs decode error: " + errMsg);
    }
  }

  function handleRecoverableDecoderError(message) {
    if (fatalTriggered || disposed) return;
    var now = nowMs();
    while (recoveryTimestamps.length > 0 && now - recoveryTimestamps[0] > DECODER_RECOVERY_WINDOW_MS) {
      recoveryTimestamps.shift();
    }
    recoveryTimestamps.push(now);

    clearFrameQueue();
    if (decoder) {
      try {
        if (decoder.state !== "closed") decoder.close();
      } catch (_err) {
        // Ignore close errors
      }
      decoder = null;
    }
    configured = false;
    awaitingKeyFrame = true;
    lastDecodedFrameId = null;
    lastSps = null;
    lastPps = null;
    lastHevcVps = null;
    lastHevcSps = null;
    lastHevcPps = null;
    submitTimes.length = 0;

    if (recoveryTimestamps.length > maxRecoveriesBeforeFatal) {
      handleFatalError(message);
      return;
    }

    totalRecoveries += 1;
    if (recoveryTimestamps.length >= 2) {
      preferHardwareFailed = true;
    }
    lastKeyframeRequestAt = -Infinity;
    requestKeyframeThrottled();
    postMetrics();
  }

  function handleFatalError(message) {
    if (fatalTriggered || disposed) return;
    fatalTriggered = true;
    releaseResources();
    self.postMessage({ type: "fatal", message: message });
  }

  function releaseResources() {
    stopMetricsInterval();
    lastFrameActivityAt = 0;
    idleMetricsSent = false;
    if (rafId !== null && typeof self.cancelAnimationFrame === "function") {
      try {
        self.cancelAnimationFrame(rafId);
      } catch (_err) {
        // Ignore
      }
      rafId = null;
    }
    if (fallbackTimerId !== null) {
      clearTimeout(fallbackTimerId);
      fallbackTimerId = null;
    }
    if (snapshotWaiters.length > 0) {
      var pending = snapshotWaiters.splice(0, snapshotWaiters.length);
      for (var i = 0; i < pending.length; i++) {
        clearTimeout(pending[i].timer);
        self.postMessage({ type: "snapshot", id: pending[i].id, blob: null });
      }
    }
    clearFrameQueue();
    if (decoder) {
      try {
        if (decoder.state !== "closed") decoder.close();
      } catch (_err) {
        // Ignore
      }
      decoder = null;
    }
    if (canvas && typeof canvas.removeEventListener === "function") {
      canvas.removeEventListener("webglcontextlost", onContextLost, false);
      canvas.removeEventListener("webglcontextrestored", onContextRestored, false);
    }
    disposeGlResources();
    gl = null;
    ctx = null;
    configured = false;
    awaitingKeyFrame = true;
    activeCodec = null;
    useAnnexBFallback = false;
    lastSps = null;
    lastPps = null;
    pendingSps = null;
    pendingPps = null;
    lastHevcVps = null;
    lastHevcSps = null;
    lastHevcPps = null;
    pendingHevcVps = null;
    pendingHevcSps = null;
    pendingHevcPps = null;
    lastDecodedFrameId = null;
    submitTimes.length = 0;
    renderTimestamps.length = 0;
    rafTimestamps.length = 0;
    maxBurst = 0;
    prevMaxBurst = 0;
    lastFeedAt = 0;
    windowRxGapMs = 0;
    prevRxGapMs = 0;
    lastRafTickAt = 0;
    windowRafGapMs = 0;
    prevRafGapMs = 0;
    gapWindowResetAt = 0;
  }

  self.onmessage = function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "init") {
      canvas = msg.canvas || null;
      cssWidth = Number.isFinite(msg.cssWidth) && msg.cssWidth > 0 ? msg.cssWidth : 0;
      cssHeight = Number.isFinite(msg.cssHeight) && msg.cssHeight > 0 ? msg.cssHeight : 0;
      dpr = Number.isFinite(msg.dpr) && msg.dpr > 0 ? msg.dpr : 1;
      isMobileViewport = Boolean(msg.isMobileViewport);
      zoomScale = Number.isFinite(msg.zoomScale) && msg.zoomScale > 1 ? Math.min(8, msg.zoomScale) : 1;
      sharpnessOverride =
        typeof msg.sharpness === "number" && Number.isFinite(msg.sharpness)
          ? Math.max(0, Math.min(1, msg.sharpness))
          : null;
      maxQueueSize = Math.max(1, typeof msg.maxQueueSize === "number" ? msg.maxQueueSize : 12);
      keyframeRequestIntervalMs = Math.max(
        50,
        typeof msg.keyframeRequestIntervalMs === "number" ? msg.keyframeRequestIntervalMs : 250
      );
      maxRecoveriesBeforeFatal = Math.max(
        0,
        typeof msg.maxRecoveriesBeforeFatal === "number" ? msg.maxRecoveriesBeforeFatal : 3
      );

      if (!canvas) {
        handleFatalError("OffscreenCanvas is unavailable");
        return;
      }

      if (!tryInitWebGL2()) {
        ctx = canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
      } else if (typeof canvas.addEventListener === "function") {
        canvas.addEventListener("webglcontextlost", onContextLost, false);
        canvas.addEventListener("webglcontextrestored", onContextRestored, false);
      }

      lastFrameActivityAt = nowMs();
      idleMetricsSent = false;
      startMetricsInterval();
      self.postMessage({ type: "ready" });
      return;
    }

    if (msg.type === "frame") {
      handleFeedFrame(msg);
      return;
    }

    if (msg.type === "viewport") {
      if (Number.isFinite(msg.cssWidth) && msg.cssWidth > 0) cssWidth = msg.cssWidth;
      if (Number.isFinite(msg.cssHeight) && msg.cssHeight > 0) cssHeight = msg.cssHeight;
      if (Number.isFinite(msg.dpr) && msg.dpr > 0) dpr = msg.dpr;
      if (typeof msg.isMobileViewport === "boolean") isMobileViewport = msg.isMobileViewport;
      syncBackingBufferAndRedraw(true, false);
      return;
    }

    if (msg.type === "zoom") {
      zoomScale = Number.isFinite(msg.zoomScale) && msg.zoomScale > 1 ? Math.min(8, msg.zoomScale) : 1;
      syncBackingBufferAndRedraw(msg.commit !== false, false);
      return;
    }

    if (msg.type === "sharpness") {
      if (msg.sharpness === null) {
        sharpnessOverride = null;
      } else if (typeof msg.sharpness === "number" && Number.isFinite(msg.sharpness)) {
        sharpnessOverride = Math.max(0, Math.min(1, msg.sharpness));
      }
      syncBackingBufferAndRedraw(true, true);
      return;
    }

    if (msg.type === "snapshot") {
      handleSnapshotRequest(msg);
      return;
    }

    if (msg.type === "dispose") {
      if (!disposed) {
        disposed = true;
        releaseResources();
      }
    }
  };
})();
`;

function readDevicePixelRatio(): number {
  if (
    typeof window !== "undefined" &&
    typeof window.devicePixelRatio === "number" &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
  ) {
    return window.devicePixelRatio;
  }
  return 1;
}

/**
 * Returns `true` when the browser safely supports offloading WebCodecs hardware decoding
 * and WebGL2 rendering onto an `OffscreenCanvas` Dedicated Worker.
 * Excludes WebKit / Safari / iOS (WKWebView) where `OffscreenCanvas` WebGL2 + `VideoFrame`
 * `texImage2D` has known platform caveats; those browsers use the optimized main-thread pipeline.
 */
export function canUseWebCodecsWorker(): boolean {
  if (
    typeof Worker !== "function" ||
    typeof OffscreenCanvas === "undefined" ||
    typeof HTMLCanvasElement === "undefined" ||
    typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== "function" ||
    typeof VideoDecoder === "undefined" ||
    typeof Blob !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  const ua =
    typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
      ? navigator.userAgent
      : "";
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return false;
  }
  if (/AppleWebKit/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Android/i.test(ua)) {
    return false;
  }
  return true;
}

type WorkerOutboundMessage =
  | { type: "ready" }
  | { type: "metrics"; metrics: WebCodecsPipelineMetrics; configured?: boolean }
  | { type: "dimensions"; width: number; height: number; configured?: boolean }
  | { type: "configured"; configured: boolean }
  | { type: "keyframe" }
  | { type: "snapshot"; id: number; blob: Blob | null }
  | { type: "fatal"; message: string };

/**
 * OffscreenCanvas Dedicated Worker pipeline implementing the exact same public API as
 * `WebCodecsVideoPipeline`, isolating 3K/4K60 VideoDecoder + WebGL2 rendering off the main thread.
 */
export class WebCodecsWorkerPipeline {
  private readonly canvas: HTMLCanvasElement;
  private worker: Worker | null = null;
  private blobUrl: string | null = null;
  private readonly onRequestKeyframe?: () => void;
  private readonly onFatalError?: (message: string) => void;
  private readonly onDimensionsChange?: (width: number, height: number) => void;

  private disposed = false;
  private fatalTriggered = false;
  private configured = false;
  private cachedCssWidth = 0;
  private cachedCssHeight = 0;
  private snapshotSeq = 0;
  private readonly snapshotWaiters = new Map<
    number,
    { resolve: (blob: Blob | null) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private metrics: WebCodecsPipelineMetrics = {
    renderFps: 0,
    decodeMs: 0,
    queueSize: 0,
    droppedFrames: 0,
    coalescedFrames: 0,
    recoveries: 0,
    width: 0,
    height: 0,
    lastFrameId: 0,
  };

  constructor(options: WebCodecsVideoPipelineOptions) {
    this.canvas = options.canvas;
    this.onRequestKeyframe = options.onRequestKeyframe;
    this.onFatalError = options.onFatalError;
    this.onDimensionsChange = options.onDimensionsChange;

    const rawCssW = this.canvas.clientWidth;
    const rawCssH = this.canvas.clientHeight;
    const initialCssWidth = typeof rawCssW === "number" ? rawCssW : 0;
    const initialCssHeight = typeof rawCssH === "number" ? rawCssH : 0;
    if (initialCssWidth > 0 && initialCssHeight > 0) {
      this.cachedCssWidth = initialCssWidth;
      this.cachedCssHeight = initialCssHeight;
    }

    const blob = new Blob([WEBCODECS_WORKER_SOURCE], { type: "text/javascript" });
    const blobUrl = URL.createObjectURL(blob);
    this.blobUrl = blobUrl;

    let worker: Worker;
    try {
      worker = new Worker(blobUrl);
    } catch (err) {
      this.revokeBlobUrl();
      throw err;
    }

    let offscreen: OffscreenCanvas;
    try {
      offscreen = this.canvas.transferControlToOffscreen();
    } catch (err) {
      try {
        worker.terminate();
      } catch {
        // Ignore terminate error
      }
      this.revokeBlobUrl();
      throw err;
    }

    this.worker = worker;
    worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
      this.handleWorkerMessage(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      const msg = event?.message ? `WebCodecs worker error: ${event.message}` : "WebCodecs worker error";
      this.handleFatalError(msg);
    };
    worker.onmessageerror = () => {
      this.handleFatalError("WebCodecs worker message deserialization error");
    };

    const initialSharpness =
      typeof options.sharpness === "number" && Number.isFinite(options.sharpness)
        ? Math.max(0, Math.min(1, options.sharpness))
        : null;
    const initialZoomScale =
      typeof options.zoomScale === "number" && Number.isFinite(options.zoomScale) && options.zoomScale > 1
        ? Math.min(8, options.zoomScale)
        : 1;

    worker.postMessage(
      {
        type: "init",
        canvas: offscreen,
        cssWidth: this.cachedCssWidth,
        cssHeight: this.cachedCssHeight,
        dpr: readDevicePixelRatio(),
        isMobileViewport: detectMobileViewport(),
        zoomScale: initialZoomScale,
        sharpness: initialSharpness,
        maxQueueSize: Math.max(1, options.maxQueueSize ?? DEFAULT_MAX_DECODE_QUEUE),
        keyframeRequestIntervalMs: Math.max(
          50,
          options.keyframeRequestIntervalMs ?? DEFAULT_KEYFRAME_THROTTLE_MS,
        ),
        maxRecoveriesBeforeFatal: Math.max(
          0,
          options.maxRecoveriesBeforeFatal ?? DEFAULT_MAX_RECOVERIES_BEFORE_FATAL,
        ),
      },
      [offscreen as unknown as Transferable],
    );
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public isConfigured(): boolean {
    return this.configured;
  }

  public setSharpness(level: number | null): void {
    if (this.disposed || this.fatalTriggered || !this.worker) return;
    if (level === null) {
      this.worker.postMessage({ type: "sharpness", sharpness: null });
      return;
    }
    if (Number.isFinite(level)) {
      this.worker.postMessage({
        type: "sharpness",
        sharpness: Math.max(0, Math.min(1, level)),
      });
    }
  }

  public setZoomScale(scale: number, commit = true): void {
    if (this.disposed || this.fatalTriggered || !this.worker) return;
    const nextScale = Number.isFinite(scale) && scale > 1 ? Math.min(8, scale) : 1;
    this.worker.postMessage({ type: "zoom", zoomScale: nextScale, commit });
  }

  public setViewportSize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.cachedCssWidth = width;
    this.cachedCssHeight = height;
    if (this.disposed || this.fatalTriggered || !this.worker) return;
    this.worker.postMessage({
      type: "viewport",
      cssWidth: width,
      cssHeight: height,
      dpr: readDevicePixelRatio(),
      isMobileViewport: detectMobileViewport(),
    });
  }

  public refreshViewportSize(): void {
    const rawW = this.canvas.clientWidth;
    const rawH = this.canvas.clientHeight;
    const cssW = typeof rawW === "number" ? rawW : 0;
    const cssH = typeof rawH === "number" ? rawH : 0;
    if (cssW > 0 && cssH > 0) {
      this.setViewportSize(cssW, cssH);
    }
  }

  public captureSnapshotBlob(opts?: {
    mime?: "image/png" | "image/jpeg";
    quality?: number;
    timeoutMs?: number;
  }): Promise<Blob | null> {
    if (this.disposed || this.fatalTriggered || !this.worker) {
      return Promise.resolve(null);
    }
    const mime: "image/png" | "image/jpeg" = opts?.mime ?? "image/png";
    const quality = typeof opts?.quality === "number" ? Math.max(0.1, Math.min(1, opts.quality)) : 0.92;
    const timeoutMs = Math.max(50, Math.min(2000, opts?.timeoutMs ?? 350));
    const id = ++this.snapshotSeq;

    return new Promise<Blob | null>((resolve) => {
      const timer = setTimeout(() => {
        if (this.snapshotWaiters.delete(id)) {
          resolve(null);
        }
      }, timeoutMs + 250);
      this.snapshotWaiters.set(id, { resolve, timer });
      this.worker!.postMessage({
        type: "snapshot",
        id,
        mime,
        quality,
        timeoutMs,
      });
    });
  }

  public captureSnapshot(opts?: {
    mime?: "image/png" | "image/jpeg";
    quality?: number;
    timeoutMs?: number;
  }): Promise<Blob | null> {
    return this.captureSnapshotBlob(opts);
  }

  public getMetrics(): WebCodecsPipelineMetrics {
    return { ...this.metrics };
  }

  public feedFrame(frame: RemoteDesktopEncodedVideoFrame): void {
    if (this.disposed || this.fatalTriggered || !this.worker) return;
    if (!frame.data || frame.data.byteLength === 0) return;

    this.metrics.lastFrameId = frame.frameId;

    let transferBuffer: ArrayBuffer;
    if (
      frame.data.buffer instanceof ArrayBuffer &&
      frame.data.byteOffset === 0 &&
      frame.data.byteLength === frame.data.buffer.byteLength
    ) {
      transferBuffer = frame.data.buffer;
    } else {
      const copy = new Uint8Array(new ArrayBuffer(frame.data.byteLength));
      copy.set(frame.data);
      transferBuffer = copy.buffer;
    }

    try {
      this.worker.postMessage(
        {
          type: "frame",
          codec: frame.codec,
          isKeyFrame: frame.isKeyFrame,
          isAnnexB: frame.isAnnexB !== false,
          width: frame.width,
          height: frame.height,
          frameId: frame.frameId,
          timestampUs: frame.timestampUs,
          buffer: transferBuffer,
        },
        [transferBuffer],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleFatalError(`WebCodecs worker postMessage error: ${msg}`);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseResources();
  }

  public destroy(): void {
    this.dispose();
  }

  private handleWorkerMessage(msg: WorkerOutboundMessage | null | undefined): void {
    if (!msg || typeof msg.type !== "string" || this.disposed) return;

    switch (msg.type) {
      case "ready": {
        this.revokeBlobUrl();
        break;
      }
      case "metrics": {
        if (msg.metrics) {
          this.metrics = {
            ...msg.metrics,
            lastFrameId: Math.max(this.metrics.lastFrameId, msg.metrics.lastFrameId),
          };
        }
        if (typeof msg.configured === "boolean") {
          this.configured = msg.configured;
        }
        break;
      }
      case "dimensions": {
        if (msg.width > 0 && msg.height > 0) {
          this.metrics.width = msg.width;
          this.metrics.height = msg.height;
          if (typeof msg.configured === "boolean") {
            this.configured = msg.configured;
          }
          this.onDimensionsChange?.(msg.width, msg.height);
        }
        break;
      }
      case "configured": {
        this.configured = Boolean(msg.configured);
        break;
      }
      case "keyframe": {
        this.onRequestKeyframe?.();
        break;
      }
      case "snapshot": {
        const waiter = this.snapshotWaiters.get(msg.id);
        if (waiter) {
          this.snapshotWaiters.delete(msg.id);
          clearTimeout(waiter.timer);
          waiter.resolve(msg.blob ?? null);
        }
        break;
      }
      case "fatal": {
        this.handleFatalError(msg.message || "WebCodecs worker fatal error");
        break;
      }
    }
  }

  private handleFatalError(message: string): void {
    if (this.fatalTriggered || this.disposed) return;
    this.fatalTriggered = true;
    this.releaseResources();
    this.onFatalError?.(message);
  }

  private revokeBlobUrl(): void {
    if (this.blobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(this.blobUrl);
      } catch {
        // Ignore revoke errors
      }
    }
    this.blobUrl = null;
  }

  private releaseResources(): void {
    for (const [, waiter] of this.snapshotWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this.snapshotWaiters.clear();

    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      w.onmessage = null;
      w.onerror = null;
      w.onmessageerror = null;
      try {
        w.postMessage({ type: "dispose" });
      } catch {
        // Ignore postMessage error during teardown
      }
      try {
        w.terminate();
      } catch {
        // Ignore terminate error
      }
    }
    this.revokeBlobUrl();
    this.configured = false;
  }
}
