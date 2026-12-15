# ka9q-webant Architecture & Communication Map

This document maps how the v2.91 single-session C backend (`ka9q-web.c`, `ws.c`, `status.c`, `decode_status.c`) runs behind `nginx` and `systemd` socket activation, how it communicates with `ka9q-radio`'s `radiod` over UDP multicast, and how it communicates with browser clients (`html/`) over HTTP and RFC 6455 WebSockets.

---

## 1. Deployment Architecture: `nginx` + `systemd` Socket Activation + Direct WebSockets

As of v2.91, **`libonion` and all in-process multi-session state have been removed**. Each connected browser client runs in its own isolated OS process with its own SSRC pair, sockets, and failure domain:

### Reverse Proxy & Static HTTP (`nginx`)
Configured via `nginx-ka9q-web.conf` (default port `8081`, or `nginx-ka9q-web-ws.conf` on port `8083` for parallel testing):

| Route | Handling |
| :--- | :--- |
| `/` (`try_files`) | Serves static assets directly from `/usr/local/share/ka9q-web/html/` (`radio.html`, `radio.js`, `spectrum.js`, `pcm-player.js`, `opus-decoder.min.js`, `smeter.js`, `colormap.js`, `optionsDialog.html`, `style.css`, `favicon.ico`). |
| `GET /version.json` | Static JSON generated at build time by `Makefile` (`{"Version":"2.91 (<GIT_COMMIT_INDEX>)"}`), served with `Cache-Control: no-cache`. |
| `GET /ws` | Reverse-proxied (`proxy_http_version 1.1`, `Upgrade`/`Connection` headers, `proxy_buffering off`, `proxy_read_timeout 3600s`) to `http://127.0.0.1:8082`. |
| IP Blacklist | `include /etc/nginx/ka9q-web-blacklist*.conf;` — wildcard include succeeds cleanly when absent. When `/etc/nginx/ka9q-web-blacklist.conf` exists, `nginx` rejects denied IPv4/IPv6 addresses and CIDRs with `403 Forbidden` before serving static files or spawning a backend worker. |

### Process Isolation & Connection Limiting (`systemd` vs. Standalone Debug)
`main()` (`ka9q-web.c:2191–2247`) auto-detects its execution mode via `fd_is_connected_socket(STDIN_FILENO)` (`ka9q-web.c:2082–2086`, checking `getpeername(0, ...) == 0`):

1. **Production mode (`systemd` `Accept=yes`):**
   - `ka9q-web.socket` binds `127.0.0.1:8082` with `Accept=yes`, `MaxConnections=5`, `NoDelay=true`, `KeepAlive=true`.
   - For each incoming WebSocket connection from `nginx`, `systemd` spawns a `ka9q-web@<instance>.service` process with `StandardInput=socket` (accepted TCP socket on `fd 0`) and `StandardOutput=journal` / `StandardError=journal`.
   - `main()` calls `run_single_session(STDIN_FILENO, mcast, data_name)` directly.
   - When `MaxConnections=5` is reached, `systemd` refuses/defers additional connections at the OS layer; `html/radio.js` detects repeated rapid closes and displays the server-busy dialog (`#ws-busy-popup`).
2. **Standalone CLI debug mode (`-p <port>`):**
   - When `stdin` is not a connected socket, `main()` invokes `run_standalone_listener()` (`ka9q-web.c:2088–2187`), listening on `127.0.0.1:8082` by default (configurable with `-b`, `-p`, `-c max_clients`) and calling `fork()` per accepted client so each connection still runs in an isolated `run_single_session()` child process.

### Direct RFC 6455 WebSocket Transport (`ws.c`, `ws.h`)
Zero external library dependencies (includes self-contained RFC 3174 SHA-1 and Base64):

- **`ws_handshake(fd, 5000)` (`ws.c:209–325`):** Sets `TCP_NODELAY`, reads HTTP/1.1 headers within 5 s, validates `GET` (`405` otherwise) and `Upgrade: websocket` + `Sec-WebSocket-Key` (`426 Upgrade Required` otherwise), computes `Sec-WebSocket-Accept`, and replies `101 Switching Protocols`.
- **`ws_send_frame(fd, opcode, data, len, timeout_ms)` (`ws.c:329–399`):** Sends FIN=1 header + payload in a single `sendmsg()` scatter/gather write (`struct iovec[2]`, `MSG_NOSIGNAL`) bounded by `POLLOUT` with `WS_WRITE_TIMEOUT_MS` (500 ms). Supports 7-bit, 16-bit, and 64-bit payload lengths.
- **`ws_recv_message(...)` (`ws.c:401–495`):** Enforces client masking (RFC 6455 §5.1), reassembles fragmented frames (`FIN=0` + `WS_OP_CONT`), responds to `WS_OP_PING` via `ws_pong_enqueue()`, ignores `WS_OP_PONG`, and returns `0` cleanly on `WS_OP_CLOSE` or EOF.

