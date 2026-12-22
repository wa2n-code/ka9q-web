// Minimal RFC 6455 WebSocket server transport for single-connection sockets
// (systemd Accept=yes fd 0 or forked accept() child fd).

#ifndef _WS_H
#define _WS_H 1

#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define WS_OP_CONT   0x0
#define WS_OP_TEXT   0x1
#define WS_OP_BINARY 0x2
#define WS_OP_CLOSE  0x8
#define WS_OP_PING   0x9
#define WS_OP_PONG   0xA

// Perform the RFC 6455 HTTP/1.1 Upgrade handshake on connected socket `fd`.
// Negotiates RFC 7692 permessage-deflate when compiled with HAVE_ZLIB and
// offered by the client (unless KA9Q_NO_DEFLATE=1 is set).
// Waits up to `timeout_ms` for the request headers.
// If `client_ip` is non-NULL (`client_ip_len > 0`), populates it with the client IP
// from X-Real-IP / X-Forwarded-For (or getpeername() fallback).
// Returns 0 on success, -1 on error or non-WebSocket request.
int ws_handshake(int fd, int timeout_ms, char *client_ip, size_t client_ip_len);

// Return true if RFC 7692 permessage-deflate was negotiated on this session.
bool ws_deflate_active(void);

// Return cumulative WebSocket wire bytes transmitted (frame headers + compressed/raw payloads).
uint64_t ws_get_tx_wire_bytes(void);

// Release any per-session WebSocket transport state (e.g., zlib streams).
void ws_cleanup(void);

// Send a single unmasked server-to-client WebSocket frame (FIN=1, uncompressed).
// Caller must serialize concurrent calls on `fd` with a mutex.
// Returns 0 on success, -1 on write timeout or socket error.
int ws_send_frame(int fd, uint8_t opcode, const void *data, size_t len, int timeout_ms);

// Send a single unmasked server-to-client WebSocket frame (FIN=1), optionally
// compressing data frames with RFC 7692 permessage-deflate when negotiated.
// Control frames and already-compressed payloads (e.g., Opus) should pass compress=false.
int ws_send_frame_ex(int fd, uint8_t opcode, const void *data, size_t len,
                     int timeout_ms, bool compress);

// Receive the next complete text or binary WebSocket message into `buf` (up to `max_len`).
// Automatically responds to Ping frames via `pong_cb` (if non-NULL, so caller can
// synchronize writes) or directly on `fd`. Reassembles fragmented frames.
// Returns:
//   1  message received (*opcode_out and *len_out populated)
//   0  clean EOF / Close frame / *running became 0
//  -1  protocol or socket error
typedef int (*ws_pong_fn)(void *ctx, const uint8_t *payload, size_t len);
int ws_recv_message(int fd, uint8_t *opcode_out, uint8_t *buf, size_t max_len,
                    size_t *len_out, volatile sig_atomic_t *running,
                    ws_pong_fn pong_cb, void *pong_ctx);

#endif
