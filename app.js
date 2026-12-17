// ============================================================================
// Edge AI Structural Anomaly Monitoring System - Dashboard Controller
// ============================================================================

const CLASSES = ["ปกติ", "ค่อนข้างปกติ", "เฝ้าระวัง", "ผิดปกติ"];
const SAMPLE_RATE_HZ = 50;
const BUFFER_SIZE = 64;

// Global Application State
const state = {
  sourceMode: "simulator", // "simulator" | "serial" | "websocket" | "http" | "manual" | "replay"
  simMode: "ปกติ",
  stiffness: 100, // %
  mass: 100, // %
  force: 0, // %
  buzzerEnabled: false,
  audioCtx: null,
  lastBeepTime: 0,

  // Latest 6-axis IMU values
  imu: { ax: 0, ay: 0, az: 9.81, gx: 0, gy: 0, gz: 0 },
  // Sliding time-series buffers
  bufAx: new Array(BUFFER_SIZE).fill(0),
  bufAy: new Array(BUFFER_SIZE).fill(0),
  bufAz: new Array(BUFFER_SIZE).fill(9.81),
  bufGx: new Array(BUFFER_SIZE).fill(0),
  bufGy: new Array(BUFFER_SIZE).fill(0),
  bufGz: new Array(BUFFER_SIZE).fill(0),
  fftMagnitudes: new Array(BUFFER_SIZE / 2).fill(0),
  peakFreq: 0,
  displacementMm: 0,
  rmsG: 0,
  tiltDeg: null,

  // Edge AI Inference & Decision Logic
  probs: { "ปกติ": 0.96, "ค่อนข้างปกติ": 0.03, "เฝ้าระวัง": 0.01, "ผิดปกติ": 0.0 },
  predClass: "ปกติ",
  confidence: 0.96,
  anomalyScore: 0.08,
  consecutiveAnomalies: 0,
  alertLevel: 1, // 1 = Normal, 2 = Caution, 3 = Alert
  lastLoggedLevel: 1,

  // External connections
  serialPort: null,
  serialReader: null,
  ws: null,
  httpTimer: null,
  replayTimer: null,
  externalNodes: new Set(),

  // Simulation time
  t: 0,
};

// DOM Helpers
const $ = (id) => document.getElementById(id);

// ============================================================================
// Navigation Tabs
// ============================================================================
function switchTab(tabName) {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `tab-${tabName}`);
  });
  if (tabName === "earthquake" && typeof eqMap !== "undefined" && eqMap) {
    setTimeout(() => eqMap.invalidateSize(), 60);
  }
}

document.querySelectorAll(".nav-tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

// ============================================================================
// Theme Toggle (Dark / Light Presentation Mode) & Fullscreen Toggle
// ============================================================================
$("btn-theme-toggle").addEventListener("click", () => {
  const isLight = document.body.classList.toggle("light-mode");
  $("btn-theme-toggle").textContent = isLight ? "🌙 โหมดมืด" : "☀️ โหมดสว่าง";
});

if ($("btn-fullscreen-toggle")) {
  $("btn-fullscreen-toggle").addEventListener("click", async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (_) {}
  });
  document.addEventListener("fullscreenchange", () => {
    $("btn-fullscreen-toggle").textContent = document.fullscreenElement ? "🗗 ออกจากเต็มจอ" : "⛶ เต็มหน้าจอ";
  });
}

// ============================================================================
// Buzzer Sound (Web Audio API)
// ============================================================================
$("btn-buzzer-toggle").addEventListener("click", () => {
  state.buzzerEnabled = !state.buzzerEnabled;
  if (state.buzzerEnabled) {
    if (!state.audioCtx) {
      state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (state.audioCtx.state === "suspended") {
      state.audioCtx.resume();
    }
  }
  $("buzzer-icon").textContent = state.buzzerEnabled ? "🔊" : "🔇";
  $("btn-buzzer-toggle").innerHTML = `<span id="buzzer-icon">${state.buzzerEnabled ? "🔊" : "🔇"}</span> เสียงเตือน: ${state.buzzerEnabled ? "เปิด" : "ปิด"}`;
});

function triggerBuzzerBeep() {
  if (!state.buzzerEnabled || !state.audioCtx) return;
  if (state.audioCtx.state === "suspended") state.audioCtx.resume();
  const nowMs = Date.now();
  if (nowMs - state.lastBeepTime < 1100) return;
  state.lastBeepTime = nowMs;

  const t = state.audioCtx.currentTime;
  const osc1 = state.audioCtx.createOscillator();
  const osc2 = state.audioCtx.createOscillator();
  const gain = state.audioCtx.createGain();

  // เสียงไซเรนเตือนภัยแบบกวาดความถี่ขึ้น-ลง (Emergency Warning Siren)
  osc1.type = "sawtooth";
  osc2.type = "triangle";

  osc1.frequency.setValueAtTime(620, t);
  osc1.frequency.linearRampToValueAtTime(1320, t + 0.42);
  osc1.frequency.linearRampToValueAtTime(620, t + 0.88);

  osc2.frequency.setValueAtTime(930, t);
  osc2.frequency.linearRampToValueAtTime(1650, t + 0.42);
  osc2.frequency.linearRampToValueAtTime(930, t + 0.88);

  gain.gain.setValueAtTime(0.001, t);
  gain.gain.linearRampToValueAtTime(0.11, t + 0.06);
  gain.gain.setValueAtTime(0.11, t + 0.72);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.92);

  osc1.connect(gain);
  osc2.connect(gain);
  gain.connect(state.audioCtx.destination);

  osc1.start(t);
  osc2.start(t);
  osc1.stop(t + 0.94);
  osc2.stop(t + 0.94);
}

// ============================================================================
// Simulation Presets & Physics Sliders
// ============================================================================
function applySimPreset(mode) {
  state.sourceMode = "simulator";
  state.simMode = mode;
  updateSourceBadge("โหมดจำลองฟิสิกส์ (Simulator)", "badge-info");

  document.querySelectorAll(".sim-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });

  if (mode === "ปกติ") {
    state.stiffness = 100;
    state.mass = 100;
    state.force = 0;
  } else if (mode === "ค่อนข้างปกติ") {
    state.stiffness = 100;
    state.mass = 100;
    state.force = 35;
  } else if (mode === "เฝ้าระวัง") {
    state.stiffness = 80;
    state.mass = 115;
    state.force = 60;
  } else if (mode === "ผิดปกติ") {
    state.stiffness = 48;
    state.mass = 100;
    state.force = 85;
  }

  $("slider-stiffness").value = state.stiffness;
  $("slider-mass").value = state.mass;
  $("slider-force").value = state.force;
  syncSliderLabels();
}

function syncSliderLabels() {
  $("val-stiffness").textContent = `${state.stiffness}%`;
  $("val-mass").textContent = `${state.mass}%`;
  $("val-force").textContent = `${state.force}%`;
}

function activateLiveSensorMode() {
  document.querySelectorAll(".sim-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === "LIVE");
  });

  if (state.serialPort) {
    state.sourceMode = "serial";
    updateSourceBadge("USB Serial (เซ็นเซอร์จริง เรียลไทม์)", "badge-success");
    if (typeof showToast === "function") showToast("📡 สลับเป็นโหมดอ่านค่าจาก USB Serial เรียลไทม์แล้ว");
    return;
  }
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.sourceMode = "websocket";
    updateSourceBadge("WebSocket (เซ็นเซอร์จริง เรียลไทม์)", "badge-success");
    if (typeof showToast === "function") showToast("📡 สลับเป็นโหมดอ่านค่าจาก WebSocket เรียลไทม์แล้ว");
    return;
  }
  if (state.httpTimer) {
    state.sourceMode = "http";
    updateSourceBadge("Arduino UNO Q (เซ็นเซอร์จริง เรียลไทม์)", "badge-success");
    if (typeof showToast === "function") showToast("📡 สลับเป็นโหมดอ่านค่าจากเซ็นเซอร์จริงเรียลไทม์แล้ว");
    return;
  }

  // ยังไม่ได้เชื่อมต่อ: เริ่มดึงค่าจาก Arduino App Lab (/api/telemetry) อัตโนมัติ
  $("btn-connect-applab").click();
  if (typeof showToast === "function") {
    showToast("📡 กำลังเชื่อมต่อเซ็นเซอร์จริงแบบเรียลไทม์ (UNO Q / App Lab)");
  }
}

document.querySelectorAll(".sim-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (btn.dataset.mode === "LIVE") {
      activateLiveSensorMode();
    } else {
      applySimPreset(btn.dataset.mode);
    }
  });
});

["slider-stiffness", "slider-mass", "slider-force"].forEach((id) => {
  $(id).addEventListener("input", () => {
    state.sourceMode = "simulator";
    state.stiffness = Number($("slider-stiffness").value);
    state.mass = Number($("slider-mass").value);
    state.force = Number($("slider-force").value);
    syncSliderLabels();
  });
});

// ============================================================================
// Signal Processing: DFT / FFT & Feature Extraction
// ============================================================================
function computeFFT(samples) {
  const N = samples.length;
  const half = N / 2;
  const mags = new Array(half).fill(0);

  // Remove DC offset
  const mean = samples.reduce((a, b) => a + b, 0) / N;

  let maxMag = 0;
  let maxBin = 1;

  for (let k = 1; k < half; k++) {
    let re = 0;
    let im = 0;
    for (let n = 0; n < N; n++) {
      const angle = (2 * Math.PI * k * n) / N;
      const val = samples[n] - mean;
      re += val * Math.cos(angle);
      im -= val * Math.sin(angle);
    }
    const mag = Math.sqrt(re * re + im * im) / (N / 2);
    mags[k] = mag;
    if (mag > maxMag) {
      maxMag = mag;
      maxBin = k;
    }
  }

  const peakFreq = maxMag > 0.04 ? (maxBin * SAMPLE_RATE_HZ) / N : 0;
  return { mags, peakFreq, maxMag };
}

function computeRMS(samples) {
  const sq = samples.reduce((acc, v) => acc + v * v, 0);
  return Math.sqrt(sq / samples.length);
}

// ============================================================================
// Core Data Ingestion (Used by BOTH Simulator & External Sensors)
// ============================================================================
function ingestSensorSample(payload) {
  // รองรับรูปแบบ JSON จาก all.01 (/api/telemetry) โดยอัตโนมัติ (ax, ay, az เป็นหน่วย g)
  const isAppLabFormat = payload && ("predicted_class" in payload || "rms_g" in payload);
  const gScale = isAppLabFormat ? 9.80665 : 1.0;

  const ax = Number(payload.ax ?? 0) * gScale;
  const ay = Number(payload.ay ?? 0) * gScale;
  const az = Number(payload.az ?? (isAppLabFormat ? 1.0 : 9.81)) * gScale;
  const gx = Number(payload.gx ?? 0);
  const gy = Number(payload.gy ?? 0);
  const gz = Number(payload.gz ?? 0);

  state.imu = { ax, ay, az, gx, gy, gz };
  if (isAppLabFormat) {
    state.rmsG = Number(payload.rms_g ?? 0);
    state.tiltDeg = payload.tilt_deg !== undefined ? Number(payload.tilt_deg) : null;
    if (payload.predicted_class) payload.label = payload.predicted_class;
  } else {
    state.tiltDeg = null;
  }

  // Register external sensor node if provided
  if (payload.sensorId && !state.externalNodes.has(payload.sensorId)) {
    state.externalNodes.add(payload.sensorId);
    renderExternalNodes();
    addLog(`ตรวจพบเซ็นเซอร์ภายนอกใหม่: ${payload.sensorId}`, "info");
  }

  // Update sliding buffers
  state.bufAx.push(ax); state.bufAx.shift();
  state.bufAy.push(ay); state.bufAy.shift();
  state.bufAz.push(az); state.bufAz.shift();
  state.bufGx.push(gx); state.bufGx.shift();
  state.bufGy.push(gy); state.bufGy.shift();
  state.bufGz.push(gz); state.bufGz.shift();

  // Spectral Analysis (FFT)
  const { mags, peakFreq } = computeFFT(state.bufAx);
  state.fftMagnitudes = mags;
  state.peakFreq = isAppLabFormat && payload.peak_freq !== undefined ? Number(payload.peak_freq) : peakFreq;

  // ใช้หน้าต่างสั้น 12 ตัวอย่างล่าสุด (~0.24 วิ) สำหรับ RMS เพื่อให้ตอบสนองไวทันเหตุ
  const fastRmsAx = computeRMS(state.bufAx.slice(-12));
  const rmsAx = computeRMS(state.bufAx);
  if (!isAppLabFormat) state.rmsG = fastRmsAx / 9.80665;
  const effectiveFreq = Math.max(state.peakFreq, 1.5);
  state.displacementMm = Math.min(28, (fastRmsAx * 1000) / Math.pow(2 * Math.PI * effectiveFreq, 2) * 1.6);

  // Edge AI Classification: ใช้โมเดลที่เทรนเองด้วย TensorFlow.js ถ้าเปิดใช้งานอยู่ (รันทุก 2 sample = 25 Hz เพื่อความไว)
  if (typeof useTrainedTfModel !== "undefined" && useTrainedTfModel && tfTrainedModel) {
    tfInferCounter = (tfInferCounter + 1) % 2;
    if (tfInferCounter === 0) {
      runTfjsLiveInference();
    }
  } else if (payload.label && CLASSES.includes(payload.label)) {
    const conf = Math.min(0.99, Math.max(0.5, Number(payload.confidence ?? 0.9)));
    const rest = (1 - conf) / 3;
    CLASSES.forEach((c) => {
      state.probs[c] = c === payload.label ? conf : rest;
    });
    state.predClass = payload.label;
    state.confidence = conf;
    state.anomalyScore = Number(payload.anomaly ?? (payload.label.startsWith("Anomaly") || payload.label === "ผิดปกติ" ? 0.85 : 0.1));
  } else {
    runOnDeviceHeuristicInference(fastRmsAx, peakFreq, Math.abs(gz));
  }

  evaluateDecisionLogic();

  if (typeof recordTrainingSample === "function") {
    recordTrainingSample({ ax, ay, az, gx, gy, gz });
  }
}

function runOnDeviceHeuristicInference(rmsAx, peakFreq, absGz) {
  let probs = { "ปกติ": 0.05, "ค่อนข้างปกติ": 0.05, "เฝ้าระวัง": 0.05, "ผิดปกติ": 0.05 };
  let anomScore = 0.08;

  if (rmsAx < 0.08 && absGz < 0.6) {
    probs = { "ปกติ": 0.95, "ค่อนข้างปกติ": 0.04, "เฝ้าระวัง": 0.01, "ผิดปกติ": 0.0 };
    anomScore = 0.05;
  } else if (rmsAx < 0.55 && absGz < 3.2) {
    probs = { "ปกติ": 0.06, "ค่อนข้างปกติ": 0.88, "เฝ้าระวัง": 0.05, "ผิดปกติ": 0.01 };
    anomScore = 0.22;
  } else if (rmsAx < 1.1 && absGz < 6.0) {
    probs = { "ปกติ": 0.02, "ค่อนข้างปกติ": 0.14, "เฝ้าระวัง": 0.76, "ผิดปกติ": 0.08 };
    anomScore = 0.55;
  } else {
    probs = { "ปกติ": 0.01, "ค่อนข้างปกติ": 0.03, "เฝ้าระวัง": 0.10, "ผิดปกติ": 0.86 };
    anomScore = 0.88;
  }

  state.probs = probs;
  let best = CLASSES[0];
  CLASSES.forEach((c) => {
    if (probs[c] > probs[best]) best = c;
  });
  state.predClass = best;
  state.confidence = probs[best];
  state.anomalyScore = anomScore;
}

