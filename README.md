> **Beta — "Works with YSF"** — I built this to play around with LAN Beacon. Please use Pi-Star or WPSD for a production install. Once again, this is for testing the LAN Beacon.

# MultiStarConsole

A native Linux **MMDVM digital voice hotspot dashboard and configuration manager** for **Raspberry Pi 4/5** (Raspberry Pi OS 12/13) and **Debian 12/13**.

- **Multi-mode RF & Network activity**: Real-time Last Heard stream (SSE) and per-mode Talkgroup / Reflector linking for **DMR, YSF, D-Star, P25, and NXDN**.
- **Hardware & Display support**: USB modems (e.g. ZUMspot-USB `/dev/ttyACM0`), Raspberry Pi GPIO Simplex/Duplex MMDVM hats (`/dev/ttyAMA0`), and I2C OLED displays (`0.96"` Type 3 / `1.3"` Type 6 via `/dev/i2c-1`).
- **Cross-Mode Bridges**: Built-in management for `YSF2DMR`, `DMR2YSF`, `YSF2P25`, `YSF2NXDN`, and `DMR2NXDN`.
- **Controller-Agent (Push/Pull) Fleet**: Monitor and manage multiple remote MultiStarConsole hotspots from a single Controller over outbound HTTP/HTTPS without inbound firewall port forwarding on remote Agents.

---

## Supported Systems

- **Raspberry Pi OS 12 (Bookworm)** and **13 (Trixie)** on Raspberry Pi 3 / 4 / 5 (`arm64` / `armhf`), plus **Banana Pi** and **NVIDIA Jetson Nano**
- **Debian 12 (Bookworm)** and **13 (Trixie)** (`amd64` / `arm64` / `armhf`)
- **Hardware**: USB MMDVM modem (`/dev/ttyACM*`, `/dev/ttyUSB*`) or Raspberry Pi GPIO Simplex / Duplex MMDVM hat (`/dev/ttyAMA0`), optional I2C OLED display (`/dev/i2c-1`), and plug-and-play 7" capacitive touchscreens (**ELECROW 7" 1024×600 IPS HD HDMI** or Official Pi 7" 800×480)

---

## Native Linux Installation

Run the automated installer on a clean Raspberry Pi OS or Debian system:

```bash
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/shawpbx/MultiStar-Console.git
cd MultiStar-Console
sudo bash install.sh
```

> **Low-memory boards (1–2 GB RAM):** `install.sh` automatically caps parallel C++ compile jobs and creates a temporary 1 GiB build swap file in `/var/tmp` when RAM is tight. You can also force single-threaded builds explicitly:
> ```bash
> sudo BUILD_JOBS=1 bash install.sh
> ```

### What `install.sh` Configures

1. Installs build tools, Python 3 venv, Node.js 22 LTS (if `< 20`), `i2c-tools`, and `mosquitto`.
2. Creates least-privilege system users (`mmdvm` and `multistarconsole`) with `dialout` / `gpio` / `i2c` permissions and scoped `sudoers` rules limited strictly to MultiStarConsole `systemd` units.
3. On Raspberry Pi, writes an `[all]`-scoped hardware block to `/boot/firmware/config.txt` (or `/boot/config.txt`) enabling GPIO 14/15 hardware UART (`/dev/ttyAMA0`) and I2C (`/dev/i2c-1`), and frees the serial console in `cmdline.txt`.
4. Configures a loopback-only Mosquitto MQTT broker (`127.0.0.1:1883`).
5. Compiles native `g4klx` binaries from source (`MMDVMHost` with `ArduiPi_OLED` when available on Raspberry Pi, `YSFGateway`, `P25Gateway`, and `NXDNGateway`) into `/usr/local/bin/`.
6. Builds the Vite frontend and installs the FastAPI backend into `/opt/multistarconsole`.
7. Installs default INI files into `/etc/mmdvmhost` (preserving existing configs on re-runs) and enables `systemd` services:
   - `multistarconsole-web.service` + `nginx.service` (HTTPS Web UI & API on port **443**; HTTP redirects to HTTPS)
   - `mmdvmhost.service`
   - `ysfgateway.service`, `p25gateway.service`, `nxdngateway.service`

