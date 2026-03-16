/**
 * GRADAR – Garmin Radar Web Client
 *
 * Renders polar radar data on a canvas with military-style scope overlay.
 * Communicates with the server via Socket.IO (WebSocket primary, long-poll fallback).
 */

(function () {
    "use strict";

    // =====================================================================
    // Config
    // =====================================================================
    const SWEEP_LINE_COLOR = "rgba(0, 255, 136, 0.85)";
    const SWEEP_TRAIL_SEGMENTS = 0;
    const SWEEP_TRAIL_ANGLE = 0;
    const GRID_COLOR = "rgba(0, 255, 136, 0.12)";
    const RING_COLOR = "rgba(0, 255, 136, 0.20)";
    const RING_LABEL_COLOR = "rgba(0, 255, 136, 0.5)";
    const BEARING_COLOR = "rgba(0, 255, 136, 0.15)";
    const BEARING_LABEL_COLOR = "rgba(0, 255, 136, 0.4)";
    const TARGET_COLOR_LOW = [0, 80, 0];
    const TARGET_COLOR_HIGH = [0, 255, 136];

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
        scopeRadius = (scopeSize / 2) - 40;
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

    function renderSweepData() {
        if (!sweepData) return;

        sweepCtx.clearRect(0, 0, scopeSize, scopeSize);

        // Clip to scope circle
        sweepCtx.save();
        sweepCtx.beginPath();
        sweepCtx.arc(scopeCenterX, scopeCenterY, scopeRadius, 0, Math.PI * 2);
        sweepCtx.clip();

        // Render each spoke as a line from center outward
        const angleStep = (2 * Math.PI) / numSpokes;
        const binStep = scopeRadius / rangeBins;

        for (let spoke = 0; spoke < numSpokes; spoke++) {
            const angle = (spoke * angleStep) - Math.PI / 2; // 0° = North (up)
            const cosA = Math.cos(angle);
            const sinA = Math.sin(angle);

            const baseIdx = spoke * rangeBins;

            for (let bin = 0; bin < rangeBins; bin++) {
                const value = sweepData[baseIdx + bin];
                if (value < 8) continue; // skip noise floor

                const intensity = value / 255;
                const r = Math.round(TARGET_COLOR_LOW[0] + (TARGET_COLOR_HIGH[0] - TARGET_COLOR_LOW[0]) * intensity);
                const g = Math.round(TARGET_COLOR_LOW[1] + (TARGET_COLOR_HIGH[1] - TARGET_COLOR_LOW[1]) * intensity);
                const b = Math.round(TARGET_COLOR_LOW[2] + (TARGET_COLOR_HIGH[2] - TARGET_COLOR_LOW[2]) * intensity);

                const dist = bin * binStep;
                const x = scopeCenterX + cosA * dist;
                const y = scopeCenterY + sinA * dist;

                sweepCtx.fillStyle = `rgba(${r},${g},${b},${Math.min(1, intensity + 0.2)})`;
                sweepCtx.fillRect(x - 0.5, y - 0.5, 1.5, 1.5);
            }
        }

        sweepCtx.restore();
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
        ctx.fillStyle = SWEEP_LINE_COLOR;
        ctx.fill();

        // Scope border
        ctx.beginPath();
        ctx.arc(scopeCenterX, scopeCenterY, scopeRadius, 0, Math.PI * 2);
        ctx.strokeStyle = RING_COLOR;
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    function drawRangeRings() {
        const ringCount = 4;
        for (let i = 1; i <= ringCount; i++) {
            const r = (scopeRadius / ringCount) * i;
            ctx.beginPath();
            ctx.arc(scopeCenterX, scopeCenterY, r, 0, Math.PI * 2);
            ctx.strokeStyle = RING_COLOR;
            ctx.lineWidth = 0.5;
            ctx.stroke();

            // Label
            const labelNm = (rangeNm / ringCount * i).toFixed(2);
            ctx.fillStyle = RING_LABEL_COLOR;
            ctx.font = "10px 'Courier New', monospace";
            ctx.textAlign = "center";
            ctx.fillText(labelNm + " NM", scopeCenterX, scopeCenterY - r + 12);
        }
    }

    function drawBearings() {
        const bearings = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330];
        const labels = ["N", "030", "060", "E", "120", "150", "S", "210", "240", "W", "300", "330"];

        bearings.forEach((deg, i) => {
            const rad = (deg - 90) * Math.PI / 180;
            const x1 = scopeCenterX + Math.cos(rad) * 20;
            const y1 = scopeCenterY + Math.sin(rad) * 20;
            const x2 = scopeCenterX + Math.cos(rad) * scopeRadius;
            const y2 = scopeCenterY + Math.sin(rad) * scopeRadius;

            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.strokeStyle = BEARING_COLOR;
            ctx.lineWidth = 0.5;
            ctx.stroke();

            // Label outside scope
            const lx = scopeCenterX + Math.cos(rad) * (scopeRadius + 16);
            const ly = scopeCenterY + Math.sin(rad) * (scopeRadius + 16);
            ctx.fillStyle = BEARING_LABEL_COLOR;
            ctx.font = "10px 'Courier New', monospace";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(labels[i], lx, ly);
        });
    }

    function drawSweepLine() {
        const rad = (antennaAngle - 90) * Math.PI / 180;
        const endX = scopeCenterX + Math.cos(rad) * scopeRadius;
        const endY = scopeCenterY + Math.sin(rad) * scopeRadius;

        ctx.beginPath();
        ctx.moveTo(scopeCenterX, scopeCenterY);
        ctx.lineTo(endX, endY);
        ctx.strokeStyle = SWEEP_LINE_COLOR;
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }

    // =====================================================================
    // Animation loop
    // =====================================================================
    let lastSweepRender = 0;
    const SWEEP_RENDER_INTERVAL = 500; // re-render sweep data every 500ms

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
    }

    function updateSettingsUI(settings) {
        rangeNm = settings.range_nm || 1.0;
        $rangeLabel.textContent = rangeNm + " NM";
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
        });

        socket.on("radar:scanline", function (data) {
            antennaAngle = data.angle;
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

        $selRange.addEventListener("change", function () {
            sendCmd("set_range", { nm: parseFloat(this.value) });
        });

        $chkGainAuto.addEventListener("change", function () {
            if (this.checked) {
                sendCmd("set_gain_auto");
                $rngGain.disabled = true;
            } else {
                sendCmd("set_gain_manual", { level: parseInt($rngGain.value) });
                $rngGain.disabled = false;
            }
        });

        $rngGain.addEventListener("input", function () {
            $lblGainVal.textContent = this.value;
        });
        $rngGain.addEventListener("change", function () {
            if (!$chkGainAuto.checked) {
                sendCmd("set_gain_manual", { level: parseInt(this.value) });
            }
        });

        $selSeaMode.addEventListener("change", function () {
            sendCmd("set_sea_clutter", { mode: parseInt(this.value) });
        });

        $rngRain.addEventListener("input", function () {
            $lblRainVal.textContent = this.value;
        });
        $rngRain.addEventListener("change", function () {
            sendCmd("set_rain_clutter", { level: parseInt(this.value) });
        });

        $chkFtc.addEventListener("change", function () {
            sendCmd("set_ftc", { on: this.checked });
        });

        $chkCrosstalk.addEventListener("change", function () {
            sendCmd("set_crosstalk", { on: this.checked });
        });

        $numDomeOffset.addEventListener("change", function () {
            sendCmd("set_dome_offset", { offset: parseInt(this.value) });
        });

        $chkDomeFast.addEventListener("change", function () {
            sendCmd("set_dome_speed", { fast: this.checked });
        });

        $chkTtEnable.addEventListener("change", function () {
            sendCmd("set_timed_transmit", {
                mode: this.checked ? 1 : 0,
                tx_min: parseInt($numTtTx.value),
                standby_min: parseInt($numTtStandby.value),
            });
        });

        $numTtTx.addEventListener("change", function () {
            if ($chkTtEnable.checked) {
                sendCmd("set_timed_transmit", {
                    mode: 1,
                    tx_min: parseInt(this.value),
                    standby_min: parseInt($numTtStandby.value),
                });
            }
        });

        $numTtStandby.addEventListener("change", function () {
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