// ============================================================================
// Decision Logic (Section 3.5.2: 3 Levels + N Consecutive Windows)
// ============================================================================
function evaluateDecisionLogic() {
  const confThresh = Number($("cfg-conf-thresh").value || 70) / 100;
  const anomThresh = Number($("cfg-anom-thresh").value || 0.6);
  const nWindows = Math.max(1, Number($("cfg-n-windows").value || 3));

  const isCautionClass = state.predClass === "เฝ้าระวัง";
  const isAnomalyClass = state.predClass === "ผิดปกติ" || (!CLASSES.includes(state.predClass) && state.predClass !== "ปกติ" && state.predClass !== "ค่อนข้างปกติ");
  const conditionMet = (isAnomalyClass && state.confidence >= confThresh) || state.anomalyScore > anomThresh;

  if (!conditionMet && !isCautionClass) {
    state.consecutiveAnomalies = 0;
    state.alertLevel = 1;
  } else if (isCautionClass && !conditionMet) {
    state.consecutiveAnomalies = Math.max(1, state.consecutiveAnomalies);
    state.alertLevel = 2;
  } else {
    state.consecutiveAnomalies = Math.min(nWindows, state.consecutiveAnomalies + 1);
    if (state.consecutiveAnomalies >= nWindows) {
      state.alertLevel = 3;
      triggerBuzzerBeep();
    } else {
      state.alertLevel = 2;
    }
  }

  if (state.alertLevel !== state.lastLoggedLevel) {
    if (state.alertLevel === 3) {
      addLog(`🚨 แจ้งเตือนระดับ 3: ตรวจพบ ${state.predClass} ต่อเนื่อง ${nWindows} หน้าต่างเวลา (Score: ${state.anomalyScore.toFixed(2)})`, "danger");
    } else if (state.alertLevel === 2) {
      addLog(`⚠️ เฝ้าระวังระดับ 2: พบสัญญาณผิดปกติ (${state.predClass}) รอยืนยันผล`, "warn");
    } else {
      addLog(`✅ กลับสู่สภาวะปกติ (${state.predClass})`, "info");
    }
    state.lastLoggedLevel = state.alertLevel;
  }
}

// ============================================================================
// Physics Simulator Loop (50 Hz)
// ============================================================================
setInterval(() => {
  if (state.sourceMode !== "simulator") return;

  state.t += 1 / SAMPLE_RATE_HZ;
  const kRatio = state.stiffness / 100;
  const mRatio = state.mass / 100;
  // Natural frequency: fn = f0 * sqrt(k / m)
  const fn = 4.2 * Math.sqrt(kRatio / mRatio);
  const forceAmp = state.force / 100;

  const noise = () => (Math.random() - 0.5) * 0.04;
  let ax = noise();
  let ay = noise();
  let az = 9.81 + noise();
  let gx = noise() * 2;
  let gy = noise() * 2;
  let gz = noise() * 2;

  if (forceAmp > 0.02) {
    const looseFactor = state.stiffness < 70 ? 1.85 : 1.0;
    const amp = forceAmp * 1.15 * looseFactor;
    ax += amp * Math.sin(2 * Math.PI * fn * state.t) + 0.18 * amp * Math.sin(2 * Math.PI * fn * 2 * state.t);
    ay += 0.45 * amp * Math.cos(2 * Math.PI * fn * state.t);
    gz += (state.stiffness < 70 ? 8.5 : 2.8) * forceAmp * Math.sin(2 * Math.PI * fn * state.t);
    gx += 1.6 * forceAmp * Math.cos(2 * Math.PI * fn * state.t);
  }

  let label = "ปกติ";
  if (forceAmp > 0.05) {
    if (state.stiffness < 70 || forceAmp >= 0.75) label = "ผิดปกติ";
    else if (state.stiffness < 90 || forceAmp >= 0.50) label = "เฝ้าระวัง";
    else label = "ค่อนข้างปกติ";
  }

  const conf = label === "ปกติ" ? 0.97 : 0.90 + Math.random() * 0.07;
  const anom = label === "ผิดปกติ" ? 0.80 + Math.random() * 0.15 : (label === "เฝ้าระวัง" ? 0.45 + Math.random() * 0.12 : 0.08 + Math.random() * 0.08);

  ingestSensorSample({ ax, ay, az, gx, gy, gz, label, confidence: conf, anomaly: anom });
}, 1000 / SAMPLE_RATE_HZ);

// ============================================================================
// Rendering Loop (Building SVG + Telemetry + Charts)
// ============================================================================
function renderFrame() {
  updateTelemetryUI();
  updateBuildingSVG();
  drawTimeChart();
  drawFFTChart();
  drawRecordingLiveChart();
  requestAnimationFrame(renderFrame);
}

function drawRecordingLiveChart() {
  const drawOnCanvas = (canvas, showRecBanner) => {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // พื้นหลังกริดนุ่มนวล
    ctx.strokeStyle = "rgba(56, 189, 248, 0.10)";
    ctx.lineWidth = 1;
    [0.2, 0.5, 0.8].forEach((r) => {
      ctx.beginPath(); ctx.moveTo(0, h * r); ctx.lineTo(w, h * r); ctx.stroke();
    });

    // พื้นที่ไล่เฉดใต้กราฟ ax
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, "rgba(56, 189, 248, 0.22)");
    grad.addColorStop(0.5, "rgba(56, 189, 248, 0.02)");
    grad.addColorStop(1, "rgba(56, 189, 248, 0.18)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    for (let i = 0; i < state.bufAx.length; i++) {
      const x = (i / (state.bufAx.length - 1)) * w;
      const y = h / 2 - state.bufAx[i] * 24;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w, h / 2);
    ctx.closePath();
    ctx.fill();

    const plot = (buf, color, scale) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.1;
      ctx.beginPath();
      for (let i = 0; i < buf.length; i++) {
        const x = (i / (buf.length - 1)) * w;
        const y = h / 2 - buf[i] * scale;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };

    plot(state.bufAx, "#38bdf8", 24);
    plot(state.bufAy, "#10b981", 24);
    plot(state.bufGz, "#f59e0b", 5);

    // ป้ายบอกชื่อแกนมุมล่างซ้าย
    ctx.fillStyle = "rgba(148, 163, 184, 0.8)";
    ctx.font = "10px JetBrains Mono, monospace";
    ctx.fillText("ax (ฟ้า)  |  ay (เขียว)  |  gz (ส้ม)", 10, h - 7);

    // ป้ายแคปซูลมนเรืองแสงขณะกำลังบันทึกข้อมูล
    if (showRecBanner && trainRecording) {
      const labelTxt = `● กำลังอัด: ${activeRecClass || $("train-label-select").value}`;
      ctx.font = "bold 11px 'IBM Plex Sans Thai', sans-serif";
      const pillW = Math.min(w - 20, ctx.measureText(labelTxt).width + 24);
      ctx.save();
      ctx.fillStyle = "rgba(220, 38, 38, 0.9)";
      ctx.strokeStyle = "rgba(254, 202, 202, 0.65)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(10, 8, pillW, 24, 12);
      else ctx.rect(10, 8, pillW, 24);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(labelTxt, 21, 24);
      ctx.restore();
    }
  };

  drawOnCanvas($("rec-live-chart"), true);
  if (trainRecording) {
    drawOnCanvas($("tfjs-chart"), true);
  }
}

function updateTelemetryUI() {
  $("val-ax").textContent = state.imu.ax.toFixed(2);
  $("val-ay").textContent = state.imu.ay.toFixed(2);
  $("val-az").textContent = state.imu.az.toFixed(2);
  $("val-gx").textContent = state.imu.gx.toFixed(2);
  $("val-gy").textContent = state.imu.gy.toFixed(2);
  $("val-gz").textContent = state.imu.gz.toFixed(2);

  $("svg-disp-val").textContent = `${state.displacementMm.toFixed(2)} mm`;
  $("svg-freq-val").textContent = `${state.peakFreq.toFixed(2)} Hz`;
  $("fft-peak-badge").textContent = `Peak: ${state.peakFreq.toFixed(1)} Hz`;

  // Update KPI Strip
  $("kpi-freq").textContent = `${state.peakFreq.toFixed(2)} Hz`;
  $("kpi-disp").textContent = `${state.displacementMm.toFixed(2)} mm`;
  if ($("kpi-rms")) $("kpi-rms").textContent = `${(state.rmsG || 0).toFixed(3)} g`;
  $("kpi-gz").textContent = state.tiltDeg !== null
    ? `${state.tiltDeg.toFixed(1)}°`
    : `${Math.abs(state.imu.gz).toFixed(2)} °/s`;

  $("ai-pred-class").textContent = state.predClass;
  $("ai-confidence").textContent = `${Math.round(state.confidence * 100)}%`;
  $("ai-anomaly-score").textContent = state.anomalyScore.toFixed(2);

  const activeClassList = useTrainedTfModel && trainedClasses.length > 0 ? trainedClasses : CLASSES;
  renderProbBars(activeClassList);
  activeClassList.forEach((c) => {
    const pct = Math.round((state.probs[c] || 0) * 100);
    const barEl = $(`bar-${c}`);
    const pctEl = $(`pct-${c}`);
    if (barEl) barEl.style.width = `${pct}%`;
    if (pctEl) pctEl.textContent = `${pct}%`;
  });

  // Update status pills
  const pill = $("global-status-pill");
  const banner = $("ai-result-banner");
  pill.className = "status-pill";
  banner.className = "ai-result-banner";

  if (state.alertLevel === 3) {
    pill.classList.add("status-alert");
    banner.classList.add("alert");
    $("global-status-text").textContent = `ระดับ 3: แจ้งเตือนความผิดปกติ (${state.predClass})`;
    $("board-led").setAttribute("fill", "#ef4444");
  } else if (state.alertLevel === 2) {
    pill.classList.add("status-caution");
    banner.classList.add("caution");
    $("global-status-text").textContent = "ระดับ 2: เฝ้าระวัง / รอยืนยันผล";
    $("board-led").setAttribute("fill", "#f59e0b");
  } else {
    pill.classList.add("status-normal");
    $("global-status-text").textContent = "ระดับ 1: ปกติ (Normal)";
    $("board-led").setAttribute("fill", "#34d399");
  }

  // Consecutive window dots
  const nWindows = Math.max(1, Number($("cfg-n-windows").value || 3));
  $("window-counter-text").textContent = `${state.consecutiveAnomalies} / ${nWindows} รอบ`;
  const dotsWrap = $("window-dots");
  if (dotsWrap.children.length !== nWindows) {
    dotsWrap.innerHTML = "";
    for (let i = 0; i < nWindows; i++) {
      const s = document.createElement("span");
      s.className = "w-dot";
      dotsWrap.appendChild(s);
    }
  }
  Array.from(dotsWrap.children).forEach((dot, idx) => {
    dot.className = "w-dot";
    if (idx < state.consecutiveAnomalies) {
      dot.classList.add(state.alertLevel === 3 ? "filled-alert" : "filled-caution");
    }
  });
}

function thermalColor(t) {
  const v = Math.max(0, Math.min(1, t));
  const stops = [
    [0.0, [14, 165, 233]],   // #0ea5e9 (Cool Blue)
    [0.28, [16, 185, 129]],  // #10b981 (Green)
    [0.55, [250, 204, 21]],  // #facc15 (Yellow)
    [0.78, [249, 115, 22]],  // #f97316 (Orange)
    [1.0, [239, 68, 68]],    // #ef4444 (Hot Red)
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (v >= t0 && v <= t1) {
      const f = (v - t0) / (t1 - t0);
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * f);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * f);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
      return `rgb(${r}, ${g}, ${b})`;
    }
  }
  return "rgb(239, 68, 68)";
}

function setGradStops(id, colors) {
  const grad = $(id);
  if (!grad) return;
  const stops = grad.querySelectorAll("stop");
  colors.forEach((col, i) => {
    if (stops[i]) stops[i].setAttribute("stop-color", col);
  });
}

function updateBuildingSVG() {
  // Lateral sway driven by ax & gz
  const swayTop = Math.max(-26, Math.min(26, state.imu.ax * 14 + state.imu.gz * 1.1));
  const sway2 = swayTop * 0.62;
  const sway1 = swayTop * 0.28;

  const lx1 = 120 + sway1;
  const rx1 = 300 + sway1;
  const lx2 = 120 + sway2;
  const rx2 = 300 + sway2;
  const lx3 = 120 + swayTop;
  const rx3 = 300 + swayTop;

  // Floor 1 columns, 2.5D back columns, glass & slab
  $("col-1-l").setAttribute("x2", lx1);
  $("col-1-r").setAttribute("x2", rx1);
  $("bcol-1-l").setAttribute("x2", lx1 + 12);
  $("bcol-1-r").setAttribute("x2", rx1 + 12);
  $("glass-1").setAttribute("points", `120,374 300,374 ${rx1},282 ${lx1},282`);
  $("brace-1-a").setAttribute("x2", rx1);
  $("brace-1-b").setAttribute("x2", lx1);
  $("slab-1").setAttribute("x", 108 + sway1);

  // Floor 2 columns, 2.5D back columns, glass & slab
  $("col-2-l").setAttribute("x1", lx1);
  $("col-2-l").setAttribute("x2", lx2);
  $("col-2-r").setAttribute("x1", rx1);
  $("col-2-r").setAttribute("x2", rx2);
  $("bcol-2-l").setAttribute("x1", lx1 + 12);
  $("bcol-2-l").setAttribute("x2", lx2 + 12);
  $("bcol-2-r").setAttribute("x1", rx1 + 12);
  $("bcol-2-r").setAttribute("x2", rx2 + 12);
  $("glass-2").setAttribute("points", `${lx1},282 ${rx1},282 ${rx2},192 ${lx2},192`);
  $("brace-2-a").setAttribute("x1", lx1);
  $("brace-2-a").setAttribute("x2", rx2);
  $("brace-2-b").setAttribute("x1", rx1);
  $("brace-2-b").setAttribute("x2", lx2);
  $("slab-2").setAttribute("x", 108 + sway2);

  // Floor 3 columns, 2.5D back columns, glass & slab
  $("col-3-l").setAttribute("x1", lx2);
  $("col-3-l").setAttribute("x2", lx3);
  $("col-3-r").setAttribute("x1", rx2);
  $("col-3-r").setAttribute("x2", rx3);
  $("bcol-3-l").setAttribute("x1", lx2 + 12);
  $("bcol-3-l").setAttribute("x2", lx3 + 12);
  $("bcol-3-r").setAttribute("x1", rx2 + 12);
  $("bcol-3-r").setAttribute("x2", rx3 + 12);
  $("glass-3").setAttribute("points", `${lx2},192 ${rx2},192 ${rx3},102 ${lx3},102`);
  $("brace-3-a").setAttribute("x1", lx2);
  $("brace-3-a").setAttribute("x2", rx3);
  $("brace-3-b").setAttribute("x1", rx2);
  $("brace-3-b").setAttribute("x2", lx3);
  $("slab-3").setAttribute("x", 108 + swayTop);

  // Sensor & extra mass follow top slab
  $("sensor-top-node").setAttribute("transform", `translate(${swayTop}, 0)`);
  $("extra-mass-block").setAttribute("transform", `translate(${swayTop}, 0)`);
  $("sensor-mid-node").setAttribute("transform", `translate(${sway2}, 0)`);
  $("extra-mass-block").setAttribute("opacity", "0");

  // Thermal Stress / Tilt Heatmap Calculation per story & side
  const isAbnormal = state.predClass === "ผิดปกติ" || state.alertLevel === 3 || state.stiffness < 70;
  const isCaution = state.predClass === "เฝ้าระวัง" || state.alertLevel === 2;
  const stiffStress = state.stiffness < 85 ? (85 - state.stiffness) / 55 : 0;
  const vibFloor = isAbnormal ? 0.42 : (isCaution ? 0.22 : 0);

  // Inter-story drift + directional lean (leaning right heats right side more; leaning left heats left side more)
  const d1 = Math.abs(sway1) / 7.5;
  const d2 = Math.abs(sway2 - sway1) / 8.8;
  const d3 = Math.abs(swayTop - sway2) / 9.8;
  const overallTilt = Math.abs(swayTop) / 18;
  const dirLean = Math.max(-1, Math.min(1, swayTop / 12)); // +1 right lean, -1 left lean

  const heat1L = Math.min(1, Math.max(vibFloor * 0.7, d1 * 0.55 + overallTilt * 0.4 + stiffStress * 0.4 + (dirLean < 0 ? Math.abs(dirLean) * 0.25 : 0)));
  const heat1R = Math.min(1, Math.max(vibFloor * 0.7, d1 * 0.55 + overallTilt * 0.4 + stiffStress * 0.4 + (dirLean > 0 ? dirLean * 0.25 : 0)));
  const heat2L = Math.min(1, Math.max(vibFloor * 0.85, d2 * 0.65 + overallTilt * 0.5 + stiffStress * 0.45 + (dirLean < 0 ? Math.abs(dirLean) * 0.32 : 0)));
  const heat2R = Math.min(1, Math.max(vibFloor * 0.85, d2 * 0.65 + overallTilt * 0.5 + stiffStress * 0.45 + (dirLean > 0 ? dirLean * 0.32 : 0)));
  const heat3L = Math.min(1, Math.max(vibFloor, d3 * 0.75 + overallTilt * 0.65 + stiffStress * 0.5 + (dirLean < 0 ? Math.abs(dirLean) * 0.4 : 0)));
  const heat3R = Math.min(1, Math.max(vibFloor, d3 * 0.75 + overallTilt * 0.65 + stiffStress * 0.5 + (dirLean > 0 ? dirLean * 0.4 : 0)));

  const baseHeatL = heat1L * 0.65;
  const baseHeatR = heat1R * 0.65;

  setGradStops("heatCol1L", [thermalColor(baseHeatL), thermalColor(heat1L)]);
  setGradStops("heatCol1R", [thermalColor(baseHeatR), thermalColor(heat1R)]);
  setGradStops("heatCol2L", [thermalColor(heat1L), thermalColor(heat2L)]);
  setGradStops("heatCol2R", [thermalColor(heat1R), thermalColor(heat2R)]);
  setGradStops("heatCol3L", [thermalColor(heat2L), thermalColor(heat3L)]);
  setGradStops("heatCol3R", [thermalColor(heat2R), thermalColor(heat3R)]);

  setGradStops("heatSlab1", [thermalColor(heat1L), thermalColor((heat1L + heat1R) * 0.5), thermalColor(heat1R)]);
  setGradStops("heatSlab2", [thermalColor(heat2L), thermalColor((heat2L + heat2R) * 0.5), thermalColor(heat2R)]);
  setGradStops("heatSlab3", [thermalColor(heat3L), thermalColor((heat3L + heat3R) * 0.5), thermalColor(heat3R)]);

  $("slab-1").setAttribute("stroke", thermalColor(Math.max(heat1L, heat1R)));
  $("slab-2").setAttribute("stroke", thermalColor(Math.max(heat2L, heat2R)));
  $("slab-3").setAttribute("stroke", thermalColor(Math.max(heat3L, heat3R)));

  // Braces & Glass bay thermal glow
  const f1Heat = (heat1L + heat1R) * 0.5;
  const f2Heat = (heat2L + heat2R) * 0.5;
  const f3Heat = (heat3L + heat3R) * 0.5;
  $("brace-1-a").setAttribute("stroke", f1Heat > 0.35 ? thermalColor(f1Heat) : "#475569");
  $("brace-1-b").setAttribute("stroke", f1Heat > 0.35 ? thermalColor(f1Heat) : "#475569");
  $("brace-2-a").setAttribute("stroke", f2Heat > 0.35 ? thermalColor(f2Heat) : "#475569");
  $("brace-2-b").setAttribute("stroke", f2Heat > 0.35 ? thermalColor(f2Heat) : "#475569");
  $("brace-3-a").setAttribute("stroke", f3Heat > 0.35 ? thermalColor(f3Heat) : "#475569");
  $("brace-3-b").setAttribute("stroke", f3Heat > 0.35 ? thermalColor(f3Heat) : "#475569");

  $("glass-1").setAttribute("fill", thermalColor(f1Heat));
  $("glass-1").setAttribute("fill-opacity", (0.06 + f1Heat * 0.18).toFixed(2));
  $("glass-2").setAttribute("fill", thermalColor(f2Heat));
  $("glass-2").setAttribute("fill-opacity", (0.06 + f2Heat * 0.2).toFixed(2));
  $("glass-3").setAttribute("fill", thermalColor(f3Heat));
  $("glass-3").setAttribute("fill-opacity", (0.06 + f3Heat * 0.24).toFixed(2));

  // Joint nodes & thermal halos
  const joints = [
    ["joint-1l", "halo-1l", lx1, 282, heat1L],
    ["joint-1r", "halo-1r", rx1, 282, heat1R],
    ["joint-2l", "halo-2l", lx2, 192, heat2L],
    ["joint-2r", "halo-2r", rx2, 192, heat2R],
    ["joint-3l", "halo-3l", lx3, 102, heat3L],
    ["joint-3r", "halo-3r", rx3, 102, heat3R],
  ];
  joints.forEach(([id, haloId, cx, cy, hVal]) => {
    const col = thermalColor(hVal);
    const el = $(id);
    if (el) {
      el.setAttribute("cx", cx);
      el.setAttribute("cy", cy);
      el.setAttribute("fill", hVal > 0.2 ? col : "#e2e8f0");
      el.setAttribute("r", (5.5 + hVal * 2.5).toFixed(1));
    }
    const halo = $(haloId);
    if (halo) {
      halo.setAttribute("cx", cx);
      halo.setAttribute("cy", cy);
      halo.setAttribute("fill", col);
      halo.setAttribute("r", (10 + hVal * 16).toFixed(1));
      halo.setAttribute("opacity", (0.12 + hVal * 0.65).toFixed(2));
    }
  });

  // Update Thermal Legend pointer
  const maxHeat = Math.max(heat1L, heat1R, heat2L, heat2R, heat3L, heat3R);
  const py = Math.round(156 - maxHeat * 148);
  const ptr = $("svg-heat-pointer");
  if (ptr) ptr.setAttribute("points", `0,${py} 5,${py - 4} 5,${py + 4}`);
  const pctEl = $("svg-heat-pct");
  if (pctEl) {
    pctEl.textContent = `${Math.round(maxHeat * 100)}%`;
    pctEl.setAttribute("fill", thermalColor(maxHeat));
  }
}

