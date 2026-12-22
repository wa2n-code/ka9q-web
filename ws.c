// Minimal RFC 6455 WebSocket server transport with optional RFC 7692 permessage-deflate.
// Includes self-contained RFC 3174 SHA-1 and Base64 for Sec-WebSocket-Accept.

#define _GNU_SOURCE 1

#include "ws.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#ifdef HAVE_ZLIB
#include <zlib.h>
#endif

/* ---- RFC 7692 permessage-deflate State (single connection per process) ---- */

#ifdef HAVE_ZLIB
#define WS_DEFLATE_MIN_LEN 64
#define WS_DEFLATE_LEVEL   3

static bool ws_deflate_negotiated = false;
static bool ws_server_no_context_takeover = false;
static bool ws_client_no_context_takeover = false;
static z_stream ws_tx_zs;
static bool ws_tx_zs_init = false;
static z_stream ws_rx_zs;
static bool ws_rx_zs_init = false;
#endif

static _Atomic uint64_t ws_tx_wire_bytes = 0;

uint64_t ws_get_tx_wire_bytes(void) {
  return atomic_load_explicit(&ws_tx_wire_bytes, memory_order_relaxed);
}

bool ws_deflate_active(void) {
#ifdef HAVE_ZLIB
  return ws_deflate_negotiated;
#else
  return false;
#endif
}

void ws_cleanup(void) {
#ifdef HAVE_ZLIB
  if (ws_tx_zs_init) {
    deflateEnd(&ws_tx_zs);
    ws_tx_zs_init = false;
  }
  if (ws_rx_zs_init) {
    inflateEnd(&ws_rx_zs);
    ws_rx_zs_init = false;
  }
  ws_deflate_negotiated = false;
  ws_server_no_context_takeover = false;
  ws_client_no_context_takeover = false;
#endif
}

#ifdef HAVE_ZLIB
static char *trim_ws_inplace(char *s) {
  while (*s == ' ' || *s == '\t')
    s++;
  size_t len = strlen(s);
  while (len > 0 && (s[len - 1] == ' ' || s[len - 1] == '\t'))
    s[--len] = '\0';
  return s;
}

static bool parse_wbits(const char *val, int min_bits, int max_bits, int *out) {
  if (!val || !*val)
    return false;
  char *end = NULL;
  long v = strtol(val, &end, 10);
  if (end == val || *end != '\0' || v < min_bits || v > max_bits)
    return false;
  *out = (int)v;
  return true;
}

