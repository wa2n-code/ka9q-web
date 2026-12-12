# ka9q-webant Architecture & Communication Map

This document maps how the C backend (`ka9q-web.c`, `status.c`, `decode_status.c`) communicates with `ka9q-radio`'s `radiod` over UDP multicast and with browser clients (`html/`) over HTTP and WebSockets.

---

## 1. HTTP & WebSocket Server Setup (`ka9q-web.c`)

`main()` (`ka9q-web.c:1389–1538`) initializes the multicast connections (`init_connections()`), loads `/etc/radio/web-blacklist` into an in-process CIDR list (`blacklist_head`, supporting IPv4, IPv6, and IPv4-mapped IPv6 `::ffff:x.x.x.x`), and starts a multithreaded **libonion** server (`onion_new(O_THREADED | O_NO_SIGTERM)`):

- **Bind address & port:** Dual-stack `::` on port `8081` by default (override with `-p`).
- **Static assets (`html/`):** Served from `PKGDATADIR "/html"` (`/usr/local/share/ka9q-web/html`, override with `-d`) via `onion_handler_export_local_new(dirname)`, wrapped at the root handler chain by `blacklist_wrap()` (`ka9q-web.c:481–495`).
- **Explicit libonion routes (`ka9q-web.c:1508–1523`):**

| Route | Handler | Behavior |
| :--- | :--- | :--- |
| `/*` (fallback) | `blacklist_wrap` → `pages` | Serves static assets from `html/` (`radio.html`, `radio.js`, `spectrum.js`, `pcm-player.js`, `opus-decoder.min.js`, `smeter.js`, `colormap.js`, `optionsDialog.html`, `style.css`, `favicon.ico`). Rejects blacklisted IPs with `403 Forbidden`. |
| `GET /status` | `status()` (`ka9q-web.c:1558–1637`) | Renders an auto-refreshing (30 s) HTML table of active sessions (`nsessions`, `last_status_recv_ms`, client IP, SSRC, frequency range/tuned/center, bins/bin width, last spectrum receive age, audio state). *(Dynamic route; does not serve `html/status.html`.)* |
| `GET /version.json` | `version()` (`ka9q-web.c:1639–1668`) | Returns JSON `{"Version":"<webserver_version> (<GIT_COMMIT_INDEX>)"}`. |
| `GET /` (`^$`) | `home()` (`ka9q-web.c:1689–1919`) | Dual HTTP/WebSocket handler (see below). |

### WebSocket Upgrade & Session Lifecycle (`home()` / `websocket_cb()`)

1. `home()` calls `onion_websocket_new(req, res)`.
2. **Plain HTTP (`ws == NULL`):** Returns an HTML `<meta http-equiv="refresh" content="0; URL=radio.html" />` redirect.
3. **WebSocket upgrade (`ws != NULL`):**
   - **Capacity guard:** Enforces `MAX_SESSIONS` (`5`). When full, attaches `reject_ws_cb()` (`ka9q-web.c:232–240`), which sends `"BUSY: server at capacity; try again later"`, sleeps 50 ms, and closes the connection.
   - **Reattachment:** Searches `sessions` for a matching numeric client IP (`client_desc_from_request()`, with `NO_HOSTNAMES = 1`) whose previous `ws` is `NULL` or inactive for ≥ `REATTACH_GRACE_MS` (2000 ms, tracked via `last_client_command_ms` and `last_write_start_ms`). If found, reattaches `ws` to preserve SSRC and state.
   - **New session:** Allocates `struct session` with a randomized even 31-bit SSRC pair via `allocate_session_ssrc()` (`ka9q-web.c:1247–1258`):
     - **Even SSRC (`sp->ssrc`):** Audio and radio status stream.
     - **Odd SSRC (`sp->ssrc + 1`):** Spectrum stream.
   - Attempts to set `O_NONBLOCK` on the socket fd returned by runtime `dlsym("onion_request_get_fd")`, records `sp->ws_fd`, calls `add_session(sp)` (which spawns `session_writer_thread`), calls `init_control(sp)` (`ka9q-web.c:2196`) to create both channels on `radiod` (setting a 1 s `startup_quiet_until_ms` fallback cleared as soon as the browser sends its initial `F:`), and binds `websocket_cb` (`ka9q-web.c:1312–1364`).