function drawTimeChart() {
  const canvas = $("chart-time");
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Subtle horizontal grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
  ctx.lineWidth = 1;
  [0.25, 0.5, 0.75].forEach((ratio) => {
    ctx.beginPath();
    ctx.moveTo(0, h * ratio);
    ctx.lineTo(w, h * ratio);
    ctx.stroke();
  });

  // Gradient fill under ax
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, "rgba(56, 189, 248, 0.25)");
  grad.addColorStop(0.5, "rgba(56, 189, 248, 0.02)");
  grad.addColorStop(1, "rgba(56, 189, 248, 0.2)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  for (let i = 0; i < state.bufAx.length; i++) {
    const x = (i / (state.bufAx.length - 1)) * w;
    const y = h / 2 - state.bufAx[i] * 32;
    ctx.lineTo(x, y);
  }
  ctx.lineTo(w, h / 2);
  ctx.closePath();
  ctx.fill();

  const plotSeries = (buf, color, scale) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < buf.length; i++) {
      const x = (i / (buf.length - 1)) * w;
      const y = h / 2 - buf[i] * scale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };

  plotSeries(state.bufAx, "#38bdf8", 32);
  plotSeries(state.bufAy, "#10b981", 32);
  plotSeries(state.bufGz, "#f59e0b", 6);
}

function drawFFTChart() {
  const canvas = $("chart-fft");
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Subtle horizontal grid
  ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
  ctx.lineWidth = 1;
  [0.25, 0.5, 0.75].forEach((ratio) => {
    ctx.beginPath();
    ctx.moveTo(0, h * ratio);
    ctx.lineTo(w, h * ratio);
    ctx.stroke();
  });

  const mags = state.fftMagnitudes;
  const maxVal = Math.max(0.5, ...mags);
  const barW = w / mags.length;

  for (let i = 1; i < mags.length; i++) {
    const barH = (mags[i] / maxVal) * (h - 28);
    const x = i * barW;
    const y = h - barH - 16;
    const freq = (i * SAMPLE_RATE_HZ) / BUFFER_SIZE;
    const isPeak = Math.abs(freq - state.peakFreq) < 0.9 && state.peakFreq > 0.2;

    const grad = ctx.createLinearGradient(0, y, 0, h - 16);
    if (isPeak) {
      grad.addColorStop(0, "#fb7185");
      grad.addColorStop(1, "#e11d48");
    } else {
      grad.addColorStop(0, "#38bdf8");
      grad.addColorStop(1, "#0284c7");
    }
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, Math.max(3, barW - 4), barH);
  }

  ctx.fillStyle = "#94a3b8";
  ctx.font = "10px JetBrains Mono, monospace";
  ctx.fillText("0 Hz", 6, h - 4);
  ctx.fillText("12.5 Hz", w / 2 - 20, h - 4);
  ctx.fillText("25 Hz", w - 36, h - 4);
}

// ============================================================================
// Alert Log
// ============================================================================
function addLog(msg, type = "info") {
  const wrap = $("alert-log");
  const now = new Date();
  const time = now.toLocaleTimeString("th-TH");
  const div = document.createElement("div");
  div.className = `log-entry ${type}`;
  div.textContent = `[${time}] ${msg}`;
  wrap.prepend(div);
  while (wrap.children.length > 40) wrap.removeChild(wrap.lastChild);

  if (typeof recordHistoryEntry === "function") {
    recordHistoryEntry(msg, type, now);
  }
}

$("btn-clear-log").addEventListener("click", () => {
  $("alert-log").innerHTML = "";
});

function updateSourceBadge(text, cls) {
  const b = $("active-source-badge");
  b.textContent = text;
  b.className = `badge ${cls}`;
}

function renderExternalNodes() {
  const container = $("extra-nodes-container");
  container.innerHTML = "";
  state.externalNodes.forEach((id) => {
    const chip = document.createElement("div");
    chip.className = "node-chip active";
    chip.innerHTML = `<span class="pulse-dot"></span><span><strong>${id}</strong> &bull; External Sensor</span>`;
    container.appendChild(chip);
  });
}

// ============================================================================
// External Sensor Connectors (Web Serial, WebSocket, HTTP, Manual, CSV, Bus)
// ============================================================================
function parseSensorLine(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  // CSV: ax,ay,az,gx,gy,gz
  const parts = trimmed.split(",").map(Number);
  if (parts.length >= 3 && parts.every((n) => !Number.isNaN(n))) {
    return {
      ax: parts[0],
      ay: parts[1],
      az: parts[2],
      gx: parts[3] ?? 0,
      gy: parts[4] ?? 0,
      gz: parts[5] ?? 0,
    };
  }
  return null;
}

// 1. Web Serial API
$("btn-connect-serial").addEventListener("click", async () => {
  if (!("serial" in navigator)) {
    alert("เบราว์เซอร์นี้ไม่รองรับ Web Serial API กรุณาใช้ Chrome หรือ Edge");
    return;
  }
  try {
    const baudRate = Number($("serial-baud").value || 115200);
    state.serialPort = await navigator.serial.requestPort();
    await state.serialPort.open({ baudRate });

    state.sourceMode = "serial";
    document.querySelectorAll(".sim-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === "LIVE"));
    $("serial-status").textContent = "เชื่อมต่อแล้ว (USB Serial)";
    $("serial-status").className = "badge badge-success";
    $("btn-connect-serial").disabled = true;
    $("btn-disconnect-serial").disabled = false;
    updateSourceBadge(`USB Serial (${baudRate} bps)`, "badge-success");
    addLog(`เชื่อมต่อ USB Serial ที่ความเร็ว ${baudRate} bps สำเร็จ`, "info");

    const decoder = new TextDecoderStream();
    state.serialPort.readable.pipeTo(decoder.writable);
    const reader = decoder.readable.getReader();
    state.serialReader = reader;

    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        try {
          const parsed = parseSensorLine(line);
          if (parsed) ingestSensorSample(parsed);
        } catch (_) {
          // Ignore malformed partial line
        }
      }
    }
  } catch (err) {
    addLog(`ไม่สามารถเชื่อมต่อ Serial ได้: ${err.message}`, "warn");
  }
});

$("btn-disconnect-serial").addEventListener("click", async () => {
  try {
    if (state.serialReader) await state.serialReader.cancel();
    if (state.serialPort) await state.serialPort.close();
  } catch (_) {}
  state.serialPort = null;
  state.serialReader = null;
  state.sourceMode = "simulator";
  $("serial-status").textContent = "ยังไม่เชื่อมต่อ";
  $("serial-status").className = "badge badge-muted";
  $("btn-connect-serial").disabled = false;
  $("btn-disconnect-serial").disabled = true;
  updateSourceBadge("โหมดจำลองฟิสิกส์ (Simulator)", "badge-info");
});

// 2. WebSocket Connection
$("btn-connect-ws").addEventListener("click", () => {
  const url = $("ws-url").value.trim();
  if (!url) return;
  if (state.ws) state.ws.close();

  try {
    const ws = new WebSocket(url);
    state.ws = ws;
    ws.onopen = () => {
      state.sourceMode = "websocket";
      document.querySelectorAll(".sim-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === "LIVE"));
      $("net-status").textContent = "เชื่อมต่อ WebSocket แล้ว";
      $("net-status").className = "badge badge-success";
      updateSourceBadge(`WebSocket: ${url}`, "badge-success");
      addLog(`เชื่อมต่อ WebSocket (${url}) สำเร็จ`, "info");
    };
    ws.onmessage = (evt) => {
      try {
        const parsed = parseSensorLine(evt.data);
        if (parsed) ingestSensorSample(parsed);
      } catch (_) {}
    };
    ws.onerror = () => {
      $("net-status").textContent = "เชื่อมต่อไม่สำเร็จ";
      $("net-status").className = "badge badge-muted";
      addLog(`WebSocket เชื่อมต่อไม่สำเร็จ: ${url}`, "warn");
    };
  } catch (err) {
    addLog(`WebSocket Error: ${err.message}`, "warn");
  }
});

// 2b. HTTP Polling
$("btn-poll-http").addEventListener("click", () => {
  if (state.httpTimer) {
    clearInterval(state.httpTimer);
    state.httpTimer = null;
    $("btn-poll-http").textContent = "ดึงค่า HTTP Polling (ทุก 200ms)";
    state.sourceMode = "simulator";
    updateSourceBadge("โหมดจำลองฟิสิกส์ (Simulator)", "badge-info");
    return;
  }

  const url = $("http-url").value.trim();
  if (!url) return;
  state.sourceMode = "http";
  $("btn-poll-http").textContent = "หยุด HTTP Polling";
  updateSourceBadge(`HTTP Polling: ${url}`, "badge-success");

  state.httpTimer = setInterval(async () => {
    try {
      const res = await fetch(url);
      const data = await res.json();
      ingestSensorSample(data);
      $("net-status").textContent = "กำลังรับค่า HTTP";
      $("net-status").className = "badge badge-success";
    } catch (_) {
      $("net-status").textContent = "HTTP Error";
    }
  }, 200);
});

// 2c. Quick-Connect to Arduino App Lab (/api/telemetry from all.01)
$("btn-connect-applab").addEventListener("click", () => {
  if (state.httpTimer) {
    clearInterval(state.httpTimer);
    state.httpTimer = null;
    state.sourceMode = "simulator";
    $("btn-connect-applab").textContent = "🔗 เชื่อมต่อ UNO Q (App Lab)";
    updateSourceBadge("โหมดจำลองฟิสิกส์ (Simulator)", "badge-info");
    return;
  }

  const defaultUrl = window.location.protocol.startsWith("http")
    ? "/api/telemetry"
    : ($("http-url").value.trim() || "http://unoq2026-4.local:7000/api/telemetry");

  $("http-url").value = defaultUrl;
  state.sourceMode = "http";
  document.querySelectorAll(".sim-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === "LIVE"));
  $("btn-connect-applab").textContent = "⏹️ ตัดการเชื่อมต่อ UNO Q";
  updateSourceBadge(`Arduino App Lab (${defaultUrl})`, "badge-success");
  addLog(`เริ่มดึงค่าจาก Arduino App Lab: ${defaultUrl}`, "info");

  state.httpTimer = setInterval(async () => {
    try {
      const res = await fetch(defaultUrl);
      if (!res.ok) return;
      const data = await res.json();
      ingestSensorSample(data);
    } catch (_) {}
  }, 80);
});

// 3. Manual JSON Injection & Mid Sensor Toggle
$("btn-inject-json").addEventListener("click", () => {
  try {
    const data = JSON.parse($("manual-json-input").value);
    state.sourceMode = "manual";
    updateSourceBadge(`External Input (${data.sensorId || "Manual"})`, "badge-success");
    ingestSensorSample(data);
    switchTab("dashboard");
  } catch (err) {
    alert("รูปแบบ JSON ไม่ถูกต้อง: " + err.message);
  }
});

$("chk-show-mid-sensor").addEventListener("change", (e) => {
  $("sensor-mid-node").setAttribute("opacity", e.target.checked ? "1" : "0.45");
});

// 4. CSV / JSON Replay
$("file-csv-input").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if ($("file-chosen-name")) $("file-chosen-name").textContent = file.name;
  const reader = new FileReader();
  reader.onload = () => {
    const lines = reader.result.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("timestamp") && !l.startsWith("ax"));
    if (lines.length === 0) return;

    if (state.replayTimer) clearInterval(state.replayTimer);
    state.sourceMode = "replay";
    $("btn-stop-replay").disabled = false;
    updateSourceBadge(`กำลังเล่นไฟล์: ${file.name}`, "badge-success");
    addLog(`เริ่มเล่นซ้ำข้อมูลจากไฟล์ ${file.name} (${lines.length} แถว)`, "info");

    let idx = 0;
    state.replayTimer = setInterval(() => {
      try {
        const parsed = parseSensorLine(lines[idx]);
        if (parsed) ingestSensorSample(parsed);
      } catch (_) {}
      idx = (idx + 1) % lines.length;
    }, 1000 / SAMPLE_RATE_HZ);
  };
  reader.readAsText(file);
});