// Parse a Sec-WebSocket-Extensions header value and negotiate the first
// acceptable permessage-deflate offer per RFC 7692 §7.1.
// Returns true and writes the response header value into `resp_ext` on success.
static bool negotiate_permessage_deflate(const char *hdr_val, char *resp_ext, size_t resp_ext_len) {
  if (!hdr_val || !*hdr_val || !resp_ext || resp_ext_len == 0)
    return false;

  char buf[512];
  size_t hlen = strlen(hdr_val);
  if (hlen >= sizeof(buf))
    hlen = sizeof(buf) - 1;
  memcpy(buf, hdr_val, hlen);
  buf[hlen] = '\0';

  char *offer_save = NULL;
  for (char *offer = strtok_r(buf, ",", &offer_save);
       offer != NULL;
       offer = strtok_r(NULL, ",", &offer_save)) {
    char *param_save = NULL;
    char *ext_name = strtok_r(offer, ";", &param_save);
    if (!ext_name)
      continue;
    ext_name = trim_ws_inplace(ext_name);
    if (strcasecmp(ext_name, "permessage-deflate") != 0)
      continue;

    bool valid = true;
    bool req_snct = false;
    bool req_cnct = false;
    bool seen_swbits = false;
    bool seen_cwbits = false;
    int req_swbits = 0; /* 0 = default 15 */
    int req_cwbits = 0; /* 0 = omit in response (client uses 15) */

    for (char *p = strtok_r(NULL, ";", &param_save);
         p != NULL;
         p = strtok_r(NULL, ";", &param_save)) {
      p = trim_ws_inplace(p);
      if (*p == '\0') {
        valid = false;
        break;
      }
      char *eq = strchr(p, '=');
      bool has_eq = (eq != NULL);
      char *val = NULL;
      if (eq) {
        *eq = '\0';
        p = trim_ws_inplace(p);
        val = trim_ws_inplace(eq + 1);
        size_t vlen = strlen(val);
        if (vlen >= 2 && val[0] == '"' && val[vlen - 1] == '"') {
          val[vlen - 1] = '\0';
          val++;
        }
      }

      if (strcasecmp(p, "server_no_context_takeover") == 0) {
        if (has_eq || req_snct) { valid = false; break; }
        req_snct = true;
      } else if (strcasecmp(p, "client_no_context_takeover") == 0) {
        if (has_eq || req_cnct) { valid = false; break; }
        req_cnct = true;
      } else if (strcasecmp(p, "server_max_window_bits") == 0) {
        /* Reject 8: zlib silently promotes raw -8 to -9. */
        if (!has_eq || seen_swbits || !parse_wbits(val, 9, 15, &req_swbits)) {
          valid = false;
          break;
        }
        seen_swbits = true;
      } else if (strcasecmp(p, "client_max_window_bits") == 0) {
        if (seen_cwbits) { valid = false; break; }
        seen_cwbits = true;
        if (has_eq) {
          if (!parse_wbits(val, 8, 15, &req_cwbits)) {
            valid = false;
            break;
          }
        }
      } else {
        /* Unknown extension parameter: reject this offer per RFC 7692 §7.1 */
        valid = false;
        break;
      }
    }

    if (!valid)
      continue;

    int tx_wbits = req_swbits ? req_swbits : 15;
    memset(&ws_tx_zs, 0, sizeof(ws_tx_zs));
    memset(&ws_rx_zs, 0, sizeof(ws_rx_zs));
    if (deflateInit2(&ws_tx_zs, WS_DEFLATE_LEVEL, Z_DEFLATED, -tx_wbits, 8,
                     Z_DEFAULT_STRATEGY) != Z_OK)
      return false;
    ws_tx_zs_init = true;

    if (inflateInit2(&ws_rx_zs, -15) != Z_OK) {
      ws_cleanup();
      return false;
    }
    ws_rx_zs_init = true;

    ws_server_no_context_takeover = req_snct;
    ws_client_no_context_takeover = req_cnct;
    ws_deflate_negotiated = true;

    size_t pos = 0;
    int n = snprintf(resp_ext + pos, resp_ext_len - pos, "permessage-deflate");
    if (n <= 0 || (size_t)n >= resp_ext_len - pos) { ws_cleanup(); return false; }
    pos += (size_t)n;

    if (req_snct) {
      n = snprintf(resp_ext + pos, resp_ext_len - pos, "; server_no_context_takeover");
      if (n <= 0 || (size_t)n >= resp_ext_len - pos) { ws_cleanup(); return false; }
      pos += (size_t)n;
    }
    if (req_cnct) {
      n = snprintf(resp_ext + pos, resp_ext_len - pos, "; client_no_context_takeover");
      if (n <= 0 || (size_t)n >= resp_ext_len - pos) { ws_cleanup(); return false; }
      pos += (size_t)n;
    }
    if (req_swbits > 0) {
      n = snprintf(resp_ext + pos, resp_ext_len - pos, "; server_max_window_bits=%d", req_swbits);
      if (n <= 0 || (size_t)n >= resp_ext_len - pos) { ws_cleanup(); return false; }
      pos += (size_t)n;
    }
    if (req_cwbits > 0) {
      n = snprintf(resp_ext + pos, resp_ext_len - pos, "; client_max_window_bits=%d", req_cwbits);
      if (n <= 0 || (size_t)n >= resp_ext_len - pos) { ws_cleanup(); return false; }
      pos += (size_t)n;
    }
    return true;
  }
  return false;
}
#endif

/* ---- Self-contained SHA-1 (RFC 3174) ---- */

struct sha1_ctx {
  uint32_t state[5];
  uint64_t bitcount;
  uint8_t buffer[64];
};