### Single-Session Lifecycle (`run_single_session()`, `ka9q-web.c:1990–2078`)
1. Completes `ws_handshake(ws_fd, 5000)` **before** joining multicast or allocating `radiod` channels (non-WebSocket probes exit cleanly without touching `radiod`).
2. Initializes the process-local `Session` struct with a randomized even 31-bit SSRC pair (`arc4random() & 0x7ffffffeU`):
   - **Even SSRC (`sp->ssrc`):** Audio and radio status channel.
   - **Odd SSRC (`sp->ssrc + 1`):** Spectrum channel.
3. Calls `set_data_dest()` and `init_mcast_sockets()`, sends initial spectrum averaging (`10`), calls `init_control(sp)` (`ka9q-web.c:888`) to create both channels on `radiod` (setting a 1 s `startup_quiet_until_ms` fallback cleared as soon as the browser sends its initial `F:`), and launches the session's worker threads (`ws_writer`, `ctrl`, `status_reader`, `audio`, `lifetime`, `ws_ping`).
4. Runs the blocking `ws_recv_message()` command loop until close, write timeout, or `SIGTERM`/`SIGINT`.
5. Calls `request_session_shutdown(sp)` (wakes all condvars and calls `shutdown(ws_fd, SHUT_RDWR)`), calls `stop_spectrum_if_running(sp)` (sends `RADIO_FREQUENCY=0` on `ssrc+1` to halt spectrum streaming immediately), closes `ws_fd`, and calls `_exit(0)` so the kernel immediately reclaims all threads, file descriptors, and memory.

---

## 2. Radio Status Codec & Backend-Authoritative Pipeline (`status.c`, `decode_status.c`, `ka9q-web.c`)

### Codec Split
- **`status.c` (`status.h`):** Stateless binary TLV encoder/decoder for `ka9q-radio`'s `radiod` wire format (`enum pkt_type { STATUS = 0, CMD = 1 }`, `enum status_type`).
  - Encoders (`encode_int64/32/16/int/byte/bool`, `encode_float`, `encode_double`, `encode_string`, `encode_vector`, `encode_socket`, `encode_eol`): Big-endian with leading zero suppression (value `0` encodes with length `0`); strings/vectors ≥ 128 bytes use extended length `0x80 | N`.
  - Decoders (`decode_int64/32/16/8/int/bool`, `decode_float`, `decode_double`, `decode_string`, `decode_socket`).
- **`decode_status.c`:**
  - `decode_radio_status(&Frontend, &Channel, buffer + 1, rx_length - 1)` (`decode_status.c:13–370`): Parses incoming `radiod` TLVs into the process-local `Frontend` and `Channel` structs (converting dB fields like `IF_POWER`, `BASEBAND_POWER`, `NOISE_DENSITY` via `dB2power()` and gains via `dB2voltage()`; skipping `BIN_DATA` and `BIN_BYTE_DATA`).
  - `get_ssrc()` (`decode_status.c:372–408`) and `get_tag()` (`decode_status.c:410–446`): Fast single-tag scans.

### Backend Reception, SSRC Filtering, Tag Barriers, and Status Mirroring
`radiod` is the single source of truth for channel parameters. Local web changes and external `control` changes flow through one unified pipeline without fixed grace timers or mismatch-resend loops:

1. `init_mcast_sockets()` (`ka9q-web.c:1941–1981`) resolves the `radiod` status multicast group (`-m`, default `hf.local:5006`), opens `Status_fd` (256 KiB `SO_RCVBUF`, 1 s `SO_RCVTIMEO`) and `Ctl_fd`. `set_data_dest()` (`ka9q-web.c:1917–1939`) derives the audio multicast destination (`-D` or `<base>-pcm.local:5004`) sent in `OUTPUT_DATA_DEST_SOCKET` on `init_control()` and every `control_set_mode_ex()`.
2. **`status_reader_thread` (`ka9q-web.c:1245–1304`):** Sole reader of `Status_fd`. Immediately filters packets at `recvfrom()` by `get_ssrc()` — packets not matching `Session.ssrc` or `Session.ssrc + 1` are discarded before touching `tag_cache` or `status_queue`. For matching `STATUS` packets, assigns a monotonic `uint64_t pkt_seq`, records `(COMMAND_TAG, seen_ms, pkt_seq)` in the 128-slot ring buffer `tag_cache[]`, pushes the raw packet (with `pkt_seq`) into `status_queue[64]` (dropping oldest on overflow), and signals `status_queue_cond`.
3. **`ctrl_thread` (`ka9q-web.c:1568–1598`):** Consumes `status_queue[]` and dispatches by SSRC:
   - **Odd SSRC (`ssrc == Session.ssrc + 1`) → `process_spectrum_packet()` (`ka9q-web.c:1361–1459`):**
     - Calls `decode_radio_status()`, checks for `SPECT_DEMOD`/`SPECT2_DEMOD` + `BIN_BYTE_DATA`/`BIN_DATA`, extracts bins with `extract_powers()` (`ka9q-web.c:1046–1154`) (or synthesizes mid-gray `128` placeholders if unavailable), packs an RTP `0x7F` binary frame, and enqueues it via `send_ws_binary()`.
   - **Even SSRC (`ssrc == Session.ssrc`) → `process_status_packet()` (`ka9q-web.c:1461–1566`):**
     - Detects explicit `SHIFT_FREQUENCY` via `tlv_has_type()`, clears per-packet `Channel.preset[0]` and `Channel.tune.freq = NAN` before `decode_radio_status()`, and calls `extract_noise()`.
     - Runs **`pending_cmd_process_all(sp, pkt_seq)`** (`ka9q-web.c:1306–1359`) across all 6 command slots (`CMD_MODE`, `CMD_FREQ`, `CMD_SHIFT`, `CMD_EDGES`, `CMD_SAMPRATE`, `CMD_FILTER2`), calling `tag_cache_lookup(tag, sent_ms, pkt_seq)` (`ka9q-web.c:227–245`):
       - `TAG_CONFIRMED` (`entry.seq <= pkt_seq`): clears `pending` and resets retry count.
       - `TAG_SEEN_LATER` (`entry.seq > pkt_seq`): confirming packet is already queued ahead of this stale packet; keeps `pending = true` without issuing a duplicate retry.
       - `TAG_NOT_SEEN`: retries on timeout (`mode`: 500 ms × 5; `freq`: 100 ms × 3; `shift`/`edges`/`samprate`/`filter2`: 200 ms × 3) or clears on exhaustion (retries invoke `control_set_*_ex(..., true)` **after** releasing `state_mutex`).
     - Computes per-parameter in-flight barriers (`startup_quiet` and `CMD_MODE` gate all mode-affected parameters; each individual `CMD_*` gates its own parameter).
     - Syncs settled backend values onto `sp` (`sp->requested_preset`, `sp->shift`, `sp->frequency`), signals `output_dest_socket_cond` once `Channel.output.dest_socket.sa_family != 0`, and packs all authoritative state (including `RADIO_FREQUENCY`, `SHIFT_FREQUENCY`, `PRESET`, `LOW_EDGE`, `HIGH_EDGE`, `OUTPUT_SAMPRATE`, and `FILTER2` when not in flight) into a single RTP `0x7E` binary frame via `send_ws_binary()`.

---

## 3. Client ↔ Server Protocol, Payloads, and Loops

### HTTP Requests from `html/radio.js` (served by `nginx`)
- `GET /version.json` — `getVersion()` (`html/radio.js:3479–3493`), displays server version/commit index.
- `GET /optionsDialog.html` — fetched on `DOMContentLoaded` (`html/radio.js:4770`), injected into `#dialogPlaceholder`.
- WebSocket connect URL: `(https ? 'wss://' : 'ws://') + window.location.host + '/ws'` (`html/radio.js:1968`).
- External direct fetch: `https://services.swpc.noaa.gov/text/wwv.txt` (`html/radio.js:5127`).