---

## 2. Radio Status Codec & Backend-Authoritative Pipeline (`status.c`, `decode_status.c`, `ka9q-web.c`)

### Codec Split
- **`status.c` (`status.h`):** Stateless binary TLV encoder/decoder for `ka9q-radio`'s `radiod` wire format (`enum pkt_type { STATUS = 0, CMD = 1 }`, `enum status_type`).
  - Encoders (`encode_int64/32/16/int/byte/bool`, `encode_float`, `encode_double`, `encode_string`, `encode_vector`, `encode_socket`, `encode_eol`): Big-endian with leading zero suppression (value `0` encodes with length `0`); strings/vectors ≥ 128 bytes use extended length `0x80 | N`.
  - Decoders (`decode_int64/32/16/8/int/bool`, `decode_float`, `decode_double`, `decode_string`, `decode_socket`).
- **`decode_status.c`:**
  - `decode_radio_status(&Frontend, &Channel, buffer + 1, rx_length - 1)` (`decode_status.c:13–370`): Parses incoming `radiod` TLVs into the global `Frontend` and `Channel` structs (converting dB fields like `IF_POWER`, `BASEBAND_POWER`, `NOISE_DENSITY` via `dB2power()` and gains via `dB2voltage()`; skipping `BIN_DATA` and `BIN_BYTE_DATA`).
  - `get_ssrc()` (`decode_status.c:372–408`) and `get_tag()` (`decode_status.c:410–446`): Fast single-tag scans.

### Backend Reception, Tag Barriers, and Status Mirroring
`radiod` is the single source of truth for channel parameters. Local web changes and external `control` changes flow through one unified pipeline without fixed grace timers or mismatch-resend loops:

1. `init_connections()` (`ka9q-web.c:2071–2158`) resolves the `radiod` status multicast group (`-m`, default `hf.local:5006`), opens `Status_fd` (256 KiB `SO_RCVBUF`, 1 s `SO_RCVTIMEO`) and `Ctl_fd`, and spawns the background threads. `set_data_dest()` (`ka9q-web.c:4164–4186`) derives the audio multicast destination (`-D` or `<base>-pcm.local:5004`) sent in `OUTPUT_DATA_DEST_SOCKET` on `init_control()` and every `control_set_mode()`.
2. **`status_reader_thread` (`ka9q-web.c:3465–3508`):** Sole reader of `Status_fd` via `recv_status_packet()` (`recvfrom` + `get_ssrc`). Assigns a monotonic `uint64_t pkt_seq` to every received packet. On every `STATUS` packet, scans `COMMAND_TAG` with `peek_command_tag()` and records `(tag, seen_ms, pkt_seq)` in the 128-slot ring buffer `tag_cache[]`, then pushes the raw packet (with `pkt_seq`) into `status_queue[64]` (dropping oldest on overflow) and signals `status_queue_cond`.
3. **`ctrl_thread` (`ka9q-web.c:3510–3572`):** Consumes `status_queue[]` and dispatches by SSRC parity:
   - **Odd SSRC (`ssrc % 2 == 1`) → `process_spectrum_packet()` (`ka9q-web.c:3851–3958`):**
     - Looks up session `ssrc - 1`, calls `decode_radio_status()`, checks for `SPECT_DEMOD`/`SPECT2_DEMOD` + `BIN_BYTE_DATA`/`BIN_DATA`, extracts bins with `extract_powers()` (`ka9q-web.c:2968–3071`) (or synthesizes mid-gray `128` placeholders if unavailable), packs an RTP `0x7F` binary frame, and enqueues it via `send_ws_binary_to_session()`.
   - **Even SSRC (`ssrc % 2 == 0`) → `process_status_packet()` (`ka9q-web.c:4042–4160`):**
     - Detects explicit `SHIFT_FREQUENCY` via `tlv_has_type()`, clears per-packet `Channel.preset[0]` and `Channel.tune.freq = NAN` before `decode_radio_status()` (so omitted TLVs never leak across sessions), and calls `extract_noise()`.
     - Runs **`pending_cmd_process_all(sp, pkt_seq)`** (`ka9q-web.c:3996–4040`) across all 6 per-session command slots (`CMD_MODE`, `CMD_FREQ`, `CMD_SHIFT`, `CMD_EDGES`, `CMD_SAMPRATE`, `CMD_FILTER2`), calling `tag_cache_lookup(tag, sent_ms, pkt_seq)` (`ka9q-web.c:3359–3373`):
       - `TAG_CONFIRMED` (`entry.seq <= pkt_seq`): clears `pending` and resets retry count.
       - `TAG_SEEN_LATER` (`entry.seq > pkt_seq`): confirming packet is already queued ahead of this stale packet; keeps `pending = true` without issuing a duplicate retry.
       - `TAG_NOT_SEEN`: retries on timeout (`mode`: 500 ms × 5; `freq`: 100 ms × 3; `shift`/`edges`/`samprate`/`filter2`: 200 ms × 3) or clears on exhaustion.
     - Computes per-parameter in-flight barriers (`startup_quiet` and `CMD_MODE` gate all mode-affected parameters; each individual `CMD_*` gates its own parameter).
     - Syncs settled backend values onto `sp` (`sp->requested_preset`, `sp->shift`, `sp->frequency`), signals `output_dest_socket_cond` once `Channel.output.dest_socket.sa_family != 0`, and packs all authoritative state (including `RADIO_FREQUENCY`, `SHIFT_FREQUENCY`, `PRESET`, `LOW_EDGE`, `HIGH_EDGE`, `OUTPUT_SAMPRATE`, and `FILTER2` when not in flight) into a single RTP `0x7E` binary frame via `send_ws_binary_to_session()`.