static inline uint32_t rol32(uint32_t v, unsigned bits) {
  return (v << bits) | (v >> (32U - bits));
}

static void sha1_transform(uint32_t state[5], const uint8_t block[64]) {
  uint32_t w[80];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)block[i * 4] << 24)
         | ((uint32_t)block[i * 4 + 1] << 16)
         | ((uint32_t)block[i * 4 + 2] << 8)
         | ((uint32_t)block[i * 4 + 3]);
  }
  for (int i = 16; i < 80; i++)
    w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);

  uint32_t a = state[0], b = state[1], c = state[2], d = state[3], e = state[4];
  for (int i = 0; i < 80; i++) {
    uint32_t f, k;
    if (i < 20)      { f = (b & c) | ((~b) & d);           k = 0x5A827999U; }
    else if (i < 40) { f = b ^ c ^ d;                      k = 0x6ED9EBA1U; }
    else if (i < 60) { f = (b & c) | (b & d) | (c & d);    k = 0x8F1BBCDCU; }
    else             { f = b ^ c ^ d;                      k = 0xCA62C1D6U; }
    uint32_t tmp = rol32(a, 5) + f + e + k + w[i];
    e = d;
    d = c;
    c = rol32(b, 30);
    b = a;
    a = tmp;
  }
  state[0] += a;
  state[1] += b;
  state[2] += c;
  state[3] += d;
  state[4] += e;
}

static void sha1_init(struct sha1_ctx *ctx) {
  ctx->state[0] = 0x67452301U;
  ctx->state[1] = 0xEFCDAB89U;
  ctx->state[2] = 0x98BADCFEU;
  ctx->state[3] = 0x10325476U;
  ctx->state[4] = 0xC3D2E1F0U;
  ctx->bitcount = 0;
}

static void sha1_update(struct sha1_ctx *ctx, const uint8_t *data, size_t len) {
  size_t idx = (size_t)((ctx->bitcount >> 3) & 63U);
  ctx->bitcount += (uint64_t)len << 3;
  size_t i = 0;
  if (idx > 0) {
    size_t fill = 64 - idx;
    if (len < fill) {
      memcpy(ctx->buffer + idx, data, len);
      return;
    }
    memcpy(ctx->buffer + idx, data, fill);
    sha1_transform(ctx->state, ctx->buffer);
    i = fill;
  }
  while (i + 64 <= len) {
    sha1_transform(ctx->state, data + i);
    i += 64;
  }
  if (i < len)
    memcpy(ctx->buffer, data + i, len - i);
}

static void sha1_final(struct sha1_ctx *ctx, uint8_t digest[20]) {
  uint64_t total_bits = ctx->bitcount;
  uint8_t pad = 0x80;
  sha1_update(ctx, &pad, 1);
  pad = 0x00;
  while (((ctx->bitcount >> 3) & 63U) != 56U)
    sha1_update(ctx, &pad, 1);
  uint8_t len_be[8];
  for (int i = 0; i < 8; i++)
    len_be[i] = (uint8_t)(total_bits >> (56 - i * 8));
  sha1_update(ctx, len_be, 8);
  for (int i = 0; i < 5; i++) {
    digest[i * 4]     = (uint8_t)(ctx->state[i] >> 24);
    digest[i * 4 + 1] = (uint8_t)(ctx->state[i] >> 16);
    digest[i * 4 + 2] = (uint8_t)(ctx->state[i] >> 8);
    digest[i * 4 + 3] = (uint8_t)(ctx->state[i]);
  }
}

static void base64_encode(const uint8_t *in, size_t len, char *out) {
  static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  size_t o = 0;
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = (uint32_t)in[i] << 16;
    if (i + 1 < len) v |= (uint32_t)in[i + 1] << 8;
    if (i + 2 < len) v |= (uint32_t)in[i + 2];
    out[o++] = tbl[(v >> 18) & 0x3F];
    out[o++] = tbl[(v >> 12) & 0x3F];
    out[o++] = (i + 1 < len) ? tbl[(v >> 6) & 0x3F] : '=';
    out[o++] = (i + 2 < len) ? tbl[v & 0x3F] : '=';
  }
  out[o] = '\0';
}

