"""
Flask + Socket.IO application for the Garmin GMR18 radar web interface.

Supports multiple concurrent users, connection resilience via Socket.IO
(WebSocket with automatic fallback to long-polling), and nginx reverse proxy.
"""

import base64
import logging
import time
import threading

from flask import Flask, render_template, jsonify
from flask_socketio import SocketIO, emit

from radar.manager import RadarManager

log = logging.getLogger(__name__)


def create_app(config=None) -> tuple:
    """Factory: returns (app, socketio, radar_manager)."""

    app = Flask(
        __name__,
        template_folder="templates",
        static_folder="static",
    )
    app.config["SECRET_KEY"] = "gradar-tools-secret"

    if config:
        app.config.update(config)

    # Socket.IO with cors for reverse proxy and direct access
    socketio = SocketIO(
        app,
        async_mode="threading",
        cors_allowed_origins="*",
        ping_interval=10,
        ping_timeout=20,
        max_http_buffer_size=4 * 1024 * 1024,
    )

    # Radar manager with Socket.IO notification bridge
    def notify_clients(event_type, data):
        socketio.emit(f"radar:{event_type}", data, namespace="/radar")

    radar = RadarManager(notify_callback=notify_clients)

    # ------------------------------------------------------------------
    # Periodic sweep push – send full sweep data at ~2 Hz to all clients
    # ------------------------------------------------------------------
    def sweep_broadcaster():
        while True:
            time.sleep(0.5)
            if radar.radar_connected:
                dims = radar.get_sweep_dimensions()
                sweep = radar.get_full_sweep()
                encoded = base64.b64encode(sweep).decode("ascii")
                socketio.emit(
                    "radar:sweep",
                    {
                        "data": encoded,
                        "num_spokes": dims["num_spokes"],
                        "range_bins": dims["range_bins"],
                    },
                    namespace="/radar",
                )

    sweep_thread = threading.Thread(target=sweep_broadcaster, daemon=True)

    # ------------------------------------------------------------------
    # HTTP routes
    # ------------------------------------------------------------------
    @app.route("/")
    def index():
        return render_template("index.html")

    @app.route("/api/status")
    def api_status():
        return jsonify(radar.get_status())

    @app.route("/api/ranges")
    def api_ranges():
        from radar.protocol import RANGES_NM
        return jsonify({"ranges": RANGES_NM})

    # ------------------------------------------------------------------
    # Socket.IO events – /radar namespace
    # ------------------------------------------------------------------
    @socketio.on("connect", namespace="/radar")
    def on_connect():
        log.info("Client connected")
        emit("radar:status", radar.get_status())
        dims = radar.get_sweep_dimensions()
        emit("radar:dimensions", dims)

    @socketio.on("disconnect", namespace="/radar")
    def on_disconnect():
        log.info("Client disconnected")

    @socketio.on("radar:command", namespace="/radar")
    def on_command(msg):
        cmd = msg.get("cmd")
        kwargs = {k: v for k, v in msg.items() if k != "cmd"}
        log.info("Command from client: %s %s", cmd, kwargs)
        radar.command(cmd, **kwargs)

    @socketio.on("radar:request_status", namespace="/radar")
    def on_request_status():
        emit("radar:status", radar.get_status())

    @socketio.on("radar:request_sweep", namespace="/radar")
    def on_request_sweep():
        dims = radar.get_sweep_dimensions()
        sweep = radar.get_full_sweep()
        encoded = base64.b64encode(sweep).decode("ascii")
        emit("radar:sweep", {
            "data": encoded,
            "num_spokes": dims["num_spokes"],
            "range_bins": dims["range_bins"],
        })

    return app, socketio, radar, sweep_thread
