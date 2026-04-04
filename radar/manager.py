"""
Radar data manager – maintains the internal representation of radar state
and scan data.  Provides a clean API for the web layer.
"""

import logging
import threading
import time
from typing import Any, Dict, List, Optional

import numpy as np

from . import protocol as proto
from .network import RadarReceiver, RadarCommander

log = logging.getLogger(__name__)

# Number of spokes in a full revolution (0-358 in 2° increments = 180 spokes)
# However, each scanline packet carries 4 sub-scans at 0.5° offsets,
# giving us 720 spokes for full resolution.
NUM_SPOKES = 720
MAX_RANGE_BINS = 1024  # will resize dynamically


class RadarManager:
    """Central radar state and scan data store."""

    def __init__(self, notify_callback=None):
        """
        Args:
            notify_callback: Called with (event_type: str, data: dict) whenever
                             state changes that the UI should know about.
        """
        self._notify = notify_callback or (lambda *a: None)
        self._lock = threading.Lock()

        # Scan data buffer: polar array [spoke_index, range_bin] uint8
        self._range_bins = 512
        self.scan_data = np.zeros((NUM_SPOKES, self._range_bins), dtype=np.uint8)
        self._sweep_counter = 0

        # Current antenna angle (0-359.5 in 0.5° steps → 0-719 spoke index)
        self.antenna_angle: float = 0.0

        # Scanner state
        self.scanner_state: int = proto.ScannerState.STANDBY
        self.warmup_countdown: int = 0
        self.radar_state: int = proto.RadarState.OFF

        # Current settings (updated from scanline metadata)
        self.settings: Dict[str, Any] = {
            "range_nm": 1.0,
            "range_meters": 1852,
            "display_meters": 1852,
            "gain_level": 50,
            "gain_mode": 0,         # 0=manual, 1=auto
            "sea_clutter_level": 0,
            "sea_clutter_mode": 0,
            "rain_clutter": 0,
            "dome_offset": 0,
            "ftc_mode": 0,
            "crosstalk": 0,
            "timed_transmit_mode": 0,
            "timed_transmit_tx": 0,
            "timed_transmit_standby": 0,
            "dome_speed": 0,
        }

        # Connection tracking
        self.radar_connected = False
        self._last_data_time: float = 0.0

        # Network components
        self.receiver: Optional[RadarReceiver] = None
        self.commander: Optional[RadarCommander] = None

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def start(self):
        """Start receiver and commander."""
        self.commander = RadarCommander()
        self.receiver = RadarReceiver(callback=self._on_packet)
        self.receiver.start()
        log.info("RadarManager started")

    def stop(self):
        if self.receiver:
            self.receiver.stop()
        if self.commander:
            self.commander.close()
        log.info("RadarManager stopped")

    # ------------------------------------------------------------------
    # Packet handling
    # ------------------------------------------------------------------
    def _on_packet(self, pkt):
        if isinstance(pkt, proto.ScanlinePacket):
            self._handle_scanline(pkt)
        elif isinstance(pkt, proto.StatusPacket):
            self._handle_status(pkt)
        elif isinstance(pkt, proto.ResponsePacket):
            pass  # ACK – nothing to do currently

    def _handle_scanline(self, pkt: proto.ScanlinePacket):
        with self._lock:
            # Build new settings from scanline metadata
            new_settings = {
                "range_meters": pkt.range_meters,
                "display_meters": pkt.display_meters,
                "range_nm": round(proto.range_meters_to_nm(pkt.range_meters), 3),
                "gain_level": pkt.gain_level,
                "gain_mode": pkt.gain_mode,
                "sea_clutter_level": pkt.sea_clutter_level,
                "sea_clutter_mode": pkt.sea_clutter_mode,
                "rain_clutter": pkt.rain_clutter,
                "dome_offset": pkt.dome_offset,
                "ftc_mode": pkt.ftc_mode,
                "crosstalk": pkt.crosstalk,
                "timed_transmit_mode": pkt.timed_transmit_mode,
                "timed_transmit_tx": pkt.timed_transmit_tx,
                "timed_transmit_standby": pkt.timed_transmit_standby,
                "dome_speed": pkt.dome_speed,
            }

            # Detect settings changes and notify clients
            settings_changed = any(
                self.settings.get(k) != v for k, v in new_settings.items()
            )
            self.settings.update(new_settings)

            # Resize buffer if scan_length changed
            if pkt.scan_length != self._range_bins and pkt.scan_length > 0:
                self._range_bins = pkt.scan_length
                self.scan_data = np.zeros(
                    (NUM_SPOKES, self._range_bins), dtype=np.uint8
                )
                self._sweep_counter = 0

            # Unpack 4 sub-scans (each scan_length bytes, 0.5° apart)
            sub_scan_len = pkt.scan_length
            base_angle = pkt.angle  # degrees, 0-358 even

            for i in range(4):
                offset = i * sub_scan_len
                if offset + sub_scan_len > len(pkt.line_data):
                    break
                spoke_angle = base_angle + i * 0.5
                spoke_idx = int(spoke_angle * 2) % NUM_SPOKES
                row = pkt.line_data[offset : offset + sub_scan_len]
                self.scan_data[spoke_idx, : len(row)] = np.frombuffer(
                    row, dtype=np.uint8
                )

            # Track antenna position (latest sub-scan)
            self.antenna_angle = (base_angle + 1.5) % 360.0

            self._last_data_time = time.time()
            if not self.radar_connected:
                self.radar_connected = True

            # If we're receiving scanlines, the radar must be transmitting.
            # Update state if it hasn't been set by a status packet yet.
            if self.radar_state in (proto.RadarState.OFF, proto.RadarState.STANDBY):
                self.radar_state = proto.RadarState.TX_ACTIVE
                settings_changed = True  # force full status push on state change

            if settings_changed:
                self._notify("settings", {"settings": dict(self.settings)})

            # Notify at the end of each 2° packet (every ~5.6ms at 24 rpm)
            self._notify("scanline", {
                "angle": self.antenna_angle,
                "base_angle": base_angle,
            })

    def _handle_status(self, pkt: proto.StatusPacket):
        changed = (
            pkt.scanner_state != self.scanner_state
            or pkt.warmup_countdown != self.warmup_countdown
        )
        self.scanner_state = pkt.scanner_state
        self.warmup_countdown = pkt.warmup_countdown

        # Receiving any packet means the radar is connected
        if not self.radar_connected:
            self.radar_connected = True

        self._last_data_time = time.time()

        # Map scanner state → radar state
        state_map = {
            proto.ScannerState.WARMUP: proto.RadarState.WARMUP,
            proto.ScannerState.STANDBY: proto.RadarState.STANDBY,
            proto.ScannerState.TX_ACTIVE: proto.RadarState.TX_ACTIVE,
            proto.ScannerState.SPINUP: proto.RadarState.SPINUP,
            proto.ScannerState.TIMED_TX_STANDBY: proto.RadarState.TT_STANDBY,
            proto.ScannerState.TIMED_TX_ACTIVE: proto.RadarState.TT_TX_ACTIVE,
            proto.ScannerState.TIMED_TX_SPINUP: proto.RadarState.TT_SPINUP,
        }
        new_state = state_map.get(pkt.scanner_state)
        if new_state is None:
            log.warning("Unknown scanner_state: %d", pkt.scanner_state)
            new_state = proto.RadarState.STANDBY
        self.radar_state = new_state

        if changed:
            self._notify("status", self.get_status())

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def get_status(self) -> Dict[str, Any]:
        return {
            "scanner_state": self.scanner_state,
            "radar_state": int(self.radar_state),
            "radar_state_name": proto.RadarState(self.radar_state).name,
            "warmup_countdown": self.warmup_countdown,
            "connected": self.radar_connected,
            "settings": dict(self.settings),
        }

    def get_spoke_data(self, start_spoke: int, count: int) -> bytes:
        """Return raw spoke data as bytes for a range of spokes."""
        with self._lock:
            end = min(start_spoke + count, NUM_SPOKES)
            return self.scan_data[start_spoke:end].tobytes()

    def get_full_sweep(self) -> bytes:
        """Return the entire 720×N polar scan buffer as bytes."""
        with self._lock:
            return self.scan_data.tobytes()

    def get_sweep_dimensions(self) -> Dict[str, int]:
        with self._lock:
            return {
                "num_spokes": NUM_SPOKES,
                "range_bins": self._range_bins,
            }

    def get_sweep_snapshot(self) -> tuple:
        """Return (dimensions_dict, sweep_bytes) atomically."""
        with self._lock:
            dims = {
                "num_spokes": NUM_SPOKES,
                "range_bins": self._range_bins,
            }
            data = self.scan_data.tobytes()
        return dims, data

    # ------------------------------------------------------------------
    # Command pass-through
    # ------------------------------------------------------------------
    def command(self, cmd: str, **kwargs):
        """Execute a radar command by name."""
        if not self.commander:
            return
        dispatch = {
            "tx_on": lambda: self.commander.tx_on(),
            "tx_off": lambda: self.commander.tx_off(),
            "set_range": lambda: self.commander.set_range(float(kwargs["nm"])),
            "set_gain_auto": lambda: self.commander.set_gain_auto(),
            "set_gain_manual": lambda: self.commander.set_gain_manual(int(kwargs["level"])),
            "set_sea_clutter": lambda: self.commander.set_sea_clutter(
                int(kwargs["mode"]), int(kwargs.get("level", 0))
            ),
            "set_rain_clutter": lambda: self.commander.set_rain_clutter(int(kwargs["level"])),
            "set_dome_offset": lambda: self.commander.set_dome_offset(int(kwargs["offset"])),
            "set_ftc": lambda: self.commander.set_ftc(bool(kwargs["on"])),
            "set_crosstalk": lambda: self.commander.set_crosstalk(bool(kwargs["on"])),
            "set_timed_transmit": lambda: self.commander.set_timed_transmit(
                int(kwargs["mode"]), int(kwargs["tx_min"]), int(kwargs["standby_min"])
            ),
            "set_dome_speed": lambda: self.commander.set_dome_speed(bool(kwargs["fast"])),
        }
        handler = dispatch.get(cmd)
        if handler:
            handler()
            log.info("Command sent: %s %s", cmd, kwargs)
        else:
            log.warning("Unknown command: %s", cmd)