/* ---- Socket I/O Helpers ---- */

static unsigned long monotonic_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (unsigned long)ts.tv_sec * 1000UL + (unsigned long)(ts.tv_nsec / 1000000L);
}

static int write_all_timeout(int fd, const void *buf, size_t len, int timeout_ms) {
  const uint8_t *p = (const uint8_t *)buf;
  size_t rem = len;
  unsigned long deadline = monotonic_ms() + (unsigned long)(timeout_ms > 0 ? timeout_ms : 500);

  while (rem > 0) {
    unsigned long now = monotonic_ms();
    int wait = (now < deadline) ? (int)(deadline - now) : 0;
    struct pollfd pfd = { .fd = fd, .events = POLLOUT };
    int pr = poll(&pfd, 1, wait);
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (pr == 0)
      return -1; /* write stalled past timeout */
    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL))
      return -1;

    ssize_t n = send(fd, p, rem, MSG_NOSIGNAL);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return -1;
    }
    if (n == 0)
      return -1;
    p += (size_t)n;
    rem -= (size_t)n;
  }
  return 0;
}

static int read_exact(int fd, uint8_t *buf, size_t len, volatile sig_atomic_t *running) {
  size_t got = 0;
  while (got < len) {
    if (running && !*running)
      return 0;
    struct pollfd pfd = { .fd = fd, .events = POLLIN };
    int pr = poll(&pfd, 1, 500);
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (pr == 0)
      continue;
    if (pfd.revents & (POLLERR | POLLNVAL))
      return -1;
    ssize_t n = recv(fd, buf + got, len - got, 0);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return -1;
    }
    if (n == 0)
      return 0; /* EOF */
    got += (size_t)n;
  }
  return 1;
}

/* ---- RFC 6455 HTTP Upgrade Handshake ---- */

static bool header_value_contains_ci(const char *val, const char *needle) {
  size_t nlen = strlen(needle);
  for (const char *p = val; *p; p++) {
    if (strncasecmp(p, needle, nlen) == 0)
      return true;
  }
  return false;
}

static void fill_peer_ip(int fd, char *out, size_t out_len) {
  if (!out || out_len == 0)
    return;
  snprintf(out, out_len, "unknown");
  struct sockaddr_storage ss;
  socklen_t slen = sizeof(ss);
  if (getpeername(fd, (struct sockaddr *)&ss, &slen) != 0)
    return;
  char buf[INET6_ADDRSTRLEN] = {0};
  if (ss.ss_family == AF_INET) {
    struct sockaddr_in *sin = (struct sockaddr_in *)&ss;
    if (inet_ntop(AF_INET, &sin->sin_addr, buf, sizeof(buf)))
      snprintf(out, out_len, "%s", buf);
  } else if (ss.ss_family == AF_INET6) {
    struct sockaddr_in6 *sin6 = (struct sockaddr_in6 *)&ss;
    if (inet_ntop(AF_INET6, &sin6->sin6_addr, buf, sizeof(buf))) {
      if (strncmp(buf, "::ffff:", 7) == 0)
        snprintf(out, out_len, "%s", buf + 7);
      else
        snprintf(out, out_len, "%s", buf);
    }
  }
}

static bool sanitize_ip_header(const char *src, char *dst, size_t dst_len) {
  if (!src || !dst || dst_len < 2)
    return false;
  while (*src == ' ' || *src == '\t')
    src++;
  size_t j = 0;
  for (size_t i = 0; src[i] != '\0' && src[i] != ',' && j + 1 < dst_len; i++) {
    unsigned char ch = (unsigned char)src[i];
    if (ch == ' ' || ch == '\t')
      break;
    if (isxdigit(ch) || ch == '.' || ch == ':') {
      dst[j++] = (char)ch;
    } else {
      return false;
    }
  }
  dst[j] = '\0';
  return j > 0;
}