$("btn-stop-replay").addEventListener("click", () => {
  if (state.replayTimer) clearInterval(state.replayTimer);
  state.replayTimer = null;
  state.sourceMode = "simulator";
  $("btn-stop-replay").disabled = true;
  updateSourceBadge("โหมดจำลองฟิสิกส์ (Simulator)", "badge-info");
});

// BroadcastChannel & PostMessage (allow external tabs/scripts to stream data)
if ("BroadcastChannel" in window) {
  const bc = new BroadcastChannel("shm-sensor-bus");
  bc.onmessage = (evt) => {
    if (evt.data && typeof evt.data === "object") {
      state.sourceMode = "manual";
      updateSourceBadge(`BroadcastChannel (${evt.data.sensorId || "EXT"})`, "badge-success");
      ingestSensorSample(evt.data);
    }
  };
}

// ============================================================================
// Confusion Matrix Metrics Calculator (Tab 4)
// ============================================================================
function calculateConfusionMetrics() {
  const matrix = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  document.querySelectorAll(".cm-input").forEach((inp) => {
    matrix[Number(inp.dataset.r)][Number(inp.dataset.c)] = Math.max(0, Number(inp.value || 0));
  });

  let total = 0;
  let correct = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      total += matrix[r][c];
      if (r === c) correct += matrix[r][c];
    }
  }

  let sumP = 0;
  let sumR = 0;
  let sumF1 = 0;
  for (let i = 0; i < 4; i++) {
    const tp = matrix[i][i];
    let fp = 0;
    let fn = 0;
    for (let j = 0; j < 4; j++) {
      if (j !== i) {
        fp += matrix[j][i];
        fn += matrix[i][j];
      }
    }
    const p = tp + fp > 0 ? tp / (tp + fp) : 0;
    const r = tp + fn > 0 ? tp / (tp + fn) : 0;
    const f1 = p + r > 0 ? (2 * p * r) / (p + r) : 0;
    sumP += p;
    sumR += r;
    sumF1 += f1;
  }

  const acc = total > 0 ? (correct / total) * 100 : 0;
  const macroP = (sumP / 4) * 100;
  const macroR = (sumR / 4) * 100;
  const macroF1 = (sumF1 / 4) * 100;

  $("metrics-summary").innerHTML = `
    <div class="metric-card-sm"><span>Accuracy โดยรวม</span><strong>${acc.toFixed(2)}%</strong></div>
    <div class="metric-card-sm"><span>Macro Precision</span><strong>${macroP.toFixed(2)}%</strong></div>
    <div class="metric-card-sm"><span>Macro Recall</span><strong>${macroR.toFixed(2)}%</strong></div>
    <div class="metric-card-sm"><span>Macro F1-Score</span><strong>${macroF1.toFixed(2)}%</strong></div>
  `;
}

$("btn-calc-metrics").addEventListener("click", calculateConfusionMetrics);
document.querySelectorAll(".cm-input").forEach((inp) => inp.addEventListener("input", calculateConfusionMetrics));

// ============================================================================
// 3-Day Auto Backup & History File Viewer (localStorage)
// ============================================================================
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const KEY_LIVE_HISTORY = "shm_live_history_v1";
const KEY_BACKUPS = "shm_backups_v1";
const KEY_LAST_BACKUP = "shm_last_backup_ts_v1";

let selectedBackupId = null;

function loadJSONStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (parsed === null || parsed === undefined) return fallback;
    if (Array.isArray(fallback) && !Array.isArray(parsed)) return fallback;
    return parsed;
  } catch (_) {
    return fallback;
  }
}

function saveJSONStorage(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch (_) {}
}

function recordHistoryEntry(message, type = "info", dateObj = new Date()) {
  const list = loadJSONStorage(KEY_LIVE_HISTORY, []);
  list.push({
    ts: dateObj.getTime(),
    timeStr: dateObj.toLocaleString("th-TH"),
    message,
    type,
    predClass: state.predClass,
    confidence: Math.round(state.confidence * 100),
    anomalyScore: Number(state.anomalyScore.toFixed(2)),
    peakFreq: Number(state.peakFreq.toFixed(2)),
    source: state.sourceMode,
  });
  if (list.length > 500) list.shift();
  saveJSONStorage(KEY_LIVE_HISTORY, list);
  updateBackupStatsUI();
}

function createBackupNow(isAuto = false) {
  const live = loadJSONStorage(KEY_LIVE_HISTORY, []);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const dateTag = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
  const fileName = `shm_backup_${dateTag}.json`;

  const entries = live.length > 0 ? live : [{
    ts: now.getTime(),
    timeStr: now.toLocaleString("th-TH"),
    message: `บันทึกสถานะอัตโนมัติ (${state.predClass})`,
    type: "info",
    predClass: state.predClass,
    confidence: Math.round(state.confidence * 100),
    anomalyScore: Number(state.anomalyScore.toFixed(2)),
    peakFreq: Number(state.peakFreq.toFixed(2)),
    source: state.sourceMode,
  }];

  const alertCount = entries.filter((e) => e.type === "danger" || e.type === "warn").length;
  const backups = loadJSONStorage(KEY_BACKUPS, []);
  const newBackup = {
    id: `bk_${now.getTime()}`,
    fileName,
    createdAt: now.getTime(),
    createdAtStr: now.toLocaleString("th-TH"),
    mode: isAuto ? "อัตโนมัติ (ครบ 3 วัน)" : "สำรองด้วยตนเอง",
    recordCount: entries.length,
    alertCount,
    records: entries,
  };

  backups.unshift(newBackup);
  if (backups.length > 30) backups.pop();
  saveJSONStorage(KEY_BACKUPS, backups);
  saveJSONStorage(KEY_LIVE_HISTORY, []);
  localStorage.setItem(KEY_LAST_BACKUP, String(now.getTime()));

  renderBackupList();
  updateBackupStatsUI();
  viewBackupFile(newBackup.id, false);
  return newBackup;
}

function checkThreeDayAutoBackup() {
  let lastTs = Number(localStorage.getItem(KEY_LAST_BACKUP) || 0);
  const now = Date.now();
  if (!lastTs) {
    localStorage.setItem(KEY_LAST_BACKUP, String(now));
    lastTs = now;
  }
  if (now - lastTs >= THREE_DAYS_MS) {
    createBackupNow(true);
  }
  updateBackupStatsUI();
}

function updateBackupStatsUI() {
  const live = loadJSONStorage(KEY_LIVE_HISTORY, []);
  const backups = loadJSONStorage(KEY_BACKUPS, []);
  const lastTs = Number(localStorage.getItem(KEY_LAST_BACKUP) || Date.now());

  $("bk-pending-count").textContent = `${live.length} รายการ`;
  $("bk-total-files").textContent = `${backups.length} ไฟล์`;
  $("bk-last-time").textContent = backups.length > 0 ? backups[0].createdAtStr : "ยังไม่เคยแบ็คอัพ";

  const remainMs = Math.max(0, THREE_DAYS_MS - (Date.now() - lastTs));
  const remainDays = Math.floor(remainMs / (24 * 60 * 60 * 1000));
  const remainHours = Math.floor((remainMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
  $("bk-next-time").textContent = remainMs === 0 ? "ถึงกำหนดแล้ว" : `อีก ${remainDays} วัน ${remainHours} ชม.`;
}

function renderBackupList() {
  const backups = loadJSONStorage(KEY_BACKUPS, []);
  const listEl = $("backup-file-list");
  if (backups.length === 0) {
    listEl.innerHTML = `<div class="empty-state">ยังไม่มีไฟล์แบ็คอัพ กดปุ่ม "แบ็คอัพเก็บไว้ตอนนี้เลย" เพื่อทดลองสร้างไฟล์แรก</div>`;
    return;
  }

  listEl.innerHTML = backups.map((bk) => {
    const sizeKb = (JSON.stringify(bk).length / 1024).toFixed(1);
    const activeCls = bk.id === selectedBackupId ? "selected" : "";
    return `
      <div class="backup-file-item ${activeCls}">
        <div class="backup-file-meta">
          <span class="backup-file-name">📄 ${bk.fileName}</span>
          <span class="backup-file-info">${bk.createdAtStr} &bull; ${bk.recordCount} รายการ &bull; แจ้งเตือน ${bk.alertCount} ครั้ง &bull; ${sizeKb} KB (${bk.mode})</span>
        </div>
        <div class="backup-file-actions">
          <button class="btn btn-sm btn-primary" onclick="viewBackupFile('${bk.id}')">👁️ ดูข้อมูล</button>
          <button class="btn btn-sm btn-outline" onclick="downloadBackupById('${bk.id}', 'json')" title="ดาวน์โหลดไฟล์ JSON">⬇️ JSON</button>
          <button class="btn btn-sm btn-outline" onclick="downloadBackupById('${bk.id}', 'csv')" title="ดาวน์โหลดไฟล์ CSV">⬇️ CSV</button>
          <button class="btn btn-sm btn-outline" onclick="deleteBackupFile('${bk.id}')" title="ลบไฟล์นี้">🗑️</button>
        </div>
      </div>
    `;
  }).join("");
}

function switchBackupSubTab(name) {
  document.querySelectorAll(".subtab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.subtab === name);
  });
  document.querySelectorAll(".subtab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `bk-sub-${name}`);
  });
}

function viewBackupFile(id, openTab = true) {
  const backups = loadJSONStorage(KEY_BACKUPS, []);
  const bk = backups.find((b) => b.id === id);
  if (!bk) return;

  selectedBackupId = id;
  renderBackupList();
  if (openTab) switchBackupSubTab("viewer");

  $("viewer-title").textContent = `📄 ${bk.fileName}`;
  $("viewer-subtitle").textContent = `บันทึกเมื่อ ${bk.createdAtStr} | จำนวน ${bk.recordCount} รายการ (${bk.mode})`;
  $("btn-dl-json").disabled = false;
  $("btn-dl-csv").disabled = false;

  const tbody = $("viewer-table-body");
  tbody.innerHTML = bk.records.slice().reverse().map((r) => `
    <tr>
      <td style="font-family:var(--font-mono); font-size:0.78rem;">${r.timeStr}</td>
      <td>${r.message}</td>
      <td style="font-family:var(--font-mono);">${r.peakFreq} Hz</td>
      <td style="font-family:var(--font-mono);">${r.confidence}%</td>
      <td style="font-family:var(--font-mono);">${r.anomalyScore}</td>
    </tr>
  `).join("");
}

function deleteBackupFile(id) {
  const backups = loadJSONStorage(KEY_BACKUPS, []).filter((b) => b.id !== id);
  saveJSONStorage(KEY_BACKUPS, backups);
  if (selectedBackupId === id) {
    selectedBackupId = null;
    $("viewer-title").textContent = "ดูข้อมูลในไฟล์แบ็คอัพ";
    $("viewer-subtitle").textContent = "คลิกปุ่ม \"ดูข้อมูล\" จากรายการไฟล์ด้านซ้ายเพื่อเปิดอ่าน";
    $("viewer-table-body").innerHTML = `<tr><td colspan="5" style="text-align:center; color: var(--text-muted);">ยังไม่ได้เลือกไฟล์</td></tr>`;
    $("btn-dl-json").disabled = true;
    $("btn-dl-csv").disabled = true;
  }
  renderBackupList();
  updateBackupStatsUI();
}

function triggerBackupDownload(bk, format) {
  if (!bk) return;
  let content = "";
  let mime = "application/json";
  let ext = "json";

  if (format === "csv") {
    const pad = (n) => String(n).padStart(2, "0");
    const header = "Date,Time,Message,Class,Confidence(%),AnomalyScore,PeakFreq(Hz),Source\n";
    const rows = bk.records.map((r) => {
      const d = r.ts ? new Date(r.ts) : new Date();
      const dateVal = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const timeVal = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      return `="${dateVal}",="${timeVal}","${String(r.message).replace(/"/g, '""')}","${r.predClass}",${r.confidence},${r.anomalyScore},${r.peakFreq},"${r.source}"`;
    }).join("\n");
    content = "\uFEFF" + header + rows;
    mime = "text/csv;charset=utf-8;";
    ext = "csv";
  } else {
    content = JSON.stringify(bk, null, 2);
  }

  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const outName = bk.fileName.replace(/\.json$/, `.${ext}`);
  a.href = url;
  a.download = outName;
  a.click();
  URL.revokeObjectURL(url);

  if (typeof addDownloadHistory === "function") {
    const counts = {};
    (bk.records || []).forEach((r) => {
      counts[r.predClass] = (counts[r.predClass] || 0) + 1;
    });
    const summary = Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(", ") || `${bk.recordCount} รายการ`;
    addDownloadHistory(`ไฟล์ .${ext.toUpperCase()}`, outName, summary);
  }
}

function downloadBackupById(id, format) {
  const bk = loadJSONStorage(KEY_BACKUPS, []).find((b) => b.id === id);
  triggerBackupDownload(bk, format);
}

function downloadSelectedBackup(format) {
  if (!selectedBackupId) return;
  downloadBackupById(selectedBackupId, format);
}

$("btn-backup-now").addEventListener("click", () => {
  const bk = createBackupNow(false);
  addLog(`💾 สำรองข้อมูลเก็บในเว็บสำเร็จ (${bk.fileName})`, "info");
});

$("btn-backup-dl-json").addEventListener("click", () => {
  const bk = createBackupNow(false);
  triggerBackupDownload(bk, "json");
  addLog(`📥 สำรองและดาวน์โหลดไฟล์ ${bk.fileName} เรียบร้อย`, "info");
});

$("btn-backup-dl-csv").addEventListener("click", () => {
  const bk = createBackupNow(false);
  triggerBackupDownload(bk, "csv");
  addLog(`📥 สำรองและดาวน์โหลดไฟล์ CSV เรียบร้อย`, "info");
});

$("btn-quick-backup").addEventListener("click", () => {
  const bk = createBackupNow(false);
  triggerBackupDownload(bk, "json");
  addLog(`💾 แบ็คอัพทันทีสำเร็จ: ${bk.fileName} (${bk.recordCount} รายการ)`, "info");
  showToast(`💾 แบ็คอัพและดาวน์โหลด ${bk.fileName} แล้ว`);
});

$("btn-dl-json").addEventListener("click", () => downloadSelectedBackup("json"));
$("btn-dl-csv").addEventListener("click", () => downloadSelectedBackup("csv"));
$("btn-clear-all-backups").addEventListener("click", () => {
  saveJSONStorage(KEY_BACKUPS, []);
  selectedBackupId = null;
  renderBackupList();
  updateBackupStatsUI();
  $("viewer-table-body").innerHTML = `<tr><td colspan="5" style="text-align:center; color: var(--text-muted);">ยังไม่ได้เลือกไฟล์</td></tr>`;
  $("btn-dl-json").disabled = true;
  $("btn-dl-csv").disabled = true;
});

// Periodic live preview stream for Backup/Training tab (every 400 ms)
const livePreviewRows = [];
setInterval(() => {
  const tbody = $("live-backup-preview-body");
  if (!tbody) return;

  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

  livePreviewRows.unshift({
    timeStr,
    predClass: state.predClass,
    ax: state.imu.ax.toFixed(2),
    ay: state.imu.ay.toFixed(2),
    az: state.imu.az.toFixed(2),
    gx: state.imu.gx.toFixed(1),
    gy: state.imu.gy.toFixed(1),
    gz: state.imu.gz.toFixed(1),
    peakFreq: state.peakFreq.toFixed(2),
    anom: state.anomalyScore.toFixed(2),
    isAlert: state.alertLevel === 3,
  });
  if (livePreviewRows.length > 8) livePreviewRows.pop();

  tbody.innerHTML = livePreviewRows.map((r) => `
    <tr>
      <td style="font-family:var(--font-mono);font-size:0.76rem;">${r.timeStr}</td>
      <td><span class="badge ${r.isAlert ? "" : "badge-info"}">${r.predClass}</span></td>
      <td style="font-family:var(--font-mono);font-size:0.76rem;">${r.ax} / ${r.ay} / ${r.az}</td>
      <td style="font-family:var(--font-mono);font-size:0.76rem;">${r.gx} / ${r.gy} / ${r.gz}</td>
      <td style="font-family:var(--font-mono);">${r.peakFreq}</td>
      <td style="font-family:var(--font-mono);">${r.anom}</td>
    </tr>
  `).join("");
}, 400);