### Client → Server WebSocket Text Commands
Dispatched by `run_single_session()` → `handle_ws_message()` (`ka9q-web.c:1680–1913`). Interactive commands from `html/radio.js` and `html/spectrum.js` flow through `sendControl(type, msg)` (`html/radio.js:185–257`), which enforces 50 ms global spacing (`minGlobalIntervalMs`), coalesces `'freq'` and `'edges'` to latest-only, and sends raw command strings directly over the reliable TCP WebSocket (UDP reliability to `radiod` is handled by server-side `COMMAND_TAG` retries). (`S:STOP`, `S:`, and `Z:SIZE` during open are sent directly via `ws.send()`.)

| Command | Client Source | Backend Action (`ka9q-web.c`) |
| :--- | :--- | :--- |
| `S:` / `S:STOP` | `on_ws_open()`, `spectrum.togglePaused()` | Replies `S:<ssrc>`. Starts `spectrum_thread` or stops spectrum (`stop_spectrum_if_running` with `RADIO_FREQUENCY=0` on `ssrc+1`). |
| `A:START:<ssrc>` / `A:STOP:<ssrc>` | `audio_start_stop()`, `on_ws_open()` | Toggles `sp->audio_active` (gates forwarding in `audio_thread`). |
| `O:OPUS:<ssrc>` / `O:PCM:<ssrc>` | `audio_start_stop()`, `onPcmCheckboxChange()` | Sets `sp->opus_active`, calls `control_set_encoding()` (`OUTPUT_ENCODING` = `OPUS` or `S16BE`). |
| `F:<kHz>` | Tuning UI, wheel/drag, `on_ws_open()` | Clears `startup_quiet_until_ms`, updates `sp->frequency` (Hz) & `sp->center_frequency`; sends `RADIO_FREQUENCY` armed on `CMD_FREQ`. |
| `M:<preset>` | `setMode()`, `on_ws_open()`, `prepareAudioStartupMode()` | Sends `PRESET` + `OUTPUT_DATA_DEST_SOCKET` armed on `CMD_MODE`. |
| `T:<Hz>` / `t:<Hz>` | `sendShift()` | Sends `SHIFT_FREQUENCY` armed on `CMD_SHIFT`. |
| `e:<low>:<high>` / `E:<low>:<high>` | `sendFilterEdges(false/true)` | Calls `control_set_filter_edges_throttled()` (`LOW_EDGE`, `HIGH_EDGE`) armed on `CMD_EDGES`. `e:` throttled to 250 ms; `E:` forces immediate send. |
| `Z:+` / `Z:-` / `Z:<idx>` / `Z:c:<kHz>` / `Z:SIZE` | Zoom/pan controls, `getZoomTableSize()` | Adjusts `zoom_table[]` index (`bin_width`, `bins=1620`), pans center (`Z:c:`), or replies `ZSIZE:<table_size>` (`23`). |
| `R:<ms>` / `r:<ms>` | `sendSpectrumPoll()` | Updates `sp->spectrum_poll_us = ms * 1000`. |
| `g:<int>` / `G:<int>` | `setupSpectrumAvgInput()`, `on_ws_open()` | Sends `SPECTRUM_AVG` on `ssrc+1`. |
| `w:<WINDOW_TYPE>:<shape>` | `sendWindowParameter()`, `loadWindowPrefs()` | Sends `WINDOW_TYPE` + `SPECTRUM_SHAPE` on `ssrc+1`. |
| `v:<float>` | `sendSpectrumOverlap()`, `on_ws_open()` | Sends `SPECTRUM_OVERLAP` on `ssrc+1`. |
| `Y:<rate>` | `sendSampleRate()` | Sends `OUTPUT_SAMPRATE` armed on `CMD_SAMPRATE`. |
| `X:<idx>` | `sendFilter2()` | Sends `FILTER2` (0–10) armed on `CMD_FILTER2`. |

### Server → Client WebSocket Text Messages
Handled in `on_ws_message()` (`html/radio.js:1213–1240`) and `handleZoomTableSize()` (`html/radio.js:4516`):

- `PING` — Sent every 500 ms by `ws_ping_thread`; resets client `_lastWsMsgTs` to satisfy the 3 s client heartbeat watchdog.
- `S:<ssrc>` — Stores session even SSRC in client `ssrc` (and triggers auto-audio startup on first connect if `#startAudioOnLaunch` is checked).
- `ZSIZE:<n>` — Sets `zoomTableSize` and `#zoom_level.max`.