---

## 3. Client ↔ Server Protocol, Payloads, and Loops

### HTTP Requests from `html/radio.js`
- `GET /version.json` — `getVersion()` (`html/radio.js:3479–3493`), displays server version/commit index.
- `GET /optionsDialog.html` — fetched on `DOMContentLoaded` (`html/radio.js:4770`), injected into `#dialogPlaceholder`.
- External direct fetch: `https://services.swpc.noaa.gov/text/wwv.txt` (`html/radio.js:5127`).

### Client → Server WebSocket Text Commands
Dispatched by `websocket_cb()` → `handle_ws_message()` (`ka9q-web.c:740–992`). Interactive commands from `html/radio.js` and `html/spectrum.js` flow through `sendControl(type, msg)` (`html/radio.js:185–257`), which enforces 50 ms global spacing (`minGlobalIntervalMs`), coalesces `'freq'` and `'edges'` to latest-only, and sends raw command strings directly over the reliable TCP WebSocket (UDP reliability to `radiod` is handled by server-side `COMMAND_TAG` retries). (`S:STOP`, `S:`, and `Z:SIZE` during open are sent directly via `ws.send()`.)

| Command | Client Source | Backend Action (`ka9q-web.c`) |
| :--- | :--- | :--- |
| `S:` / `S:STOP` | `on_ws_open()`, `spectrum.togglePaused()` | Replies `S:<ssrc>`. Starts `spectrum_thread` or stops spectrum (`stop_spectrum_stream` with `RADIO_FREQUENCY=0` on `ssrc+1`). |
| `A:START:<ssrc>` / `A:STOP:<ssrc>` | `audio_start_stop()`, `on_ws_open()` | Toggles `sp->audio_active` (gates forwarding in `audio_thread`). |
| `O:OPUS:<ssrc>` / `O:PCM:<ssrc>` | `audio_start_stop()`, `onPcmCheckboxChange()` | Sets `sp->opus_active`, calls `control_set_encoding()` (`OUTPUT_ENCODING` = `OPUS` or `S16BE`). |
| `F:<kHz>` | Tuning UI, wheel/drag, `on_ws_open()` | Clears `startup_quiet_until_ms`, updates `sp->frequency` (Hz) & `sp->center_frequency`; sends `RADIO_FREQUENCY` armed on `CMD_FREQ`. |
| `M:<preset>` | `setMode()`, `on_ws_open()`, `prepareAudioStartupMode()` | Sends `PRESET` + `OUTPUT_DATA_DEST_SOCKET` armed on `CMD_MODE`. |
| `T:<Hz>` / `t:<Hz>` | `sendShift()` | Sends `SHIFT_FREQUENCY` armed on `CMD_SHIFT`. |
| `e:<low>:<high>` / `E:<low>:<high>` | `sendFilterEdges(false/true)` | Calls `control_set_filter_edges_throttled()` (`LOW_EDGE`, `HIGH_EDGE`) armed on `CMD_EDGES`. `e:` throttled to 250 ms; `E:` forces immediate send. |
| `Z:+` / `Z:-` / `Z:<idx>` / `Z:c:<kHz>` / `Z:SIZE` | Zoom/pan controls, `getZoomTableSize()` | Adjusts `zoom_table[]` index (`bin_width`, `bins=1620`), pans center (`Z:c:`), or replies `ZSIZE:<table_size>` (`23`). |
| `R:<ms>` / `r:<ms>` | `sendSpectrumPoll()` | Updates per-session `sp->spectrum_poll_us = ms * 1000`. |
| `g:<int>` / `G:<int>` | `setupSpectrumAvgInput()`, `on_ws_open()` | Sends `SPECTRUM_AVG` on `ssrc+1`. |
| `w:<WINDOW_TYPE>:<shape>` | `sendWindowParameter()`, `loadWindowPrefs()` | Sends `WINDOW_TYPE` + `SPECTRUM_SHAPE` on `ssrc+1`. |
| `v:<float>` | `sendSpectrumOverlap()`, `on_ws_open()` | Sends `SPECTRUM_OVERLAP` on `ssrc+1`. |
| `Y:<rate>` | `sendSampleRate()` | Sends `OUTPUT_SAMPRATE` armed on `CMD_SAMPRATE`. |
| `X:<idx>` | `sendFilter2()` | Sends `FILTER2` (0–10) armed on `CMD_FILTER2`. |