### Reboot After Raspberry Pi GPIO / OLED Setup

If the installer updated Raspberry Pi UART or I2C boot settings, reboot once before transmitting on a GPIO hat or OLED display:

```bash
sudo reboot
```

---

## First-Time Configuration

1. Open the dashboard in your browser:
   ```
   https://<your-host-ip>
   ```
2. Go to **Setup → Configuration**.
3. Enter your **Callsign**, **DMR ID**, and **RX/TX Frequencies**.
4. Choose your **Hardware Profile** (USB modem or Raspberry Pi GPIO Simplex / Duplex) and verify the detected serial port (`/dev/ttyACM0` or `/dev/ttyAMA0`).
5. Optionally enable **OLED Display** (`Type=3` for 0.96" SSD1306 or `Type=6` for 1.3" SH1106).
6. Enable your desired digital modes (DMR, YSF, D-Star, P25, NXDN) and click **Save & Restart MMDVMHost**.

---

## 7-Inch Touchscreen Kiosk Mode (ELECROW 1024×600 IPS HD & Pi 7")

MultiStarConsole includes a touch-first Kiosk UI at `/kiosk` (also accessible via the **Kiosk** button in the top bar) with native layouts for both the **ELECROW 7" 1024×600 IPS HD Capacitive Touchscreen** (HDMI + USB HID touch, acrylic stand) and the **Official Raspberry Pi 7" 800×480** display.

### Wiring (ELECROW 7" 1024×600 IPS HD)

1. Connect the monitor **HDMI** port to your board (`HDMI0` Micro-HDMI on Raspberry Pi 4/5, or full-size HDMI on Raspberry Pi 3, Banana Pi, or Jetson Nano).
2. Connect the monitor **Touch / Power Micro-USB** port to a USB port on your board for plug-and-play capacitive touch (`hid-multitouch`—no third-party touch drivers required).
3. Flip the backlight power switch on the back of the panel to **ON**.

### Configure Display Timing & Full-Screen Kiosk Autostart

Run the included touchscreen setup helper as `root`:

```bash
# ELECROW 7" 1024x600 IPS HD (default profile — Raspberry Pi 5/4/3, Banana Pi, Jetson Nano)
sudo multistarconsole-touchscreen --profile elecrow-7-1024x600

# Optional: rotate 180° if mounted inverted on the acrylic stand for cable routing
sudo multistarconsole-touchscreen --profile elecrow-7-1024x600 --rotate 180

# Official Raspberry Pi 7" 800x480 DSI/HDMI display
sudo multistarconsole-touchscreen --profile official-7-800x480

# Reboot to apply HDMI timing and launch Kiosk Mode automatically
sudo reboot
```

- On **Raspberry Pi 5 / 4 (KMS)**, the script configures `video=HDMI-A-1:1024x600M@60D` in `cmdline.txt`.
- On **Raspberry Pi 3 (FKMS / legacy)**, it also writes `[all]` `hdmi_cvt 1024 600 60 6 0 0 0` and `max_usb_current=1` into `config.txt`.
- On **Banana Pi / Jetson Nano**, plug-and-play EDID/KMS and USB HID multitouch are used directly with Chromium kiosk autostart at `https://127.0.0.1/kiosk`.
- To switch display profiles inside the UI at any time, open **Kiosk → System → 7" Touchscreen Profile**. To remove kiosk autostart later, run `sudo multistarconsole-touchscreen --disable`.

---

## Changing or Resetting the Admin Password (Command Line)

Credentials are stored as a salted `scrypt` hash in `/etc/mmdvmhost/auth.json` (`0600`). To change or reset the dashboard login over SSH without exposing your password in shell history:

### Option 1: Interactive Password Tool (Recommended)

```bash
# Change the password for the existing admin account (default: admin)
sudo multistarconsole-passwd

# Or change both the username and password
sudo multistarconsole-passwd --user mycallsign
```

This prompts interactively (masked input), updates `/etc/mmdvmhost/auth.json`, and restarts `multistarconsole-web.service` to sign out existing sessions.

### Option 2: Run the Python Helper Directly

