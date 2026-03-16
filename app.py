#!/usr/bin/env python3
"""
GRADAR – Garmin GMR18 Radar Tools
Entry point.
"""

import logging
import os
import signal
import sys

from config import config_by_name
from web.app import create_app

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)-18s] %(levelname)-7s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("gradar")


def main():
    env = os.environ.get("GRADAR_ENV", "development")
    cfg = config_by_name.get(env, config_by_name["default"])

    app, socketio, radar, sweep_thread = create_app(
        config={k: getattr(cfg, k) for k in dir(cfg) if k.isupper()}
    )

    # Graceful shutdown
    def shutdown(sig, frame):
        log.info("Shutting down…")
        radar.stop()
        sys.exit(0)

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)

    # Start radar subsystem
    radar.start()
    sweep_thread.start()

    log.info("GRADAR starting on %s:%d (env=%s)", cfg.HOST, cfg.PORT, env)
    socketio.run(
        app,
        host=cfg.HOST,
        port=cfg.PORT,
        debug=cfg.DEBUG,
        use_reloader=False,
        allow_unsafe_werkzeug=True,
    )


if __name__ == "__main__":
    main()