### Server → Client WebSocket Text Messages
Handled in `on_ws_message()` (`html/radio.js:1213–1240`) and `handleZoomTableSize()` (`html/radio.js:4516`):

- `PING` — Sent every 500 ms by `ws_ping_thread`; resets client `_lastWsMsgTs` to satisfy the 3 s client heartbeat watchdog.
- `BUSY: <reason>` — Sent by `reject_ws_cb()`; cancels auto-reconnect and opens `#ws-busy-popup`.
- `S:<ssrc>` — Stores session even SSRC in client `ssrc` (and triggers auto-audio startup on first connect if `#startAudioOnLaunch` is checked).
- `ZSIZE:<n>` — Sets `zoomTableSize` and `#zoom_level.max`.

### Server → Client WebSocket Binary Frames (`ws.binaryType = "arraybuffer"`)
All binary messages begin with a **12-byte big-endian RTP header** (`hton_rtp()` / `ntoh_rtp()` in `rtp.c`, parsed at `html/radio.js:1244–1290`), dispatched on 7-bit RTP payload type `type`:

1. **`0x7F` (127) — Spectrum Geometry & Bins** (`process_spectrum_packet()` `ka9q-web.c:3851–3958` → `html/radio.js:1291–1417`, `rtp.ssrc = sp->ssrc + 1`):
   - **Bytes 0–11:** RTP header (`type = 0x7F`, `marker = 1`).
   - **Bytes 12–27 (4 × `uint32` big-endian via `htonl`):** `bins`, `center_frequency`, `frequency` *(skipped by client; tuned frequency comes from `0x7E`)*, `bin_width`.
   - **Bytes 28–103 (76 bytes, host native / little-endian on x86_64):**
     - `uint32`: `Frontend.samprate`, `Frontend.rf_agc`
     - `uint64` × 4: `Frontend.samples`, `Frontend.overranges`, `Frontend.samp_since_over`, `Channel.clocktime`
     - `float32` × 6: `Channel.spectrum.noise_bw`, `Frontend.rf_atten`, `Frontend.rf_gain`, `Frontend.rf_level_cal`, `power2dB(Frontend.if_power)`, `sp->noise_density_audio`
     - `uint32`: `sp->zoom_index`
     - `float32` × 2: `spec_base` (fallback `-150.0`), `spec_step` (fallback `0.5`)
   - **Bytes 104+ (`npower` × `uint8`):** Quantized bin values. Client reconstructs dB as `spec_base + effective_step * bin[k]` and feeds `spectrum.addData(arr)` and `update_stats()`.

