# ka9q-web

A browser-based SDR front end for [`ka9q-radio`](https://github.com/ka9q/ka9q-radio), originally created by John Melton (G0ORX) and updated for single-session per-client isolation behind `nginx` and `systemd` socket activation.

## What's new in v2.92.7

- Fixed an RTP payload type collision where 8 kHz stereo `S16BE` PCM audio (`PT 126 / 0x7E` in `radiod`) conflicted with `ka9q-web`'s synthetic channel status frames. Synthetic WebSocket status and spectrum frames now use unassigned payload types `0x46` (`70`) and `0x47` (`71`), outside `radiod`'s `77–127` payload type range, and the browser now plays `0x7E` PCM audio normally.

## What's new in v2.92.6

- The analog passband SNR meter gives the **0 to +50 dB** range more of the arc, so the needle moves farther for each dB. A dashed **−10 to 0 dB** segment marks the range below the needle's 0 dB stop. The passband bar continues to show negative values.

## What's new in v2.92.5

- Choose **SNR** in the meter selector to see signal-to-noise ratio in the active passband. The analog dial spans **−20 to +50 dB** and its **0 dB** mark follows the noise level. The passband SNR bar shows the average and peak.
- The spectrum and waterfall divider handle sits at the left edge of the display, where you can drag it up or down to resize the graphs.

## What's new in v2.92.4

- Expanded the **SSB** passband filter presets (`Filters:` dropdown) with 500 Hz steps up to **6.0 kHz** (`4.0K`, `4.5K`, `5.0K`, `5.5K`, `6.0K`).

## What's new in v2.92.3

- The **Pan** and **Tune** touch drag controls now appear on iPads, tablets, and other touchscreens (`any-pointer: coarse`) in both portrait and landscape, while remaining hidden on mouse-only desktops.
- Pan and Tune track a single finger directly. Vertical swipes still scroll the page, and a tap on the graph tunes to a frequency.
- On desktop, the spectrum and waterfall expand to fill the space above the controls. Drag the divider up or down to adjust the split. With the divider focused, the **Up** and **Down** keys also adjust it. The receiver remembers the split.

## What's new in v2.92.2

- In phone landscape, **Pan** moves the spectrum view and **Tune** changes the receiver frequency when you drag. Tap the graph to tune to a frequency in either mode. Both controls are available in graph fullscreen.
- The **Dark Mode** checkbox under **Advanced Controls → Spectrum and Waterfall** themes the control panels and their dialogs. Your browser remembers the setting.
- Advanced Controls gives the Spectrum and Waterfall and Receiver Settings groups more room, with a divider between them. The groups stack on narrow screens.

## What's new in v2.92.1

- The receiver controls have a blue background with lighter panels and dialogs.
- A compact meter selector switches the analog dial and signal bar between S units, µV, dBµV, and dBm at 50 Ω. The signal bar shows the two-second peak above the average in every mode.
- Signal, SNR, and OVL use smaller readout text to make room for their scales.

## What's new in v2.92

- The redesigned receiver groups Channel Memory, Main Tuning and Passband, Zoom and Audio, and the meters below the spectrum and waterfall.
- Enter a frequency directly or use the mouse wheel over a digit to adjust that place. The Passband panel shows the current bandwidth and includes filter edge controls and QuickBW.
- The analog meter shows S units and signal voltage. Separate displays show SNR and overload rate.
- In phone landscape, **Fullscreen** shows the graphs, **Show panels** shows the controls, and **Exit fullscreen** returns to the regular layout. Scroll down in the regular layout to reach Detailed Parametrics, Advanced Controls, and Help.

## How It Works (v2.91+)

- **`nginx`** serves the static web application (`radio.html`, `radio.js`, CSS, `version.json`), handles optional IP blacklisting, and reverse-proxies WebSocket connections (`/ws`) to `127.0.0.1:8082`.
- **`systemd` socket activation (`ka9q-web.socket` + `ka9q-web@.service`)** listens on `127.0.0.1:8082` (`Accept=yes`) and spawns one isolated `ka9q-web` process per connected browser client, enforcing the concurrent client limit (`MaxConnections=5` by default).
- **`ka9q-web`** speaks RFC 6455 WebSockets directly (`ws.c` / `ws.h`) and streams audio and spectrum data from `radiod` over multicast RTP/UDP. Each client has its own process, SSRCs, and failure domain — when a browser disconnects, the worker exits and the OS reclaims all resources.
- **No `libonion` dependency:** As of v2.91, `libonion`, `libgnutls`, and `libgcrypto` are **no longer required**.

For deeper internals (synchronization model, `COMMAND_TAG` barriers, threading), see [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 1. Prerequisites & Required Packages

### A. Build and install `ka9q-radio`

`ka9q-web` connects to a running `radiod` instance from `ka9q-radio`. Install and verify `ka9q-radio` first:

- Repository: https://github.com/ka9q/ka9q-radio
- Detailed install guide: https://github.com/ka9q/ka9q-radio/blob/main/docs/INSTALL.md

### B. Install build tools, libraries, and `nginx`

Only a C compiler, `libbsd`, `git`, and `nginx` are needed.

- **Debian, Ubuntu, and Linux Mint:**
  ```bash
  sudo apt update
  sudo apt install build-essential libbsd-dev git nginx
  ```

- **Fedora, RHEL, CentOS, and Rocky/AlmaLinux:**
  ```bash
  sudo dnf install gcc make libbsd-devel git nginx
  ```

---

## 2. Build and Install `ka9q-web`

```bash
cd ~
git clone https://github.com/wa2n-code/ka9q-web.git
cd ka9q-web
make
sudo make install
```

What `make` and `sudo make install` do:
- `make` compiles `ka9q-web` (linking only `-lbsd -lm -pthread`) and generates `html/version.json` with the current version and git commit count.
- `sudo make install` installs:
  - Binary: `/usr/local/sbin/ka9q-web`
  - Static web assets: `/usr/local/share/ka9q-web/html/` (including `radio.html`, `radio.js`, `receiver-ui.js`, `style.css`, and `version.json`)

Optional: if you need the sample RX888 `radiod` configuration installed into `/etc/radio/`:
```bash
sudo make install-config
```

> **Side-by-side testing:** If you already have an older `libonion`-based `ka9q-web` installed and want to test v2.92.7 without overwriting it, run `sudo make install-alt` instead. That installs `/usr/local/sbin/ka9q-web-ws` and `/usr/local/share/ka9q-web-ws/html/`, which pair with `ka9q-web-ws.socket`, `ka9q-web-ws@.service`, and `nginx-ka9q-web-ws.conf` (port `8083`).

---

## 3. Configure `radiod`

Make sure your `radiod` instance is configured and running before configuring `ka9q-web`. For example, using the included RX888 config (`/etc/radio/radiod@rx888-web.conf`):

```ini
[global]
hardware = rx888
status = web.local
data = web-pcm.local
```

Start and verify `radiod`:
```bash
sudo systemctl enable --now radiod@rx888-web
systemctl status radiod@rx888-web
```

Note the `status = ...` multicast address in your `radiod` config (for example `web.local`, `hf.local`, or `hf-kfs-omni-status.local`) — you will pass that address to `ka9q-web` with `-m` in the next step.

---

## 4. Configure `systemd` Socket Activation

Install the socket and per-client template service units:

```bash
sudo cp ka9q-web.socket ka9q-web@.service /etc/systemd/system/
```

### Review and edit `/etc/systemd/system/ka9q-web@.service`

Open `/etc/systemd/system/ka9q-web@.service` and set the `-m` argument on `ExecStart=` to match your `radiod` status multicast address (e.g. `web.local` or `hf.local`):

```ini
[Service]
Type=simple
User=radio
Group=radio
StandardInput=socket
StandardOutput=journal
StandardError=journal
AmbientCapabilities=CAP_SYS_NICE
ReadWritePaths=/etc/fftw /var/lib/ka9q-radio
UMask=002
ExecStart=/usr/local/sbin/ka9q-web -m web.local
TimeoutStopSec=5
```

### Review `/etc/systemd/system/ka9q-web.socket`

By default, `ka9q-web.socket` listens on loopback port `8082` and allows up to **5 simultaneous clients**:

```ini
[Socket]
ListenStream=127.0.0.1:8082
Accept=yes
MaxConnections=5
NoDelay=true
KeepAlive=true
```

Adjust `MaxConnections=` if you want a different concurrent client limit.

### Enable and start the socket

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ka9q-web.socket
systemctl status ka9q-web.socket
```

---

## 5. Configure `nginx`

Install the provided `nginx` site configuration:

```bash
sudo cp nginx-ka9q-web.conf /etc/nginx/sites-available/ka9q-web
sudo ln -sf /etc/nginx/sites-available/ka9q-web /etc/nginx/sites-enabled/ka9q-web
```

*(On Fedora/RHEL systems that use `/etc/nginx/conf.d/` instead of `sites-available`/`sites-enabled`, copy `nginx-ka9q-web.conf` to `/etc/nginx/conf.d/ka9q-web.conf`.)*

### Check port 80 conflict (if applicable)

By default, Debian/Ubuntu/Mint installs `/etc/nginx/sites-enabled/default`, which listens on port `80`. If another web server already uses port `80` (or you only want `nginx` serving `ka9q-web` on port `8081`), disable the default site:

```bash
sudo rm -f /etc/nginx/sites-enabled/default
```

### Test and start `nginx`

```bash
sudo nginx -t
sudo systemctl enable --now nginx
```

If `nginx` was already running (or when upgrading from v2.91 to pick up `Cache-Control: no-cache` for HTML/CSS/JS), reload it cleanly instead:
```bash
sudo systemctl reload nginx
```

### Changing the Internal Backend Socket (Port `8082` or Unix Domain Socket)

No code changes or recompilation are needed to move off loopback port `8082` — under `systemd` (`Accept=yes`), `ka9q-web` inherits the accepted client socket on `fd 0` and never binds a port itself. Just keep `/etc/systemd/system/ka9q-web.socket` and `/etc/nginx/sites-available/ka9q-web` matching:

- **Option A — Use a different loopback TCP port (e.g., `8092`):**
  - In `/etc/systemd/system/ka9q-web.socket`: `ListenStream=127.0.0.1:8092`
  - In `/etc/nginx/sites-available/ka9q-web`: `proxy_pass http://127.0.0.1:8092;`
  - *(In standalone CLI debug mode without `systemd`, pass `-p 8092`.)*

- **Option B — Use a Unix domain socket (eliminates the internal TCP port entirely):**
  - In `/etc/systemd/system/ka9q-web.socket` (omit `NoDelay=true` and `KeepAlive=true`, which are TCP-only):
    ```ini
    [Socket]
    ListenStream=/run/ka9q-web.sock
    SocketMode=0660
    SocketUser=radio
    SocketGroup=www-data
    Accept=yes
    MaxConnections=5
    ```
  - In `/etc/nginx/sites-available/ka9q-web`:
    ```nginx
    proxy_pass http://unix:/run/ka9q-web.sock:;
    ```

After either change, reload `systemd` and `nginx`:
```bash
sudo systemctl daemon-reload
sudo systemctl restart ka9q-web.socket
sudo nginx -t && sudo systemctl reload nginx
```

---

## 6. Optional: IP Blacklist (via `nginx`)

`nginx-ka9q-web.conf` includes a wildcard directive:

```nginx
include /etc/nginx/ka9q-web-blacklist*.conf;
```

- **Fresh installs require no blacklist file:** `nginx` starts cleanly with nothing blocked when no matching file exists.
- **To block IP addresses or CIDR ranges**, create `/etc/nginx/ka9q-web-blacklist.conf` with standard `nginx` `deny` rules:

  ```nginx
  # Single IPv4 address
  deny 192.0.2.45;

  # IPv4 CIDR block
  deny 203.0.113.0/24;

  # Single IPv6 address
  deny 2001:db8::1;

  # IPv6 CIDR block
  deny 2001:db8:abcd::/48;
  ```

- **Apply changes live** (zero downtime; does not disconnect active listeners):
  ```bash
  sudo nginx -t && sudo systemctl reload nginx
  ```

Blocked clients receive `403 Forbidden` directly from `nginx` before any static files are served or any `ka9q-web` worker process is spawned.

> **Upgrading from an older `/etc/radio/web-blacklist` file?** You can convert it once with:
> ```bash
> awk '/^[[:space:]]*($|#)/ { print; next } { print "deny " $1 ";" }' /etc/radio/web-blacklist | sudo tee /etc/nginx/ka9q-web-blacklist.conf >/dev/null
> sudo nginx -t && sudo systemctl reload nginx
> ```

---

## 7. Using and Monitoring `ka9q-web`

### Open in a web browser

- **Locally on the host:** `http://localhost:8081/`
- **From another computer on your LAN:** `http://<hostname>.local:8081/` or `http://<host-ip>:8081/`

The current version and build index appear in Detailed Parametrics (`Version: v2.92.7 (...)`). If upgrading from an earlier version and your browser still shows cached styles, press `Ctrl+F5` (or `Ctrl+Shift+R`) once.

### View live worker logs and active sessions

```bash
# Stream logs from all current and newly spawned per-client workers
sudo journalctl -f -t ka9q-web

# List currently connected client worker processes
systemctl list-units 'ka9q-web@*'
```

### Standalone CLI debug mode (without `systemd`)

When run directly from a terminal (stdin is not a connected socket), `ka9q-web` listens on `127.0.0.1:8082` (configurable via `-b` / `-p`) and forks one isolated worker per WebSocket client (`-c` sets the max concurrent clients, default `5`). Stop `ka9q-web.socket` first if running on the same port:

```bash
sudo systemctl stop ka9q-web.socket
KA9Q_DEBUGTAG=1 ka9q-web -m web.local -p 8082 -v
```

#### Command-line options

| Option | Description |
| --- | --- |
| `-m <addr>` | `radiod` multicast status address (default: `hf.local`, e.g. `web.local`) |
| `-D <addr>` | Override audio data multicast destination (default: derived as `<base>-pcm.local`) |
| `-n <desc>` | Override receiver description shown in the page heading |
| `-r` | Request realtime scheduling priority |
| `-T <sec>` | Timeout in seconds when connecting to `radiod` multicast (default: `0` = retry) |
| `-v` | Verbose logging to `stderr` / journal |
| `-p <port>` | Standalone debug mode listen port (default: `8082`) |
| `-b <addr>` | Standalone debug mode bind address (default: `127.0.0.1`) |
| `-c <max>` | Standalone debug mode max concurrent clients (default: `5`) |

#### Optional debug environment variables

Set to `1` in the shell (or via `Environment=` in `ka9q-web@.service`):
- `KA9Q_DEBUGTAG=1` — log `COMMAND_TAG` barriers and state-mirroring updates
- `KA9Q_DEBUGMODE=1` — log demodulator preset/mode transitions
- `KA9Q_DEBUGSSRC=1` — log session SSRC allocation and teardown
- `KA9Q_DEBUGSEND=1` — log WebSocket outbound frame diagnostics
- `KA9Q_DEBUG_WSPING=1` — log WebSocket keepalive pings

---

## 8. Optional Feature — Custom Modes (`presets.conf`)

`ka9q-web` supports changing demodulator parameters (including high/low filter edges) and includes five extra mode slots in the mode drop-down menu: `[wusb]`, `[wlsb]`, `[user1]`, `[user2]`, and `[user3]`.

These modes are defined in `ka9q-radio`'s `/usr/local/share/ka9q-radio/presets.conf` (which also defines standard presets like `[usb]`, `[lsb]`, `[am]`, `[fm]`). If a custom preset tag is not defined in `presets.conf`, selecting it in the UI is harmlessly ignored.

To add a custom mode, copy an existing preset in `/usr/local/share/ka9q-radio/presets.conf`, change the lowercase section tag in square brackets, and adjust the desired parameters. For example, a wider USB preset (`WUSB` in the UI, `[wusb]` in `presets.conf`):

```ini
[wusb]
demod = linear
samprate = 12k
low = +50.0
high = +3.5k
pll = no
square = no
mono = yes
shift = 0
envelope = no
conj = no
hang-time = 1.1
recovery-rate = 20
```

Notes:
- Preset section tags in `presets.conf` must be **lowercase** (`[wusb]`, `[user1]`, etc.), matching the uppercase labels in the `ka9q-web` mode drop-down.
- `ka9q-web` uses a default audio sample rate of 24 kHz for `FM` and 12 kHz for other modes (unless overridden via the Audio Sample Rate control). Selecting `IQ` switches recording to 2-channel stereo I/Q WAV output.

---

## References

- [ka9q-radio by Phil Karn, KA9Q](https://github.com/ka9q/ka9q-radio)
- [Original ka9q-web by John Melton, G0ORX](https://github.com/g0orx/ka9q-radio)
- [ARCHITECTURE.md](ARCHITECTURE.md)

## Copyright

(C) 2023–2026 John Melton G0ORX and contributors — Licensed under the GNU GPL v3 (see [LICENSE](LICENSE)).
