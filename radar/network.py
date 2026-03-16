"""
Garmin GMR18 network I/O – multicast receiver and command sender.

Runs in dedicated threads; pushes parsed packets through callbacks.
"""

import ipaddress
import logging
import socket
import struct
import threading
import time
from typing import Callable, Optional

import netifaces

from . import protocol as proto

log = logging.getLogger(__name__)


def find_interface_for_radar(radar_ip: str = proto.RADAR_REMOTE_ADDR) -> str:
    """Find the local IP address on the interface that can reach the radar.

    Iterates all network interfaces and returns the local IP whose subnet
    contains the radar address.  Falls back to 0.0.0.0 if none found.
    """
    radar_addr = ipaddress.ip_address(radar_ip)
    for iface in netifaces.interfaces():
        addrs = netifaces.ifaddresses(iface).get(netifaces.AF_INET, [])
        for addr_info in addrs:
            ip = addr_info.get("addr")
            netmask = addr_info.get("netmask")
            if ip and netmask:
                try:
                    network = ipaddress.ip_network(f"{ip}/{netmask}", strict=False)
                    if radar_addr in network:
                        log.info("Radar interface: %s (%s/%s)", iface, ip, netmask)
                        return ip
                except ValueError:
                    continue
    log.warning("No interface found for radar at %s – falling back to 0.0.0.0", radar_ip)
    return "0.0.0.0"


class RadarReceiver(threading.Thread):
    """Listens on the multicast group for radar data / status frames."""

    daemon = True

    def __init__(
        self,
        callback: Callable[[object], None],
        bind_addr: str = "",
        multicast_addr: str = proto.RADAR_MULTICAST_ADDR,
        port: int = proto.RADAR_DATA_PORT,
    ):
        super().__init__(name="RadarReceiver")
        self.callback = callback
        # Auto-detect the correct interface if not explicitly set
        self.bind_addr = bind_addr or find_interface_for_radar()
        self.multicast_addr = multicast_addr
        self.port = port
        self._stop_event = threading.Event()
        self._sock: Optional[socket.socket] = None
        self.connected = False
        self.last_packet_time: float = 0.0

    # ------------------------------------------------------------------
    def stop(self):
        self._stop_event.set()
        if self._sock:
            try:
                self._sock.close()
            except OSError:
                pass

    # ------------------------------------------------------------------
    def run(self):
        while not self._stop_event.is_set():
            try:
                self._listen_loop()
            except Exception:
                log.exception("Receiver error – restarting in 2 s")
                self.connected = False
                time.sleep(2)

    # ------------------------------------------------------------------
    def _listen_loop(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        except AttributeError:
            pass

        sock.bind(("", self.port))

        # Join multicast group
        mreq = struct.pack(
            "4s4s",
            socket.inet_aton(self.multicast_addr),
            socket.inet_aton(self.bind_addr),
        )
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
        sock.settimeout(2.0)
        self._sock = sock
        log.info("Listening on %s:%d (multicast %s)",
                 self.bind_addr, self.port, self.multicast_addr)

        while not self._stop_event.is_set():
            try:
                data, addr = sock.recvfrom(65536)
            except socket.timeout:
                if self.connected and (time.time() - self.last_packet_time > 5.0):
                    self.connected = False
                    log.warning("Radar connection lost (timeout)")
                continue
            except OSError:
                break

            self.last_packet_time = time.time()
            if not self.connected:
                self.connected = True
                log.info("Radar connected (data from %s)", addr)

            pkt = proto.parse_packet(data)
            if pkt is not None:
                try:
                    self.callback(pkt)
                except Exception:
                    log.exception("Callback error")

        sock.close()


class RadarCommander:
    """Sends control commands to the radar via UDP unicast."""

    def __init__(
        self,
        remote_addr: str = proto.RADAR_REMOTE_ADDR,
        port: int = proto.RADAR_CONTROL_PORT,
        bind_addr: str = "",
    ):
        self.remote_addr = remote_addr
        self.port = port
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        # Bind to the radar-facing interface so packets egress correctly
        local_ip = bind_addr or find_interface_for_radar()
        if local_ip != "0.0.0.0":
            self._sock.bind((local_ip, 0))
            log.info("Commander bound to %s → %s:%d", local_ip, remote_addr, port)
        self._lock = threading.Lock()

    def send(self, data: bytes):
        with self._lock:
            try:
                self._sock.sendto(data, (self.remote_addr, self.port))
            except OSError:
                log.exception("Failed to send command")

    def close(self):
        self._sock.close()

    # convenience wrappers ------------------------------------------------
    def tx_on(self):
        self.send(proto.cmd_tx_on())

    def tx_off(self):
        self.send(proto.cmd_tx_off())

    def set_range(self, nm: float):
        self.send(proto.cmd_set_range(nm))

    def set_gain_auto(self):
        self.send(proto.cmd_set_gain_auto())

    def set_gain_manual(self, level: int):
        self.send(proto.cmd_set_gain_manual(level))

    def set_sea_clutter(self, mode: int, level: int = 0):
        self.send(proto.cmd_set_sea_clutter(mode, level))

    def set_rain_clutter(self, level: int):
        self.send(proto.cmd_set_rain_clutter(level))

    def set_dome_offset(self, offset: int):
        self.send(proto.cmd_set_dome_offset(offset))

    def set_ftc(self, on: bool):
        self.send(proto.cmd_set_ftc(on))

    def set_crosstalk(self, on: bool):
        self.send(proto.cmd_set_crosstalk(on))

    def set_timed_transmit(self, mode: int, tx_min: int, standby_min: int):
        self.send(proto.cmd_set_timed_transmit(mode, tx_min, standby_min))

    def set_dome_speed(self, fast: bool):
        self.send(proto.cmd_set_dome_speed(fast))