### Server → Client WebSocket Binary Frames (`ws.binaryType = "arraybuffer"`)
All binary messages begin with a **12-byte big-endian RTP header** (`hton_rtp()` / `ntoh_rtp()` in `rtp.c`, parsed at `html/radio.js:1244–1290`), dispatched on 7-bit RTP payload type `type`:

1. **`0x7F` (127) — Spectrum Geometry & Bins** (`process_spectrum_packet()` `ka9q-web.c:1361–1459` → `html/radio.js:1291–1417`, `rtp.ssrc = sp->ssrc + 1`):
   - **Bytes 0–11:** RTP header (`type = 0x7F`, `marker = 1`).
   - **Bytes 12–27 (4 × `uint32` big-endian via `htonl`):** `bins`, `center_frequency`, `frequency` *(skipped by client; tuned frequency comes from `0x7E`)*, `bin_width`.
   - **Bytes 28–103 (76 bytes, host native / little-endian on x86_64):**
     - `uint32`: `Frontend.samprate`, `Frontend.rf_agc`
     - `uint64` × 4: `Frontend.samples`, `Frontend.overranges`, `Frontend.samp_since_over`, `Channel.clocktime`
     - `float32` × 6: `Channel.spectrum.noise_bw`, `Frontend.rf_atten`, `Frontend.rf_gain`, `Frontend.rf_level_cal`, `power2dB(Frontend.if_power)`, `sp->noise_density_audio`
     - `uint32`: `sp->zoom_index`
     - `float32` × 2: `spec_base` (fallback `-150.0`), `spec_step` (fallback `0.5`)
   - **Bytes 104+ (`npower` × `uint8`):** Quantized bin values. Client reconstructs dB as `spec_base + effective_step * bin[k]` and feeds `spectrum.addData(arr)` and `update_stats()`.

2. **`0x7E` (126) — Authoritative Radio/Channel Status** (`process_status_packet()` `ka9q-web.c:1461–1566` → `html/radio.js:1418–1659`, `rtp.ssrc = sp->ssrc`):
   - **Bytes 0–11:** RTP header (`type = 0x7E`, `marker = 1`).
   - **Bytes 12+:** Concatenated `[type:1B uint8][len:1B uint8][value:lenB]` TLVs encoded via `status.c` (**no trailing `EOL`**):
     - **Control-state TLVs (omitted while corresponding `CMD_*` or `startup_quiet` is in flight):** `RADIO_FREQUENCY (33)` (big-endian double via `decodeTlvDouble()`), `SHIFT_FREQUENCY (36)` (big-endian double), `PRESET (85)` (UTF-8 string), `LOW_EDGE (39)`, `HIGH_EDGE (40)`, `OUTPUT_SAMPRATE (20)`, `FILTER2 (44)`.
     - **Telemetry/metadata TLVs:** `BASEBAND_POWER (46)`, `OUTPUT_CHANNELS (49)`, `OUTPUT_ENCODING (107)`, `FILTER_BLOCKSIZE (42)`, one-shot `DESCRIPTION (4)`, `INPUT_SAMPRATE (10)`, `INPUT_SAMPLES (13)`, `GPS_TIME (3)`, `IF_POWER (45)`, `NOISE_DENSITY (47)`, `AD_OVER (104)`, `SAMPLES_SINCE_OVER (108)`, `RF_ATTEN (97)`, `RF_GAIN (98)`, `RF_AGC (99)`, `RF_LEVEL_CAL (110)`, `NOISE_BW (15)`.
   - After parsing all TLVs in a frame, the client applies settled state changes in `mode → shift → frequency` order (`applyModeUI()` → `#shiftInput` / `shiftHz` → `applyFrequencyFromServer()`, `html/radio.js:1600–1635`) only when values change, skipping overwrites on actively focused inputs (`#freq` while typing, `#shiftInput`, `#samprate_select`, `#filter2_select`). Never echoes commands back to the server. Also updates stats (`update_stats()`), S-meter (`html/smeter.js`), passband overlay (`spectrum.setFilter()`), and PCM player configuration (`ensurePcmPlayer()`).
   - *(Note: `html/radio.js:1545–1552` includes TLV cases `23` (`OUTPUT_ERRORS`) and `77` (`FILTER_DROPS`), and `decode_radio_status()` decodes them, but `process_status_packet()` does not currently emit those two TLVs.)*