// Periodic telemetry snapshot every 15 seconds & 3-day schedule check every 60 seconds
setInterval(() => {
  recordHistoryEntry(`บันทึกสถานะ (${state.predClass})`, state.alertLevel === 3 ? "danger" : "info");
}, 15000);
setInterval(checkThreeDayAutoBackup, 60000);

// ============================================================================
// Training Dataset Recorder (Raw 6-Axis IMU for Future Model Training)
// ============================================================================
const KEY_TRAINING_DATA = "shm_training_dataset_v1";
let trainRecording = false;
let trainStartTime = 0;
let trainingSamples = loadJSONStorage(KEY_TRAINING_DATA, []);

function updateTrainingUI() {
  const count = trainingSamples.length;
  $("train-sample-count").textContent = `${count.toLocaleString()} ตัวอย่าง`;
  $("train-duration").textContent = `${(count / SAMPLE_RATE_HZ).toFixed(1)} วินาที`;
  $("btn-export-train-csv").disabled = count === 0;
  $("btn-export-train-ei").disabled = count === 0;
  if ($("btn-export-train-py")) $("btn-export-train-py").disabled = count === 0;
  if (typeof updateTfjsWindowCount === "function") updateTfjsWindowCount();
}

function recordTrainingSample(imu) {
  if (!trainRecording) return;
  const selectedLabel = $("train-label-select").value;
  const label = selectedLabel === "AUTO" ? state.predClass : selectedLabel;
  const relMs = trainingSamples.length * (1000 / SAMPLE_RATE_HZ);

  trainingSamples.push({
    timestamp: Math.round(relMs),
    ax: Number(imu.ax.toFixed(4)),
    ay: Number(imu.ay.toFixed(4)),
    az: Number(imu.az.toFixed(4)),
    gx: Number(imu.gx.toFixed(4)),
    gy: Number(imu.gy.toFixed(4)),
    gz: Number(imu.gz.toFixed(4)),
    label,
  });

  if (trainingSamples.length > 15000) {
    trainingSamples.shift();
  }
  if (trainingSamples.length % 10 === 0) {
    updateTrainingUI();
  }
}

$("btn-toggle-train-rec").addEventListener("click", () => {
  trainRecording = !trainRecording;
  if (trainRecording) {
    trainStartTime = Date.now();
    $("btn-toggle-train-rec").textContent = "⏹️ หยุดเก็บข้อมูลเทรน";
    $("train-rec-badge").textContent = "กำลังบันทึก 50 Hz...";
    $("train-rec-badge").className = "badge badge-success";
    addLog(`🔴 เริ่มเก็บข้อมูลดิบ 6 แกนสำหรับเทรนโมเดล (Label: ${$("train-label-select").value})`, "info");
  } else {
    saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
    activeRecClass = null;
    $("btn-toggle-train-rec").textContent = "🔴 เริ่มเก็บข้อมูลเทรน (50 Hz)";
    $("train-rec-badge").textContent = "หยุดบันทึกแล้ว";
    $("train-rec-badge").className = "badge badge-muted";
    updateTrainingUI();
    if (typeof renderClassManager === "function") renderClassManager();
    addLog(`⏹️ หยุดเก็บข้อมูลเทรน (รวม ${trainingSamples.length} ตัวอย่าง)`, "info");
  }
});

$("btn-clear-train-data").addEventListener("click", () => {
  trainRecording = false;
  trainingSamples = [];
  saveJSONStorage(KEY_TRAINING_DATA, []);
  $("btn-toggle-train-rec").textContent = "🔴 เริ่มเก็บข้อมูลเทรน (50 Hz)";
  $("train-rec-badge").textContent = "ไม่ได้บันทึก";
  $("train-rec-badge").className = "badge badge-muted";
  updateTrainingUI();
});

