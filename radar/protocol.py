"""
Garmin GMR18 Radar Protocol Constants and Packet Definitions.

Protocol reverse-engineered from:
  - https://github.com/bdbcat/gradar_pi
  - https://github.com/promovicz/garmin-radar
"""

import struct
from dataclasses import dataclass, field
from enum import IntEnum
from typing import Optional


# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------
RADAR_MULTICAST_ADDR = "239.254.2.0"
RADAR_DATA_PORT = 50100
RADAR_CONTROL_PORT = 50101
RADAR_REMOTE_ADDR = "172.16.2.0"

# ---------------------------------------------------------------------------
# Frame types – incoming (data / status)
# ---------------------------------------------------------------------------
FRAME_SCANLINE = 0x02A3
FRAME_STATUS = 0x02A5
FRAME_RESPONSE = 0x02A7
FRAME_UNKNOWN = 0x02AC

# ---------------------------------------------------------------------------
# Frame types – outgoing (commands)
# ---------------------------------------------------------------------------
CMD_TX_CONTROL = 0x02B2
CMD_RANGE = 0x02B3
CMD_GAIN = 0x02B4
CMD_SEA_CLUTTER = 0x02B5
CMD_RAIN_CLUTTER = 0x02B6
CMD_DOME_OFFSET = 0x02B7
CMD_FTC = 0x02B8
CMD_CROSSTALK = 0x02B9
CMD_TIMED_TRANSMIT = 0x02BB
CMD_DOME_SPEED = 0x02BE

# ---------------------------------------------------------------------------
# Scanner states (from status packets)
# ---------------------------------------------------------------------------
class ScannerState(IntEnum):
    WARMUP = 1
    TIMED_TX_STANDBY = 2
    STANDBY = 3
    TX_ACTIVE = 4
    SPINUP = 5
    TIMED_TX_ACTIVE = 7
    TIMED_TX_SPINUP = 8


# ---------------------------------------------------------------------------
# Application-level radar states
# ---------------------------------------------------------------------------
class RadarState(IntEnum):
    OFF = 0
    ACTIVATE = 1
    WARMUP = 2
    STANDBY = 3
    SPINUP = 4
    TX_ACTIVE = 5
    TT_STANDBY = 6
    TT_TX_ACTIVE = 7
    TT_SPINUP = 8


# ---------------------------------------------------------------------------
# Supported ranges (nautical miles)
# ---------------------------------------------------------------------------
RANGES_NM = [
    0.125, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0,
    4.0, 6.0, 8.0, 12.0, 16.0, 24.0, 36.0, 48.0,
]

NM_TO_METERS = 1852.0


def range_nm_to_meters(nm: float) -> int:
    """Convert nautical miles to the wire format (meters - 1)."""
    return int(nm * NM_TO_METERS) - 1


def range_meters_to_nm(meters: int) -> float:
    """Convert wire-format meters back to nautical miles."""
    return (meters + 1) / NM_TO_METERS


# ---------------------------------------------------------------------------
# Gain constants
# ---------------------------------------------------------------------------
GAIN_AUTO = 344


# ---------------------------------------------------------------------------
# Data classes for parsed packets
# ---------------------------------------------------------------------------
@dataclass
class ScanlinePacket:
    """One received scanline frame (may contain 4 sub-scans at 0.5° offsets)."""
    angle: int                  # 0-358 in 2° steps
    scan_length: int            # number of range bins per sub-scan
    range_meters: int
    display_meters: int
    gain_level: int
    gain_mode: int              # 0=manual, 1=auto
    sea_clutter_level: int
    sea_clutter_mode: int
    rain_clutter: int
    dome_offset: int
    ftc_mode: int
    crosstalk: int
    timed_transmit_mode: int
    timed_transmit_tx: int
    timed_transmit_standby: int
    dome_speed: int             # 0=24rpm, 1=30rpm
    line_data: bytes            # raw return data (4 * scan_length bytes)


@dataclass
class StatusPacket:
    scanner_state: int
    warmup_countdown: int


@dataclass
class ResponsePacket:
    payload: bytes


# ---------------------------------------------------------------------------
# Packet parser
# ---------------------------------------------------------------------------
def parse_packet(data: bytes) -> Optional[object]:
    """Parse a raw UDP datagram from the radar.

    Returns a ScanlinePacket, StatusPacket, ResponsePacket, or None.
    """
    if len(data) < 4:
        return None

    frame_type = struct.unpack_from("<I", data, 0)[0]

    if frame_type == FRAME_SCANLINE:
        return _parse_scanline(data)
    elif frame_type == FRAME_STATUS:
        return _parse_status(data)
    elif frame_type == FRAME_RESPONSE:
        return ResponsePacket(payload=data[4:])
    return None


# Scanline header layout (from gradar_pi radar_scanline_pkt, all little-endian):
#   0: packet_type          u32
#   4: len1                 u32   (remaining packet length after first 8 bytes)
#   8: angle                u16   (0-358 in 2° steps)
#  10: scan_length_bytes    u16   (TOTAL data bytes for all 4 sub-scans)
#  12: display_meters       u32
#  16: range_meters         u32
#  20: gain_level[4]        u8×4  ([0]=level, [1]=mode)
#  24: sea_clutter[4]       u8×4  ([0]=level, [1]=mode)
#  28: rain_clutter[4]      u8×4  ([0]=level)
#  32: dome_offset          i16
#  34: ftc_mode             u8
#  35: crosstalk_onoff      u8
#  36: fills[2]             u16×2
#  40: timed_transmit[4]    u8×4  ([0]=mode, [1]=tx_min, [2]=standby_min)
#  44: dome_speed           u8
#  45: fillc[7]             7 bytes padding
# Data begins at offset 52.