2. **`0x7E` (126) — Authoritative Radio/Channel Status** (`process_status_packet()` `ka9q-web.c:4110–4160` → `html/radio.js:1418–1659`, `rtp.ssrc = sp->ssrc`):
   - **Bytes 0–11:** RTP header (`type = 0x7E`, `marker = 1`).
   - **Bytes 12+:** Concatenated `[type:1B uint8][len:1B uint8][value:lenB]` TLVs encoded via `status.c` (**no trailing `EOL`**):
     - **Control-state TLVs (omitted while corresponding `CMD_*` or `startup_quiet` is in flight):** `RADIO_FREQUENCY (33)` (big-endian double via `decodeTlvDouble()`), `SHIFT_FREQUENCY (36)` (big-endian double), `PRESET (85)` (UTF-8 string), `LOW_EDGE (39)`, `HIGH_EDGE (40)`, `OUTPUT_SAMPRATE (20)`, `FILTER2 (44)`.
     - **Telemetry/metadata TLVs:** `BASEBAND_POWER (46)`, `OUTPUT_CHANNELS (49)`, `OUTPUT_ENCODING (107)`, `FILTER_BLOCKSIZE (42)`, one-shot `DESCRIPTION (4)`, `INPUT_SAMPRATE (10)`, `INPUT_SAMPLES (13)`, `GPS_TIME (3)`, `IF_POWER (45)`, `NOISE_DENSITY (47)`, `AD_OVER (104)`, `SAMPLES_SINCE_OVER (108)`, `RF_ATTEN (97)`, `RF_GAIN (98)`, `RF_AGC (99)`, `RF_LEVEL_CAL (110)`, `NOISE_BW (15)`.
   - After parsing all TLVs in a frame, the client applies settled state changes in `mode → shift → frequency` order (`applyModeUI()` → `#shiftInput` / `shiftHz` → `applyFrequencyFromServer()`, `html/radio.js:1600–1635`) only when values change, skipping overwrites on actively focused inputs (`#freq` while typing, `#shiftInput`, `#samprate_select`, `#filter2_select`). Never echoes commands back to the server. Also updates stats (`update_stats()`), S-meter (`html/smeter.js`), passband overlay (`spectrum.setFilter()`), and PCM player configuration (`ensurePcmPlayer()`).
   - *(Note: `html/radio.js:1545–1552` includes TLV cases `23` (`OUTPUT_ERRORS`) and `77` (`FILTER_DROPS`), and `decode_radio_status()` decodes them, but `process_status_packet()` does not currently emit those two TLVs.)*

3. **Audio RTP Frames** (forwarded verbatim from multicast `Input_fd` in `audio_thread()`, `ka9q-web.c:2031–2043`, when `sp->audio_active` is true):
   - **`0x70, 0x71, 0x74, 0x75, 0x77, 0x78, 0x7A, 0x7B, 0x7D` (S16BE PCM, 8–48 kHz mono/stereo):** `html/radio.js:1661–1689` byte-swaps to little-endian and feeds `PCMPlayer` (`html/pcm-player.js`, flushed every 250 ms into Web Audio).
   - **`0x6F` (111, Opus 48 kHz):** `html/radio.js:1690–1730` decodes with `opus-decoder.min.js` into interleaved `Float32Array` and feeds `PCMPlayer` in `32bitFloat` mode.

