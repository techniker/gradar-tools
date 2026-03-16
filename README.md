# GRADAR – Garmin GMR18 Radar Tools

A Python Flask application that communicates with a Garmin GMR18 radar scanner via Ethernet and provides a military-style web interface for radar display and control.

## Features

- Real-time radar scope with bearing circle, range rings, sweep line animation, and target display
- Full control of all radar settings (TX, range, gain, sea/rain clutter, FTC, crosstalk, dome offset/speed, timed transmit)
- Multi-user support – multiple browsers can view and control the radar simultaneously
- Resilient WebSocket communication with automatic reconnection and long-polling fallback
- Works directly on port 5004 or behind an nginx reverse proxy
- Modular architecture for future expansion

## Requirements

- Python 3.10+
- Network interface connected to the Garmin GMR18 radar
- The radar scanner communicates on the `172.16.2.0/24` subnet

## Network Interface Configuration

The Garmin GMR18 radar uses a fixed IP scheme. Your machine's network interface that is connected to the radar must be configured on the same subnet.

### Identify the interface

Find the interface connected to the radar:

```bash
ip link show          # Linux
ifconfig              # macOS
```

Typically this is a dedicated Ethernet port (e.g. `eth1`, `enp2s0`, `en5`).

### Assign a static IP

The radar lives at `172.16.2.0`. Your interface needs an IP in the same subnet so the radar is reachable. A `/20` mask (`255.255.240.0`) covering `172.16.0.0–172.16.15.255` works well and allows other devices on the `172.16.x.x` range to coexist.

**Linux (temporary):**

```bash
sudo ip addr add 172.16.1.1/20 dev eth1
sudo ip link set eth1 up
```

**Linux (persistent – netplan, e.g. Ubuntu/Debian):**

Create or edit `/etc/netplan/99-radar.yaml`:

```yaml
network:
  version: 2
  ethernets:
    eth1:
      addresses:
        - 172.16.1.1/20
      dhcp4: false
```

Then apply:

```bash
sudo netplan apply
```

**Linux (persistent – /etc/network/interfaces, e.g. Debian without netplan):**

Add to `/etc/network/interfaces`:

```
auto eth1
iface eth1 inet static
    address 172.16.1.1
    netmask 255.255.240.0
```

Then apply:

```bash
sudo ifup eth1
```

**macOS:**

```bash
sudo ifconfig en5 172.16.1.1 netmask 255.255.240.0 up
```

Or configure it permanently in **System Settings → Network** – select the interface, set Configure IPv4 to "Manually", IP `172.16.1.1`, Subnet Mask `255.255.240.0`.

Replace `eth1`/`en5` with your actual interface name (check with `ip link show` or `ifconfig`).

### Enable multicast

The radar sends scan data via multicast on `239.254.2.0:50100`. In most cases multicast works out of the box on the local subnet. If you have issues, ensure multicast is not blocked:

```bash
# Add a multicast route for the radar interface (Linux)
sudo ip route add 239.254.2.0/32 dev eth1

# Verify multicast group membership (after starting GRADAR)
netstat -gn | grep 239.254.2
```

### Firewall

Allow UDP traffic on the radar ports:

```bash
# Linux (ufw)
sudo ufw allow in on eth1 proto udp from 172.16.2.0/24
sudo ufw allow in on eth1 proto udp to 239.254.2.0

# Linux (iptables)
sudo iptables -A INPUT -i eth1 -p udp --dport 50100 -j ACCEPT
sudo iptables -A INPUT -i eth1 -p udp --dport 50101 -j ACCEPT
```

## Installation

```bash
git clone <repo-url> gradar-tools
cd gradar-tools
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

## Running

```bash
source venv/bin/activate
python app.py
```

The web interface is available at **http://localhost:5004**.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `GRADAR_ENV` | `development` | `development` or `production` |
| `GRADAR_HOST` | `0.0.0.0` | Bind address |
| `GRADAR_PORT` | `5004` | HTTP port |
| `RADAR_REMOTE_ADDR` | `172.16.2.0` | Radar scanner IP |
| `RADAR_MULTICAST_ADDR` | `239.254.2.0` | Multicast group for scan data |
| `RADAR_DATA_PORT` | `50100` | Multicast data port |
| `RADAR_CONTROL_PORT` | `50101` | Command port |

## Nginx Reverse Proxy

An example configuration is provided in `nginx.conf.example`. Copy it to your nginx sites directory and adjust `server_name`:

```bash
sudo cp nginx.conf.example /etc/nginx/sites-available/gradar
sudo ln -s /etc/nginx/sites-available/gradar /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

WebSocket upgrade headers are included in the example config so Socket.IO works through the proxy.

## Project Structure

```
gradar-tools/
├── app.py                  # Entry point
├── config.py               # Environment-based configuration
├── requirements.txt        # Python dependencies
├── nginx.conf.example      # Nginx reverse proxy config
├── radar/                  # Radar protocol module
│   ├── protocol.py         # Wire protocol: constants, packet parsing, command builders
│   ├── network.py          # UDP multicast receiver + command sender (threaded)
│   └── manager.py          # Central state & 720-spoke polar scan buffer (numpy)
├── web/                    # Flask + Socket.IO web layer
│   ├── app.py              # App factory, HTTP routes, Socket.IO events
│   ├── templates/
│   │   └── index.html      # Radar UI
│   └── static/
│       ├── css/radar.css   # Military-style dark theme
│       └── js/radar.js     # Canvas renderer, Socket.IO client, control bindings
└── modules/                # Future expansion modules
```

## Protocol Reference

Communication is based on reverse-engineered protocol documentation from:

- [gradar_pi](https://github.com/bdbcat/gradar_pi) – OpenCPN Garmin radar plugin
- [garmin-radar](https://github.com/promovicz/garmin-radar) – Garmin radar protocol implementation

| Channel | Address | Port | Direction |
|---|---|---|---|
| Scan data (multicast) | `239.254.2.0` | `50100` | Radar → Host |
| Commands (unicast) | `172.16.2.0` | `50101` | Host → Radar |

## License

MIT