If `multistarconsole-passwd` has not been installed yet, run the built-in CLI directly from `/opt/multistarconsole`:

```bash
cd /opt/multistarconsole
sudo MULTISTAR_AUTH_FILE=/etc/mmdvmhost/auth.json \
  /opt/multistarconsole/venv/bin/python -m backend.auth set-password --user admin
sudo systemctl restart multistarconsole-web.service
```

### Option 3: Reset Back to the First-Run Setup Screen

If you want to clear the saved login and set up a new admin account in the browser:

```bash
sudo multistarconsole-passwd --reset
# Or manually:
sudo rm -f /etc/mmdvmhost/auth.json && sudo systemctl restart multistarconsole-web.service
```

> **Note:** If you explicitly configured `MULTISTAR_ADMIN_PASSWORD` in a systemd override or `.env` file, that environment variable overrides `/etc/mmdvmhost/auth.json` until updated or removed.

---

## Updating from the Command Line

### Fast Dashboard & Backend Update (No C++ Recompile)

If you only want to pull the latest MultiStarConsole web UI and FastAPI backend without rebuilding `MMDVMHost` and the gateways:

```bash
cd ~/MultiStar-Console
git pull --ff-only
sudo rsync -a --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'venv' \
  --exclude 'logs' \
  ./ /opt/multistarconsole/
cd /opt/multistarconsole
sudo npm ci && sudo npm run build
sudo /opt/multistarconsole/venv/bin/pip install -r /opt/multistarconsole/backend/requirements.txt
sudo systemctl restart multistarconsole-web.service
```

### Full Update (Including `MMDVMHost`, Gateways & Systemd Units)

To also recompile the latest upstream `g4klx` binaries and refresh `systemd` units (existing INI files in `/etc/mmdvmhost` are preserved):

```bash
cd ~/MultiStar-Console
git pull --ff-only
sudo bash install.sh
```

---

## Controller-Agent (Push/Pull) Setup

MultiStarConsole supports managing multiple remote hotspots from one **Controller** node over outbound HTTP/HTTPS:

1. **On the Controller node**:
   - Open **Fleet Control → Role & Pairing**, select **Controller**, and register a new **Agent**.
   - Copy the one-time **Agent Bearer Token** and **Controller Endpoint URL**.
2. **On each remote Agent node**:
   - Open **Fleet Control → Role & Pairing**, select **Agent**, paste the **Controller Base URL** and **Pairing Bearer Token**, set the sync interval (5–300s), and click **Save Agent Settings**.
   - Under **Fleet Control → Local Agent Permissions**, choose which remote operations the Controller is allowed to execute (`Service Control`, `Talkgroup Linking`, `Config Push`).

Because Agents initiate all requests outbound to `/api/fleet/push-pull`, remote nodes behind CGNAT, LTE, or home NAT routers require no inbound port forwarding.

---

## Useful Service & Diagnostic Commands

```bash
# Check status of all MultiStarConsole services
systemctl status multistarconsole-web mmdvmhost ysfgateway p25gateway nxdngateway

# Follow live MMDVMHost logs
journalctl -u mmdvmhost -f
tail -f /var/log/mmdvm/mmdvmhost-stdout.log

# Follow MultiStarConsole web backend logs
journalctl -u multistarconsole-web -f

# Verify Raspberry Pi GPIO UART and I2C OLED bus
ls -la /dev/ttyAMA* /dev/serial0 /dev/i2c-*
i2cdetect -y 1
```

---

## Local Development (Mock Mode)

To run the web UI locally on a workstation without an attached MMDVM modem (`MOCK_MODE=true` on port `3000`):

```bash
npm install
npm run dev
```

---

## Inspiration

See [`CREDITS.md`](./CREDITS.md) for the open-source amateur radio digital voice contributors who inspired MultiStarConsole.

---

## TERMS OF USE & DISCLAIMER

This software is licensed free of charge strictly for non-commercial amateur radio purposes. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY CLAIM, DAMAGES, LOSS OF DATA, OR OTHER LIABILITY ARISING FROM THE USE, MISUSE, OR INABILITY TO USE THIS SOFTWARE. Users are solely responsible for ensuring their operation complies with all applicable amateur radio regulations.