### Polling & Streaming Loops

| Loop / Thread | Cadence / Trigger | Responsibility |
| :--- | :--- | :--- |
| `status_reader_thread` (global) | Blocking `recvfrom(Status_fd)` (1 s timeout) | Drains multicast status socket, assigns monotonic `pkt_seq`, mirrors `(COMMAND_TAG, seen_ms, pkt_seq)` into `tag_cache[128]`, enqueues raw packet into `status_queue[64]`. |
| `ctrl_thread` (global) | Condition-variable consumer (`status_queue_cond`) | Decodes spectrum (`ssrc % 2 == 1`) and status (`ssrc % 2 == 0`) packets, advances `pending_cmd` tag barriers/retries, enqueues `0x7F` / `0x7E` WS binary frames. |
| `audio_thread` (global) | Blocking `recvfrom(Input_fd)` (1 s timeout) | Waits on `output_dest_socket_cond`, joins audio multicast, forwards raw RTP audio frames to matching `sp->ssrc` when `audio_active`. |
| `lifetime_refresh_thread` (global) | 1 s loop | Polls every active `sp->ssrc` (keeps stats live when spectrum is paused) and refreshes `LIFETIME` (`1000` ticks ≈ 20 s) every half-life (10 s) on `ssrc` and `ssrc+1`. |
| `ws_ping_thread` (global) | 500 ms loop | Enqueues `"PING"` text frame to all sessions. |
| `ws_watchdog_thread` (global) | 100 ms loop | Detects `write_in_progress` stuck > 500 ms and deletes the stalled session. |
| `session_writer_thread` (per session) | Condition-variable consumer (`sp->out_cond`) | Pops `struct ws_msg`, `poll(ws_fd, POLLOUT, 500 ms)` if `ws_fd >= 0`, calls `onion_websocket_write()`. |
| `spectrum_thread` (per session) | `sp->spectrum_poll_us` (default 100 ms) | Requests `SPECT2_DEMOD` powers on `ssrc+1` and polls `ssrc`. |
| Browser WS heartbeat (`html/radio.js:848`) | 1 s interval (3 s timeout) | Closes silent-but-open WS to trigger reconnect with exponential backoff (1 s → 30 s; shows busy modal on ≥ 3 closes in 5 s). |
| Browser `PCMPlayer.flush` (`html/pcm-player.js:15`) | 250 ms interval | Schedules buffered audio samples onto Web Audio `AudioContext` (drops queued samples while `audioCtx.state === 'suspended'`). |

---

## 4. End-to-End Data Flow & Concurrency / Buffering Notes

```text
Browser (radio.html / radio.js / spectrum.js / pcm-player.js / smeter.js)
  │  HTTP: GET /, /radio.html, /optionsDialog.html, /version.json, /status
  │  WS Text (raw): F, M, T, e/E, Z, S, A, O, R, g, w, v, Y, X
  ▼
ka9q-web (libonion O_THREADED)
  ├─ home() ─────────► allocate even/odd SSRC pair ──► init_control() ──► UDP CMD (Ctl_fd) ──► radiod
  ├─ websocket_cb() ─► handle_ws_message() ─────────► control_set_*() ─► UDP CMD + arm tag ──► radiod
  ├─ spectrum_thread (100 ms) + lifetime_refresh_thread (1 s) ─────────► UDP CMD (Ctl_fd) ──► radiod
  │
  │  ◄── UDP Multicast STATUS / SPECTRUM (Status_fd, port 5006) ◄── radiod
  ├─ status_reader_thread ──► pkt_seq + tag_cache[128] + status_queue[64]
  │                                                       │
  ├─ ctrl_thread ◄────────────────────────────────────────┘
  │    ├─ odd SSRC  ──► process_spectrum_packet() ──► RTP 0x7F (geometry + bins) ──┐
  │    └─ even SSRC ──► process_status_packet()   ──► tag barriers + RTP 0x7E ─────┼─► per-session out_queue
  │                                                   (freq/shift/mode/edges/etc.) │      │
  │  ◄── UDP Multicast Audio RTP (Input_fd, port 5004) ◄── radiod                  │      ▼
  └─ audio_thread ──► matching even SSRC (audio_active) ──► raw RTP ───────────────┴─► session_writer_thread ──► WS
```