int ws_handshake(int fd, int timeout_ms, char *client_ip, size_t client_ip_len) {
  char req[8192];
  size_t used = 0;
  unsigned long deadline = monotonic_ms() + (unsigned long)(timeout_ms > 0 ? timeout_ms : 5000);

  ws_cleanup();
  atomic_store_explicit(&ws_tx_wire_bytes, 0, memory_order_relaxed);
  fill_peer_ip(fd, client_ip, client_ip_len);

  int one = 1;
  (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

  /* Read HTTP request headers up to \r\n\r\n */
  bool complete = false;
  while (used + 1 < sizeof(req)) {
    unsigned long now = monotonic_ms();
    if (now >= deadline)
      return -1;
    struct pollfd pfd = { .fd = fd, .events = POLLIN };
    int pr = poll(&pfd, 1, (int)(deadline - now));
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (pr == 0)
      return -1;
    ssize_t n = recv(fd, req + used, sizeof(req) - 1 - used, 0);
    if (n <= 0) {
      if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK))
        continue;
      return -1;
    }
    used += (size_t)n;
    req[used] = '\0';
    if (strstr(req, "\r\n\r\n") != NULL) {
      complete = true;
      break;
    }
  }
  if (!complete) {
    const char *resp = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n";
    (void)write_all_timeout(fd, resp, strlen(resp), 1000);
    return -1;
  }

  /* Verify GET request line */
  if (strncmp(req, "GET ", 4) != 0) {
    const char *resp = "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n";
    (void)write_all_timeout(fd, resp, strlen(resp), 1000);
    return -1;
  }

  /* Parse headers for Sec-WebSocket-Key, Upgrade: websocket, extensions, and client IP */
  char ws_key[128] = {0};
  char x_real_ip[64] = {0};
  char x_fwd_ip[64] = {0};
  char resp_ext[256] = {0};
  bool has_upgrade = false;
#ifdef HAVE_ZLIB
  const char *no_def_env = getenv("KA9Q_NO_DEFLATE");
  bool allow_deflate = !(no_def_env && no_def_env[0] != '\0' && strcmp(no_def_env, "0") != 0);
#endif
  char *line = strstr(req, "\r\n");
  while (line) {
    line += 2;
    char *eol = strstr(line, "\r\n");
    if (!eol || eol == line)
      break;
    size_t linelen = (size_t)(eol - line);
    char hdr[512];
    if (linelen >= sizeof(hdr)) linelen = sizeof(hdr) - 1;
    memcpy(hdr, line, linelen);
    hdr[linelen] = '\0';

    char *colon = strchr(hdr, ':');
    if (colon) {
      *colon = '\0';
      char *val = colon + 1;
      while (*val == ' ' || *val == '\t') val++;
      size_t vlen = strlen(val);
      while (vlen > 0 && (val[vlen - 1] == ' ' || val[vlen - 1] == '\t'))
        val[--vlen] = '\0';

      if (strcasecmp(hdr, "Sec-WebSocket-Key") == 0 && vlen > 0 && vlen < sizeof(ws_key)) {
        memcpy(ws_key, val, vlen + 1);
      } else if (strcasecmp(hdr, "Upgrade") == 0 && header_value_contains_ci(val, "websocket")) {
        has_upgrade = true;
      } else if (strcasecmp(hdr, "X-Real-IP") == 0 && x_real_ip[0] == '\0') {
        (void)sanitize_ip_header(val, x_real_ip, sizeof(x_real_ip));
      } else if (strcasecmp(hdr, "X-Forwarded-For") == 0 && x_fwd_ip[0] == '\0') {
        (void)sanitize_ip_header(val, x_fwd_ip, sizeof(x_fwd_ip));
#ifdef HAVE_ZLIB
      } else if (allow_deflate && !ws_deflate_negotiated &&
                 strcasecmp(hdr, "Sec-WebSocket-Extensions") == 0 && vlen > 0) {
        (void)negotiate_permessage_deflate(val, resp_ext, sizeof(resp_ext));
#endif
      }
    }
    line = eol;
  }

  if (client_ip && client_ip_len > 0) {
    if (x_real_ip[0] != '\0')
      snprintf(client_ip, client_ip_len, "%s", x_real_ip);
    else if (x_fwd_ip[0] != '\0')
      snprintf(client_ip, client_ip_len, "%s", x_fwd_ip);
  }

  if (!has_upgrade || ws_key[0] == '\0') {
    ws_cleanup();
    const char *resp =
      "HTTP/1.1 426 Upgrade Required\r\n"
      "Upgrade: websocket\r\n"
      "Connection: close\r\n\r\n";
    (void)write_all_timeout(fd, resp, strlen(resp), 1000);
    return -1;
  }

  /* Compute Sec-WebSocket-Accept = Base64(SHA1(key + GUID)) */
  static const char guid[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  struct sha1_ctx sha;
  uint8_t digest[20];
  sha1_init(&sha);
  sha1_update(&sha, (const uint8_t *)ws_key, strlen(ws_key));
  sha1_update(&sha, (const uint8_t *)guid, sizeof(guid) - 1);
  sha1_final(&sha, digest);

  char accept_b64[32];
  base64_encode(digest, sizeof(digest), accept_b64);

  char resp[512];
  int rlen;
  if (resp_ext[0] != '\0') {
    rlen = snprintf(resp, sizeof(resp),
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    "Sec-WebSocket-Accept: %s\r\n"
                    "Sec-WebSocket-Extensions: %s\r\n"
                    "\r\n",
                    accept_b64, resp_ext);
  } else {
    rlen = snprintf(resp, sizeof(resp),
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    "Sec-WebSocket-Accept: %s\r\n"
                    "\r\n",
                    accept_b64);
  }
  if (rlen <= 0 || rlen >= (int)sizeof(resp)) {
    ws_cleanup();
    return -1;
  }
  if (write_all_timeout(fd, resp, (size_t)rlen, 2000) != 0) {
    ws_cleanup();
    return -1;
  }

  return 0;
}

