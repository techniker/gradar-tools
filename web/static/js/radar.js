/**
 * GRADAR – Garmin Radar Web Client
 *
 * Renders polar radar data on a canvas with military-style scope overlay.
 * Communicates with the server via Socket.IO (WebSocket primary, long-poll fallback).
 */

(function () {
    "use strict";

    // =====================================================================
    // Display settings (dynamic – updated from color picker / brightness)
    // =====================================================================
    let scanColor = [0, 255, 136];  // RGB of chosen scan color
    let brightness = 100;           // 10-100%
    let persistence = 40;           // 0=sharp cutoff, 100=very slow fade
    let trailTimeout = 0;           // 0=off, 1-100 maps to seconds of trail retention

    function hexToRgb(hex) {
        var r = parseInt(hex.slice(1, 3), 16);
        var g = parseInt(hex.slice(3, 5), 16);
        var b = parseInt(hex.slice(5, 7), 16);
        return [r, g, b];
    }

    function rgbToHex(r, g, b) {
        return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
    }

    // Derive all theme colors from the scan color
    function getSweepLineColor() {
        return "rgba(" + scanColor[0] + "," + scanColor[1] + "," + scanColor[2] + ",0.85)";
    }
    function getRingColor() {
        return "rgba(" + scanColor[0] + "," + scanColor[1] + "," + scanColor[2] + ",0.20)";
    }
    function getRingLabelColor() {
        return "rgba(" + scanColor[0] + "," + scanColor[1] + "," + scanColor[2] + ",0.5)";
    }
    function getBearingColor() {
        return "rgba(" + scanColor[0] + "," + scanColor[1] + "," + scanColor[2] + ",0.18)";
    }
    function getTickColor() {
        return "rgba(" + scanColor[0] + "," + scanColor[1] + "," + scanColor[2] + ",0.35)";
    }
    function getBearingLabelColor() {
        return "rgba(" + scanColor[0] + "," + scanColor[1] + "," + scanColor[2] + ",0.55)";
    }
    function getTargetColorLow() {
        return [Math.round(scanColor[0] * 0.3), Math.round(scanColor[1] * 0.3), Math.round(scanColor[2] * 0.3)];
    }
    function getTargetColorHigh() {
        return scanColor.slice();
    }

    // =====================================================================
    // State
    // =====================================================================
    let socket = null;
    let canvas, ctx;
    let scopeSize = 0;
    let scopeCenterX = 0, scopeCenterY = 0;
    let scopeRadius = 0;

    let antennaAngle = 0;       // degrees
    let numSpokes = 720;
    let rangeBins = 512;
    let sweepData = null;       // Uint8Array polar buffer
    let rangeNm = 1.0;
    let radarState = "OFF";
    let connected = false;
    let serverConnected = false;

    // Off-screen canvas for sweep rendering
    let sweepCanvas, sweepCtx;

    // Anti-stutter: suppress server→UI updates briefly after user interaction
    const SETTINGS_LOCKOUT_MS = 2000;
    let settingsLockedUntil = 0;

    function lockSettingsUI() {
        settingsLockedUntil = Date.now() + SETTINGS_LOCKOUT_MS;
    }

    function isSettingsLocked() {
        return Date.now() < settingsLockedUntil;
    }

    // =====================================================================
    // localStorage settings persistence
    // =====================================================================
    const LS_KEY = "gradar_settings";
    const LS_DISPLAY_KEY = "gradar_display";

    function saveSettings(settings) {
        try {
            localStorage.setItem(LS_KEY, JSON.stringify(settings));
        } catch (e) { /* quota exceeded or private mode */ }
    }

    function loadSettings() {
        try {
            var s = localStorage.getItem(LS_KEY);
            return s ? JSON.parse(s) : null;
        } catch (e) { return null; }
    }

    function saveDisplaySettings() {
        try {
            localStorage.setItem(LS_DISPLAY_KEY, JSON.stringify({
                scanColor: rgbToHex(scanColor[0], scanColor[1], scanColor[2]),
                brightness: brightness,
                persistence: persistence,
                trailTimeout: trailTimeout,
            }));
        } catch (e) {}
    }

    function restoreSettingsToUI() {
        var s = loadSettings();
        if (s) {
            updateSettingsUI(s);
        }
        // Restore display settings
        try {
            var d = localStorage.getItem(LS_DISPLAY_KEY);
            if (d) {
                var ds = JSON.parse(d);
                if (ds.scanColor) {
                    scanColor = hexToRgb(ds.scanColor);
                    $clrScan.value = ds.scanColor;
                }
                if (ds.brightness !== undefined) {
                    brightness = ds.brightness;
                    $rngBrightness.value = brightness;
                    $lblBrightnessVal.textContent = brightness;
                }
                if (ds.persistence !== undefined) {
                    persistence = ds.persistence;
                    $rngPersistence.value = persistence;
                    $lblPersistenceVal.textContent = persistence;
                }
                if (ds.trailTimeout !== undefined) {
                    trailTimeout = ds.trailTimeout;
                    $rngTrail.value = trailTimeout;
                    $lblTrailVal.textContent = trailTimeout === 0 ? "OFF" : trailTimeout + "s";
                }
            }
        } catch (e) {}
    }

    // =====================================================================
    // CSV Recording
    // =====================================================================
    let recActive = false;
    let recRows = [];        // array of row arrays
    let recStartTime = 0;

    const REC_COLUMNS = [
        "timestamp", "elapsed_s", "radar_state", "antenna_deg",
        "range_nm", "range_bins", "num_spokes",
        "gain_level", "gain_mode", "sea_clutter_mode", "rain_clutter",
        "ftc", "crosstalk", "dome_offset", "dome_speed",
        "tt_mode", "tt_tx_min", "tt_standby_min",
        "returns_total", "returns_max", "returns_mean",
        "spoke_max_angle_deg", "spoke_max_value"
    ];

    function recSample() {
        if (!recActive || !sweepData) return;
        var now = Date.now();
        var elapsed = ((now - recStartTime) / 1000).toFixed(2);
        var total = 0, max = 0, sum = 0, count = 0;
        var spokeMaxVal = 0, spokeMaxAngle = 0;

        // Per-spoke analysis
        for (var s = 0; s < numSpokes; s++) {
            var base = s * rangeBins;
            var spokeMax = 0;
            for (var b = 0; b < rangeBins; b++) {
                var v = sweepData[base + b];
                if (v > 8) {
                    total++;
                    sum += v;
                    count++;
                    if (v > max) max = v;
                    if (v > spokeMax) spokeMax = v;
                }
            }
            if (spokeMax > spokeMaxVal) {
                spokeMaxVal = spokeMax;
                spokeMaxAngle = (s / 2).toFixed(1);  // spoke index to degrees
            }
        }

        var settings = loadSettings() || {};
        recRows.push([
            new Date(now).toISOString(),
            elapsed,
            radarState,
            antennaAngle.toFixed(1),
            rangeNm,
            rangeBins,
            numSpokes,
            settings.gain_level || 0,
            settings.gain_mode || 0,
            settings.sea_clutter_mode || 0,
            settings.rain_clutter || 0,
            settings.ftc_mode || 0,
            settings.crosstalk || 0,
            settings.dome_offset || 0,
            settings.dome_speed || 0,
            settings.timed_transmit_mode || 0,
            settings.timed_transmit_tx || 0,
            settings.timed_transmit_standby || 0,
            total,
            max,
            count > 0 ? (sum / count).toFixed(1) : 0,
            spokeMaxAngle,
            spokeMaxVal
        ]);

        // Update UI
        var $cnt = document.getElementById("rec-count");
        var $dur = document.getElementById("rec-duration");
        if ($cnt) $cnt.textContent = recRows.length;
        if ($dur) $dur.textContent = elapsed + "s";
    }

    function recStart() {
        recRows = [];
        recStartTime = Date.now();
        recActive = true;
        var btn = document.getElementById("btn-rec-toggle");
        btn.textContent = "STOP";
        btn.classList.remove("btn-action");
        btn.classList.add("btn-rec-active");
        document.getElementById("btn-rec-download").disabled = true;
    }

    function recStop() {
        recActive = false;
        var btn = document.getElementById("btn-rec-toggle");
        btn.textContent = "REC";
        btn.classList.remove("btn-rec-active");
        btn.classList.add("btn-action");
        document.getElementById("btn-rec-download").disabled = (recRows.length === 0);
    }

    function recDownload() {
        if (recRows.length === 0) return;
        var csv = REC_COLUMNS.join(",") + "\n";
        for (var i = 0; i < recRows.length; i++) {
            csv += recRows[i].join(",") + "\n";
        }
        var blob = new Blob([csv], { type: "text/csv" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        var ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        a.download = "gradar-" + ts + ".csv";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    // =====================================================================
    // DOM refs
    // =====================================================================
    const $connIndicator = document.getElementById("connection-indicator");
    const $connText = $connIndicator.querySelector(".conn-text");
    const $stateBadge = document.getElementById("radar-state-badge");
    const $rangeLabel = document.getElementById("range-label");
    const $statusText = document.getElementById("status-text");
    const $warmupText = document.getElementById("warmup-text");

    // Controls
    const $btnTxOn = document.getElementById("btn-tx-on");
    const $btnTxOff = document.getElementById("btn-tx-off");
    const $selRange = document.getElementById("sel-range");
    const $chkGainAuto = document.getElementById("chk-gain-auto");
    const $rngGain = document.getElementById("rng-gain");
    const $lblGainVal = document.getElementById("lbl-gain-val");
    const $selSeaMode = document.getElementById("sel-sea-mode");
    const $rngRain = document.getElementById("rng-rain");
    const $lblRainVal = document.getElementById("lbl-rain-val");
    const $chkFtc = document.getElementById("chk-ftc");
    const $chkCrosstalk = document.getElementById("chk-crosstalk");
    const $numDomeOffset = document.getElementById("num-dome-offset");
    const $chkDomeFast = document.getElementById("chk-dome-fast");
    const $chkTtEnable = document.getElementById("chk-tt-enable");
    const $numTtTx = document.getElementById("num-tt-tx");
    const $numTtStandby = document.getElementById("num-tt-standby");

    // Display controls
    const $clrScan = document.getElementById("clr-scan");
    const $rngBrightness = document.getElementById("rng-brightness");
    const $lblBrightnessVal = document.getElementById("lbl-brightness-val");
    const $rngPersistence = document.getElementById("rng-persistence");
    const $lblPersistenceVal = document.getElementById("lbl-persistence-val");
    const $rngTrail = document.getElementById("rng-trail");
    const $lblTrailVal = document.getElementById("lbl-trail-val");

    // Status panel
    const $stRadarState = document.getElementById("st-radar-state");
    const $stConnection = document.getElementById("st-connection");
    const $stRange = document.getElementById("st-range");
    const $stAntenna = document.getElementById("st-antenna");
    const $stSpokes = document.getElementById("st-spokes");
    const $stBins = document.getElementById("st-bins");

    // =====================================================================
    // Canvas setup
    // =====================================================================
    function initCanvas() {
        canvas = document.getElementById("radar-canvas");
        ctx = canvas.getContext("2d");

        sweepCanvas = document.createElement("canvas");
        sweepCtx = sweepCanvas.getContext("2d");

        resize();
        window.addEventListener("resize", resize);
    }

    function resize() {
        const container = document.getElementById("radar-scope-container");
        const w = container.clientWidth;
        const h = container.clientHeight;
        const dpr = window.devicePixelRatio || 1;

        scopeSize = Math.min(w, h);
        scopeRadius = (scopeSize / 2) - 50;
        scopeCenterX = scopeSize / 2;
        scopeCenterY = scopeSize / 2;

        canvas.style.width = scopeSize + "px";
        canvas.style.height = scopeSize + "px";
        canvas.width = scopeSize * dpr;
        canvas.height = scopeSize * dpr;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        sweepCanvas.width = scopeSize * dpr;
        sweepCanvas.height = scopeSize * dpr;
        sweepCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    // =====================================================================
    // Radar rendering
    // =====================================================================

    // Pre-computed lookup table for polar→cartesian mapping
    let polarLUT = null;   // { xs: Int16Array, ys: Int16Array } indexed by spoke*rangeBins+bin
    let lutSpokes = 0, lutBins = 0, lutW = 0;

    function buildPolarLUT(w, spokes, bins) {
        const angleStep = (2 * Math.PI) / spokes;
        const binStep = scopeRadius / bins;
        const cx = Math.round(w / 2);
        const cy = Math.round(w / 2);
        const total = spokes * bins;
        const xs = new Int16Array(total);
        const ys = new Int16Array(total);
        for (let spoke = 0; spoke < spokes; spoke++) {
            const angle = (spoke * angleStep) - Math.PI / 2; // 0° = North
            const cosA = Math.cos(angle);
            const sinA = Math.sin(angle);
            const base = spoke * bins;
            for (let bin = 0; bin < bins; bin++) {
                const dist = bin * binStep;
                xs[base + bin] = Math.round(cx + cosA * dist);
                ys[base + bin] = Math.round(cy + sinA * dist);
            }
        }
        polarLUT = { xs, ys };
        lutSpokes = spokes;
        lutBins = bins;
        lutW = w;
    }

    // Pre-computed per-spoke persistence decay factor (0.0–1.0)
    let decayLUT = null;

    function buildDecayLUT(currentAngle, spokes) {
        // Convert antenna angle (degrees) to spoke index
        var headSpoke = Math.round(currentAngle * 2) % spokes;
        var lut = new Float32Array(spokes);

        // Persistence controls decay speed:
        //   0   = fast fade (only data right behind sweep is visible)
        //   50  = moderate fade (default radar look)
        //   100 = very slow fade (full revolution stays bright)
        // Map to exponent: high exponent = fast fade, low exponent = slow fade
        // So we INVERT: persistence 0 → exp 3.0 (fast), persistence 100 → exp 0.15 (slow)
        var exponent = 3.0 - (persistence / 100) * 2.85;

        // Trail timeout: 0 = off, 1-100 = seconds
        // Sets a minimum brightness floor so old data remains visible.
        // Higher values = brighter floor.
        var trailFloor = 0;
        if (trailTimeout > 0) {
            // Map 1-100s to a floor of 0.15 to 0.85
            trailFloor = 0.15 + (trailTimeout / 100) * 0.70;
        }

        for (var s = 0; s < spokes; s++) {
            var behind = (headSpoke - s + spokes) % spokes;
            var age = behind / spokes;  // 0 = just painted, 1 = about to be overwritten
            var fade = Math.pow(1.0 - age, exponent);
            // Apply trail floor – old data never drops below this
            if (trailFloor > 0 && fade < trailFloor) {
                fade = trailFloor;
            }
            lut[s] = fade;
        }
        decayLUT = lut;
    }

    function renderSweepData() {
        if (!sweepData || scopeSize === 0) return;

        // Use the backing pixel dimensions (DPR-scaled)
        const w = sweepCanvas.width;
        const h = sweepCanvas.height;

        // Rebuild polar LUT if dimensions changed
        if (!polarLUT || lutSpokes !== numSpokes || lutBins !== rangeBins || lutW !== w) {
            sweepCtx.setTransform(1, 0, 0, 1, 0, 0);
            buildPolarLUT(w, numSpokes, rangeBins);
        } else {
            sweepCtx.setTransform(1, 0, 0, 1, 0, 0);
        }

        // Rebuild decay LUT each frame (antenna moves)
        buildDecayLUT(antennaAngle, numSpokes);

        const imgData = sweepCtx.createImageData(w, h);
        const pixels = imgData.data;

        const radiusSq = (scopeRadius * (window.devicePixelRatio || 1)) ** 2;
        const cx = Math.round(w / 2);
        const cy = Math.round(h / 2);
        const xs = polarLUT.xs;
        const ys = polarLUT.ys;
        const cLow = getTargetColorLow();
        const cHigh = getTargetColorHigh();
        const bri = brightness / 100;
        const decay = decayLUT;

        for (let spoke = 0; spoke < numSpokes; spoke++) {
            const fade = decay[spoke] * bri;
            if (fade < 0.02) continue;  // skip nearly invisible spokes
            const base = spoke * rangeBins;

            for (let bin = 0; bin < rangeBins; bin++) {
                const value = sweepData[base + bin];
                if (value < 8) continue;

                const idx = base + bin;
                const x = xs[idx];
                const y = ys[idx];

                if (x < 0 || x >= w || y < 0 || y >= h) continue;

                const dx = x - cx;
                const dy = y - cy;
                if (dx * dx + dy * dy > radiusSq) continue;

                const intensity = value / 255;
                const pidx = (y * w + x) * 4;
                const r = Math.round((cLow[0] + (cHigh[0] - cLow[0]) * intensity) * fade);
                const g = Math.round((cLow[1] + (cHigh[1] - cLow[1]) * intensity) * fade);
                const b = Math.round((cLow[2] + (cHigh[2] - cLow[2]) * intensity) * fade);
                const a = Math.round(Math.min(1, intensity + 0.2) * fade * 255);

                if (pixels[pidx + 3] === 0 || pixels[pidx + 1] < g) {
                    pixels[pidx] = r;
                    pixels[pidx + 1] = g;
                    pixels[pidx + 2] = b;
                    pixels[pidx + 3] = a;
                }
            }
        }

        sweepCtx.putImageData(imgData, 0, 0);
        const dpr = window.devicePixelRatio || 1;
        sweepCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function drawScope() {
        ctx.clearRect(0, 0, scopeSize, scopeSize);

        // Background
        ctx.fillStyle = "rgba(5, 10, 15, 1)";
        ctx.fillRect(0, 0, scopeSize, scopeSize);

        // Scope circle background
        ctx.save();
        ctx.beginPath();
        ctx.arc(scopeCenterX, scopeCenterY, scopeRadius, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(3, 8, 12, 1)";
        ctx.fill();
        ctx.restore();

        // Sweep data layer
        ctx.drawImage(sweepCanvas, 0, 0, scopeSize, scopeSize);

        // Sweep line + trail
        drawSweepLine();

        // Range rings
        drawRangeRings();

        // Bearing lines
        drawBearings();

        // Center dot
        ctx.beginPath();
        ctx.arc(scopeCenterX, scopeCenterY, 3, 0, Math.PI * 2);
        ctx.fillStyle = getSweepLineColor();
        ctx.fill();

        // Scope border
        ctx.beginPath();
        ctx.arc(scopeCenterX, scopeCenterY, scopeRadius, 0, Math.PI * 2);
        ctx.strokeStyle = getRingColor();
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    function drawRangeRings() {
        const ringCount = 4;
        var fontSize = Math.max(10, Math.round(scopeSize / 70));
        ctx.font = fontSize + "px 'Courier New', monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";

        for (let i = 1; i <= ringCount; i++) {
            const r = (scopeRadius / ringCount) * i;
            ctx.beginPath();
            ctx.arc(scopeCenterX, scopeCenterY, r, 0, Math.PI * 2);
            ctx.strokeStyle = getRingColor();
            ctx.lineWidth = 0.5;
            ctx.stroke();

            // Label along the north axis, just inside each ring
            var ringNm = rangeNm / ringCount * i;
            var label = ringNm >= 1 ? ringNm.toFixed(1) : ringNm.toFixed(2);
            var lx = scopeCenterX;
            var ly = scopeCenterY - r + fontSize + 2;
            ctx.fillStyle = getRingLabelColor();
            ctx.fillText(label + " NM", lx, ly);
        }
    }

    function drawBearings() {
        var fontSize = Math.max(10, Math.round(scopeSize / 65));
        var tickColor = getTickColor();
        var labelColor = getBearingLabelColor();

        // Tick marks every 1° around the scope edge
        // Short=1°, medium=5°, long=10°
        var tickShort = Math.max(3, scopeRadius * 0.012);
        var tickMed = Math.max(5, scopeRadius * 0.025);
        var tickLong = Math.max(8, scopeRadius * 0.04);

        ctx.strokeStyle = tickColor;
        ctx.beginPath();
        for (var deg = 0; deg < 360; deg += 1) {
            var rad = (deg - 90) * Math.PI / 180;
            var cosR = Math.cos(rad);
            var sinR = Math.sin(rad);
            var len = (deg % 10 === 0) ? tickLong : (deg % 5 === 0) ? tickMed : tickShort;
            var r1 = scopeRadius - len;
            var r2 = scopeRadius;
            ctx.moveTo(scopeCenterX + cosR * r1, scopeCenterY + sinR * r1);
            ctx.lineTo(scopeCenterX + cosR * r2, scopeCenterY + sinR * r2);
        }
        ctx.lineWidth = 0.5;
        ctx.stroke();

        // Bearing radial lines at 30° intervals
        ctx.strokeStyle = getBearingColor();
        ctx.beginPath();
        for (var deg = 0; deg < 360; deg += 30) {
            var rad = (deg - 90) * Math.PI / 180;
            var cosR = Math.cos(rad);
            var sinR = Math.sin(rad);
            ctx.moveTo(scopeCenterX + cosR * 20, scopeCenterY + sinR * 20);
            ctx.lineTo(scopeCenterX + cosR * (scopeRadius - tickLong), scopeCenterY + sinR * (scopeRadius - tickLong));
        }
        ctx.lineWidth = 0.5;
        ctx.stroke();

        // Labels every 10° outside scope – 3-digit format
        ctx.fillStyle = labelColor;
        ctx.font = fontSize + "px 'Courier New', monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (var deg = 0; deg < 360; deg += 10) {
            var rad = (deg - 90) * Math.PI / 180;
            var lx = scopeCenterX + Math.cos(rad) * (scopeRadius + fontSize + 4);
            var ly = scopeCenterY + Math.sin(rad) * (scopeRadius + fontSize + 4);
            ctx.fillText(String(deg).padStart(3, "0"), lx, ly);
        }
    }

    function drawSweepLine() {
        const rad = (antennaAngle - 90) * Math.PI / 180;
        const endX = scopeCenterX + Math.cos(rad) * scopeRadius;
        const endY = scopeCenterY + Math.sin(rad) * scopeRadius;

        ctx.beginPath();
        ctx.moveTo(scopeCenterX, scopeCenterY);
        ctx.lineTo(endX, endY);
        ctx.strokeStyle = getSweepLineColor();
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    // =====================================================================
    // Animation loop
    // =====================================================================
    let lastSweepRender = 0;
    const SWEEP_RENDER_INTERVAL = 100; // re-render sweep data at ~10 Hz for smooth decay

    function animationLoop(timestamp) {
        // Re-render sweep bitmap at lower frequency
        if (timestamp - lastSweepRender > SWEEP_RENDER_INTERVAL) {
            renderSweepData();
            lastSweepRender = timestamp;
        }

        drawScope();
        requestAnimationFrame(animationLoop);
    }

    // =====================================================================
    // UI state updates
    // =====================================================================
    function updateConnectionUI(state) {
        $connIndicator.className = "conn-indicator " + state;
        const labels = {
            connected: "CONNECTED",
            disconnected: "DISCONNECTED",
            connecting: "CONNECTING…",
        };
        $connText.textContent = labels[state] || state.toUpperCase();
        updateStatusPanel();
    }

    function updateRadarState(status) {
        radarState = status.radar_state_name || "OFF";
        const stateMap = {
            OFF: "state-off",
            ACTIVATE: "state-off",
            WARMUP: "state-warmup",
            STANDBY: "state-standby",
            SPINUP: "state-spinup",
            TX_ACTIVE: "state-active",
            TT_STANDBY: "state-standby",
            TT_TX_ACTIVE: "state-active",
            TT_SPINUP: "state-spinup",
        };
        $stateBadge.className = "state-badge " + (stateMap[radarState] || "state-off");
        $stateBadge.textContent = radarState.replace(/_/g, " ");

        $statusText.textContent = "Scanner: " + radarState.replace(/_/g, " ");

        if (status.warmup_countdown > 0) {
            $warmupText.textContent = "WARMUP: " + status.warmup_countdown + "s";
        } else {
            $warmupText.textContent = "";
        }

        // Update radar connection
        if (status.connected !== undefined) {
            connected = status.connected;
        }

        // Update settings display from status
        if (status.settings) {
            updateSettingsUI(status.settings);
        }

        // Update status panel
        updateStatusPanel();
    }

    function updateStatusPanel() {
        if ($stRadarState) {
            $stRadarState.textContent = radarState.replace(/_/g, " ");
            $stRadarState.className = "status-value" + (
                radarState.includes("ACTIVE") ? " st-active" :
                radarState === "WARMUP" || radarState.includes("SPINUP") ? " st-warn" :
                radarState === "OFF" ? " st-error" : ""
            );
        }
        if ($stConnection) {
            $stConnection.textContent = serverConnected ? (connected ? "RADAR + SERVER" : "SERVER ONLY") : "DISCONNECTED";
            $stConnection.className = "status-value" + (
                serverConnected && connected ? " st-active" :
                serverConnected ? " st-warn" : " st-error"
            );
        }
        if ($stRange) {
            $stRange.textContent = rangeNm + " NM";
        }
        if ($stAntenna) {
            $stAntenna.textContent = antennaAngle.toFixed(1) + "°";
        }
        if ($stSpokes) {
            $stSpokes.textContent = numSpokes;
        }
        if ($stBins) {
            $stBins.textContent = rangeBins;
        }
    }

    function updateSettingsUI(settings, force) {
        // Always persist latest radar-reported settings
        saveSettings(settings);

        // Always update the range label and internal state (these don't stutter)
        rangeNm = settings.range_nm || 1.0;
        $rangeLabel.textContent = rangeNm + " NM";

        // Skip updating controls if user recently interacted (prevents stutter)
        if (!force && isSettingsLocked()) return;

        $selRange.value = String(rangeNm);

        $chkGainAuto.checked = settings.gain_mode === 1;
        $rngGain.value = settings.gain_level;
        $rngGain.disabled = settings.gain_mode === 1;
        $lblGainVal.textContent = settings.gain_level;

        $selSeaMode.value = String(settings.sea_clutter_mode);
        $rngRain.value = settings.rain_clutter;
        $lblRainVal.textContent = settings.rain_clutter;

        $chkFtc.checked = settings.ftc_mode === 1;
        $chkCrosstalk.checked = settings.crosstalk === 1;

        $numDomeOffset.value = settings.dome_offset;
        $chkDomeFast.checked = settings.dome_speed === 1;

        $chkTtEnable.checked = settings.timed_transmit_mode === 1;
        $numTtTx.value = settings.timed_transmit_tx || 1;
        $numTtStandby.value = settings.timed_transmit_standby || 5;
    }

    // =====================================================================
    // Socket.IO connection
    // =====================================================================
    function connectSocket() {
        updateConnectionUI("connecting");

        // Auto-detect server URL (works behind reverse proxy and direct)
        const protocol = window.location.protocol;
        const host = window.location.host;
        const url = protocol + "//" + host;

        socket = io(url + "/radar", {
            transports: ["websocket", "polling"],
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            timeout: 10000,
        });

        socket.on("connect", function () {
            serverConnected = true;
            updateConnectionUI("connected");
            $statusText.textContent = "Connected to server";
        });

        socket.on("disconnect", function (reason) {
            serverConnected = false;
            updateConnectionUI("disconnected");
            $statusText.textContent = "Disconnected: " + reason;
        });

        socket.on("connect_error", function () {
            updateConnectionUI("disconnected");
        });

        socket.on("reconnecting", function () {
            updateConnectionUI("connecting");
        });

        // Radar events
        socket.on("radar:status", function (data) {
            updateRadarState(data);
        });

        socket.on("radar:dimensions", function (data) {
            numSpokes = data.num_spokes;
            rangeBins = data.range_bins;
            sweepData = new Uint8Array(numSpokes * rangeBins);
        });

        socket.on("radar:sweep", function (data) {
            numSpokes = data.num_spokes;
            rangeBins = data.range_bins;
            // Decode base64
            const raw = atob(data.data);
            const len = raw.length;
            sweepData = new Uint8Array(len);
            for (let i = 0; i < len; i++) {
                sweepData[i] = raw.charCodeAt(i);
            }
            // Record sample if active
            recSample();
        });

        socket.on("radar:settings", function (data) {
            if (data.settings) {
                updateSettingsUI(data.settings);
            }
        });

        socket.on("radar:scanline", function (data) {
            antennaAngle = data.angle;
            if ($stAntenna) $stAntenna.textContent = antennaAngle.toFixed(1) + "°";
        });
    }

    // =====================================================================
    // Send commands
    // =====================================================================
    function sendCmd(cmd, params) {
        if (!socket || !serverConnected) return;
        socket.emit("radar:command", Object.assign({ cmd: cmd }, params || {}));
    }

    // =====================================================================
    // Control event bindings
    // =====================================================================
    function bindControls() {
        $btnTxOn.addEventListener("click", function () { sendCmd("tx_on"); });
        $btnTxOff.addEventListener("click", function () { sendCmd("tx_off"); });

        // Recording controls
        document.getElementById("btn-rec-toggle").addEventListener("click", function () {
            if (recActive) { recStop(); } else { recStart(); }
        });
        document.getElementById("btn-rec-download").addEventListener("click", recDownload);

        // Display controls (client-side only, not sent to radar)
        $clrScan.addEventListener("input", function () {
            scanColor = hexToRgb(this.value);
            saveDisplaySettings();
        });
        $rngBrightness.addEventListener("input", function () {
            brightness = parseInt(this.value);
            $lblBrightnessVal.textContent = brightness;
            saveDisplaySettings();
        });
        $rngPersistence.addEventListener("input", function () {
            persistence = parseInt(this.value);
            $lblPersistenceVal.textContent = persistence;
            saveDisplaySettings();
        });
        $rngTrail.addEventListener("input", function () {
            trailTimeout = parseInt(this.value);
            $lblTrailVal.textContent = trailTimeout === 0 ? "OFF" : trailTimeout + "s";
            saveDisplaySettings();
        });

        $selRange.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_range", { nm: parseFloat(this.value) });
        });

        $chkGainAuto.addEventListener("change", function () {
            lockSettingsUI();
            if (this.checked) {
                sendCmd("set_gain_auto");
                $rngGain.disabled = true;
            } else {
                sendCmd("set_gain_manual", { level: parseInt($rngGain.value) });
                $rngGain.disabled = false;
            }
        });

        $rngGain.addEventListener("input", function () {
            lockSettingsUI();
            $lblGainVal.textContent = this.value;
        });
        $rngGain.addEventListener("change", function () {
            lockSettingsUI();
            if (!$chkGainAuto.checked) {
                sendCmd("set_gain_manual", { level: parseInt(this.value) });
            }
        });

        $selSeaMode.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_sea_clutter", { mode: parseInt(this.value) });
        });

        $rngRain.addEventListener("input", function () {
            lockSettingsUI();
            $lblRainVal.textContent = this.value;
        });
        $rngRain.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_rain_clutter", { level: parseInt(this.value) });
        });

        $chkFtc.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_ftc", { on: this.checked });
        });

        $chkCrosstalk.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_crosstalk", { on: this.checked });
        });

        $numDomeOffset.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_dome_offset", { offset: parseInt(this.value) });
        });

        $chkDomeFast.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_dome_speed", { fast: this.checked });
        });

        $chkTtEnable.addEventListener("change", function () {
            lockSettingsUI();
            sendCmd("set_timed_transmit", {
                mode: this.checked ? 1 : 0,
                tx_min: parseInt($numTtTx.value),
                standby_min: parseInt($numTtStandby.value),
            });
        });

        $numTtTx.addEventListener("change", function () {
            lockSettingsUI();
            if ($chkTtEnable.checked) {
                sendCmd("set_timed_transmit", {
                    mode: 1,
                    tx_min: parseInt(this.value),
                    standby_min: parseInt($numTtStandby.value),
                });
            }
        });

        $numTtStandby.addEventListener("change", function () {
            lockSettingsUI();
            if ($chkTtEnable.checked) {
                sendCmd("set_timed_transmit", {
                    mode: 1,
                    tx_min: parseInt($numTtTx.value),
                    standby_min: parseInt(this.value),
                });
            }
        });
    }

    // =====================================================================
    // Init
    // =====================================================================
    function init() {
        initCanvas();
        restoreSettingsToUI();
        bindControls();
        connectSocket();
        requestAnimationFrame(animationLoop);
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
