"""
GRADAR application configuration.
"""

import os


class Config:
    """Base configuration."""
    SECRET_KEY = os.environ.get("GRADAR_SECRET_KEY", "gradar-tools-dev-key")
    HOST = os.environ.get("GRADAR_HOST", "0.0.0.0")
    PORT = int(os.environ.get("GRADAR_PORT", 5004))
    DEBUG = False

    # Radar network (override via env if radar is on a different subnet)
    RADAR_REMOTE_ADDR = os.environ.get("RADAR_REMOTE_ADDR", "172.16.2.0")
    RADAR_MULTICAST_ADDR = os.environ.get("RADAR_MULTICAST_ADDR", "239.254.2.0")
    RADAR_DATA_PORT = int(os.environ.get("RADAR_DATA_PORT", 50100))
    RADAR_CONTROL_PORT = int(os.environ.get("RADAR_CONTROL_PORT", 50101))


class DevelopmentConfig(Config):
    DEBUG = True


class ProductionConfig(Config):
    pass


config_by_name = {
    "development": DevelopmentConfig,
    "production": ProductionConfig,
    "default": DevelopmentConfig,
}