/* ---- RFC 6455 / RFC 7692 Framing ---- */

int ws_send_frame(int fd, uint8_t opcode, const void *data, size_t len, int timeout_ms) {
  return ws_send_frame_ex(fd, opcode, data, len, timeout_ms, false);
}

int ws_send_frame_ex(int fd, uint8_t opcode, const void *data, size_t len,
                     int timeout_ms, bool compress) {
  uint8_t hdr[10];
  size_t hlen = 0;
  const void *send_data = data;
  size_t send_len = (data != NULL) ? len : 0;
  bool compressed = false;

#ifdef HAVE_ZLIB
  uint8_t stack_zbuf[16384];
  uint8_t *heap_zbuf = NULL;
  if (ws_deflate_negotiated && compress &&
      (opcode == WS_OP_TEXT || opcode == WS_OP_BINARY) &&
      data != NULL && len >= WS_DEFLATE_MIN_LEN) {
    uLong bound = deflateBound(&ws_tx_zs, (uLong)len) + 16U;
    uint8_t *zbuf = stack_zbuf;
    size_t zcap = sizeof(stack_zbuf);
    if (bound > zcap) {
      heap_zbuf = malloc(bound);
      if (!heap_zbuf)
        return -1;
      zbuf = heap_zbuf;
      zcap = (size_t)bound;
    }

    ws_tx_zs.next_in = (Bytef *)data;
    ws_tx_zs.avail_in = (uInt)len;
    ws_tx_zs.next_out = zbuf;
    ws_tx_zs.avail_out = (uInt)zcap;

    int zrc = deflate(&ws_tx_zs, Z_SYNC_FLUSH);
    if (zrc != Z_OK || ws_tx_zs.avail_in != 0 || ws_tx_zs.avail_out == 0) {
      free(heap_zbuf);
      return -1;
    }

    size_t zlen = zcap - (size_t)ws_tx_zs.avail_out;
    /* RFC 7692 §7.2.1: strip the trailing 4-byte empty stored block (00 00 FF FF) */
    if (zlen < 4 ||
        zbuf[zlen - 4] != 0x00 || zbuf[zlen - 3] != 0x00 ||
        zbuf[zlen - 2] != 0xFF || zbuf[zlen - 1] != 0xFF) {
      free(heap_zbuf);
      return -1;
    }
    zlen -= 4;

    if (ws_server_no_context_takeover)
      (void)deflateReset(&ws_tx_zs);

    send_data = zbuf;
    send_len = zlen;
    compressed = true;
  }
#else
  (void)compress;
#endif

  hdr[0] = (uint8_t)(0x80U | (compressed ? 0x40U : 0x00U) | (opcode & 0x0FU)); /* FIN=1, RSV1=compressed */
  if (send_len < 126) {
    hdr[1] = (uint8_t)send_len;
    hlen = 2;
  } else if (send_len <= 65535) {
    hdr[1] = 126;
    hdr[2] = (uint8_t)((send_len >> 8) & 0xFFU);
    hdr[3] = (uint8_t)(send_len & 0xFFU);
    hlen = 4;
  } else {
    hdr[1] = 127;
    uint64_t l64 = (uint64_t)send_len;
    for (int i = 0; i < 8; i++)
      hdr[2 + i] = (uint8_t)((l64 >> (56 - i * 8)) & 0xFFU);
    hlen = 10;
  }

  struct iovec iov[2];
  iov[0].iov_base = hdr;
  iov[0].iov_len = hlen;
  iov[1].iov_base = (void *)send_data;
  iov[1].iov_len = send_len;
  int iov_idx = 0;
  int iov_cnt = (iov[1].iov_len > 0) ? 2 : 1;

  unsigned long deadline = monotonic_ms() + (unsigned long)(timeout_ms > 0 ? timeout_ms : 500);
  int ret = 0;

  while (iov_idx < iov_cnt) {
    unsigned long now = monotonic_ms();
    int wait = (now < deadline) ? (int)(deadline - now) : 0;
    struct pollfd pfd = { .fd = fd, .events = POLLOUT };
    int pr = poll(&pfd, 1, wait);
    if (pr < 0) {
      if (errno == EINTR) continue;
      ret = -1;
      break;
    }
    if (pr == 0) {
      ret = -1; /* write stalled past timeout */
      break;
    }
    if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) {
      ret = -1;
      break;
    }

    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov[iov_idx];
    msg.msg_iovlen = (size_t)(iov_cnt - iov_idx);

    ssize_t n = sendmsg(fd, &msg, MSG_NOSIGNAL);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      ret = -1;
      break;
    }
    if (n == 0) {
      ret = -1;
      break;
    }

    size_t sent = (size_t)n;
    while (iov_idx < iov_cnt && sent >= iov[iov_idx].iov_len) {
      sent -= iov[iov_idx].iov_len;
      iov_idx++;
    }
    if (iov_idx < iov_cnt && sent > 0) {
      iov[iov_idx].iov_base = (uint8_t *)iov[iov_idx].iov_base + sent;
      iov[iov_idx].iov_len -= sent;
    }
  }