_SCANLINE_HDR = struct.Struct(
    "<"
    "I"       # packet_type          (0)
    "I"       # len1                 (4)
    "H"       # angle                (8)
    "H"       # scan_length_bytes    (10)
    "I"       # display_meters       (12)
    "I"       # range_meters         (16)
    "BBBB"    # gain_level[4]        (20)
    "BBBB"    # sea_clutter[4]       (24)
    "BBBB"    # rain_clutter[4]      (28)
    "h"       # dome_offset          (32)
    "B"       # ftc_mode             (34)
    "B"       # crosstalk_onoff      (35)
    "HH"      # fills[2]             (36)
    "BBBB"    # timed_transmit[4]    (40)
    "B"       # dome_speed           (44)
    "7s"      # fillc[7]             (45)
)
_SCANLINE_HDR_SIZE = _SCANLINE_HDR.size  # 52 bytes

def _parse_scanline(data: bytes) -> Optional[ScanlinePacket]:
    if len(data) < _SCANLINE_HDR_SIZE:
        return None
    fields = _SCANLINE_HDR.unpack_from(data, 0)
    (packet_type, len1, angle, scan_length_bytes,
     display_meters, range_meters,
     gain0, gain1, gain2, gain3,
     sea0, sea1, sea2, sea3,
     rain0, rain1, rain2, rain3,
     dome_offset, ftc, crosstalk,
     fill0, fill1,
     tt0, tt1, tt2, tt3,
     dome_speed, fillc) = fields

    line_data = data[_SCANLINE_HDR_SIZE:]
    # scan_length_bytes is the TOTAL for all 4 sub-scans combined.
    # Per sub-scan length = scan_length_bytes // 4.
    scan_length = scan_length_bytes // 4

    return ScanlinePacket(
        angle=angle,
        scan_length=scan_length,
        range_meters=range_meters,
        display_meters=display_meters,
        gain_level=gain0,
        gain_mode=gain1,
        sea_clutter_level=sea0,
        sea_clutter_mode=sea1,
        rain_clutter=rain0,
        dome_offset=dome_offset,
        ftc_mode=ftc,
        crosstalk=crosstalk,
        timed_transmit_mode=tt0,
        timed_transmit_tx=tt1,
        timed_transmit_standby=tt2,
        dome_speed=dome_speed,
        line_data=line_data,
    )


# Status packet layout (from gradar_pi rad_status_pkt):
#   0: packet_type   u32
#   4: len1          u32
#   8: parm1         u16  (scanner_state)
#  10: parm2         u16  (warmup_countdown)
#  12: parm3         u32
#  16: parm4         u32

def _parse_status(data: bytes) -> Optional[StatusPacket]:
    if len(data) < 12:
        return None
    _, _, state, countdown = struct.unpack_from("<IIHH", data, 0)
    return StatusPacket(scanner_state=state, warmup_countdown=countdown)


# ---------------------------------------------------------------------------
# Command builders  – return bytes ready to send via UDP
# ---------------------------------------------------------------------------
def _build_cmd(cmd_type: int, fmt: str, *values) -> bytes:
    payload = struct.pack(fmt, *values)
    header = struct.pack("<II", cmd_type, len(payload))
    return header + payload


def cmd_tx_on() -> bytes:
    return _build_cmd(CMD_TX_CONTROL, "<H", 2)


def cmd_tx_off() -> bytes:
    return _build_cmd(CMD_TX_CONTROL, "<H", 1)


def cmd_set_range(nm: float) -> bytes:
    meters = range_nm_to_meters(nm)
    return _build_cmd(CMD_RANGE, "<I", meters)


def cmd_set_gain_auto() -> bytes:
    return _build_cmd(CMD_GAIN, "<I", GAIN_AUTO)


def cmd_set_gain_manual(level: int) -> bytes:
    """level: 0-100 mapped to radar scale."""
    return _build_cmd(CMD_GAIN, "<I", level)


_SEA_CLUTTER_PRESETS = {0: 0x00, 1: 0x21, 2: 0x43, 3: 0x64}

def cmd_set_sea_clutter(mode: int, level: int = 0) -> bytes:
    """mode: 0=off, 1=33%, 2=67%, 3=100%.  level for manual override."""
    preset_level = _SEA_CLUTTER_PRESETS.get(mode, level)
    return _build_cmd(CMD_SEA_CLUTTER, "<BBBB", preset_level, mode, 0, 0)


def cmd_set_rain_clutter(level: int) -> bytes:
    return _build_cmd(CMD_RAIN_CLUTTER, "<I", level)


def cmd_set_dome_offset(offset: int) -> bytes:
    return _build_cmd(CMD_DOME_OFFSET, "<h", offset)


def cmd_set_ftc(on: bool) -> bytes:
    return _build_cmd(CMD_FTC, "<B", 1 if on else 0)


def cmd_set_crosstalk(on: bool) -> bytes:
    return _build_cmd(CMD_CROSSTALK, "<B", 1 if on else 0)


def cmd_set_timed_transmit(mode: int, tx_min: int, standby_min: int) -> bytes:
    return _build_cmd(CMD_TIMED_TRANSMIT, "<BBBB", mode, tx_min, standby_min, 0)


def cmd_set_dome_speed(fast: bool) -> bytes:
    """fast=False → 24 rpm, fast=True → 30 rpm."""
    return _build_cmd(CMD_DOME_SPEED, "<B", 1 if fast else 0)