// 1. Edge Impulse CSV (ไม่มีคอลัมน์ label, timestamp เริ่ม 0 ms, ตั้งชื่อไฟล์เป็น <Label>.<id>.csv เพื่อให้อัปโหลดเข้า Edge Impulse ได้ทันที)
$("btn-export-train-csv").addEventListener("click", () => {
  if (trainingSamples.length === 0) return;
  saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
  const header = "timestamp,ax,ay,az,gx,gy,gz\n";
  const rows = trainingSamples.map((s, idx) =>
    `${idx * (1000 / SAMPLE_RATE_HZ)},${s.ax},${s.ay},${s.az},${s.gx},${s.gy},${s.gz}`
  ).join("\n");
  const blob = new Blob([header + rows], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const selected = $("train-label-select").value;
  const labelTag = selected === "AUTO" ? (trainingSamples[trainingSamples.length - 1].label || "ค่อนข้างปกติ") : selected;
  const outName = `${labelTag}.${Date.now()}.csv`;
  a.href = url;
  a.download = outName;
  a.click();
  URL.revokeObjectURL(url);
  if (typeof addDownloadHistory === "function") addDownloadHistory("Edge Impulse CSV", outName, `${trainingSamples.length} ตัวอย่าง (50 Hz)`);
});

// 2. Python / Excel CSV (มีคอลัมน์ label สำหรับวิเคราะห์หรือเทรนใน Python)
if ($("btn-export-train-py")) {
  $("btn-export-train-py").addEventListener("click", () => {
    if (trainingSamples.length === 0) return;
    saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
    const header = "timestamp,ax,ay,az,gx,gy,gz,label\n";
    const rows = trainingSamples.map((s, idx) =>
      `${idx * (1000 / SAMPLE_RATE_HZ)},${s.ax},${s.ay},${s.az},${s.gx},${s.gy},${s.gz},${s.label}`
    ).join("\n");
    const blob = new Blob([header + rows], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const labelTag = $("train-label-select").value === "AUTO" ? "mixed" : $("train-label-select").value;
    a.href = url;
    a.download = `shm_python_${labelTag}_${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  });
}

$("btn-export-train-ei").addEventListener("click", () => {
  if (trainingSamples.length === 0) return;
  saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
  const eiPayload = {
    protected: {
      ver: "v1",
      alg: "none",
      iat: Math.floor(Date.now() / 1000),
    },
    signature: "00",
    payload: {
      device_name: "arduino-uno-q",
      device_type: "ARDUINO_UNO_Q",
      interval_ms: 1000 / SAMPLE_RATE_HZ,
      sensors: [
        { name: "ax", units: "m/s2" },
        { name: "ay", units: "m/s2" },
        { name: "az", units: "m/s2" },
        { name: "gx", units: "deg/s" },
        { name: "gy", units: "deg/s" },
        { name: "gz", units: "deg/s" },
      ],
      values: trainingSamples.map((s) => [s.ax, s.ay, s.az, s.gx, s.gy, s.gz]),
    },
  };
  const blob = new Blob([JSON.stringify(eiPayload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const labelTag = $("train-label-select").value === "AUTO" ? "dataset" : $("train-label-select").value;
  const outName = `${labelTag}.ei_${Date.now()}.json`;
  a.href = url;
  a.download = outName;
  a.click();
  URL.revokeObjectURL(url);
  if (typeof addDownloadHistory === "function") addDownloadHistory("Edge Impulse JSON", outName, `${trainingSamples.length} ตัวอย่าง (50 Hz)`);
});

// ============================================================================
// Toast Notification & USGS Earthquake Open Data (Haversine Formula)
// ============================================================================
function showToast(msg) {
  const container = $("toast-container");
  if (!container) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeBearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
            Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function bearingToThaiDir(deg) {
  const dirs = ["เหนือ", "ตะวันออกเฉียงเหนือ", "ตะวันออก", "ตะวันออกเฉียงใต้", "ใต้", "ตะวันตกเฉียงใต้", "ตะวันตก", "ตะวันตกเฉียงเหนือ"];
  return dirs[Math.round(deg / 45) % 8];
}

let allEqRows = [];
let activeEqFilter = "ALL";
const customEqSources = [];

function renderCustomEqSources() {
  const wrap = $("eq-custom-sources-list");
  if (!wrap) return;
  wrap.innerHTML = customEqSources.map((src, idx) => `
    <span class="badge badge-mono" style="display:inline-flex;align-items:center;gap:6px;">
      ${src.name}
      <button onclick="removeCustomEqSource(${idx})" style="background:none;border:none;color:#f87171;cursor:pointer;font-weight:700;">&times;</button>
    </span>
  `).join("");
}

function removeCustomEqSource(idx) {
  customEqSources.splice(idx, 1);
  renderCustomEqSources();
  fetchEarthquakes();
}

let eqMap = null;
let eqLayerGroup = null;

function initEqWorldMap(stLat, stLon) {
  const mapEl = $("eq-world-map");
  if (!mapEl) return false;
  if (typeof window.L === "undefined") {
    mapEl.innerHTML = `<div class="empty-state">ไม่สามารถโหลด Leaflet ได้</div>`;
    return false;
  }
  if (!eqMap) {
    eqMap = L.map("eq-world-map", { worldCopyJump: true, minZoom: 2, maxZoom: 12 }).setView([stLat, stLon], 4);

    // เส้นละติจูด-ลองจิจูด (Graticule Grid)
    const gridLayer = L.layerGroup().addTo(eqMap);
    for (let lat = -60; lat <= 60; lat += 30) {
      L.polyline([[lat, -180], [lat, 180]], { color: "rgba(56, 189, 248, 0.14)", weight: 1, dashArray: "3,4", interactive: false }).addTo(gridLayer);
    }
    for (let lon = -180; lon <= 180; lon += 30) {
      L.polyline([[-80, lon], [80, lon]], { color: "rgba(56, 189, 248, 0.14)", weight: 1, dashArray: "3,4", interactive: false }).addTo(gridLayer);
    }

    // ชั้นแผนที่จริงแบบเดียวกับ EarthquakeTMD (Google Terrain + ภาษาท้องถิ่น ไม่ติด 403/API Key)
    let fallbackAdded = false;
    const tileLayer = L.tileLayer("https://mt1.google.com/vt/lyrs=p&x={x}&y={y}&z={z}", {
      attribution: "&copy; Google Maps &bull; EarthquakeTMD Style",
      maxZoom: 18,
    }).addTo(eqMap);

    // แสดงโมเดลแผนที่ Vector เฉพาะกรณีที่โหลดแผนที่จริงไม่ได้ (ออฟไลน์) เพื่อไม่ให้เส้นขอบทับซ้อนกัน
    tileLayer.on("tileerror", () => {
      if (fallbackAdded || typeof WORLD_VECTOR_GEOJSON === "undefined") return;
      fallbackAdded = true;
      L.geoJSON(WORLD_VECTOR_GEOJSON, {
        style: (feature) => feature.properties && feature.properties.highlight
          ? { color: "#38bdf8", weight: 1.5, fillColor: "#123c58", fillOpacity: 0.65 }
          : { color: "#1d4e6e", weight: 1, fillColor: "#0a1f30", fillOpacity: 0.65 },
      }).addTo(eqMap);
    });

    eqLayerGroup = L.layerGroup().addTo(eqMap);
  }
  return true;
}

function focusEqOnMap(lat, lon) {
  if (eqMap) {
    eqMap.setView([lat, lon], 5, { animate: true });
  }
}

function drawEqRadar(rows) {
  const stLat = Number($("eq-lat").value || 13.503);
  const stLon = Number($("eq-lon").value || 102.185);
  if (!initEqWorldMap(stLat, stLon) || !eqLayerGroup) return;

  eqLayerGroup.clearLayers();

  // วงรัศมี 500 km, 1,500 km และ 3,000 km รอบสถานี
  [
    { r: 500000, color: "#10b981", op: 0.05 },
    { r: 1500000, color: "#f59e0b", op: 0.03 },
    { r: 3000000, color: "#38bdf8", op: 0.02 },
  ].forEach((ring) => {
    L.circle([stLat, stLon], {
      radius: ring.r,
      color: ring.color,
      weight: 1.1,
      dashArray: "4, 6",
      fillColor: ring.color,
      fillOpacity: ring.op,
    }).addTo(eqLayerGroup);
  });

  // จุดตำแหน่งสถานีตรวจวัด / ตำแหน่งของเรา
  L.circleMarker([stLat, stLon], {
    radius: 7,
    color: "#ffffff",
    weight: 2,
    fillColor: "#10b981",
    fillOpacity: 1,
  }).bindPopup(`<strong>📍 สถานีตรวจวัด / ตำแหน่งของคุณ</strong><br>${stLat.toFixed(3)}, ${stLon.toFixed(3)}`).addTo(eqLayerGroup);

  // พล็อตจุดแผ่นดินไหวบนแผนที่โลก (สูงสุด 80 จุด)
  rows.slice(0, 80).forEach((r) => {
    if (r.lat === undefined || r.lon === undefined) return;
    const color = r.mag >= 5.0 ? "#ef4444" : (r.mag >= 4.0 ? "#f59e0b" : "#38bdf8");
    L.circleMarker([r.lat, r.lon], {
      radius: Math.max(4, r.mag * 1.6),
      color,
      weight: 1.5,
      fillColor: color,
      fillOpacity: 0.65,
    }).bindPopup(
      `<strong>${r.source} &bull; M ${r.mag.toFixed(1)}</strong><br>${r.place}<br>ห่างจากเรา: <strong>${Math.round(r.dist).toLocaleString()} km</strong> (${r.dir})<br>ลึก: ${r.depth.toFixed(1)} km`
    ).addTo(eqLayerGroup);
  });
}

function renderEqView() {
  let filtered = allEqRows;
  if (activeEqFilter === "TMD") filtered = allEqRows.filter((r) => r.source === "TMD");
  else if (activeEqFilter === "USGS") filtered = allEqRows.filter((r) => r.source === "USGS");
  else if (activeEqFilter === "EMSC") filtered = allEqRows.filter((r) => r.source === "EMSC");
  else if (activeEqFilter === "NEAR") filtered = allEqRows.filter((r) => r.dist <= 1500);

  $("eq-total-count").textContent = `${filtered.length} เหตุการณ์`;
  $("eq-nearest-dist").textContent = filtered.length ? `${Math.round(filtered[0].dist).toLocaleString()} km` : "-";
  const maxMag = filtered.length ? Math.max(...filtered.map((r) => r.mag)) : 0;
  $("eq-max-mag").textContent = filtered.length ? `M ${maxMag.toFixed(1)}` : "-";
  if ($("eq-swave-eta")) {
    const sWaveSec = filtered.length ? Math.round(filtered[0].dist / 3.5) : 0;
    $("eq-swave-eta").textContent = filtered.length ? `~${Math.floor(sWaveSec / 60)} นาที ${sWaveSec % 60} วิ` : "-";
  }

  drawEqRadar(filtered);

  $("eq-table-body").innerHTML = filtered.slice(0, 30).map((r) => {
    const nearRisk = r.dist < 600 && r.mag >= 4.5;
    const badgeHtml = nearRisk
      ? `<span class="badge" style="background:rgba(239,68,68,0.2);color:#f87171;">เฝ้าระวังใกล้เรา</span>`
      : `<span class="badge badge-success">ปกติ (ระยะไกล)</span>`;
    const srcCls = r.source === "USGS" ? "badge-info" : "badge-mono";
    return `
      <tr onclick="focusEqOnMap(${r.lat}, ${r.lon})" style="cursor:pointer;" title="คลิกเพื่อดูตำแหน่งบนแผนที่โลก">
        <td><span class="badge ${srcCls}">${r.source}</span></td>
        <td style="font-family:var(--font-mono);font-size:0.76rem;">${r.time}</td>
        <td><strong>M ${r.mag.toFixed(1)}</strong></td>
        <td>${r.place}</td>
        <td style="font-family:var(--font-mono);">${Math.round(r.dist).toLocaleString()} km <small style="color:var(--text-muted);">(${r.dir})</small></td>
        <td>${badgeHtml}</td>
      </tr>
    `;
  }).join("") || `<tr><td colspan="6" style="text-align:center;color:var(--text-muted);">ไม่พบเหตุการณ์ในเงื่อนไขที่เลือก</td></tr>`;
}

async function fetchEarthquakes() {
  const stLat = Number($("eq-lat").value || 13.503);
  const stLon = Number($("eq-lon").value || 102.185);
  const badge = $("eq-status-badge");
  badge.textContent = "กำลังดึงข้อมูลหลายแหล่ง...";
  badge.className = "badge badge-info";

  const combined = [];
  const activeSources = [];

  // 0. Fetch TMD Thailand (กองเฝ้าระวังแผ่นดินไหว กรมอุตุนิยมวิทยา)
  const tmdUrls = [
    "https://earthquake.tmd.go.th/feed/rss_tmd.xml",
    "https://api.allorigins.win/raw?url=https://earthquake.tmd.go.th/feed/rss_tmd.xml",
  ];
  for (const tmdUrl of tmdUrls) {
    try {
      const res = await fetch(tmdUrl);
      if (!res.ok) continue;
      const xmlText = await res.text();
      if (!xmlText.includes("<item")) continue;
      const doc = new DOMParser().parseFromString(xmlText, "text/xml");
      const items = Array.from(doc.querySelectorAll("item"));
      items.forEach((it) => {
        const getTag = (names) => {
          for (const n of names) {
            const el = it.getElementsByTagName(n)[0];
            if (el && el.textContent) return el.textContent.trim();
          }
          return "";
        };
        const lat = parseFloat(getTag(["geo:lat", "lat"]));
        const lon = parseFloat(getTag(["geo:long", "long", "lon"]));
        if (Number.isNaN(lat) || Number.isNaN(lon)) return;
        const mag = parseFloat(getTag(["tmd:magnitude", "magnitude"])) || 0;
        const depth = parseFloat(getTag(["tmd:depth", "depth"])) || 10;
        const title = getTag(["title"]) || "เหตุการณ์ในไทย/ใกล้เคียง (TMD)";
        const pub = getTag(["pubDate", "tmd:time"]);
        const ts = pub ? new Date(pub).getTime() : Date.now();
        combined.push({
          source: "TMD",
          ts: Number.isNaN(ts) ? Date.now() : ts,
          time: Number.isNaN(ts) ? pub : new Date(ts).toLocaleString("th-TH"),
          mag,
          place: title,
          depth,
          lat,
          lon,
        });
      });
      if (items.length > 0) {
        activeSources.push("TMD");
        break;
      }
    } catch (_) {}
  }

  // 1. Fetch USGS
  try {
    const res = await fetch("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson");
    if (res.ok) {
      const data = await res.json();
      (data.features || []).forEach((f) => {
        const [lon, lat, depth] = f.geometry.coordinates;
        combined.push({
          source: "USGS",
          ts: f.properties.time,
          time: new Date(f.properties.time).toLocaleString("th-TH"),
          mag: Number(f.properties.mag || 0),
          place: f.properties.place || "-",
          depth: Number(depth || 0),
          lat,
          lon,
        });
      });
      activeSources.push("USGS");
    }
  } catch (_) {}

  // 2. Fetch EMSC (SeismicPortal)
  try {
    const res = await fetch("https://www.seismicportal.eu/fdsnws/event/1/query?format=json&limit=40&minmag=2.5");
    if (res.ok) {
      const data = await res.json();
      (data.features || []).forEach((f) => {
        const [lon, lat, depth] = f.geometry.coordinates;
        const p = f.properties || {};
        const ts = p.time ? new Date(p.time).getTime() : Date.now();
        combined.push({
          source: "EMSC",
          ts,
          time: new Date(ts).toLocaleString("th-TH"),
          mag: Number(p.mag || 0),
          place: p.flynn_region || p.place || "Regional Event",
          depth: Number(depth || 0),
          lat,
          lon,
        });
      });
      activeSources.push("EMSC");
    }
  } catch (_) {}

  // 3. Fetch Custom GeoJSON Sources added by User
  for (const src of customEqSources) {
    try {
      const res = await fetch(src.url);
      if (res.ok) {
        const data = await res.json();
        (data.features || []).forEach((f) => {
          const [lon, lat, depth] = f.geometry.coordinates;
          const p = f.properties || {};
          const ts = p.time ? new Date(p.time).getTime() : Date.now();
          combined.push({
            source: src.name,
            ts,
            time: new Date(ts).toLocaleString("th-TH"),
            mag: Number(p.mag || 0),
            place: p.place || p.flynn_region || src.name,
            depth: Number(depth || 0),
            lat,
            lon,
          });
        });
        activeSources.push(src.name);
      }
    } catch (_) {}
  }

  if (combined.length === 0) {
    badge.textContent = "โหมดออฟไลน์ (ข้อมูลตัวอย่าง)";
    badge.className = "badge badge-muted";
    [
      { source: "USGS", ts: Date.now() - 3600000, mag: 4.8, place: "Myanmar (ตัวอย่าง)", depth: 10, lat: 19.7, lon: 96.1 },
      { source: "EMSC", ts: Date.now() - 14400000, mag: 3.6, place: "Northern Thailand (ตัวอย่าง)", depth: 8, lat: 19.2, lon: 99.1 },
      { source: "USGS", ts: Date.now() - 43200000, mag: 5.4, place: "Andaman Sea (ตัวอย่าง)", depth: 24, lat: 11.4, lon: 94.2 },
    ].forEach((item) => {
      item.time = new Date(item.ts).toLocaleString("th-TH");
      combined.push(item);
    });
  } else {
    badge.textContent = `เชื่อมต่อแล้ว: ${activeSources.join(" + ")}`;
    badge.className = "badge badge-success";
  }

  allEqRows = combined.map((item) => {
    const dist = haversineKm(stLat, stLon, item.lat, item.lon);
    const bearing = computeBearingDeg(stLat, stLon, item.lat, item.lon);
    return { ...item, dist, bearing, dir: bearingToThaiDir(bearing) };
  }).sort((a, b) => a.dist - b.dist);

  renderEqView();
  if (activeSources.length > 0) showToast(`🌏 อัปเดตข้อมูลแผ่นดินไหวจาก ${activeSources.join(" + ")} สำเร็จ`);
}

document.querySelectorAll(".eq-filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".eq-filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    activeEqFilter = btn.dataset.src;
    renderEqView();
  });
});

if ($("btn-use-gps")) {
  $("btn-use-gps").addEventListener("click", () => {
    if (!("geolocation" in navigator)) {
      showToast("เบราว์เซอร์ไม่รองรับ GPS");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        $("eq-lat").value = pos.coords.latitude.toFixed(4);
        $("eq-lon").value = pos.coords.longitude.toFixed(4);
        if ($("eq-location-label")) $("eq-location-label").textContent = "ตำแหน่ง GPS ปัจจุบันของคุณ";
        showToast("📍 อัปเดตพิกัดจาก GPS ของคุณแล้ว");
        fetchEarthquakes();
      },
      () => showToast("⚠️ ไม่สามารถเข้าถึงตำแหน่ง GPS ได้ (ใช้พิกัดสถานีแทน)")
    );
  });
}

$("btn-fetch-eq").addEventListener("click", fetchEarthquakes);
$("eq-lat").addEventListener("change", fetchEarthquakes);
$("eq-lon").addEventListener("change", fetchEarthquakes);

if ($("btn-map-home")) {
  $("btn-map-home").addEventListener("click", () => {
    const stLat = Number($("eq-lat").value || 13.503);
    const stLon = Number($("eq-lon").value || 102.185);
    if (eqMap) eqMap.setView([stLat, stLon], 10, { animate: true });
  });
}

if ($("btn-map-world")) {
  $("btn-map-world").addEventListener("click", () => {
    const stLat = Number($("eq-lat").value || 13.503);
    const stLon = Number($("eq-lon").value || 102.185);
    if (eqMap) eqMap.setView([stLat, stLon], 3, { animate: true });
  });
}

if ($("btn-map-expand")) {
  $("btn-map-expand").addEventListener("click", () => {
    const layout = $("eq-main-layout");
    if (!layout) return;
    const expanded = layout.classList.toggle("map-is-expanded");
    $("btn-map-expand").textContent = expanded ? "⤡ ย่อขนาด" : "⤢ ขยายแผนที่";
    if (eqMap) setTimeout(() => eqMap.invalidateSize(), 260);
  });
}

if ($("btn-add-eq-source")) {
  $("btn-add-eq-source").addEventListener("click", () => {
    const url = $("eq-custom-url").value.trim();
    if (!url) return;
    let name = "CUSTOM";
    try {
      name = new URL(url).hostname.replace("www.", "").split(".")[0].toUpperCase();
    } catch (_) {}
    customEqSources.push({ name: `${name}-${customEqSources.length + 1}`, url });
    $("eq-custom-url").value = "";
    renderCustomEqSources();
    fetchEarthquakes();
  });
}

// ============================================================================
// Per-Case Folder / ZIP Backup & Download History
// ============================================================================
const KEY_DL_HISTORY = "shm_dl_history_v1";

function addDownloadHistory(formatLabel, targetName, caseSummary) {
  const list = loadJSONStorage(KEY_DL_HISTORY, []);
  list.unshift({
    timeStr: new Date().toLocaleString("th-TH"),
    format: formatLabel,
    name: targetName,
    summary: caseSummary,
  });
  if (list.length > 50) list.pop();
  saveJSONStorage(KEY_DL_HISTORY, list);
  renderDownloadHistory();
}

function renderDownloadHistory() {
  const tbody = $("dl-history-body");
  if (!tbody) return;
  const list = loadJSONStorage(KEY_DL_HISTORY, []);
  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">ยังไม่มีประวัติการดาวน์โหลด</td></tr>`;
    return;
  }
  tbody.innerHTML = list.map((item) => `
    <tr>
      <td style="font-family:var(--font-mono);font-size:0.76rem;">${item.timeStr}</td>
      <td><span class="badge badge-info">${item.format}</span></td>
      <td style="font-family:var(--font-mono);font-size:0.8rem;">${item.name}</td>
      <td style="font-size:0.8rem;">${item.summary}</td>
    </tr>
  `).join("");
}

if ($("btn-clear-dl-history")) {
  $("btn-clear-dl-history").addEventListener("click", () => {
    saveJSONStorage(KEY_DL_HISTORY, []);
    renderDownloadHistory();
  });
}

function buildPerCaseFiles() {
  const files = {};
  const counts = { "ปกติ": 0, "ค่อนข้างปกติ": 0, "เฝ้าระวัง": 0, "ผิดปกติ": 0 };

  // 1. Group raw 6-axis training samples by class
  CLASSES.forEach((cls) => {
    const rows = trainingSamples.filter((s) => s.label === cls);
    counts[cls] = rows.length;
    if (rows.length > 0) {
      const csvHeader = "timestamp,ax,ay,az,gx,gy,gz\n";
      const csvBody = rows.map((s, idx) =>
        `${idx * (1000 / SAMPLE_RATE_HZ)},${s.ax},${s.ay},${s.az},${s.gx},${s.gy},${s.gz}`
      ).join("\n");
      files[`${cls}/${cls}_edge_impulse.csv`] = csvHeader + csvBody;
      files[`${cls}/${cls}_raw.json`] = JSON.stringify(rows, null, 2);
    }
  });

  // 2. Group all history events by class + overall summary
  const live = loadJSONStorage(KEY_LIVE_HISTORY, []);
  const backups = loadJSONStorage(KEY_BACKUPS, []);
  const allEvents = [...live];
  backups.forEach((b) => (b.records || []).forEach((r) => allEvents.push(r)));

  const pad = (n) => String(n).padStart(2, "0");
  CLASSES.forEach((cls) => {
    const evs = allEvents.filter((e) => e.predClass === cls);
    if (evs.length > 0) {
      const hdr = "\uFEFFDate,Time,Message,Class,Confidence(%),AnomalyScore,PeakFreq(Hz)\n";
      const body = evs.map((r) => {
        const d = r.ts ? new Date(r.ts) : new Date();
        const dv = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const tv = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        return `="${dv}",="${tv}","${String(r.message).replace(/"/g, '""')}","${r.predClass}",${r.confidence},${r.anomalyScore},${r.peakFreq}`;
      }).join("\n");
      files[`${cls}/${cls}_events.csv`] = hdr + body;
    }
  });

  files["All_Events/all_events.json"] = JSON.stringify(allEvents, null, 2);
  const summaryText = CLASSES.map((c) => `${c}: ${counts[c]} raw samples`).join(", ");
  return { files, summaryText: `${summaryText} | Events: ${allEvents.length}` };
}

// Pure-JS Uncompressed ZIP Builder (zero dependencies)
function crc32Bytes(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBlob(filesMap) {
  const enc = new TextEncoder();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  Object.entries(filesMap).forEach(([path, content]) => {
    const nameBytes = enc.encode(path);
    const dataBytes = enc.encode(content);
    const crc = crc32Bytes(dataBytes);

    const lh = new ArrayBuffer(30);
    const lv = new DataView(lh);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);

    localChunks.push(new Uint8Array(lh), nameBytes, dataBytes);

    const ch = new ArrayBuffer(46);
    const cv = new DataView(ch);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);

    centralChunks.push(new Uint8Array(ch), nameBytes);
    offset += 30 + nameBytes.length + dataBytes.length;
  });

  let centralSize = 0;
  centralChunks.forEach((c) => (centralSize += c.length));

  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  const totalFiles = Object.keys(filesMap).length;
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, totalFiles, true);
  ev.setUint16(10, totalFiles, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  return new Blob([...localChunks, ...centralChunks, new Uint8Array(eocd)], { type: "application/zip" });
}

function downloadPerCaseZip() {
  const { files, summaryText } = buildPerCaseFiles();
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const zipName = `SHM_Backup_${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.zip`;

  const blob = createZipBlob(files);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = zipName;
  a.click();
  URL.revokeObjectURL(url);

  addDownloadHistory("ZIP แยกโฟลเดอร์ตามเคส", zipName, summaryText);
  showToast(`📦 ดาวน์โหลด ${zipName} แยกโฟลเดอร์ตามเคสแล้ว`);
}

if ($("btn-backup-zip")) {
  $("btn-backup-zip").addEventListener("click", downloadPerCaseZip);
}

if ($("btn-backup-folder")) {
  $("btn-backup-folder").addEventListener("click", async () => {
    if (!("showDirectoryPicker" in window)) {
      downloadPerCaseZip();
      return;
    }
    try {
      const rootHandle = await window.showDirectoryPicker({ mode: "readwrite" });
      const now = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const folderName = `SHM_Backup_${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
      const backupDir = await rootHandle.getDirectoryHandle(folderName, { create: true });

      const { files, summaryText } = buildPerCaseFiles();
      for (const [relPath, content] of Object.entries(files)) {
        const parts = relPath.split("/");
        let dir = backupDir;
        for (let i = 0; i < parts.length - 1; i++) {
          dir = await dir.getDirectoryHandle(parts[i], { create: true });
        }
        const fileHandle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(content);
        await writable.close();
      }

      addDownloadHistory("โฟลเดอร์แยกเคส (Folder)", folderName, summaryText);
      showToast(`📁 บันทึกโฟลเดอร์ ${folderName} แยกตามเคสสำเร็จ!`);
    } catch (err) {
      if (err && err.name !== "AbortError") {
        downloadPerCaseZip();
      }
    }
  });
}

// ============================================================================
// Teachable-Style Dynamic Class Manager + TensorFlow.js AI Trainer
// ============================================================================
const KEY_CUSTOM_CLASSES = "shm_custom_classes_v2";
let customClasses = loadJSONStorage(KEY_CUSTOM_CLASSES, [...CLASSES]);
let activeRecClass = null;

let tfTrainedModel = null;
let tfNormParams = null;
let trainedClasses = [...CLASSES];
let useTrainedTfModel = false;
let tfInferCounter = 0;
const TF_WIN_SIZE = 32;
const TF_WIN_STEP = 16;

function renderProbBars(clsList) {
  const wrap = $("prob-list");
  if (!wrap) return;
  const key = clsList.join("|");
  if (wrap.dataset.renderedKey === key) return;
  wrap.dataset.renderedKey = key;

  const colors = ["fill-green", "fill-blue", "fill-amber", "fill-red"];
  wrap.innerHTML = clsList.map((c, idx) => {
    const colorCls = c === "ปกติ" || c.toLowerCase().includes("idle") ? "fill-green"
      : c === "ค่อนข้างปกติ" || c.toLowerCase().includes("vib") ? "fill-blue"
      : c === "เฝ้าระวัง" ? "fill-amber"
      : c === "ผิดปกติ" || c.toLowerCase().includes("loose") ? "fill-red"
      : colors[idx % colors.length];
    return `
      <div class="prob-item">
        <span title="${c}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${c}</span>
        <div class="prob-bar-bg"><div id="bar-${c}" class="prob-bar ${colorCls}" style="width: 0%"></div></div>
        <span id="pct-${c}" class="prob-pct">0%</span>
      </div>
    `;
  }).join("");
}

function syncClassSelectDropdown() {
  const sel = $("train-label-select");
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = `<option value="AUTO">อัตโนมัติ (ตามสภาวะปัจจุบัน)</option>` +
    customClasses.map((c) => `<option value="${c}">${c}</option>`).join("");
  if (Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
}

function renderClassManager() {
  const listEl = $("tfjs-class-list");
  if (!listEl) return;
  syncClassSelectDropdown();

  listEl.innerHTML = customClasses.map((cls) => {
    const sampleCnt = trainingSamples.filter((s) => s.label === cls).length;
    const winCnt = sampleCnt >= TF_WIN_SIZE ? Math.floor((sampleCnt - TF_WIN_SIZE) / TF_WIN_STEP) + 1 : 0;
    const isRec = trainRecording && activeRecClass === cls;
    return `
      <div class="tfjs-class-row ${isRec ? "recording" : ""}" data-cls="${cls}">
        <div class="tfjs-class-info">
          <span class="tfjs-class-name">${cls}</span>
          <span class="tfjs-class-count">${sampleCnt} ตัวอย่าง (${winCnt} Windows)</span>
        </div>
        <div class="tfjs-class-actions">
          <button type="button" class="btn btn-sm ${isRec ? "btn-primary" : "btn-outline"}" onclick="toggleRecordForClass('${cls}')">
            ${isRec ? "⏹️ หยุดอัด" : "🔴 เก็บข้อมูล"}
          </button>
          <button type="button" class="btn btn-sm btn-outline" onclick="clearClassSamples('${cls}')" title="ล้างข้อมูลเฉพาะคลาสนี้">🧹</button>
          <button type="button" class="btn btn-sm btn-outline" onclick="removeCustomClass('${cls}')" title="ลบคลาสนี้">🗑️</button>
        </div>
      </div>
    `;
  }).join("");
}

function updateClassCountsOnly() {
  const listEl = $("tfjs-class-list");
  if (!listEl) return;
  const rows = listEl.querySelectorAll(".tfjs-class-row");
  if (rows.length !== customClasses.length) {
    renderClassManager();
    return;
  }
  rows.forEach((row) => {
    const cls = row.getAttribute("data-cls");
    const sampleCnt = trainingSamples.filter((s) => s.label === cls).length;
    const winCnt = sampleCnt >= TF_WIN_SIZE ? Math.floor((sampleCnt - TF_WIN_SIZE) / TF_WIN_STEP) + 1 : 0;
    const countEl = row.querySelector(".tfjs-class-count");
    if (countEl) countEl.textContent = `${sampleCnt} ตัวอย่าง (${winCnt} Windows)`;
  });
}

function toggleRecordForClass(clsName) {
  if (trainRecording && activeRecClass === clsName) {
    trainRecording = false;
    activeRecClass = null;
    saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
    $("btn-toggle-train-rec").textContent = "🔴 เริ่มเก็บข้อมูลเทรน (50 Hz)";
    $("train-rec-badge").textContent = "หยุดบันทึกแล้ว";
    $("train-rec-badge").className = "badge badge-muted";
    updateTrainingUI();
    renderClassManager();
    showToast(`⏹️ หยุดเก็บข้อมูลคลาส ${clsName}`);
  } else {
    activeRecClass = clsName;
    $("train-label-select").value = clsName;
    trainRecording = true;
    $("btn-toggle-train-rec").textContent = "⏹️ หยุดเก็บข้อมูลเทรน";
    $("train-rec-badge").textContent = `กำลังอัด: ${clsName}`;
    $("train-rec-badge").className = "badge badge-success";
    renderClassManager();
    showToast(`🔴 กำลังเก็บข้อมูลคลาส ${clsName}... (กดหยุดเมื่อพอใจ)`);
  }
}

function clearClassSamples(clsName) {
  trainingSamples = trainingSamples.filter((s) => s.label !== clsName);
  saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
  updateTrainingUI();
  renderClassManager();
}

function removeCustomClass(clsName) {
  if (customClasses.length <= 2) {
    showToast("⚠️ ต้องมีอย่างน้อย 2 คลาสขึ้นไป");
    return;
  }
  customClasses = customClasses.filter((c) => c !== clsName);
  saveJSONStorage(KEY_CUSTOM_CLASSES, customClasses);
  trainingSamples = trainingSamples.filter((s) => s.label !== clsName);
  saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
  updateTrainingUI();
  renderClassManager();
}

if ($("btn-add-class")) {
  $("btn-add-class").addEventListener("click", () => {
    const raw = ($("new-class-input").value || "").trim().replace(/[^a-zA-Z0-9_\-ก-ฮะ-์]/g, "_");
    if (!raw) return;
    if (customClasses.includes(raw)) {
      showToast("⚠️ มีชื่อคลาสนี้อยู่แล้ว");
      return;
    }
    customClasses.push(raw);
    saveJSONStorage(KEY_CUSTOM_CLASSES, customClasses);
    $("new-class-input").value = "";
    renderClassManager();
    showToast(`✅ เพิ่มคลาส "${raw}" แล้ว`);
  });
}

function extractSpectralFeaturesFromArrays(axArr, ayArr, azArr, gxArr, gyArr, gzArr) {
  const rmsAx = computeRMS(axArr);
  const rmsAy = computeRMS(ayArr);
  const azDyn = azArr.map((v) => v - 9.81);
  const rmsAz = computeRMS(azDyn);
  const rmsGx = computeRMS(gxArr);
  const rmsGy = computeRMS(gyArr);
  const rmsGz = computeRMS(gzArr);
  const { mags, peakFreq } = computeFFT(axArr);
  const specPower = mags.reduce((a, b) => a + b * b, 0);
  return [rmsAx, rmsAy, rmsAz, rmsGx, rmsGy, rmsGz, peakFreq, specPower];
}

function buildTrainingWindows() {
  const X = [];
  const y = [];
  const activeSet = new Set();

  // Group contiguous runs per class so windows never cross between classes
  customClasses.forEach((cls) => {
    const clsSamples = trainingSamples.filter((s) => s.label === cls);
    if (clsSamples.length >= TF_WIN_SIZE) {
      activeSet.add(cls);
    }
  });

  const activeList = customClasses.filter((c) => activeSet.has(c));
  activeList.forEach((cls, clsIdx) => {
    const clsSamples = trainingSamples.filter((s) => s.label === cls);
    for (let i = 0; i + TF_WIN_SIZE <= clsSamples.length; i += TF_WIN_STEP) {
      const slice = clsSamples.slice(i, i + TF_WIN_SIZE);
      const feats = extractSpectralFeaturesFromArrays(
        slice.map((s) => s.ax),
        slice.map((s) => s.ay),
        slice.map((s) => s.az),
        slice.map((s) => s.gx),
        slice.map((s) => s.gy),
        slice.map((s) => s.gz)
      );
      X.push(feats);
      y.push(clsIdx);
    }
  });

  return { X, y, activeList };
}

function updateTfjsWindowCount() {
  const el = $("tfjs-window-count");
  if (!el) return;
  const { X } = buildTrainingWindows();
  el.textContent = `${X.length} Windows`;
  updateClassCountsOnly();
}

function drawTfjsChart(accHist, lossHist) {
  const canvas = $("tfjs-chart");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
  ctx.lineWidth = 1;
  [0.25, 0.5, 0.75].forEach((r) => {
    ctx.beginPath(); ctx.moveTo(0, h * r); ctx.lineTo(w, h * r); ctx.stroke();
  });

  if (accHist.length < 2) return;
  const plot = (arr, color, maxVal) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    arr.forEach((v, idx) => {
      const x = (idx / Math.max(1, arr.length - 1)) * (w - 20) + 10;
      const norm = Math.min(1, Math.max(0, v / maxVal));
      const y = h - 14 - norm * (h - 28);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };

  plot(accHist, "#10b981", 1.0);
  plot(lossHist, "#f59e0b", Math.max(1.5, ...lossHist));
}

function runTfjsLiveInference() {
  if (!tfTrainedModel || !tfNormParams || typeof tf === "undefined" || trainedClasses.length === 0) return;
  try {
    const n = TF_WIN_SIZE;
    const feats = extractSpectralFeaturesFromArrays(
      state.bufAx.slice(-n),
      state.bufAy.slice(-n),
      state.bufAz.slice(-n),
      state.bufGx.slice(-n),
      state.bufGy.slice(-n),
      state.bufGz.slice(-n)
    );
    const normed = feats.map((v, i) => {
      const val = (v - tfNormParams.mean[i]) / (tfNormParams.std[i] || 1);
      return Number.isFinite(val) ? val : 0;
    });
    tf.tidy(() => {
      const input = tf.tensor2d([normed]);
      const probsArr = Array.from(tfTrainedModel.predict(input).dataSync());
      let bestIdx = 0;
      let anomSum = 0;
      state.probs = {};
      trainedClasses.forEach((c, idx) => {
        const p = probsArr[idx] || 0;
        state.probs[c] = p;
        if (p > (probsArr[bestIdx] || 0)) bestIdx = idx;
        if (c !== "ปกติ" && c !== "ค่อนข้างปกติ" && !c.toLowerCase().startsWith("normal")) anomSum += p;
      });
      state.predClass = trainedClasses[bestIdx];
      state.confidence = probsArr[bestIdx] || 0;
      state.anomalyScore = Number((anomSum * 1.1).toFixed(2));
    });
  } catch (err) {
    console.warn("TF.js inference error:", err);
  }
}

if ($("btn-tfjs-demo-data")) {
  $("btn-tfjs-demo-data").addEventListener("click", () => {
    const configs = [
      { label: "ปกติ", fn: 0, amp: 0.02, gzAmp: 0.2 },
      { label: "ค่อนข้างปกติ", fn: 4.2, amp: 0.35, gzAmp: 1.4 },
      { label: "เฝ้าระวัง", fn: 3.4, amp: 0.78, gzAmp: 4.2 },
      { label: "ผิดปกติ", fn: 2.5, amp: 1.45, gzAmp: 7.8 },
    ];
    configs.forEach((cfg) => {
      if (!customClasses.includes(cfg.label)) customClasses.push(cfg.label);
      for (let i = 0; i < 120; i++) {
        const t = i / SAMPLE_RATE_HZ;
        const n = () => (Math.random() - 0.5) * 0.04;
        const ax = cfg.amp * Math.sin(2 * Math.PI * cfg.fn * t) + n();
        const ay = 0.45 * cfg.amp * Math.cos(2 * Math.PI * cfg.fn * t) + n();
        const az = 9.81 + n();
        const gx = 0.5 * cfg.gzAmp * Math.cos(2 * Math.PI * cfg.fn * t) + n();
        const gy = n();
        const gz = cfg.gzAmp * Math.sin(2 * Math.PI * cfg.fn * t) + n();
        trainingSamples.push({
          timestamp: trainingSamples.length * 20,
          ax: Number(ax.toFixed(4)), ay: Number(ay.toFixed(4)), az: Number(az.toFixed(4)),
          gx: Number(gx.toFixed(4)), gy: Number(gy.toFixed(4)), gz: Number(gz.toFixed(4)),
          label: cfg.label,
        });
      }
    });
    saveJSONStorage(KEY_CUSTOM_CLASSES, customClasses);
    if (trainingSamples.length > 15000) trainingSamples = trainingSamples.slice(-15000);
    saveJSONStorage(KEY_TRAINING_DATA, trainingSamples);
    updateTrainingUI();
    updateTfjsWindowCount();
    showToast("⚡ เติมข้อมูลตัวอย่างครบ 4 คลาสแล้ว (พร้อมเทรน!)");
  });
}

if ($("btn-tfjs-train")) {
  $("btn-tfjs-train").addEventListener("click", async () => {
    if (typeof tf === "undefined") {
      showToast("⚠️ ไม่สามารถโหลด TensorFlow.js ได้ (ต้องเชื่อมต่ออินเทอร์เน็ต)");
      return;
    }
    const { X, y, activeList } = buildTrainingWindows();
    if (activeList.length < 2 || X.length < 6) {
      showToast("⚠️ ต้องเก็บข้อมูลอย่างน้อย 2 คลาส (คลาสละอย่างน้อย 32 ตัวอย่าง)");
      return;
    }

    trainedClasses = [...activeList];
    const epochs = Math.max(10, Math.min(150, Number($("tfjs-epochs").value || 40)));
    $("btn-tfjs-train").disabled = true;
    $("tfjs-model-status").textContent = `กำลังเทรน (${trainedClasses.length} คลาส)...`;
    $("tfjs-model-status").className = "badge badge-info";

    const numFeats = X[0].length;
    const mean = new Array(numFeats).fill(0);
    const std = new Array(numFeats).fill(0);
    X.forEach((row) => row.forEach((v, j) => (mean[j] += v)));
    mean.forEach((_, j) => (mean[j] /= X.length));
    X.forEach((row) => row.forEach((v, j) => (std[j] += Math.pow(v - mean[j], 2))));
    std.forEach((_, j) => (std[j] = Math.sqrt(std[j] / X.length) || 1));
    tfNormParams = { mean, std };

    const Xnorm = X.map((row) => row.map((v, j) => (v - mean[j]) / std[j]));
    const xs = tf.tensor2d(Xnorm);
    const ys = tf.oneHot(tf.tensor1d(y, "int32"), trainedClasses.length);

    if (tfTrainedModel) tfTrainedModel.dispose();
    const model = tf.sequential();
    model.add(tf.layers.dense({ inputShape: [numFeats], units: 24, activation: "relu" }));
    model.add(tf.layers.dense({ units: 16, activation: "relu" }));
    model.add(tf.layers.dense({ units: trainedClasses.length, activation: "softmax" }));
    model.compile({ optimizer: tf.train.adam(0.015), loss: "categoricalCrossentropy", metrics: ["accuracy"] });

    const accHist = [];
    const lossHist = [];
    await model.fit(xs, ys, {
      epochs,
      shuffle: true,
      callbacks: {
        onEpochEnd: (epoch, logs) => {
          const acc = logs.acc ?? logs.accuracy ?? 0;
          accHist.push(acc);
          lossHist.push(logs.loss);
          const pct = Math.round(((epoch + 1) / epochs) * 100);
          $("tfjs-progress-bar").style.width = `${pct}%`;
          $("tfjs-progress-text").textContent = `Epoch ${epoch + 1}/${epochs} (${trainedClasses.length} คลาส)`;
          $("tfjs-train-acc").textContent = `${(acc * 100).toFixed(1)}%`;
          $("tfjs-loss-text").textContent = `Acc: ${(acc * 100).toFixed(1)}% | Loss: ${logs.loss.toFixed(4)}`;
          drawTfjsChart(accHist, lossHist);
        },
      },
    });

    xs.dispose();
    ys.dispose();
    tfTrainedModel = model;

    $("btn-tfjs-train").disabled = false;
    $("btn-tfjs-activate").disabled = false;
    $("btn-tfjs-save").disabled = false;
    $("tfjs-model-status").textContent = `เทรนสำเร็จ (${trainedClasses.length} คลาส)`;
    $("tfjs-model-status").className = "badge badge-success";
    addLog(`🧠 เทรนโมเดล AI สำเร็จ (${trainedClasses.join(", ")} | Acc: ${$("tfjs-train-acc").textContent})`, "info");
    showToast(`🧠 เทรนโมเดล ${trainedClasses.length} คลาสสำเร็จ!`);
  });
}

function setActiveModelMode(useCustom, goDashboard = false) {
  if (useCustom && !tfTrainedModel) {
    showToast("⚠️ ยังไม่มีโมเดลที่เทรนเอง กรุณาเทรนหรืออัปโหลดโมเดลในหน้า '💾 แบ็คอัพประวัติ' ก่อนครับ");
    return;
  }
  useTrainedTfModel = useCustom;

  if ($("btn-use-builtin-model")) $("btn-use-builtin-model").classList.toggle("active", !useCustom);
  if ($("btn-use-custom-model")) $("btn-use-custom-model").classList.toggle("active", useCustom);
  if ($("btn-tfjs-activate")) {
    $("btn-tfjs-activate").textContent = useCustom
      ? "⏹️ หยุดใช้โมเดลที่เทรนเอง"
      : "🤖 นำไปใช้จริงบนหน้าหลัก";
  }

  if (useCustom) {
    if ($("latency-badge")) $("latency-badge").textContent = "TF.js AI Active";
    updateSourceBadge(`AI ที่เทรนเอง (${trainedClasses.length} คลาส)`, "badge-success");
    runTfjsLiveInference();
    updateTelemetryUI();
    showToast("🤖 เปิดใช้โมเดลที่คุณเทรนเองทำนายผลแล้ว!");
    if (goDashboard) switchTab("dashboard");
  } else {
    if ($("latency-badge")) $("latency-badge").textContent = "12 ms";
    updateSourceBadge("โหมดจำลองฟิสิกส์ (Simulator)", "badge-info");
    showToast("🧠 สลับกลับมาใช้โมเดลมาตรฐานแล้ว");
  }
}

if ($("btn-use-builtin-model")) {
  $("btn-use-builtin-model").addEventListener("click", () => setActiveModelMode(false, false));
}
if ($("btn-use-custom-model")) {
  $("btn-use-custom-model").addEventListener("click", () => setActiveModelMode(true, false));
}
if ($("btn-tfjs-activate")) {
  $("btn-tfjs-activate").addEventListener("click", () => setActiveModelMode(!useTrainedTfModel, !useTrainedTfModel));
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

if ($("btn-tfjs-save")) {
  $("btn-tfjs-save").addEventListener("click", async () => {
    if (!tfTrainedModel || !tfNormParams) return;
    await tfTrainedModel.save(tf.io.withSaveHandler(async (artifacts) => {
      const bundle = {
        format: "shm-tfjs-v1",
        savedAt: new Date().toISOString(),
        classes: trainedClasses,
        normParams: tfNormParams,
        modelTopology: artifacts.modelTopology,
        weightSpecs: artifacts.weightSpecs,
        weightDataBase64: arrayBufferToBase64(artifacts.weightData),
      };
      const outName = `shm_ai_model_${Date.now()}.json`;
      const blob = new Blob([JSON.stringify(bundle)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = outName;
      a.click();
      URL.revokeObjectURL(url);
      if (typeof addDownloadHistory === "function") {
        addDownloadHistory("AI Model (.json)", outName, `คลาส: ${trainedClasses.join(", ")}`);
      }
      showToast(`💾 ดาวน์โหลดโมเดล ${outName} สำเร็จ!`);
      return { modelArtifactsInfo: { dateSaved: new Date(), modelTopologyType: "JSON" } };
    }));
  });
}

if ($("input-tfjs-load")) {
  $("input-tfjs-load").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        if (typeof tf === "undefined") {
          showToast("⚠️ ไม่สามารถโหลด TensorFlow.js ได้");
          return;
        }
        const bundle = JSON.parse(reader.result);
        if (bundle.format !== "shm-tfjs-v1" || !bundle.modelTopology || !bundle.weightDataBase64) {
          throw new Error("ไฟล์ไม่ใช่โมเดลที่บันทึกจากระบบนี้");
        }
        const weightData = base64ToArrayBuffer(bundle.weightDataBase64);
        if (tfTrainedModel) tfTrainedModel.dispose();
        tfTrainedModel = await tf.loadLayersModel(tf.io.fromMemory({
          modelTopology: bundle.modelTopology,
          weightSpecs: bundle.weightSpecs,
          weightData,
        }));
        trainedClasses = bundle.classes || [...CLASSES];
        tfNormParams = bundle.normParams;

        trainedClasses.forEach((c) => {
          if (!customClasses.includes(c)) customClasses.push(c);
        });
        saveJSONStorage(KEY_CUSTOM_CLASSES, customClasses);
        renderClassManager();

        $("btn-tfjs-activate").disabled = false;
        $("btn-tfjs-save").disabled = false;
        $("tfjs-model-status").textContent = `โหลดโมเดลแล้ว (${trainedClasses.length} คลาส)`;
        $("tfjs-model-status").className = "badge badge-success";
        $("tfjs-progress-text").textContent = `โหลดไฟล์ ${file.name} สำเร็จ!`;
        showToast(`✅ อัปโหลดโมเดล ${file.name} (${trainedClasses.length} คลาส) พร้อมใช้งานซ้ำทันที!`);
      } catch (err) {
        showToast("❌ โหลดโมเดลไม่สำเร็จ: " + err.message);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });
}

// ============================================================================
// Advisor Photo Upload & Persistence (Tab 3)
// ============================================================================
function initAdvisorPhotos() {
  [1, 2].forEach((idx) => {
    const key = `shm_advisor_photo_${idx}`;
    const imgEl = $(`advisor-img-${idx}`);
    const phEl = $(`advisor-ph-${idx}`);
    const inpEl = $(`advisor-input-${idx}`);
    if (!imgEl || !phEl || !inpEl) return;

    const saved = localStorage.getItem(key);
    if (saved) {
      imgEl.src = saved;
      imgEl.style.display = "block";
      phEl.style.display = "none";
    }

    inpEl.addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          localStorage.setItem(key, reader.result);
        } catch (_) {}
        imgEl.src = reader.result;
        imgEl.style.display = "block";
        phEl.style.display = "none";
        showToast("✅ บันทึกรูปครูที่ปรึกษาเรียบร้อยแล้ว");
      };
      reader.readAsDataURL(file);
    });
  });
}

// ============================================================================
// MQTT WebSocket Live Share (Host & Viewer via ?room=<id>)
// ============================================================================
const MQTT_BROKER_WSS = "wss://broker.emqx.io:8084/mqtt";
let mqttShareClient = null;
let mqttShareRole = null; // "host" | "viewer" | null
let mqttRoomId = null;
let mqttPubTimer = null;
let mqttSnapTimer = null;

function buildShareUrl(roomId) {
  const url = new URL(window.location.href);
  url.searchParams.set("room", roomId);
  return url.toString();
}

function copyShareLinkToClipboard() {
  const inp = $("share-link-input");
  if (!inp || !inp.value) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(inp.value).then(() => {
      showToast("📋 คัดลอกลิงก์ดูสดเรียบร้อยแล้ว ส่งให้เพื่อนเปิดดูพร้อมกันได้เลย!");
    }).catch(() => {
      inp.select();
      document.execCommand("copy");
      showToast("📋 คัดลอกลิงก์แล้ว");
    });
  } else {
    inp.select();
    document.execCommand("copy");
    showToast("📋 คัดลอกลิงก์แล้ว");
  }
}

function stopLiveShare() {
  if (mqttPubTimer) { clearInterval(mqttPubTimer); mqttPubTimer = null; }
  if (mqttSnapTimer) { clearInterval(mqttSnapTimer); mqttSnapTimer = null; }
  if (mqttShareClient) {
    try { mqttShareClient.end(true); } catch (_) {}
    mqttShareClient = null;
  }
  const wasViewer = mqttShareRole === "viewer";
  mqttShareRole = null;
  mqttRoomId = null;

  const bar = $("share-live-bar");
  if (bar) bar.style.display = "none";
  if ($("share-qr-box")) $("share-qr-box").style.display = "none";
  if ($("btn-share-live")) $("btn-share-live").textContent = "📡 แชร์ลิงก์ดูสด";

  if (wasViewer) {
    state.sourceMode = "simulator";
    updateSourceBadge("โหมดจำลองฟิสิกส์ (Simulator)", "badge-info");
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("room");
    window.history.replaceState({}, "", cleanUrl.toString());
    showToast("ออกจากโหมดดูลิงก์แชร์ กลับสู่โหมดปกติแล้ว");
  } else {
    showToast("⏹️ หยุดแชร์ลิงก์ดูสดแล้ว");
  }
}

function startLiveShareHost() {
  if (typeof mqtt === "undefined") {
    showToast("⚠️ ไม่สามารถโหลดไลบรารี MQTT ได้ กรุณาตรวจสอบอินเทอร์เน็ต");
    return;
  }
  if (mqttShareRole === "host" && mqttRoomId) {
    copyShareLinkToClipboard();
    return;
  }
  stopLiveShare();

  mqttShareRole = "host";
  mqttRoomId = `unoq-${Math.random().toString(36).slice(2, 8)}`;
  const shareUrl = buildShareUrl(mqttRoomId);
  const liveTopic = `shm/unoq/live/${mqttRoomId}`;
  const snapTopic = `${liveTopic}/snapshot`;

  $("share-live-bar").style.display = "flex";
  $("share-role-badge").textContent = `🟢 กำลังถ่ายทอดสด (ห้อง: ${mqttRoomId})`;
  $("share-role-badge").className = "badge badge-success";
  $("share-conn-text").textContent = "กำลังเชื่อมต่อ MQTT Broker...";
  $("share-link-input").value = shareUrl;
  $("btn-stop-share").textContent = "⏹️ หยุดแชร์";
  if ($("share-qr-img") && $("share-qr-box")) {
    $("share-qr-img").src = `https://api.qrserver.com/v1/create-qr-code/?size=140x140&data=${encodeURIComponent(shareUrl)}`;
    $("share-qr-box").style.display = "flex";
  }
  if (window.location.protocol === "file:" || ["localhost", "127.0.0.1"].includes(window.location.hostname)) {
    showToast("📱 หมายเหตุ: หากจะเปิดบนมือถือ/iPad ให้กดแชร์จากลิงก์ GitHub Pages (https://...)");
  }
  if ($("btn-share-live")) $("btn-share-live").textContent = "🟢 กำลังแชร์สด";

  mqttShareClient = mqtt.connect(MQTT_BROKER_WSS, {
    clientId: `host_${mqttRoomId}_${Math.random().toString(16).slice(2, 6)}`,
    clean: true,
    reconnectPeriod: 3000,
  });

  mqttShareClient.on("connect", () => {
    $("share-conn-text").textContent = "เชื่อมต่อ MQTT สำเร็จ • คนที่มีลิงก์ดูสดได้ทันที";
    copyShareLinkToClipboard();

    const publishTelemetry = () => {
      if (!mqttShareClient || !mqttShareClient.connected) return;
      const payload = {
        ax: Number(state.imu.ax.toFixed(4)),
        ay: Number(state.imu.ay.toFixed(4)),
        az: Number(state.imu.az.toFixed(4)),
        gx: Number(state.imu.gx.toFixed(4)),
        gy: Number(state.imu.gy.toFixed(4)),
        gz: Number(state.imu.gz.toFixed(4)),
        label: state.predClass,
        confidence: Number((state.confidence || 0.95).toFixed(3)),
        anomaly: Number((state.anomalyScore || 0.1).toFixed(3)),
        stiffness: state.stiffness,
        mass: state.mass,
        force: state.force,
        ts: Date.now(),
      };
      mqttShareClient.publish(liveTopic, JSON.stringify(payload), { qos: 0, retain: false });
    };

    const publishSnapshot = () => {
      if (!mqttShareClient || !mqttShareClient.connected) return;
      const snap = {
        sample: {
          ax: Number(state.imu.ax.toFixed(4)),
          ay: Number(state.imu.ay.toFixed(4)),
          az: Number(state.imu.az.toFixed(4)),
          gx: Number(state.imu.gx.toFixed(4)),
          gy: Number(state.imu.gy.toFixed(4)),
          gz: Number(state.imu.gz.toFixed(4)),
          label: state.predClass,
          confidence: Number((state.confidence || 0.95).toFixed(3)),
          anomaly: Number((state.anomalyScore || 0.1).toFixed(3)),
          stiffness: state.stiffness,
        },
        ts: Date.now(),
      };
      mqttShareClient.publish(snapTopic, JSON.stringify(snap), { qos: 0, retain: true });
    };

    publishSnapshot();
    mqttPubTimer = setInterval(publishTelemetry, 120);
    mqttSnapTimer = setInterval(publishSnapshot, 3000);
  });

  mqttShareClient.on("error", () => {
    $("share-conn-text").textContent = "⚠️ การเชื่อมต่อ MQTT ขัดข้อง กำลังลองใหม่...";
  });
}

function startLiveShareViewer(roomId) {
  if (typeof mqtt === "undefined") {
    showToast("⚠️ ไม่สามารถโหลดไลบรารี MQTT ได้ กรุณาตรวจสอบอินเทอร์เน็ต");
    return;
  }
  stopLiveShare();

  mqttShareRole = "viewer";
  mqttRoomId = roomId;
  state.sourceMode = "share_viewer";
  const liveTopic = `shm/unoq/live/${roomId}`;
  const snapTopic = `${liveTopic}/snapshot`;

  updateSourceBadge(`👀 ดูสดจากลิงก์แชร์ (${roomId})`, "badge-success");
  document.querySelectorAll(".sim-btn").forEach((b) => b.classList.remove("active"));

  $("share-live-bar").style.display = "flex";
  $("share-role-badge").textContent = `👀 โหมดผู้ชม (ห้อง: ${roomId})`;
  $("share-role-badge").className = "badge badge-info";
  $("share-conn-text").textContent = "กำลังเชื่อมต่อเพื่อรับข้อมูลสด...";
  $("share-link-input").value = window.location.href;
  $("btn-stop-share").textContent = "❌ ออกจากห้องดูสด";

  mqttShareClient = mqtt.connect(MQTT_BROKER_WSS, {
    clientId: `view_${roomId}_${Math.random().toString(16).slice(2, 6)}`,
    clean: true,
    reconnectPeriod: 3000,
  });

  mqttShareClient.on("connect", () => {
    $("share-conn-text").textContent = "เชื่อมต่อสำเร็จ • กำลังรอข้อมูลจากเครื่องหลัก...";
    mqttShareClient.subscribe([liveTopic, snapTopic]);
  });

  mqttShareClient.on("message", (topic, message) => {
    if (state.sourceMode !== "share_viewer") return;
    try {
      const parsed = JSON.parse(message.toString());
      const sample = topic === snapTopic ? parsed.sample : parsed;
      if (!sample || typeof sample.ax !== "number") return;
      if (typeof sample.stiffness === "number") state.stiffness = sample.stiffness;
      if (typeof sample.mass === "number") state.mass = sample.mass;
      if (typeof sample.force === "number") state.force = sample.force;
      ingestSensorSample(sample);
      const tStr = new Date().toLocaleTimeString("th-TH");
      $("share-conn-text").textContent = `🟢 รับข้อมูลสดล่าสุดเมื่อ ${tStr}`;
    } catch (_) {}
  });

  mqttShareClient.on("error", () => {
    $("share-conn-text").textContent = "⚠️ การเชื่อมต่อ MQTT ขัดข้อง กำลังลองใหม่...";
  });
}

function initMqttLiveShare() {
  if ($("btn-share-live")) $("btn-share-live").addEventListener("click", startLiveShareHost);
  if ($("btn-copy-share-link")) $("btn-copy-share-link").addEventListener("click", copyShareLinkToClipboard);
  if ($("btn-native-share")) {
    $("btn-native-share").addEventListener("click", async () => {
      const url = $("share-link-input") ? $("share-link-input").value : "";
      if (!url) return;
      if (navigator.share) {
        try {
          await navigator.share({
            title: "ดูผลตรวจจับโครงสร้างอาคารสด (Arduino UNO Q)",
            text: "เปิดดูค่าการสั่นสะเทือนและแบบจำลองตึก 3 ชั้นแบบเรียลไทม์",
            url,
          });
          return;
        } catch (_) {}
      }
      copyShareLinkToClipboard();
    });
  }
  if ($("btn-stop-share")) $("btn-stop-share").addEventListener("click", stopLiveShare);

  const params = new URLSearchParams(window.location.search);
  const room = params.get("room");
  if (room) {
    startLiveShareViewer(room.trim());
  }
}

// Initialize safely so one subsystem error never blocks live telemetry or charts
[
  syncSliderLabels,
  calculateConfusionMetrics,
  checkThreeDayAutoBackup,
  renderBackupList,
  updateTrainingUI,
  updateTfjsWindowCount,
  renderDownloadHistory,
  fetchEarthquakes,
  initAdvisorPhotos,
  initMqttLiveShare,
].forEach((fn) => {
  try {
    fn();
  } catch (err) {
    console.warn("Init warning:", err);
  }
});

addLog("เริ่มต้นระบบเฝ้าระวังความผิดปกติของโครงสร้าง (โหมดจำลองฟิสิกส์พร้อมใช้งาน)", "info");
ingestSensorSample({ ax: 0.01, ay: -0.01, az: 9.81, gx: 0.02, gy: 0.01, gz: 0.02, label: "ปกติ", confidence: 0.97, anomaly: 0.06 });
requestAnimationFrame(renderFrame);