3. **Audio RTP Frames** (forwarded verbatim from multicast `Input_fd` in `audio_thread()`, `ka9q-web.c:1600–1676`, when `sp->audio_active` is true and `rtp.ssrc == Session.ssrc`):
   - **`0x70, 0x71, 0x74, 0x75, 0x77, 0x78, 0x7A, 0x7B, 0x7D` (S16BE PCM, 8–48 kHz mono/stereo):** `html/radio.js:1661–1689` byte-swaps to little-endian and feeds `PCMPlayer` (`html/pcm-player.js`, flushed every 250 ms into Web Audio).
   - **`0x6F` (111, Opus 48 kHz):** `html/radio.js:1690–1730` decodes with `opus-decoder.min.js` into interleaved `Float32Array` and feeds `PCMPlayer` in `32bitFloat` mode.

### Per-Process Threads & Browser Loops

| Loop / Thread | Cadence / Trigger | Responsibility |
| :--- | :--- | :--- |
| Main thread (`run_single_session`) | Blocking `ws_recv_message(ws_fd)` (500 ms `poll`) | Performs RFC 6455 handshake, dispatches text commands via `handle_ws_message()`, triggers teardown on close/error/signal. |
| `ws_writer` (`ws_writer_thread`) | Condition-variable consumer (`sp->out_cond`) | Pops `struct ws_msg` from bounded queue (`WS_OUT_QUEUE_MAX = 256`), writes frame via `ws_send_frame()` (500 ms `POLLOUT` timeout). On write stall/error, calls `request_session_shutdown()` to exit the worker cleanly. |
| `status_reader` (`status_reader_thread`) | Blocking `recvfrom(Status_fd)` (1 s timeout) | Filters multicast status packets to `Session.ssrc` / `Session.ssrc + 1`, assigns monotonic `pkt_seq`, records `(COMMAND_TAG, seen_ms, pkt_seq)` in `tag_cache[128]`, enqueues into `status_queue[64]`. |
| `ctrl` (`ctrl_thread`) | Condition-variable consumer (`status_queue_cond`) | Decodes spectrum (`ssrc + 1`) and status (`ssrc`) packets, advances `pending_cmd` tag barriers/retries, enqueues `0x7F` / `0x7E` WS binary frames. |
| `audio` (`audio_thread`) | Blocking `recvfrom(Input_fd)` (1 s timeout) | Waits on `output_dest_socket_cond`, joins audio multicast, forwards raw RTP audio frames matching `Session.ssrc` when `audio_active`. |
| `spectrum` (`spectrum_thread`, on `S:`) | `sp->spectrum_poll_us` (default 100 ms) | Requests `SPECT2_DEMOD` powers on `ssrc+1` and polls `ssrc`. |
| `lifetime` (`lifetime_refresh_thread`) | 1 s loop | Polls `Session.ssrc` (keeps stats live when spectrum is paused) and refreshes `LIFETIME` (`1000` ticks ≈ 20 s) every half-life (10 s) on `ssrc` and `ssrc+1`. |
| `ws_ping` (`ws_ping_thread`) | 500 ms loop | Enqueues `"PING"` text frame to satisfy the browser's 3 s heartbeat watchdog. |
| Browser WS heartbeat (`html/radio.js:848`) | 1 s interval (3 s timeout) | Closes silent-but-open WS to trigger reconnect with exponential backoff (1 s → 30 s; shows `#ws-busy-popup` on ≥ 3 rapid closes in 5 s). |
| Browser `PCMPlayer.flush` (`html/pcm-player.js:15`) | 250 ms interval | Schedules buffered audio samples onto Web Audio `AudioContext` (drops queued samples while `audioCtx.state === 'suspended'`). |

---

## 4. End-to-End Data Flow & Concurrency / Buffering Notes