### Critical Details to Watch When Editing

1. **Single Global `Frontend` & `Channel` (`ka9q-web.c:503,598`):**
   - `decode_radio_status()` writes into one shared `Frontend` and one shared `Channel` across all sessions, and `init_control()` resets `Channel` on new connections. `process_status_packet()` clears `Channel.preset[0]` and `Channel.tune.freq` before decoding each packet; any session-specific state that must survive interleaving with other sessions belongs on `struct session`, not on `Channel`.
2. **`session_mutex` Ownership & Lock Ordering:**
   - `find_session_from_websocket()` and `find_session_from_ssrc()` **return with `session_mutex` locked** when they return non-`NULL`.
   - `delete_session(sp)` (`ka9q-web.c:1041–1076`) requires `session_mutex` to be **held on entry** and unlocks it before `pthread_join(sp->writer_task)`. Never call `pthread_join()` on `writer_task` or `spectrum_task` while holding `session_mutex`.
   - Control helpers (`control_set_*`, `control_poll_ssrc`, etc.) acquire `ctl_mutex` and sleep `CONTROL_USLEEP_US` (20 ms) while holding it; `handle_ws_message()` and `process_status_packet()` invoke them under `session_mutex`, which serializes session lookups during control sends. Always acquire `session_mutex` before `ctl_mutex`, never the reverse.
3. **Tag-Barrier Ordering (`pkt_seq` + `sent_ms`):**
   - All `control_set_*_ex()` helpers capture `sent_ms = now_ms()` **before** `send(Ctl_fd, ...)` so a sub-millisecond localhost reply from `radiod` is never stamped earlier than `sent_ms`.
   - `tag_cache_lookup()` compares `entry.seq <= pkt_seq` so `ctrl_thread` never clears a pending barrier while still draining an older queued status packet ahead of the confirming packet in `status_queue[64]`.
4. **Unbounded Per-Session Outgoing Queue (`ka9q-web.c:3652–3672`):**
   - `enqueue_ws_message()` allocates each message with `calloc`/`malloc` and has no queue depth cap. If `ws_fd == -1` (libonion fd unavailable) and a client stalls, frames can queue until `ws_watchdog_thread` detects a 500 ms blocked write.
5. **Session Snapshot Lifetime in `ws_watchdog_thread` & `ws_ping_thread` (`ka9q-web.c:518–584`, `1261–1274`):**
   - Both threads snapshot `struct session *` pointers under `session_mutex`, release the lock, and then access the pointers outside the lock. Keep session teardown/reuse changes aware of this window to avoid use-after-free races.
6. **Status Queue Sizing (`ka9q-web.c:3411–3424`):**
   - `status_queue[64]` stores `PKTSIZE / sizeof(float)` (16,384 bytes) per slot. Under consumer backpressure, `status_reader_thread` drops the oldest entry while preserving `(COMMAND_TAG, seen_ms, pkt_seq)` in `tag_cache[128]`.
7. **Binary Protocol Coupling (`0x7F` & `0x7E`):**
   - **`0x7F` mixed endianness:** Bytes 12–27 (`bins`, `center_frequency`, `frequency`, `bin_width`) are big-endian (`htonl`), whereas bytes 28–103 are host native endianness (little-endian on x86_64) written directly through pointer casts. Any struct/field change must be mirrored byte-for-byte between `ka9q-web.c:3874–3899` and `html/radio.js:1291–1445`.
   - **`0x7E` TLV constraints in `html/radio.js:1422–1425`:** `type` and `len` are read as unsigned 8-bit integers (`view.getUint8()`) without extended-length (`0x80`) decoding. Any TLV added to `process_status_packet()` must have payload length `< 128` bytes, and client decoders must tolerate `len == 0` (how `status.c` encodes `0` / `0.0`).
