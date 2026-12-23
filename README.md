# ka9q-web

A browser-based SDR front end for [`ka9q-radio`](https://github.com/ka9q/ka9q-radio), originally created by John Melton (G0ORX) and updated for single-session per-client isolation behind `nginx` and `systemd` socket activation.

Version **2.94.13** adds [experimental FT4 and FT8 decoding](#experimental-ft4-and-ft8-decoding), visible filter states and On/Off controls, and equal-sized Filters and Decoders panels.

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

A C compiler, `libbsd`, `zlib`, `git`, and `nginx` are needed.

- **Debian, Ubuntu, and Linux Mint:**
  ```bash
  sudo apt update
  sudo apt install build-essential libbsd-dev zlib1g-dev git nginx
  ```

- **Fedora, RHEL, CentOS, and Rocky/AlmaLinux:**
  ```bash
  sudo dnf install gcc make libbsd-devel zlib-devel git nginx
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
- `make` compiles `ka9q-web` (linking `-lbsd -lz -lm -pthread`), generates `html/version.json` with the current version and git commit count, and renders `ka9q-web@.service` and `nginx-ka9q-web.conf` from their `.in` templates.
- `sudo make install` installs:
  - Binary: `/usr/local/sbin/ka9q-web`
  - Static web assets: `/usr/local/share/ka9q-web/html/` (including `radio.html`, `radio.js`, `receiver-ui.js`, `cw-decoder.js`, `rf-notch.js`, `style.css`, and `version.json`)
  - `systemd` units: `/etc/systemd/system/ka9q-web.socket` and `/etc/systemd/system/ka9q-web@.service`
  - `nginx` site config: `/etc/nginx/sites-available/nginx-ka9q-web.conf` and symlink `/etc/nginx/sites-enabled/nginx-ka9q-web.conf`
  - Runs `systemctl daemon-reload`, verifies `nginx -t`, and reloads `nginx.service` if it is currently running.

Optional: if you need the sample RX888 `radiod` configuration installed into `/etc/radio/`:
```bash
sudo make install-config
```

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

`sudo make install` installs `/etc/systemd/system/ka9q-web.socket` and `/etc/systemd/system/ka9q-web@.service` automatically. Rather than editing those unit files directly (which would be overwritten on future `sudo make install` or `.deb` upgrades), put your host-specific settings in `/etc/radio/ka9q-web-status.conf` and a `systemd` drop-in.

### Set your `radiod` multicast status address (`/etc/radio/ka9q-web-status.conf`)

`ka9q-web@.service` defaults to `STATUS=hf.local` and optionally loads `/etc/radio/ka9q-web-status.conf`:

```ini
[Service]
Type=simple
User=radio
Group=radio
StandardInput=socket
StandardOutput=journal
StandardError=journal
AmbientCapabilities=CAP_SYS_NICE
Environment=STATUS=hf.local
EnvironmentFile=-/etc/radio/ka9q-web-status.conf
UMask=002
ExecStart=/usr/local/sbin/ka9q-web -m $STATUS
TimeoutStopSec=5
```

If your `radiod` instance uses a different multicast status address (e.g. `web.local`) or you want debug flags enabled, create or edit `/etc/radio/ka9q-web-status.conf`:

```ini
STATUS=web.local
# Optional debug logging:
# KA9Q_DEBUGTAG=1
```

### Customize `ka9q-web.socket` (concurrent client limit or internal port)

By default, `/etc/systemd/system/ka9q-web.socket` listens on loopback port `8082` and allows up to **5 simultaneous clients**:

```ini
[Socket]
ListenStream=127.0.0.1:8082
Accept=yes
MaxConnections=5
NoDelay=true
KeepAlive=true
```

To raise `MaxConnections` (for example to `10`) in a way that persists across upgrades, create a `systemd` drop-in at `/etc/systemd/system/ka9q-web.socket.d/override.conf`:

```ini
[Socket]
MaxConnections=10
```

### Enable and start the socket

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ka9q-web.socket
systemctl status ka9q-web.socket
```

---

## 5. Configure `nginx`

`sudo make install` installs `/etc/nginx/sites-available/nginx-ka9q-web.conf` and symlinks it into `/etc/nginx/sites-enabled/nginx-ka9q-web.conf` automatically.

*(On Fedora/RHEL systems that use `/etc/nginx/conf.d/` instead of `sites-available`/`sites-enabled`, copy `nginx-ka9q-web.conf` to `/etc/nginx/conf.d/nginx-ka9q-web.conf`.)*

> **Upgrading from an earlier manual install?** If you previously created `/etc/nginx/sites-enabled/ka9q-web` by hand, remove the old duplicate so `nginx -t` does not warn about conflicting server blocks on port `8081`:
> ```bash
> sudo rm -f /etc/nginx/sites-enabled/ka9q-web /etc/nginx/sites-available/ka9q-web
> ```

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

If `nginx` was already running, reload it cleanly instead:
```bash
sudo systemctl reload nginx
```

### Changing the Browser Port (Default `8081`)

To serve the web UI on a different port (for example `8083` or `80`), edit the two `listen` lines in `/etc/nginx/sites-available/nginx-ka9q-web.conf` (or `/etc/nginx/conf.d/nginx-ka9q-web.conf` on Fedora/RHEL):

```nginx
server {
    listen 8083;
    listen [::]:8083;
```

Then test and reload `nginx`:
```bash
sudo nginx -t && sudo systemctl reload nginx
```

No changes to `ka9q-web`, `ka9q-web.socket`, or `radio.js` are needed — the browser automatically connects its `/ws` WebSocket to whatever host and port `nginx` is serving on.

### Changing the Internal Backend Socket (Port `8082` or Unix Domain Socket)

No code changes or recompilation are needed to move off loopback port `8082` — under `systemd` (`Accept=yes`), `ka9q-web` inherits the accepted client socket on `fd 0` and never binds a port itself. Just keep `ka9q-web.socket` (or its drop-in `/etc/systemd/system/ka9q-web.socket.d/override.conf`) and `/etc/nginx/sites-available/nginx-ka9q-web.conf` matching:

- **Option A — Use a different loopback TCP port (e.g., `8092`):**
  - In `/etc/systemd/system/ka9q-web.socket.d/override.conf` (note the empty `ListenStream=` line first to clear the default `8082`):
    ```ini
    [Socket]
    ListenStream=
    ListenStream=127.0.0.1:8092
    ```
  - In `/etc/nginx/sites-available/nginx-ka9q-web.conf`: `proxy_pass http://127.0.0.1:8092;`
  - *(In standalone CLI debug mode without `systemd`, pass `-p 8092`.)*

- **Option B — Use a Unix domain socket (eliminates the internal TCP port entirely):**
  - In `/etc/systemd/system/ka9q-web.socket.d/override.conf` (clear the default `ListenStream=` and disable TCP-only options):
    ```ini
    [Socket]
    ListenStream=
    ListenStream=/run/ka9q-web.sock
    SocketMode=0660
    SocketUser=radio
    SocketGroup=www-data
    NoDelay=false
    KeepAlive=false
    ```
  - In `/etc/nginx/sites-available/nginx-ka9q-web.conf`:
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

The current version and build index appear in Detailed Parametrics and Help / About. If upgrading from an earlier version and your browser still shows cached styles, press `Ctrl+F5` (or `Ctrl+Shift+R`) once.

### Receiver layout

The column between **Main Tuning** and the **Zoom** and **Audio** stack contains equal-sized **Filters** and **Decoders** panels. Filters holds **Squelch**, **Noise Blk.**, and **Notch Filter**. Decoders has **CW**, **HFDL**, and **FT4/FT8** buttons. Each decoder opens over Channel Memory and leaves the filter controls available.

### Live CW decoding

Select **CWU** or **CWL**, start audio, and press **CW** in the Decoders panel. The decoder opens over Channel Memory and displays live Morse text, the detected tone, and an estimated sending speed in WPM. **Close** restores Channel Memory and keeps the transcript available for the current browser session.

- **Pitch** sets the desired decode tone in Hz. As of v2.92.18, the browser remembers that setting across reloads. Clear the field to return to the receiver's configured CW pitch.
- **Auto Pitch** locks onto a nearby carrier within about 120 Hz of the target pitch and follows it through brief keying gaps. Turn it off to decode at the selected pitch.
- The center-zero **tuning meter** shows the detected carrier's audio-frequency offset from the target pitch.
- **Save Text** downloads the current transcript as a dated `.txt` file. **Copy** copies the text, and **Clear** starts a fresh transcript.

The decoder processes one carrier at a time from the browser's received PCM or Opus audio. Pitch controls affect local decoding. Receiver tuning stays under Main Tuning.

### Optional HFDL decoding

HFDL support was introduced in v2.94.10. Tune to an HFDL frequency, then press **HFDL** in the Decoders panel. Decoded messages appear over Channel Memory, and **Save Text** downloads the transcript. While open, the decoder follows the receiver frequency and keeps the prior messages in the transcript.

The server starts one `dumphfdl` process for the browser session only while **HFDL** is selected. It feeds the decoder from a private 12 kHz I/Q channel in `radiod`, so HFDL can run with receiver audio stopped. Closing the panel, switching decoders, or disconnecting stops the process and releases the private channel. Results go back to that browser session.

HFDL is disabled by default. To enable it, install a working `dumphfdl` binary on the Linux KA9Q-Web host. Existing desktop and phone browser clients receive the decoded text over their WebSocket. Set the absolute path in the worker's environment by adding the following to `/etc/radio/ka9q-web-status.conf`. It applies to new sessions. See [HFDL.md](HFDL.md) for step-by-step build and configuration instructions, or the upstream [dumphfdl repository](https://github.com/szpajder/dumphfdl) for additional decoder details.

```ini
KA9Q_HFDL_DECODER=/usr/local/bin/dumphfdl
```

### Experimental FT4 and FT8 decoding

Set the receiver to a USB dial frequency such as **14074.000 kHz for FT8** or **14080.000 kHz for FT4**. Press **FT4/FT8** in Decoders and select the matching mode. The decoder displays messages after each 15-second FT8 or 7.5-second FT4 UTC slot. Allow up to two slots for the first complete capture after opening or retuning. Each line includes UTC, synchronization score, time offset, RF frequency in Hz, and the message. **Save Text** downloads the transcript. The open decoder follows Main Tuning and keeps the prior messages in the transcript.

The KA9Q-Web worker creates a private 12 kHz mono USB channel with a 100–3,500 Hz passband. `pcmrecord` uses the `radiod` clock and RTP timestamp to write UTC-aligned files, and the improved KA9Q `decode_ft8` reads them. The worker sends results only to the requesting browser and removes the channel and temporary files when the panel closes or the browser disconnects. Playback may be stopped while decoding. The receiver host's clock should be synchronized to UTC.

FT4 and FT8 decoding is disabled by default. Build the improved decoder on the KA9Q-Web host with these commands from the v2.94.13 source directory. The included [patch](ft8-lib-ka9q-web.patch) increases the FT8 decoder's iteration limit and widens the FT4 timing search. [KA9Q ft8_lib](https://github.com/ka9q/ft8_lib)

```bash
decoder_patch="$PWD/ft8-lib-ka9q-web.patch"
decoder_build=$(mktemp -d /tmp/ka9q-ft8-build.XXXXXX)
git clone https://github.com/ka9q/ft8_lib.git "$decoder_build/ft8_lib"
git -C "$decoder_build/ft8_lib" switch --detach 0dfd14fd8cdd85dab9a9c7b96ccdd61866bdddec
git -C "$decoder_build/ft8_lib" apply "$decoder_patch"
make -C "$decoder_build/ft8_lib" -j2 decode_ft8
sudo install -m 0755 "$decoder_build/ft8_lib/decode_ft8" /usr/local/bin/ka9q-web-decode-ft8
```

Use a `pcmrecord` build with `-4`, `-8`, and `--ssrc` support. Put the following in `/etc/radio/ka9q-web-status.conf`, keeping the existing `STATUS` setting. Set `KA9Q_FTX_PCMRECORD` to the actual recorder path if it differs. The decoder is enabled for new browser sessions when `KA9Q_FTX_DECODER` is set.

```ini
KA9Q_FTX_DECODER=/usr/local/bin/ka9q-web-decode-ft8
KA9Q_FTX_PCMRECORD=/usr/local/bin/pcmrecord
```

For an existing source installation, build v2.94.13 with `make -j2`. Install its binary and web files into the paths used by your current installation. The following commands use the default paths and preserve the existing nginx and systemd configuration.

```bash
sudo install -m 0755 ka9q-web /usr/local/sbin/ka9q-web
sudo install -m 0644 html/* -t /usr/local/share/ka9q-web/html/
```

Open a fresh receiver session and try **14074.000 kHz** with FT8. **Receiving USB audio** confirms that samples reached the recorder. A decoded message confirms that the decoder is working. On the Linux host, `sudo journalctl -f -u 'ka9q-web@*.service'` shows errors from the decoder and recorder.

### RF-locked notches

In USB, LSB, CWU, or CWL, press **Notch Filter** in the Filters panel to show the RF Notch controls over the signal meter. Click **Set Notch 1**, **Set Notch 2**, or **Set Notch 3**, then click or tap the interfering signal on the spectrum. You can also enter the frequency directly to the nearest Hz. Zoom in for finer placement. The Notch panel stays open while you place notches, adjust widths (5 to 500 Hz, default 30 Hz), clear a notch, or retune, until you press **Close**. In other modes, **Notch Filter** displays a warning.

The marker stays at that RF frequency when you retune. Each notch returns to **Active** when its frequency is in the received passband and goes to **Standby** when it is outside. In USB and LSB, use the **Passband** controls to include the other side of the tuned frequency when needed. If both sides contain signals at the same offset from the tuned frequency, they share an audio frequency and the notch attenuates both. The browser applies the notches to received PCM or Opus audio before CW decoding and playback.

Use **On** and **Off** at the top of the Notch Filter panel to enable or bypass your configured notches. Closing the panel keeps that setting. The button in Filters is amber and reads **On** when a notch is working. It reads **Standby** when notches are enabled and all configured notches are outside the passband or unavailable in the current mode. Use **Clear** to remove a notch.

In the Audio panel, the **PCM** checkbox sits between **Start Audio** and **Record**. The **Volume** slider shows 0–100. **Audio rate** is in **Advanced Controls → Receiver settings**.

### Experimental squelch and noise blanker

In the Filters panel, **Squelch** opens Voice Squelch in AM, SAM, USB, and LSB, and FM Squelch in FM mode. **Noise Blk.** opens a separate panel for the Noise Blanker. Both features are off by default and process the left and right playback channels together, preserving the L/R pan setting. The browser remembers your settings after a reload. **FM Monitor** starts off each time.

Use **On** and **Off** at the top of either settings panel. Squelch displays amber while muted and green when audio opens. **Noise Blk.** displays purple when on. The colored buttons and their status labels remain visible when the settings panels are closed.

**Pause Record when Squelched** in **Advanced Controls → Receiver settings** skips muted periods in the recording and resumes in the same file when squelch opens. The browser remembers this setting, which is off by default.

Each listener controls these features in their own browser, so one listener's settings do not affect other `radiod` connections. See [SQ and NB operation](SQ_NB.md) for the controls, signal flow, and the trade-offs of browser-side processing.

### View live worker logs, client IPs, and active sessions

Each `ka9q-web` worker extracts the real client IP from `nginx`'s `X-Real-IP` / `X-Forwarded-For` header (or the socket peer address in standalone mode) and logs `client=<ip>` on session start, session end, and failed WebSocket handshakes:

```bash
# Stream logs from all current and newly spawned per-client workers
sudo journalctl -f -t ka9q-web

# Show recent client connects, disconnects, and handshake failures
sudo journalctl -t ka9q-web -n 200 --no-pager | grep -E 'session (started|ended)|handshake failed'

# List currently connected client worker processes
systemctl list-units 'ka9q-web@*'
```

### Monitor HTTP traffic, blacklist rejections, and malicious probes (`nginx`)

`nginx` records every HTTP request, WebSocket upgrade (`101`), IP blacklist rejection (`403`), and scanner/malicious probe (`400` / `404`) with the client IP, requested path, and User-Agent in `/var/log/nginx/access.log` (and errors in `/var/log/nginx/error.log`):

```bash
# Watch all live HTTP/WebSocket traffic
sudo tail -f /var/log/nginx/access.log

# Watch only blacklist rejections (403) and suspicious/error requests (4xx/5xx)
sudo tail -f /var/log/nginx/access.log | grep -E ' (4|5)[0-9]{2} '

# Summarize top client IPs triggering 4xx/5xx probes or rejections today
sudo awk '{
  n = split($0, q, "\""); split(q[1], a, " "); split(q[3], b, " ");
  if ((b[1] + 0) >= 400) print a[1], b[1], q[2]
}' /var/log/nginx/access.log | sort | uniq -c | sort -rn | head -30

# Watch nginx error log
sudo tail -f /var/log/nginx/error.log
```

To add a newly discovered scanner or abusive IP to the blacklist and apply live:

```bash
echo 'deny 203.0.113.45;' | sudo tee -a /etc/nginx/ka9q-web-blacklist.conf
sudo nginx -t && sudo systemctl reload nginx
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

Set to `1` in the shell or in `/etc/radio/ka9q-web-status.conf`:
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
- **Audio rate** in **Advanced Controls → Receiver settings** overrides the mode's default sample rate. The defaults are 24 kHz for `FM`, 48 kHz for `IQ`, and 12 kHz for other modes. Selecting `IQ` switches recording to 2-channel stereo I/Q WAV output.

---

## References

- [ka9q-radio by Phil Karn, KA9Q](https://github.com/ka9q/ka9q-radio)
- [Original ka9q-web by John Melton, G0ORX](https://github.com/g0orx/ka9q-radio)
- [ARCHITECTURE.md](ARCHITECTURE.md)

## Copyright

(C) 2023–2026 John Melton G0ORX and contributors — Licensed under the GNU GPL v3 (see [LICENSE](LICENSE)).