```text
Browser (radio.html / radio.js / spectrum.js / pcm-player.js / smeter.js)
  │  HTTP: GET /, /radio.html, /optionsDialog.html, /version.json
  │  WS (/ws): Text (F, M, T, e/E, Z, S, A, O, R, g, w, v, Y, X)
  ▼
nginx (port 8081; static HTML + optional IP blacklist via ka9q-web-blacklist*.conf)
  │  proxy_pass /ws ──► 127.0.0.1:8082
  ▼
systemd ka9q-web.socket (Accept=yes, MaxConnections=5)
  │  spawns one isolated ka9q-web@.service process per client (ws_fd = fd 0)
  ▼
ka9q-web (single-session worker process)
  ├─ main thread ──► ws_handshake() ──► init_control() ─────────► UDP CMD (Ctl_fd) ──► radiod
  │               └─ ws_recv_message() ──► handle_ws_message() ─► UDP CMD + arm tag ─► radiod
  ├─ spectrum_thread (100 ms) + lifetime_refresh_thread (1 s) ──► UDP CMD (Ctl_fd) ──► radiod
  │
  │  ◄── UDP Multicast STATUS / SPECTRUM (Status_fd, port 5006) ◄── radiod
  ├─ status_reader_thread (SSRC-filtered) ──► pkt_seq + tag_cache[128] + status_queue[64]
  │                                                                        │
  ├─ ctrl_thread ◄─────────────────────────────────────────────────────────┘
  │    ├─ ssrc + 1 ──► process_spectrum_packet() ──► RTP 0x7F (geometry + bins) ──┐
  │    └─ ssrc     ──► process_status_packet()   ──► tag barriers + RTP 0x7E ─────┼─► bounded out_queue (256)
  │                                                  (freq/shift/mode/edges/etc.) │      │
  │  ◄── UDP Multicast Audio RTP (Input_fd, port 5004) ◄── radiod                 │      ▼
  └─ audio_thread ──► matching ssrc (audio_active) ──► raw RTP ───────────────────┴─► ws_writer_thread ──► ws_send_frame()
```

### Critical Details to Watch When Editing

1. **Per-Process Isolation & Lock Ordering:**
   - Because each client runs in its own OS process, there is no global `sessions[]` table, no `session_mutex`, no session reattachment logic, and no cross-client interference on `Frontend`/`Channel`.
   - Lock ordering inside a worker process: `spectrum_mutex` (when taken) → `state_mutex`. **Never hold `state_mutex` while acquiring `ctl_mutex` or sleeping (`CONTROL_USLEEP_US = 20 ms`)** — `pending_cmd_process_all()` collects retries under `state_mutex`, releases `state_mutex`, and then executes the UDP resends.
2. **Tag-Barrier Ordering (`pkt_seq` + `sent_ms`):**
   - All `control_set_*_ex()` helpers capture `sent_ms = now_ms()` **before** `send(Ctl_fd, ...)` so a sub-millisecond localhost reply from `radiod` is never stamped earlier than `sent_ms`.
   - `tag_cache_lookup()` compares `entry.seq <= pkt_seq` so `ctrl_thread` never clears a pending barrier while still draining an older queued status packet ahead of the confirming packet in `status_queue[64]`.
3. **Bounded Outgoing Queue & Stalled Client Teardown (`ka9q-web.c:332–425`):**
   - `enqueue_ws_frame()` caps `sp->out_count` at `WS_OUT_QUEUE_MAX` (`256`), dropping the oldest queued frame under brief network lag so memory stays strictly bounded.
   - `ws_writer_thread` relies directly on `ws_send_frame()`'s 500 ms `POLLOUT` timeout (eliminating the need for a separate watchdog thread). A stalled client triggers `request_session_shutdown(sp)`, stops the spectrum stream on `radiod`, and exits the worker cleanly.
4. **Status Queue Sizing (`ka9q-web.c:251–263`):**
   - `status_queue[64]` stores `PKTSIZE / sizeof(float)` (16,384 bytes) per slot. Because `status_reader_thread` filters packets to this worker's `ssrc` / `ssrc + 1` at `recvfrom()`, unrelated `radiod` channels never consume slots in `status_queue[64]` or `tag_cache[128]`.
5. **Binary Protocol Coupling (`0x7F` & `0x7E`):**
   - **`0x7F` mixed endianness:** Bytes 12–27 (`bins`, `center_frequency`, `frequency`, `bin_width`) are big-endian (`htonl`), whereas bytes 28–103 are host native endianness (little-endian on x86_64) written directly through pointer casts. Any struct/field change must be mirrored byte-for-byte between `process_spectrum_packet()` (`ka9q-web.c:1394–1424`) and `html/radio.js:1291–1445`.
   - **`0x7E` TLV constraints in `html/radio.js:1422–1425`:** `type` and `len` are read as unsigned 8-bit integers (`view.getUint8()`) without extended-length (`0x80`) decoding. Any TLV added to `process_status_packet()` must have payload length `< 128` bytes, and client decoders must tolerate `len == 0` (how `status.c` encodes `0` / `0.0`).