#ifdef HAVE_ZLIB
  free(heap_zbuf);
#endif
  if (ret == 0)
    atomic_fetch_add_explicit(&ws_tx_wire_bytes, (uint64_t)(hlen + send_len), memory_order_relaxed);
  return ret;
}

int ws_recv_message(int fd, uint8_t *opcode_out, uint8_t *buf, size_t max_len,
                    size_t *len_out, volatile sig_atomic_t *running,
                    ws_pong_fn pong_cb, void *pong_ctx) {
  bool in_fragment = false;
  bool msg_compressed = false;
  uint8_t msg_opcode = 0;
  size_t msg_len = 0;

  for (;;) {
    uint8_t h2[2];
    int rc = read_exact(fd, h2, 2, running);
    if (rc <= 0)
      return rc;

    bool fin = (h2[0] & 0x80U) != 0;
    uint8_t rsv = h2[0] & 0x70U;
    uint8_t opcode = h2[0] & 0x0FU;
    bool masked = (h2[1] & 0x80U) != 0;
    uint64_t plen = h2[1] & 0x7FU;

    /* RSV2 and RSV3 are never negotiated */
    if ((rsv & 0x30U) != 0)
      return -1;

    if (plen == 126) {
      uint8_t ext[2];
      rc = read_exact(fd, ext, 2, running);
      if (rc <= 0) return rc;
      plen = ((uint64_t)ext[0] << 8) | (uint64_t)ext[1];
    } else if (plen == 127) {
      uint8_t ext[8];
      rc = read_exact(fd, ext, 8, running);
      if (rc <= 0) return rc;
      plen = 0;
      for (int i = 0; i < 8; i++)
        plen = (plen << 8) | (uint64_t)ext[i];
    }

    /* RFC 6455 §5.1: client-to-server frames MUST be masked */
    if (!masked)
      return -1;

    uint8_t mask[4];
    rc = read_exact(fd, mask, 4, running);
    if (rc <= 0) return rc;

    /* Control frames (0x8..0xF): max 125 bytes, cannot be fragmented or compressed */
    if (opcode & 0x08U) {
      if (!fin || plen > 125 || (rsv & 0x40U) != 0)
        return -1;
      uint8_t ctrl[125];
      if (plen > 0) {
        rc = read_exact(fd, ctrl, (size_t)plen, running);
        if (rc <= 0) return rc;
        for (size_t i = 0; i < (size_t)plen; i++)
          ctrl[i] ^= mask[i & 3U];
      }
      if (opcode == WS_OP_CLOSE) {
        return 0; /* clean client close */
      } else if (opcode == WS_OP_PING) {
        if (pong_cb)
          (void)pong_cb(pong_ctx, ctrl, (size_t)plen);
        else
          (void)ws_send_frame(fd, WS_OP_PONG, ctrl, (size_t)plen, 500);
      }
      /* WS_OP_PONG: ignore and keep reading */
      continue;
    }

    /* Data frames */
    if (opcode == WS_OP_CONT) {
      if (!in_fragment || (rsv & 0x40U) != 0)
        return -1;
    } else if (opcode == WS_OP_TEXT || opcode == WS_OP_BINARY) {
      if (in_fragment)
        return -1;
      if ((rsv & 0x40U) != 0) {
#ifdef HAVE_ZLIB
        if (!ws_deflate_negotiated)
          return -1;
        msg_compressed = true;
#else
        return -1;
#endif
      } else {
        msg_compressed = false;
      }
      msg_opcode = opcode;
      msg_len = 0;
      in_fragment = true;
    } else {
      return -1;
    }

    if (plen > max_len || msg_len + (size_t)plen > max_len)
      return -1;

    if (plen > 0) {
      rc = read_exact(fd, buf + msg_len, (size_t)plen, running);
      if (rc <= 0) return rc;
      for (size_t i = 0; i < (size_t)plen; i++)
        buf[msg_len + i] ^= mask[i & 3U];
      msg_len += (size_t)plen;
    }

    if (fin) {
#ifdef HAVE_ZLIB
      if (msg_compressed) {
        uint8_t *in_tmp = malloc(msg_len + 4);
        if (!in_tmp)
          return -1;
        if (msg_len > 0)
          memcpy(in_tmp, buf, msg_len);
        in_tmp[msg_len + 0] = 0x00;
        in_tmp[msg_len + 1] = 0x00;
        in_tmp[msg_len + 2] = 0xFF;
        in_tmp[msg_len + 3] = 0xFF;

        ws_rx_zs.next_in = in_tmp;
        ws_rx_zs.avail_in = (uInt)(msg_len + 4);
        ws_rx_zs.next_out = buf;
        ws_rx_zs.avail_out = (uInt)max_len;

        int zrc = inflate(&ws_rx_zs, Z_SYNC_FLUSH);
        free(in_tmp);
        if ((zrc != Z_OK && zrc != Z_STREAM_END && zrc != Z_BUF_ERROR) ||
            ws_rx_zs.avail_in != 0)
          return -1;
        msg_len = max_len - (size_t)ws_rx_zs.avail_out;
        if (ws_client_no_context_takeover)
          (void)inflateReset(&ws_rx_zs);
      }
#else
      (void)msg_compressed;
#endif
      *opcode_out = msg_opcode;
      *len_out = msg_len;
      return 1;
    }
  }
}
