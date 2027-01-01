//
// Single-session WebSocket backend for ka9q-radio (systemd Accept=yes / per-client process)
//
// Originally based on G0ORX ka9q-web (John Melton, N6LYT)
// Redesigned for single-session per-connection isolation without libonion:
//   - Static HTML/JS/CSS served by nginx (or caddy/lighttpd)
//   - One ka9q-web process per WebSocket client (via systemd Accept=yes on fd 0,
//     or standalone -p <port> fork-per-connection mode for local debugging)
//   - Direct RFC 6455 WebSocket transport (ws.c / ws.h)
//   - Backend-authoritative state mirroring with pkt_seq-ordered COMMAND_TAG barriers
//

#define _GNU_SOURCE 1

#include <arpa/inet.h>
#include <bsd/stdlib.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <math.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <sysexits.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>

#include "config.h"
#include "hfdl.h"
#include "freedv-rx.h"
#include "misc.h"
#include "multicast.h"
#include "radio.h"
#include "status.h"
#include "ws.h"

/* ============================================================================
 * 1. Configuration Constants, Global State, and Session Data Structures
 *
 * Each ka9q-web process serves exactly one WebSocket client. All multicast
 * descriptors (Ctl_fd, Status_fd, Input_fd), radiod decode structs (Frontend,
 * Channel), and the single Session instance below are process-local.
 *
 * Lock ordering invariants (never invert):
 *   1. spectrum_mutex -> state_mutex
 *   2. Never hold state_mutex while acquiring ctl_mutex or sleeping in
 *      CONTROL_USLEEP_US; collect retries under state_mutex, unlock, then send.
 * ============================================================================ */

const char *webserver_version = "2.97.7";

/* Synthetic WebSocket RTP payload types (RFC 3551 unassigned; outside radiod's 77-127 PT range) */
#define WS_RTP_TYPE_STATUS            0x46 /* 70: authoritative channel status TLVs */
#define WS_RTP_TYPE_SPECTRUM          0x47 /* 71: spectrum geometry & quantized bins */
#define WS_RTP_TYPE_FREEDV            0x48 /* 72: FreeDV S16LE speech at 16 kHz */

struct freedv_filter {
  int low;
  int high;
};

#ifndef DEFAULT_CHANNEL_LIFETIME
#define DEFAULT_CHANNEL_LIFETIME 1000 /* backend ticks (~20 ms each => ~20 s) */
#endif

#define START_SESSION_ID              1000000U
#define MAX_BINS                      1620
#define CONTROL_USLEEP_US             20000 /* pacing between UDP CMD sends to radiod */
#define FILTER_EDGE_MIN_INTERVAL_MS   250
#define TAG_COMMAND_TIMEOUT_MS        100
#define FREQUENCY_COMMAND_MAX_RETRIES 3
#define PARAM_COMMAND_TIMEOUT_MS      200
#define PARAM_COMMAND_MAX_RETRIES     3
#define MODE_COMMAND_TIMEOUT_MS       500
#define MODE_COMMAND_MAX_RETRIES      5
#define WS_WRITE_TIMEOUT_MS           500
#define WS_OUT_QUEUE_MAX              256
#define DEFAULT_STANDALONE_MAX_CLIENTS 5
#define OPUS_MAXDELAY                 2 /* extra 20 ms radiod blocks for Opus: 0=20ms, 1=40ms, 2=60ms */

static int const DEFAULT_IP_TOS = 48;
static int const DEFAULT_MCAST_TTL = 1;

/* CLI & debug configuration */
const char *App_path = NULL;
int Verbose = 0;
int verbose = 0;
int debugSSRC = 0;
int debug_send = 0;
int debug_send_poll = 0;
int debug_ws_ping = 0;
int debug_mode = 0;
int debug_tag = 0;
bool run_with_realtime = false;
int ConnTimeoutSeconds = 0;
char const *description_override = NULL;
int IP_tos = DEFAULT_IP_TOS;
int Mcast_ttl = DEFAULT_MCAST_TTL;
static useconds_t default_spectrum_poll_us = 100000; /* 100 ms */
static unsigned long poll_start_ms = 0;

/* Multicast & RTP state (process-local to this single client) */
int Ctl_fd = -1, Input_fd = -1, Status_fd = -1;
struct sockaddr Metadata_dest_socket;
static struct sockaddr_storage Data_dest_socket;
static char stream_iface[1024];
static struct frontend Frontend;
static struct channel Channel;
uint64_t Metadata_packets = 0;
uint64_t Block_drops = 0;
static uint32_t rtp_seq = 0;

static pthread_mutex_t ctl_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t output_dest_socket_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t output_dest_socket_cond = PTHREAD_COND_INITIALIZER;

/* Command tag tracking (single session) */
enum pending_cmd_id {
  CMD_MODE = 0,
  CMD_FREQ,
  CMD_SHIFT,
  CMD_EDGES,
  CMD_SAMPRATE,
  CMD_FILTER2,
  CMD_COUNT
};

struct pending_cmd {
  bool pending;
  uint32_t tag;
  unsigned long sent_ms;
  int retries;
  char arg1[64];
  char arg2[32];
};

struct ws_msg {
  uint8_t *data;
  size_t size;
  uint8_t opcode;
  bool compress;
  struct ws_msg *next;
};

struct session {
  int ws_fd;
  volatile sig_atomic_t running;
  uint32_t ssrc;

  bool spectrum_active;
  bool audio_active;
  bool opus_active;
  bool once;
  bool spectrum_requested_by_client;
  _Atomic bool ws_compress_enabled;
  _Atomic int opus_maxdelay;
  _Atomic int opus_bitrate;
  _Atomic int bin_decimate;

  pthread_t spectrum_task;
  pthread_mutex_t spectrum_mutex;
  useconds_t spectrum_poll_us;

  uint32_t center_frequency;
  uint32_t frequency; /* Hz */
  uint32_t bin_width;
  int bins;
  int zoom_index;

  double noise_density_audio;
  double if_power;
  double bins_min_db;
  double bins_max_db;
  double shift;

  char requested_preset[32];
  struct pending_cmd pending_cmds[CMD_COUNT];
  unsigned long startup_quiet_until_ms;
  unsigned long last_filter_edge_command_ms;
  bool agc_controls_ready;

  pthread_mutex_t state_mutex;

  struct hfdl_process hfdl;
  uint32_t hfdl_ssrc;
  uint32_t hfdl_frequency;
  unsigned long hfdl_next_command_ms;
  unsigned long hfdl_last_iq_ms;
  bool hfdl_has_iq;
  pthread_mutex_t hfdl_mutex;

  pthread_mutex_t freedv_mutex;
  _Atomic uint32_t freedv_ssrc;
  struct freedv_rx *freedv;
  uint32_t freedv_frequency;
  struct freedv_filter freedv_filter;
  bool freedv_lsb;
  uint16_t freedv_sequence;
  uint32_t freedv_timestamp;
  unsigned long freedv_next_tune_ms;
  bool freedv_requested;
  bool freedv_listening;

  /* Bounded outgoing WebSocket queue & writer thread */
  struct ws_msg *out_head;
  struct ws_msg *out_tail;
  size_t out_count;
  pthread_mutex_t out_mutex;
  pthread_cond_t out_cond;
  pthread_t writer_task;
};

static struct session Session;

struct zoom_table_t {
  int bin_width;
  int bin_count;
};

static const struct zoom_table_t zoom_table[] = {
  {40000, 1620}, {20000, 1620}, {10000, 1620}, {8000, 1620}, {5000, 1620},
  {4000, 1620},  {2000, 1620},  {1000, 1620},  {800, 1620},  {500, 1620},
  {400, 1620},   {200, 1620},   {100, 1620},   {80, 1620},   {50, 1620},
  {40, 1620},    {20, 1620},    {10, 1620},    {8, 1620},    {5, 1620},
  {4, 1620},     {2, 1620},     {1, 1620}
};

/* ============================================================================
 * 2. Monotonic Time Helper
 *
 * Returns CLOCK_MONOTONIC milliseconds used for command retry deadlines,
 * filter-edge throttling, and startup quiet windows (immune to wall-clock jumps).
 * ============================================================================ */

/*
 * Return the current CLOCK_MONOTONIC timestamp in milliseconds.
 * Inputs:  none
 * Outputs: monotonic milliseconds (unsigned long)
 */
static unsigned long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (unsigned long)ts.tv_sec * 1000UL + (unsigned long)(ts.tv_nsec / 1000000L);
}

/* ============================================================================
 * 3. COMMAND_TAG Cache & Raw Status Queue (status_reader_thread -> ctrl_thread)
 *
 * status_reader_thread assigns a monotonic pkt_seq to every STATUS packet
 * matching this session's SSRC pair, records its echoed COMMAND_TAG with
 * (seen_ms, pkt_seq) in tag_cache[], and pushes the raw packet into
 * status_queue[] for ctrl_thread to decode.
 *
 * Comparing entry.seq <= pkt_seq guarantees ctrl_thread never clears an
 * in-flight command barrier while still draining an older queued status packet
 * ahead of the confirming packet.
 * ============================================================================ */

enum tag_status {
  TAG_NOT_SEEN = 0,
  TAG_SEEN_LATER, /* seen by status_reader_thread in a newer queued packet (seq > pkt_seq) */
  TAG_CONFIRMED   /* seen in this packet or an earlier one (seq <= pkt_seq) */
};

#define TAG_CACHE_SIZE 128
struct tag_cache_entry {
  uint32_t tag;
  unsigned long seen_ms;
  uint64_t seq;
  bool valid;
};

static struct tag_cache_entry tag_cache[TAG_CACHE_SIZE];
static int tag_cache_idx = 0;
static pthread_mutex_t tag_cache_mutex = PTHREAD_MUTEX_INITIALIZER;

/*
 * Record an observed COMMAND_TAG from a radiod STATUS packet in the ring cache.
 * Inputs:  tag - 32-bit COMMAND_TAG value; seen_ms - monotonic arrival time;
 *          seq - monotonic status packet sequence number
 * Outputs: updates tag_cache[] under tag_cache_mutex
 */
static void tag_cache_add(uint32_t tag, unsigned long seen_ms, uint64_t seq) {
  pthread_mutex_lock(&tag_cache_mutex);
  tag_cache[tag_cache_idx].tag = tag;
  tag_cache[tag_cache_idx].seen_ms = seen_ms;
  tag_cache[tag_cache_idx].seq = seq;
  tag_cache[tag_cache_idx].valid = true;
  tag_cache_idx = (tag_cache_idx + 1) % TAG_CACHE_SIZE;
  pthread_mutex_unlock(&tag_cache_mutex);
}

/*
 * Query whether a sent COMMAND_TAG has been echoed by radiod at or before pkt_seq.
 * Inputs:  tag - expected COMMAND_TAG; since_ms - send timestamp floor;
 *          pkt_seq - sequence number of the status packet currently being processed
 * Outputs: TAG_CONFIRMED (seen with seq <= pkt_seq), TAG_SEEN_LATER (seen in a
 *          newer queued packet with seq > pkt_seq), or TAG_NOT_SEEN
 */
static enum tag_status tag_cache_lookup(uint32_t tag, unsigned long since_ms, uint64_t pkt_seq) {
  enum tag_status status = TAG_NOT_SEEN;
  pthread_mutex_lock(&tag_cache_mutex);
  for (int i = 0; i < TAG_CACHE_SIZE; i++) {
    if (tag_cache[i].valid && tag_cache[i].tag == tag && tag_cache[i].seen_ms >= since_ms) {
      if (tag_cache[i].seq <= pkt_seq) {
        status = TAG_CONFIRMED;
        break;
      }
      status = TAG_SEEN_LATER;
    }
  }
  pthread_mutex_unlock(&tag_cache_mutex);
  return status;
}

/*
 * Scan a radiod STATUS TLV payload for the COMMAND_TAG field without full decode.
 * Inputs:  body - TLV payload bytes (past pkt_type byte); body_len - payload length;
 *          out_tag - destination pointer for decoded 32-bit tag
 * Outputs: returns true and writes *out_tag if COMMAND_TAG is present; false otherwise
 */
static bool peek_command_tag(uint8_t const *body, int body_len, uint32_t *out_tag) {
  uint8_t const *cp = body;
  uint8_t const *end = body + body_len;
  while (cp < end) {
    enum status_type type = (enum status_type)*cp++;
    if (type == EOL || cp >= end)
      break;
    unsigned int optlen = *cp++;
    if (optlen & 0x80) {
      int n = optlen & 0x7f;
      optlen = 0;
      while (n > 0 && cp < end) {
        optlen = (optlen << 8) | *cp++;
        n--;
      }
    }
    if (cp + optlen > end)
      break;
    if (type == COMMAND_TAG) {
      *out_tag = (uint32_t)decode_int64(cp, optlen);
      return true;
    }
    cp += optlen;
  }
  return false;
}

/*
 * Return the wire value of a field in a radiod STATUS payload.
 */
static const uint8_t *find_status_tlv(const uint8_t *buf, int len, enum status_type want,
                                      unsigned int *value_len) {
  uint8_t const *cp = buf;
  uint8_t const *end = buf + len;
  while (cp < end) {
    enum status_type type = (enum status_type)*cp++;
    if (type == EOL || cp >= end)
      break;
    unsigned int optlen = *cp++;
    if (optlen & 0x80) {
      int n = optlen & 0x7f;
      optlen = 0;
      if (n == 0 || n > (int)sizeof(optlen) || end - cp < n)
        break;
      while (n > 0) {
        optlen = (optlen << 8) | *cp++;
        n--;
      }
    }
    if (optlen > (size_t)(end - cp))
      break;
    if (type == want) {
      if (value_len)
        *value_len = optlen;
      return cp;
    }
    cp += optlen;
  }
  return NULL;
}

static const struct {
  enum status_type field;
  float min, max;
} agc_parameters[] = {
  { GAIN,              -120, 120 },
  { HEADROOM,          -120,   0 },
  { AGC_THRESHOLD,     -120,   0 },
  { AGC_HANGTIME,         0,  60 },
  { AGC_RECOVERY_RATE,    0, 120 },
};

static bool agc_mode_supported(const char *mode) {
  return strcasecmp(mode, "am") == 0 || strcasecmp(mode, "sam") == 0 ||
         strcasecmp(mode, "usb") == 0 || strcasecmp(mode, "lsb") == 0 ||
         strcasecmp(mode, "cwu") == 0 || strcasecmp(mode, "cwl") == 0;
}

#define STATUS_QUEUE_SIZE 64
struct status_queue_entry {
  uint8_t buffer[PKTSIZE / sizeof(float)];
  int rx_length;
  uint32_t ssrc;
  uint64_t seq;
};

static struct status_queue_entry status_queue[STATUS_QUEUE_SIZE];
static int status_queue_head = 0;
static int status_queue_tail = 0;
static int status_queue_count = 0;
static pthread_mutex_t status_queue_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t status_queue_cond = PTHREAD_COND_INITIALIZER;
static unsigned long status_queue_drops = 0;

/* ============================================================================
 * 4. Bounded Outgoing WebSocket Queue & Dedicated Writer Thread
 *
 * All server-to-client WebSocket frames (PING/PONG, S:/ZSIZE: text replies,
 * 0x47 spectrum frames, 0x46 status frames, and raw RTP audio packets) are
 * funneled through enqueue_ws_frame() onto a single FIFO queue capped at
 * WS_OUT_QUEUE_MAX (256) entries so memory stays bounded under brief lag.
 *
 * ws_writer_thread is the sole writer to ws_fd and enforces WS_WRITE_TIMEOUT_MS
 * (500 ms) via ws_send_frame(); on write stall or disconnect it triggers
 * request_session_shutdown() so the single-client worker exits cleanly.
 * ============================================================================ */

/*
 * Initiate clean shutdown of the single client session and wake all blocked threads.
 * Inputs:  sp - pointer to the active Session struct
 * Outputs: clears sp->running, shuts down sp->ws_fd, and broadcasts all session condvars
 */
static void request_session_shutdown(struct session *sp) {
  if (!sp->running)
    return;
  sp->running = 0;
  if (sp->ws_fd >= 0)
    shutdown(sp->ws_fd, SHUT_RDWR);
  pthread_mutex_lock(&sp->out_mutex);
  pthread_cond_broadcast(&sp->out_cond);
  pthread_mutex_unlock(&sp->out_mutex);
  pthread_mutex_lock(&status_queue_mutex);
  pthread_cond_broadcast(&status_queue_cond);
  pthread_mutex_unlock(&status_queue_mutex);
  pthread_mutex_lock(&output_dest_socket_mutex);
  pthread_cond_broadcast(&output_dest_socket_cond);
  pthread_mutex_unlock(&output_dest_socket_mutex);
}

/*
 * Copy and append a WebSocket frame onto the bounded outbound FIFO queue.
 * Drops the oldest queued frame if out_count >= WS_OUT_QUEUE_MAX.
 * Inputs:  sp - session; opcode - RFC 6455 frame opcode; buf/size - payload bytes
 * Outputs: enqueues frame on sp->out_head/out_tail and signals sp->out_cond
 */
static void enqueue_ws_frame(struct session *sp, uint8_t opcode, const void *buf,
                             size_t size, bool compress) {
  if (!sp->running)
    return;
  struct ws_msg *m = calloc(1, sizeof(*m));
  if (!m)
    return;
  if (size > 0) {
    m->data = malloc(size);
    if (!m->data) {
      free(m);
      return;
    }
    memcpy(m->data, buf, size);
  }
  m->size = size;
  m->opcode = opcode;
  m->compress = compress;

  pthread_mutex_lock(&sp->out_mutex);
  if (sp->out_count >= WS_OUT_QUEUE_MAX) {
    /* Drop oldest queued frame to keep memory strictly bounded under brief lag */
    struct ws_msg *old = sp->out_head;
    if (old) {
      sp->out_head = old->next;
      if (sp->out_head == NULL)
        sp->out_tail = NULL;
      sp->out_count--;
      free(old->data);
      free(old);
    }
  }
  if (sp->out_tail == NULL) {
    sp->out_head = sp->out_tail = m;
  } else {
    sp->out_tail->next = m;
    sp->out_tail = m;
  }
  sp->out_count++;
  pthread_cond_signal(&sp->out_cond);
  pthread_mutex_unlock(&sp->out_mutex);
}

/*
 * Enqueue a NUL-terminated UTF-8 text frame for transmission to the browser.
 * Inputs:  sp - session; msg - NUL-terminated text message
 * Outputs: enqueues a WS_OP_TEXT frame onto sp's outbound queue
 */
static void send_ws_text(struct session *sp, const char *msg) {
  if (msg)
    enqueue_ws_frame(sp, WS_OP_TEXT, msg, strlen(msg), false);
}

/*
 * Enqueue an uncompressed binary frame (e.g. Opus/PCM RTP audio) for the browser.
 * Inputs:  sp - session; buf - binary payload; size - payload byte count
 * Outputs: enqueues an uncompressed WS_OP_BINARY frame onto sp's outbound queue
 */
static void send_ws_binary(struct session *sp, const void *buf, size_t size) {
  if (buf && size > 0)
    enqueue_ws_frame(sp, WS_OP_BINARY, buf, size, false);
}

/*
 * Enqueue a compressible binary frame (RTP spectrum or status) for the browser.
 * Compressed with RFC 7692 permessage-deflate when negotiated; sent raw otherwise.
 * Inputs:  sp - session; buf - binary payload; size - payload byte count
 * Outputs: enqueues a WS_OP_BINARY frame onto sp's outbound queue
 */
static void send_ws_binary_compressed(struct session *sp, const void *buf, size_t size) {
  if (buf && size > 0) {
    bool compress = atomic_load_explicit(&sp->ws_compress_enabled, memory_order_relaxed);
    enqueue_ws_frame(sp, WS_OP_BINARY, buf, size, compress);
  }
}

/*
 * Callback invoked by ws_recv_message() when a client WebSocket Ping arrives.
 * Inputs:  ctx - (struct session *); payload/len - Ping payload to echo back
 * Outputs: enqueues a WS_OP_PONG frame and returns 0
 */
static int ws_pong_enqueue(void *ctx, const uint8_t *payload, size_t len) {
  enqueue_ws_frame((struct session *)ctx, WS_OP_PONG, payload, len, false);
  return 0;
}

/*
 * Dedicated outbound WebSocket writer thread; pops queued frames and sends them
 * over sp->ws_fd with a 500 ms write timeout, shutting down on write stall/error.
 * Inputs:  arg - (struct session *)
 * Outputs: writes frames to sp->ws_fd; triggers shutdown on failure; returns NULL
 */
static void *ws_writer_thread(void *arg) {
  struct session *sp = (struct session *)arg;
  for (;;) {
    pthread_mutex_lock(&sp->out_mutex);
    while (sp->out_head == NULL && sp->running)
      pthread_cond_wait(&sp->out_cond, &sp->out_mutex);
    struct ws_msg *m = sp->out_head;
    if (m) {
      sp->out_head = m->next;
      if (sp->out_head == NULL)
        sp->out_tail = NULL;
      sp->out_count--;
    }
    bool running = (sp->running != 0);
    pthread_mutex_unlock(&sp->out_mutex);

    if (!m) {
      if (!running)
        break;
      continue;
    }

    if (running) {
      if (ws_send_frame_ex(sp->ws_fd, m->opcode, m->data, m->size,
                           WS_WRITE_TIMEOUT_MS, m->compress) != 0) {
        if (verbose || debug_send)
          fprintf(stderr, "ws_writer: write failed/stalled on ssrc=%u, closing session\n", sp->ssrc);
        free(m->data);
        free(m);
        request_session_shutdown(sp);
        break;
      }
    }
    free(m->data);
    free(m);
  }
  return NULL;
}

/* ============================================================================
 * 5. Control Commands to radiod (UDP Multicast CMD Packets)
 *
 * Encodes and transmits ka9q-radio TLV CMD packets over Ctl_fd, serialized by
 * ctl_mutex with CONTROL_USLEEP_US (20 ms) pacing between sends.
 *
 * Parameter-changing commands (mode, frequency, shift, filter edges, audio
 * sample rate, filter2) arm a per-parameter pending_cmd barrier with a random
 * COMMAND_TAG and capture sent_ms = now_ms() BEFORE send() so fast localhost
 * status replies from radiod are always recognized as confirming the command.
 * init_control() allocates this session's even (audio/status) and odd
 * (spectrum) SSRCs on radiod with DEFAULT_CHANNEL_LIFETIME.
 * ============================================================================ */

/*
 * Arm (or re-arm on retry) a per-parameter COMMAND_TAG barrier in sp->pending_cmds[].
 * Inputs:  sp - session; id - command slot; tag - sent COMMAND_TAG; sent_ms - send time;
 *          arg1/arg2 - command argument strings for retries; is_retry - true on retransmit
 * Outputs: marks sp->pending_cmds[id] pending under state_mutex
 */
static void pending_cmd_arm(struct session *sp, enum pending_cmd_id id,
                            uint32_t tag, unsigned long sent_ms,
                            const char *arg1, const char *arg2,
                            bool is_retry) {
  pthread_mutex_lock(&sp->state_mutex);
  struct pending_cmd *pc = &sp->pending_cmds[id];
  if (!is_retry) {
    pc->retries = 0;
    strlcpy(pc->arg1, arg1 ? arg1 : "", sizeof(pc->arg1));
    strlcpy(pc->arg2, arg2 ? arg2 : "", sizeof(pc->arg2));
  }
  pc->tag = tag;
  pc->sent_ms = sent_ms;
  pc->pending = true;
  pthread_mutex_unlock(&sp->state_mutex);
}

/*
 * Clear a pending COMMAND_TAG barrier (e.g., if UDP send failed).
 * Inputs:  sp - session; id - command slot to clear
 * Outputs: sets sp->pending_cmds[id].pending = false under state_mutex
 */
static void pending_cmd_clear(struct session *sp, enum pending_cmd_id id) {
  pthread_mutex_lock(&sp->state_mutex);
  sp->pending_cmds[id].pending = false;
  pthread_mutex_unlock(&sp->state_mutex);
}

/*
 * Reset a ka9q-radio channel struct, initializing floating-point fields to NAN.
 * Inputs:  channel - pointer to struct channel to reset
 * Outputs: zeroes *channel, sets unset float/double fields to NAN, returns 0
 */
static int init_demod(struct channel *channel) {
  memset(channel, 0, sizeof(*channel));
  channel->tune.second_LO = NAN;
  channel->tune.freq = channel->tune.shift = NAN;
  channel->filter.min_IF = channel->filter.max_IF = channel->filter.kaiser_beta = NAN;
  channel->output.headroom = channel->linear.hangtime = channel->linear.recovery_rate = NAN;
  channel->sig.bb_power = channel->sig.foffset = NAN;
  channel->fm.pdeviation = channel->pll.cphase = NAN;
  channel->output.gain = NAN;
  channel->tp1 = channel->tp2 = NAN;
  return 0;
}

/*
 * Send a RADIO_FREQUENCY command (in Hz) to radiod and arm the CMD_FREQ tag barrier.
 * Inputs:  sp - session; str - frequency string in kHz; is_retry - true on retransmit
 * Outputs: updates sp->frequency, transmits UDP CMD on Ctl_fd, arms CMD_FREQ
 */
static void control_set_frequency_ex(struct session *sp, const char *str, bool is_retry) {
  if (!str || *str == '\0')
    return;
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  uint32_t const tag = arc4random();
  double f = fabs(strtod(str, NULL) * 1000.0); /* kHz -> Hz */

  pthread_mutex_lock(&sp->state_mutex);
  sp->frequency = (uint32_t)lround(f);
  pthread_mutex_unlock(&sp->state_mutex);

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, tag);
  encode_double(&bp, RADIO_FREQUENCY, f);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  unsigned long const sent_ms = now_ms();
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
    pending_cmd_clear(sp, CMD_FREQ);
  } else {
    pending_cmd_arm(sp, CMD_FREQ, tag, sent_ms, str, NULL, is_retry);
    if (verbose && debug_send) {
      unsigned long elapsed_ms = poll_start_ms ? (now_ms() - poll_start_ms) : 0UL;
      fprintf(stderr, "%s: +%lums: sending RADIO_FREQUENCY=%.0f Hz for ssrc=%u\n",
              __FUNCTION__, elapsed_ms, f, (unsigned)sp->ssrc);
    }
    usleep(CONTROL_USLEEP_US / 2);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Send a PRESET (demodulator mode) command and audio OUTPUT_DATA_DEST_SOCKET to
 * radiod, arming the CMD_MODE tag barrier.
 * Inputs:  sp - session; str - preset name (e.g. "usb", "am"); is_retry - true on retransmit
 * Outputs: updates sp->requested_preset, transmits UDP CMD on Ctl_fd, arms CMD_MODE
 */
static int get_opus_maxdelay(void) {
  const char *env = getenv("KA9Q_OPUS_MAXDELAY");
  if (env && env[0] != '\0') {
    char *end = NULL;
    long v = strtol(env, &end, 10);
    if (end != env && *end == '\0' && v >= 0 && v <= 5)
      return (int)v;
  }
  return OPUS_MAXDELAY;
}

static void control_set_mode_ex(struct session *sp, const char *str, bool is_retry) {
  if (!str || *str == '\0')
    return;
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  uint32_t const tag = arc4random();

  pthread_mutex_lock(&sp->state_mutex);
  bool const use_opus = sp->opus_active;
  sp->agc_controls_ready = false;
  strlcpy(sp->requested_preset, str, sizeof(sp->requested_preset));
  pthread_mutex_unlock(&sp->state_mutex);

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, tag);
  encode_string(&bp, PRESET, str, strlen(str));
  if (Data_dest_socket.ss_family != 0)
    encode_socket(&bp, OUTPUT_DATA_DEST_SOCKET, &Data_dest_socket);
  if (use_opus) {
    encode_int(&bp, OUTPUT_ENCODING, OPUS);
    encode_int(&bp, MAXDELAY, atomic_load_explicit(&sp->opus_maxdelay, memory_order_relaxed));
    encode_int(&bp, OPUS_BIT_RATE, atomic_load_explicit(&sp->opus_bitrate, memory_order_relaxed));
  } else {
    encode_int(&bp, MAXDELAY, 0);
  }
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  unsigned long const sent_ms = now_ms();
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
    pending_cmd_clear(sp, CMD_MODE);
  } else {
    pending_cmd_arm(sp, CMD_MODE, tag, sent_ms, str, NULL, is_retry);
    if (debug_mode) {
      unsigned long elapsed_ms = poll_start_ms ? (now_ms() - poll_start_ms) : 0UL;
      fprintf(stderr, "%s: +%lums: sending PRESET='%s' for ssrc=%u\n",
              __FUNCTION__, elapsed_ms, str, (unsigned)sp->ssrc);
    }
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/* Set demodulator AGC on this browser's receive channel only. The browser
 * confirms the settings from the next settled radiod status packets. */
static const char *control_set_agc(struct session *sp, char *args) {
  char *mode = strsep(&args, ":");
  char *enabled = strsep(&args, ":");
  if (!agc_mode_supported(mode) || !enabled || (strcmp(enabled, "0") && strcmp(enabled, "1")))
    return "AGC is available in AM, SAM, USB, LSB, CWU and CWL.";

  bool const automatic = *enabled == '1';
  uint8_t packet[PKTSIZE];
  uint8_t *bp = packet;
  *bp++ = CMD;
  encode_int32(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int32(&bp, COMMAND_TAG, arc4random());
  encode_bool(&bp, AGC_ENABLE, automatic);

  for (size_t i = 0; i < sizeof(agc_parameters) / sizeof(agc_parameters[0]); i++) {
    char *value = strsep(&args, ":");
    if (!value)
      return "Incomplete AGC settings.";
    enum status_type field = agc_parameters[i].field;
    if (strcmp(value, "-") == 0) {
      if (field == GAIN && !automatic)
        return "Enter a gain before turning AGC off.";
      continue;
    }
    char *end;
    float const number = strtof(value, &end);
    if (end == value || *end || !isfinite(number) ||
        number < agc_parameters[i].min || number > agc_parameters[i].max ||
        (field == GAIN && automatic) || (!automatic && field != GAIN && field != HEADROOM))
      return "An AGC setting is out of range.";
    encode_float(&bp, field, number);
  }
  if (args)
    return "Unexpected AGC settings.";
  encode_eol(&bp);

  pthread_mutex_lock(&ctl_mutex);
  pthread_mutex_lock(&sp->state_mutex);
  bool const ready = sp->agc_controls_ready && !sp->pending_cmds[CMD_MODE].pending &&
                     strcasecmp(mode, sp->requested_preset) == 0;
  pthread_mutex_unlock(&sp->state_mutex);
  int const len = (int)(bp - packet);
  bool const sent = ready && send(Ctl_fd, packet, len, 0) == len;
  pthread_mutex_unlock(&ctl_mutex);

  if (!ready)
    return "Wait for the receiver mode to settle, then try again.";
  return sent ? NULL : "Could not send AGC settings to radiod.";
}

/*
 * Send a SHIFT_FREQUENCY (CW/BFO pitch offset in Hz) command to radiod and arm CMD_SHIFT.
 * Inputs:  sp - session; str - shift string in Hz; is_retry - true on retransmit
 * Outputs: transmits UDP CMD on Ctl_fd and arms CMD_SHIFT
 */
static void control_set_shift_ex(struct session *sp, const char *str, bool is_retry) {
  if (!str || *str == '\0')
    return;
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  uint32_t const tag = arc4random();
  double s = strtod(str, NULL);

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, tag);
  encode_double(&bp, SHIFT_FREQUENCY, s);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  unsigned long const sent_ms = now_ms();
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
    pending_cmd_clear(sp, CMD_SHIFT);
  } else {
    pending_cmd_arm(sp, CMD_SHIFT, tag, sent_ms, str, NULL, is_retry);
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Send LOW_EDGE and HIGH_EDGE filter cutoff frequencies to radiod and arm CMD_EDGES.
 * Inputs:  sp - session; low_str/high_str - edge strings in Hz; is_retry - true on retransmit
 * Outputs: transmits UDP CMD on Ctl_fd and arms CMD_EDGES
 */
static void control_set_filter_edges_ex(struct session *sp, const char *low_str,
                                        const char *high_str, bool is_retry) {
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  double lowf = (low_str && *low_str) ? strtod(low_str, NULL) : 0.0;
  double highf = (high_str && *high_str) ? strtod(high_str, NULL) : 0.0;
  uint32_t const tag = arc4random();

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, tag);
  encode_float(&bp, LOW_EDGE, lowf);
  encode_float(&bp, HIGH_EDGE, highf);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  unsigned long const sent_ms = now_ms();
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "%s: command send error: %s\n", __FUNCTION__, strerror(errno));
    pending_cmd_clear(sp, CMD_EDGES);
  } else {
    pending_cmd_arm(sp, CMD_EDGES, tag, sent_ms, low_str, high_str, is_retry);
  }
  usleep(CONTROL_USLEEP_US);
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Rate-limited wrapper around control_set_filter_edges_ex() enforcing
 * FILTER_EDGE_MIN_INTERVAL_MS (250 ms) unless force is true (for 'E:' commands).
 * Inputs:  sp - session; low_str/high_str - edge strings in Hz; force - bypass throttle
 * Outputs: updates sp->last_filter_edge_command_ms and sends filter edges if allowed
 */
static void control_set_filter_edges_throttled(struct session *sp, const char *low_str,
                                               const char *high_str, bool force) {
  unsigned long const now = now_ms();
  if (!force && sp->last_filter_edge_command_ms != 0
      && now - sp->last_filter_edge_command_ms < FILTER_EDGE_MIN_INTERVAL_MS)
    return;
  sp->last_filter_edge_command_ms = now;
  control_set_filter_edges_ex(sp, low_str, high_str, false);
}

/*
 * Send an OUTPUT_SAMPRATE override (Hz) to radiod and arm the CMD_SAMPRATE barrier.
 * Inputs:  sp - session; str - positive integer sample rate in Hz; is_retry - true on retransmit
 * Outputs: transmits UDP CMD on Ctl_fd and arms CMD_SAMPRATE
 */
static void control_set_samprate_ex(struct session *sp, const char *str, bool is_retry) {
  if (!str || *str == '\0')
    return;
  char *endptr = NULL;
  long const rate = strtol(str, &endptr, 10);
  if (str == endptr || rate <= 0)
    return;

  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  uint32_t const tag = arc4random();

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, tag);
  encode_int(&bp, OUTPUT_SAMPRATE, (int)rate);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  unsigned long const sent_ms = now_ms();
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
    pending_cmd_clear(sp, CMD_SAMPRATE);
  } else {
    pending_cmd_arm(sp, CMD_SAMPRATE, tag, sent_ms, str, NULL, is_retry);
    if (verbose)
      fprintf(stderr, "%s: requested samprate %ld for ssrc=%u\n",
              __FUNCTION__, rate, (unsigned)sp->ssrc);
  }
  usleep(CONTROL_USLEEP_US);
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Send a FILTER2 block-size override (0..10) to radiod and arm the CMD_FILTER2 barrier.
 * Inputs:  sp - session; str - integer index "0".."10"; is_retry - true on retransmit
 * Outputs: transmits UDP CMD on Ctl_fd and arms CMD_FILTER2
 */
static void control_set_filter2_ex(struct session *sp, const char *str, bool is_retry) {
  if (!str || *str == '\0')
    return;
  char *endptr = NULL;
  long const idx = strtol(str, &endptr, 10);
  if (str == endptr || idx < 0 || idx > 10)
    return;

  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  uint32_t const tag = arc4random();

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, tag);
  encode_int(&bp, FILTER2, (int)idx);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  unsigned long const sent_ms = now_ms();
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
    pending_cmd_clear(sp, CMD_FILTER2);
  } else {
    pending_cmd_arm(sp, CMD_FILTER2, tag, sent_ms, str, NULL, is_retry);
    if (verbose)
      fprintf(stderr, "%s: requested filter2=%ld for ssrc=%u\n",
              __FUNCTION__, idx, (unsigned)sp->ssrc);
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Switch radiod audio output encoding between Opus and 16-bit big-endian PCM (S16BE).
 * Inputs:  sp - session; use_opus - true for OPUS, false for S16BE
 * Outputs: transmits OUTPUT_ENCODING UDP CMD on Ctl_fd
 */
static void control_set_encoding(struct session *sp, bool use_opus) {
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, arc4random());
  encode_int(&bp, OUTPUT_ENCODING, use_opus ? OPUS : S16BE);
  encode_int(&bp, MAXDELAY,
             use_opus ? atomic_load_explicit(&sp->opus_maxdelay, memory_order_relaxed) : 0);
  if (use_opus)
    encode_int(&bp, OPUS_BIT_RATE, atomic_load_explicit(&sp->opus_bitrate, memory_order_relaxed));
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
  } else {
    if (verbose)
      fprintf(stderr, "%s: set encoding to %s for ssrc=%u\n",
              __FUNCTION__, use_opus ? "OPUS" : "PCM", (unsigned)sp->ssrc);
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Configure FFT spectrum averaging count on this session's odd spectrum SSRC.
 * Inputs:  sp - session; val_str - integer averaging factor string
 * Outputs: transmits SPECTRUM_AVG UDP CMD for sp->ssrc + 1 on Ctl_fd
 */
static void control_set_spectrum_average(struct session *sp, const char *val_str) {
  int val = (val_str && *val_str) ? atoi(val_str) : 0;
  uint32_t target_ssrc = sp ? (sp->ssrc + 1) : 0;
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;

  *bp++ = CMD;
  encode_int32(&bp, OUTPUT_SSRC, target_ssrc);
  encode_int32(&bp, LIFETIME, (uint32_t)DEFAULT_CHANNEL_LIFETIME);
  encode_int32(&bp, COMMAND_TAG, (uint32_t)arc4random());
  encode_int(&bp, SPECTRUM_AVG, val);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
  } else {
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Configure FFT spectrum overlap factor on this session's odd spectrum SSRC.
 * Inputs:  sp - session; val_str - floating-point overlap string
 * Outputs: transmits SPECTRUM_OVERLAP UDP CMD for sp->ssrc + 1 on Ctl_fd
 */
static void control_set_spectrum_overlap(struct session *sp, const char *val_str) {
  double val = (val_str && *val_str) ? strtod(val_str, NULL) : 0.0;
  uint32_t target_ssrc = sp ? (sp->ssrc + 1) : 0;
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, target_ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, arc4random());
  encode_float(&bp, SPECTRUM_OVERLAP, val);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "%s: command send error: %s\n", __FUNCTION__, strerror(errno));
  } else {
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Configure FFT window function and optional shape parameter on the spectrum SSRC.
 * Inputs:  sp - session; type_str - window enum name (e.g. "KAISER_WINDOW");
 *          shape_str - optional float window shape parameter string
 * Outputs: transmits WINDOW_TYPE (+ SPECTRUM_SHAPE) UDP CMD for sp->ssrc + 1
 */
static void control_set_window_type(struct session *sp, const char *type_str, const char *shape_str) {
  int val = 0; /* KAISER_WINDOW */
  if (type_str && *type_str) {
    if (strcmp(type_str, "KAISER_WINDOW") == 0) val = 0;
    else if (strcmp(type_str, "RECT_WINDOW") == 0) val = 1;
    else if (strcmp(type_str, "BLACKMAN_WINDOW") == 0) val = 2;
    else if (strcmp(type_str, "EXACT_BLACKMAN_WINDOW") == 0) val = 3;
    else if (strcmp(type_str, "GAUSSIAN_WINDOW") == 0) val = 4;
    else if (strcmp(type_str, "HANN_WINDOW") == 0) val = 5;
    else if (strcmp(type_str, "HAMMING_WINDOW") == 0) val = 6;
    else if (strcmp(type_str, "BLACKMAN_HARRIS_WINDOW") == 0) val = 7;
    else if (strcmp(type_str, "HP5FT_WINDOW") == 0) val = 8;
  }

  uint32_t target_ssrc = sp ? (sp->ssrc + 1) : 0;
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, target_ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, arc4random());
  encode_int(&bp, WINDOW_TYPE, val);
  if (sp && shape_str) {
    encode_float(&bp, SPECTRUM_SHAPE, strtod(shape_str, NULL));
  }
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
  } else {
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Request a spectrum power update from radiod for sp->ssrc + 1 using the given
 * demodulator type, center frequency, bin count, and resolution bandwidth.
 * Inputs:  sp - session; frequency - center Hz; bins - bin count;
 *          bin_bw - Hz per bin; demod_type - SPECT_DEMOD or SPECT2_DEMOD
 * Outputs: transmits UDP CMD on Ctl_fd
 */
static void control_get_powers_with_demod(struct session *sp, double frequency,
                                          int bins, double bin_bw, int demod_type) {
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc + 1);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, (uint32_t)arc4random());
  encode_int(&bp, DEMOD_TYPE, demod_type);
  encode_double(&bp, RADIO_FREQUENCY, frequency);
  encode_int(&bp, BIN_COUNT, bins);
  encode_float(&bp, RESOLUTION_BW, bin_bw);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    perror("command send: Spectrum");
  } else {
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Request SPECT2_DEMOD spectrum bins, falling back to sp->center_frequency if <= 0.
 * Inputs:  sp - session; frequency - center Hz; bins - bin count; bin_bw - Hz per bin
 * Outputs: delegates to control_get_powers_with_demod() when a valid center exists
 */
static void control_get_powers(struct session *sp, double frequency, int bins, double bin_bw) {
  if (frequency <= 0.0) {
    if (sp && sp->center_frequency != 0)
      frequency = sp->center_frequency;
    else
      return;
  }
  control_get_powers_with_demod(sp, frequency, bins, bin_bw, SPECT2_DEMOD);
}

/*
 * Stop spectrum streaming on radiod by sending RADIO_FREQUENCY=0 to sp->ssrc + 1.
 * Inputs:  sp - session
 * Outputs: transmits UDP CMD on Ctl_fd halting spectrum output for sp->ssrc + 1
 */
static void stop_spectrum_stream(struct session *sp) {
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc + 1);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, (uint32_t)arc4random());
  encode_int(&bp, DEMOD_TYPE, SPECT2_DEMOD);
  encode_int(&bp, BIN_COUNT, sp->bins);
  encode_float(&bp, RESOLUTION_BW, sp->bin_width);
  encode_double(&bp, RADIO_FREQUENCY, 0);
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len)
    perror("command send: Spectrum stop");
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Send a lightweight status poll command to radiod for the given SSRC.
 * Inputs:  ssrc - target radiod channel SSRC
 * Outputs: transmits UDP poll CMD on Ctl_fd and updates poll_start_ms diagnostics
 */
static void control_poll_ssrc(uint32_t ssrc) {
  static int poll_count = 0;
  uint8_t cmdbuffer[128];
  uint8_t *bp = cmdbuffer;
  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, ssrc);
  encode_int(&bp, COMMAND_TAG, (uint32_t)arc4random());
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    perror("command send: Poll");
  } else {
    if (++poll_count >= 100) {
      poll_count = 0;
      poll_start_ms = now_ms();
    } else if (poll_count == 1 && poll_start_ms == 0) {
      poll_start_ms = now_ms();
    }
    if (verbose && debug_send && debug_send_poll) {
      unsigned long elapsed_ms = poll_start_ms ? (now_ms() - poll_start_ms) : 0UL;
      fprintf(stderr, "%s: +%lums: sending poll #%d for ssrc=%u\n",
              __FUNCTION__, elapsed_ms, poll_count, (unsigned)ssrc);
    }
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/*
 * Refresh DEFAULT_CHANNEL_LIFETIME on radiod for an active SSRC to prevent expiry.
 * Inputs:  ssrc - target radiod channel SSRC
 * Outputs: transmits LIFETIME UDP CMD on Ctl_fd
 */
static void control_refresh_lifetime_ssrc(uint32_t ssrc) {
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  *bp++ = CMD;
  encode_int32(&bp, OUTPUT_SSRC, ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_int(&bp, COMMAND_TAG, arc4random());
  encode_eol(&bp);
  int const command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    perror("command send: RefreshLifetime");
  } else {
    if (verbose && debug_send)
      fprintf(stderr, "%s: refreshed lifetime for ssrc=%u\n", __FUNCTION__, ssrc);
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);
}

/* A frequency tunes the private SSB channel; a filter alone adjusts its edges. */
static bool control_freedv_channel(uint32_t ssrc, uint32_t frequency, bool lsb,
                                   const struct freedv_filter *filter) {
  uint8_t command[128];
  uint8_t *bp = command;
  *bp++ = CMD;
  encode_int32(&bp, OUTPUT_SSRC, ssrc);
  encode_int(&bp, LIFETIME, filter ? DEFAULT_CHANNEL_LIFETIME : 1);
  encode_int32(&bp, COMMAND_TAG, arc4random());
  if (frequency) {
    encode_string(&bp, PRESET, lsb ? "lsb" : "usb", 3);
    encode_double(&bp, RADIO_FREQUENCY, frequency);
    encode_int(&bp, OUTPUT_SAMPRATE, FREEDV_INPUT_RATE);
    encode_int(&bp, OUTPUT_CHANNELS, 1);
    encode_int(&bp, OUTPUT_ENCODING, S16BE);
    if (Data_dest_socket.ss_family != 0)
      encode_socket(&bp, OUTPUT_DATA_DEST_SOCKET, &Data_dest_socket);
  }
  if (filter) {
    encode_float(&bp, LOW_EDGE, filter->low);
    encode_float(&bp, HIGH_EDGE, filter->high);
  }
  encode_eol(&bp);
  const size_t length = (size_t)(bp - command);
  pthread_mutex_lock(&ctl_mutex);
  const bool sent = send(Ctl_fd, command, length, 0) == (ssize_t)length;
  if (!sent)
    perror("command send: FreeDV channel");
  pthread_mutex_unlock(&ctl_mutex);
  return sent;
}

/* The FreeDV modem, control state, and outbound frame counters share one mutex. */
static bool send_freedv_speech(void *context, const int16_t *samples, size_t count) {
  struct session *sp = context;
  if (!sp->freedv_listening)
    return true;
  struct rtp_header header = {
    .type = WS_RTP_TYPE_FREEDV, .seq = sp->freedv_sequence++,
    .timestamp = sp->freedv_timestamp, .ssrc = atomic_load(&sp->freedv_ssrc)
  };
  enum { MAX_SPEECH_SAMPLES = 320 };
  uint32_t frame[(RTP_MIN_SIZE + 2 * MAX_SPEECH_SAMPLES) / 4];
  if (count > (sizeof(frame) - RTP_MIN_SIZE) / 2)
    return false;
  uint8_t *pcm = hton_rtp(frame, &header);
  for (size_t i = 0; i < count; i++) {
    const uint16_t sample = (uint16_t)samples[i];
    pcm[2 * i] = (uint8_t)sample;
    pcm[2 * i + 1] = (uint8_t)(sample >> 8);
  }
  sp->freedv_timestamp += (uint32_t)count;
  send_ws_binary(sp, frame, RTP_MIN_SIZE + 2 * count);
  return true;
}

static void stop_freedv_channel(struct session *sp) {
  const uint32_t ssrc = atomic_exchange(&sp->freedv_ssrc, 0);
  if (ssrc)
    control_freedv_channel(ssrc, 0, sp->freedv_lsb, NULL);
  freedv_rx_close(sp->freedv);
  sp->freedv = NULL;
}

static void start_freedv_channel(struct session *sp) {
  stop_freedv_channel(sp);
  if (sp->freedv_frequency == 0) {
    send_ws_text(sp, "DV:WAIT:Waiting for Main Tuning.");
    return;
  }
  if (sp->freedv_frequency < 100000 || sp->freedv_frequency > 30000000) {
    send_ws_text(sp, "DV:WAIT:Tune between 100 kHz and 30 MHz for FreeDV.");
    return;
  }
  sp->freedv = freedv_rx_open(send_freedv_speech, sp);
  if (!sp->freedv) {
    sp->freedv_requested = false;
    sp->freedv_listening = false;
    send_ws_text(sp, "DV:ERROR:Could not initialize the FreeDV decoder.");
    return;
  }

  const uint32_t ssrc = arc4random() | 0x80000000u;
  sp->freedv_sequence = 0;
  sp->freedv_timestamp = 0;
  sp->freedv_next_tune_ms = now_ms() + 3000;
  atomic_store(&sp->freedv_ssrc, ssrc);
  char message[64];
  snprintf(message, sizeof(message), "DV:TUNE:%u:%u:%d:%d:%s", sp->freedv_frequency, ssrc,
           sp->freedv_filter.low, sp->freedv_filter.high, sp->freedv_lsb ? "lsb" : "usb");
  send_ws_text(sp, message);
  control_freedv_channel(ssrc, sp->freedv_frequency, sp->freedv_lsb, &sp->freedv_filter);
}

static void freedv_follow_frequency(struct session *sp, uint32_t frequency) {
  pthread_mutex_lock(&sp->freedv_mutex);
  if (frequency != sp->freedv_frequency) {
    sp->freedv_frequency = frequency;
    if (sp->freedv_requested)
      start_freedv_channel(sp);
  }
  pthread_mutex_unlock(&sp->freedv_mutex);
}

/* Called with freedv_mutex held. Keep the active modem and SSRC when changing edges. */
static void set_freedv_filter(struct session *sp, char *edges) {
  if (!sp->freedv)
    return;
  char *low_text = strsep(&edges, ":");
  char *low_end = NULL, *high_end = NULL;
  const long low = low_text ? strtol(low_text, &low_end, 10) : -1;
  const long high = edges ? strtol(edges, &high_end, 10) : -1;
  const int nyquist = FREEDV_INPUT_RATE / 2;
  const int min_edge = sp->freedv_lsb ? -nyquist : 0;
  const int max_edge = sp->freedv_lsb ? 0 : nyquist;
  if (!low_end || !high_end || low < min_edge || high <= low || high > max_edge ||
      low_end == low_text || *low_end || high_end == edges || *high_end) {
    send_ws_text(sp, sp->freedv_lsb
        ? "DV:EDGEERROR:Enter two LSB edges between -4000 and 0 Hz, in ascending order."
        : "DV:EDGEERROR:Enter two USB edges between 0 and 4000 Hz, in ascending order.");
    return;
  }

  const uint32_t ssrc = atomic_load(&sp->freedv_ssrc);
  const struct freedv_filter filter = { .low = (int)low, .high = (int)high };
  if (!control_freedv_channel(ssrc, 0, sp->freedv_lsb, &filter)) {
    send_ws_text(sp, "DV:EDGEERROR:Could not send the FreeDV filter to radiod. Try Apply again.");
    return;
  }
  sp->freedv_filter = filter;
  char message[64];
  snprintf(message, sizeof(message), "DV:EDGES:%u:%d:%d", ssrc, filter.low, filter.high);
  send_ws_text(sp, message);
}

static void control_freedv(struct session *sp, char *command) {
  const char *action = strsep(&command, ":");
  if (!action)
    return;
  pthread_mutex_lock(&sp->freedv_mutex);
  const bool lsb = command && strcmp(command, "lsb") == 0;
  const bool usb = command && strcmp(command, "usb") == 0;
  if (strcmp(action, "START") == 0 && !sp->freedv_requested) {
    if (command && !lsb && !usb) {
      send_ws_text(sp, "DV:ERROR:Select USB or LSB for FreeDV.");
    } else if (freedv_rx_available()) {
      sp->freedv_requested = true;
      sp->freedv_lsb = lsb;
      sp->freedv_filter = lsb ? (struct freedv_filter){ -2200, -800 }
                              : (struct freedv_filter){ 800, 2200 };
      start_freedv_channel(sp);
    } else {
      send_ws_text(sp, "DV:ERROR:This ka9q-web build does not include FreeDV.");
    }
  } else if (strcmp(action, "STOP") == 0) {
    sp->freedv_requested = false;
    sp->freedv_listening = false;
    stop_freedv_channel(sp);
  } else if (strcmp(action, "LISTEN") == 0) {
    sp->freedv_listening = sp->freedv_requested;
  } else if (strcmp(action, "MUTE") == 0) {
    sp->freedv_listening = false;
  } else if (strcmp(action, "MODE") == 0 && sp->freedv_requested) {
    if (!lsb && !usb) {
      send_ws_text(sp, "DV:ERROR:Select USB or LSB for FreeDV.");
    } else if (lsb != sp->freedv_lsb) {
      const struct freedv_filter old = sp->freedv_filter;
      sp->freedv_filter = (struct freedv_filter){ -old.high, -old.low };
      sp->freedv_lsb = lsb;
      start_freedv_channel(sp);
    }
  } else if (strcmp(action, "EDGES") == 0) {
    set_freedv_filter(sp, command);
  }
  pthread_mutex_unlock(&sp->freedv_mutex);
}

static void service_freedv(struct session *sp) {
  pthread_mutex_lock(&sp->freedv_mutex);
  if (sp->freedv) {
    const unsigned long now = now_ms();
    const uint32_t ssrc = atomic_load(&sp->freedv_ssrc);
    const struct freedv_status status = freedv_rx_status(sp->freedv, now);
    char text[128];
    snprintf(text, sizeof(text), "DV:STATE:%u:%d:%d:%llu:%.2f:%.2f", ssrc, status.rate,
             status.sync, (unsigned long long)status.packets, status.snr, status.offset);
    send_ws_text(sp, text);
    if (now >= sp->freedv_next_tune_ms) {
      if (status.active) {
        /* Renew the lease without reapplying the preset, which can change the RTP label. */
        control_refresh_lifetime_ssrc(ssrc);
        sp->freedv_next_tune_ms = now + DEFAULT_CHANNEL_LIFETIME * 10UL;
      } else {
        start_freedv_channel(sp);
      }
    }
  }
  pthread_mutex_unlock(&sp->freedv_mutex);
}

static void receive_freedv(struct session *sp, const struct packet *pkt) {
  pthread_mutex_lock(&sp->freedv_mutex);
  if (sp->freedv && pkt->rtp.ssrc == atomic_load(&sp->freedv_ssrc) &&
      !freedv_rx_feed(sp->freedv, &pkt->rtp, pkt->data, (size_t)pkt->len, now_ms())) {
    stop_freedv_channel(sp);
    sp->freedv_requested = false;
    sp->freedv_listening = false;
    send_ws_text(sp, "DV:ERROR:FreeDV decoding stopped. Reopen FreeDV to retry.");
  }
  pthread_mutex_unlock(&sp->freedv_mutex);
}

/* The HFDL channel is separate from this session's listening and spectrum SSRCs. */
static void control_hfdl_channel(struct session *sp, bool start) {
  uint8_t command[PKTSIZE];
  uint8_t *bp = command;
  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->hfdl_ssrc);
  encode_int(&bp, LIFETIME, start ? DEFAULT_CHANNEL_LIFETIME : 1);
  encode_int(&bp, COMMAND_TAG, arc4random());
  if (start) {
    encode_string(&bp, PRESET, "iq", 2);
    encode_double(&bp, RADIO_FREQUENCY, sp->hfdl_frequency);
    encode_int(&bp, OUTPUT_SAMPRATE, HFDL_SAMPLE_RATE);
    encode_int(&bp, OUTPUT_CHANNELS, 2);
    encode_int(&bp, OUTPUT_ENCODING, S16BE);
    if (Data_dest_socket.ss_family != 0)
      encode_socket(&bp, OUTPUT_DATA_DEST_SOCKET, &Data_dest_socket);
  }
  encode_eol(&bp);
  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, command, (size_t)(bp - command), 0) == -1)
    perror("command send: HFDL channel");
  pthread_mutex_unlock(&ctl_mutex);
}

/* Called with hfdl_mutex held. Clear the private channel even on decoder exit. */
static void stop_hfdl(struct session *sp) {
  if (sp->hfdl_ssrc == 0)
    return;
  hfdl_stop(&sp->hfdl);
  control_hfdl_channel(sp, false);
  sp->hfdl_ssrc = 0;
}

struct hfdl_receiver {
  struct session *session;
  uint32_t ssrc;
  int fd;
};

static void *receive_hfdl(void *arg);

static void start_hfdl(struct session *sp, const char *frequency) {
  const char *path = getenv("KA9Q_HFDL_DECODER");
  if (!path || *path != '/') {
    send_ws_text(sp, "H:STATUS:HFDL is disabled on this server.");
    return;
  }
  char *end = NULL;
  unsigned long hz = frequency ? strtoul(frequency, &end, 10) : 0;
  if (!end || *end != '\0' || hz < 1000000 || hz > 30000000) {
    send_ws_text(sp, "H:STATUS:Tune to an HFDL frequency before selecting HFDL.");
    return;
  }

  pthread_mutex_lock(&sp->hfdl_mutex);
  if (sp->hfdl_ssrc != 0) {
    pthread_mutex_unlock(&sp->hfdl_mutex);
    return;
  }
  int fd = listen_mcast(NULL, &Data_dest_socket, stream_iface);
  struct timeval timeout = {.tv_usec = 250000};
  if (fd == -1 || setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) == -1) {
    if (fd != -1) close(fd);
    send_ws_text(sp, "H:STATUS:Could not open the HFDL I/Q input.");
    pthread_mutex_unlock(&sp->hfdl_mutex);
    return;
  }

  struct hfdl_receiver *receiver = malloc(sizeof(*receiver));
  int error = receiver ? hfdl_spawn(&sp->hfdl, path, (uint32_t)hz) : ENOMEM;
  if (error != 0) {
    free(receiver);
    close(fd);
    fprintf(stderr, "HFDL: failed to start configured decoder: %s\n", strerror(error));
    send_ws_text(sp, "H:STATUS:Could not start the HFDL decoder. Check the server log.");
    pthread_mutex_unlock(&sp->hfdl_mutex);
    return;
  }
  do {
    sp->hfdl_ssrc = arc4random() & 0x7fffffffU;
  } while (sp->hfdl_ssrc == 0 || sp->hfdl_ssrc == sp->ssrc || sp->hfdl_ssrc == sp->ssrc + 1);
  sp->hfdl_frequency = (uint32_t)hz;
  sp->hfdl_last_iq_ms = now_ms();
  sp->hfdl_next_command_ms = sp->hfdl_last_iq_ms + 1000;
  sp->hfdl_has_iq = false;
  *receiver = (struct hfdl_receiver){.session = sp, .ssrc = sp->hfdl_ssrc, .fd = fd};
  pthread_t reader;
  error = pthread_create(&reader, NULL, receive_hfdl, receiver);
  if (error != 0) {
    hfdl_stop(&sp->hfdl);
    sp->hfdl_ssrc = 0;
    free(receiver);
    close(fd);
    fprintf(stderr, "HFDL: failed to start I/Q reader: %s\n", strerror(error));
    send_ws_text(sp, "H:STATUS:Could not start the HFDL I/Q reader.");
    pthread_mutex_unlock(&sp->hfdl_mutex);
    return;
  }
  pthread_detach(reader);
  control_hfdl_channel(sp, true);
  send_ws_text(sp, "H:STATUS:Waiting for I/Q samples from radiod.");
  pthread_mutex_unlock(&sp->hfdl_mutex);
}

static void service_hfdl(struct session *sp, uint32_t ssrc) {
  pthread_mutex_lock(&sp->hfdl_mutex);
  if (sp->hfdl_ssrc != ssrc) {
    pthread_mutex_unlock(&sp->hfdl_mutex);
    return;
  }

  char text[2048] = "H:TEXT:";
  const size_t prefix = sizeof("H:TEXT:") - 1;
  for (int i = 0; i < 8; ++i) {
    ssize_t count = read(sp->hfdl.output_fd, text + prefix, sizeof(text) - prefix - 1);
    if (count <= 0)
      break;
    // Keep external text valid on the WebSocket, including across pipe reads.
    for (size_t j = prefix; j < prefix + (size_t)count; ++j) {
      unsigned char c = (unsigned char)text[j];
      if (c != '\r' && c != '\n' && c != '\t' && (c < ' ' || c > '~'))
        text[j] = '?';
    }
    text[prefix + (size_t)count] = '\0';
    send_ws_text(sp, text);
  }

  int status;
  unsigned long now = now_ms();
  if (hfdl_exited(&sp->hfdl, &status)) {
    fprintf(stderr, "HFDL: decoder exited (wait status %d)\n", status);
    send_ws_text(sp, "H:STATUS:The HFDL decoder exited. Check the server log.");
    stop_hfdl(sp);
  } else if (now - sp->hfdl_last_iq_ms >= 10000) {
    send_ws_text(sp, "H:STATUS:No usable I/Q from radiod. Close and reselect HFDL to retry.");
    stop_hfdl(sp);
  } else if (now >= sp->hfdl_next_command_ms) {
    if (sp->hfdl_has_iq)
      control_refresh_lifetime_ssrc(sp->hfdl_ssrc);
    else
      control_hfdl_channel(sp, true);
    sp->hfdl_next_command_ms = now + (sp->hfdl_has_iq ? DEFAULT_CHANNEL_LIFETIME * 10UL : 1000UL);
  }
  pthread_mutex_unlock(&sp->hfdl_mutex);
}

static void *receive_hfdl(void *arg) {
  const struct hfdl_receiver receiver = *(struct hfdl_receiver *)arg;
  free(arg);
  struct session *sp = receiver.session;
  uint32_t words[PKTSIZE / 4];
  const uint8_t *packet = (const uint8_t *)words;
  const int payload_type = pt_from_info(HFDL_SAMPLE_RATE, 2, S16BE);
  unsigned long next_service = now_ms();
  while (sp->running) {
    ssize_t size = recv(receiver.fd, words, sizeof(words), 0);
    int error = size == -1 ? errno : 0;
    pthread_mutex_lock(&sp->hfdl_mutex);
    if (sp->hfdl_ssrc != receiver.ssrc) {
      pthread_mutex_unlock(&sp->hfdl_mutex);
      break;
    }
    if (error && error != EINTR && error != EAGAIN && error != EWOULDBLOCK) {
      fprintf(stderr, "HFDL: receive I/Q failed: %s\n", strerror(error));
      send_ws_text(sp, "H:STATUS:The HFDL I/Q input failed. Check the server log.");
      stop_hfdl(sp);
      pthread_mutex_unlock(&sp->hfdl_mutex);
      break;
    }
    // radiod's raw PCM packets use a fixed RTP header without extensions.
    if (size > RTP_MIN_SIZE && packet[0] == (RTP_VERS << 6) &&
        (packet[1] & 0x7f) == payload_type && ntohl(words[2]) == receiver.ssrc &&
        hfdl_feed(&sp->hfdl, packet + RTP_MIN_SIZE, (size_t)size - RTP_MIN_SIZE)) {
      sp->hfdl_last_iq_ms = now_ms();
      if (!sp->hfdl_has_iq) {
        sp->hfdl_has_iq = true;
        send_ws_text(sp, "H:STATUS:Receiving I/Q. Waiting for HFDL frames.");
      }
    }
    pthread_mutex_unlock(&sp->hfdl_mutex);
    if (now_ms() >= next_service) {
      service_hfdl(sp, receiver.ssrc);
      next_service = now_ms() + 250;
    }
  }
  close(receiver.fd);
  return NULL;
}

/*
 * Create this session's audio/status channel (sp->ssrc) and spectrum channel
 * (sp->ssrc + 1) on radiod, arm initial CMD_MODE + 1 s startup_quiet_until_ms,
 * and reset local Channel/Frontend decode structs.
 * Inputs:  sp - initialized single-client session
 * Outputs: transmits initial UDP CMDs on Ctl_fd, resets Channel/Frontend, returns EX_OK
 */
static int init_control(struct session *sp) {
  const char *init_preset = (sp->requested_preset[0] != '\0') ? sp->requested_preset : "am";
  uint8_t cmdbuffer[PKTSIZE];
  uint8_t *bp = cmdbuffer;
  uint32_t sent_tag = arc4random();

  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_double(&bp, RADIO_FREQUENCY, 10000000);
  encode_int(&bp, COMMAND_TAG, sent_tag);
  encode_string(&bp, PRESET, init_preset, strlen(init_preset));
  if (Data_dest_socket.ss_family != 0)
    encode_socket(&bp, OUTPUT_DATA_DEST_SOCKET, &Data_dest_socket);
  encode_eol(&bp);
  int command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  unsigned long const sent_ms = now_ms();
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
  } else {
    sp->startup_quiet_until_ms = sent_ms + 1000UL;
    pending_cmd_arm(sp, CMD_MODE, sent_tag, sent_ms, init_preset, NULL, false);
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);

  bp = cmdbuffer;
  *bp++ = CMD;
  encode_int(&bp, OUTPUT_SSRC, sp->ssrc + 1);
  encode_int(&bp, LIFETIME, DEFAULT_CHANNEL_LIFETIME);
  encode_double(&bp, RADIO_FREQUENCY, 10000000);
  encode_int(&bp, COMMAND_TAG, arc4random());
  encode_eol(&bp);
  command_len = (int)(bp - cmdbuffer);

  pthread_mutex_lock(&ctl_mutex);
  if (send(Ctl_fd, cmdbuffer, command_len, 0) != command_len) {
    fprintf(stderr, "command send error: %s\n", strerror(errno));
  } else {
    usleep(CONTROL_USLEEP_US);
  }
  pthread_mutex_unlock(&ctl_mutex);

  init_demod(&Channel);
  Frontend.frequency = Frontend.min_IF = Frontend.max_IF = NAN;
  return EX_OK;
}

/* ============================================================================
 * 6. Frequency, Span, and Zoom Table Geometry
 *
 * Maps discrete zoom_table[] indices to (bin_width, bins) and keeps the
 * visible spectrum span clamped within [0, Frontend.samprate / 2] while
 * ensuring the tuned frequency remains inside the displayed passband.
 * ============================================================================ */

/*
 * Keep sp->center_frequency aligned so the tuned frequency stays visible within
 * the displayed spectrum span and clamped to [0, Frontend.samprate / 2].
 * Inputs:  sp - session (reads frequency, center_frequency, bins, bin_width, Frontend.samprate)
 * Outputs: updates sp->center_frequency in place (caller holds state_mutex)
 */
static void check_frequency(struct session *sp) {
  if (sp->bins == 0 || sp->bin_width == 0 || Frontend.samprate == 0)
    return;

  int64_t span = (int64_t)sp->bin_width * sp->bins;
  int64_t center_freq = (int64_t)sp->center_frequency;
  int64_t min_f = center_freq - (span / 2);
  int64_t max_f = center_freq + (span / 2);
  int64_t freq_bin = ((int64_t)sp->frequency - min_f) / sp->bin_width;
  int64_t fs2 = (int64_t)llround(Frontend.samprate / 2.0);

  if (freq_bin >= sp->bins) {
    int64_t target_bin = sp->bins - 30;
    int64_t new_min_f = (int64_t)sp->frequency - target_bin * sp->bin_width;
    int64_t new_center = new_min_f + (span / 2);
    if (new_center + (span / 2) > fs2)
      new_center = fs2 - (span / 2);
    center_freq = new_center;
  } else if (freq_bin < 0) {
    center_freq = (int64_t)sp->frequency - 30 * sp->bin_width + (span / 2);
  }

  min_f = center_freq - (span / 2);
  max_f = center_freq + (span / 2);
  if (min_f < 0)
    center_freq = span / 2;
  else if (max_f > fs2)
    center_freq = fs2 - (span / 2);

  sp->center_frequency = (uint32_t)center_freq;
}

/*
 * Set the spectrum zoom index, clamping to [0, table_size - 1] and skipping
 * spans wider than the frontend Nyquist bandwidth (Frontend.samprate / 2).
 * Inputs:  sp - session; level - requested index into zoom_table[]
 * Outputs: updates sp->bin_width, sp->bins, and sp->zoom_index
 */
static void zoom_to(struct session *sp, int level) {
  const int table_size = (int)(sizeof(zoom_table) / sizeof(zoom_table[0]));
  if (level < 0)
    level = 0;
  if (Frontend.samprate != 0) {
    while (level < table_size &&
           (double)zoom_table[level].bin_width * zoom_table[level].bin_count > round(Frontend.samprate / 2.0))
      level++;
  }
  if (level >= table_size)
    level = table_size - 1;
  sp->bin_width = (uint32_t)zoom_table[level].bin_width;
  sp->bins = zoom_table[level].bin_count;
  sp->zoom_index = level;
}

/*
 * Step the spectrum zoom level relative to sp->zoom_index (+1 zoom in, -1 zoom out).
 * Inputs:  sp - session; shift - signed delta applied to sp->zoom_index
 * Outputs: updates zoom geometry via zoom_to()
 */
static void zoom(struct session *sp, int shift) {
  zoom_to(sp, sp->zoom_index + shift);
}

/*
 * Clamp sp->center_frequency so the active spectrum span stays inside
 * [0, Frontend.samprate / 2] after a manual pan ('Z:c:') operation.
 * Inputs:  sp - session (reads center_frequency, bins, bin_width, Frontend.samprate)
 * Outputs: updates sp->center_frequency in place (caller holds state_mutex)
 */
static void adjust_center_within_bounds(struct session *sp) {
  if (sp->bin_width == 0 || sp->bins == 0 || Frontend.samprate == 0)
    return;
  int64_t span = (int64_t)sp->bin_width * sp->bins;
  int64_t center_freq = (int64_t)sp->center_frequency;
  int64_t fs2 = (int64_t)llround(Frontend.samprate / 2.0);
  if (span >= (fs2 * 2)) {
    center_freq = fs2;
  } else {
    int64_t half = span / 2;
    if (center_freq - half < 0)
      center_freq = half;
    else if (center_freq + half > fs2)
      center_freq = fs2 - half;
  }
  sp->center_frequency = (uint32_t)center_freq;
}

/* ============================================================================
 * 7. Spectrum & Noise TLV Extractors
 *
 * Parses radiod spectrum STATUS packets for BIN_BYTE_DATA (8-bit quantized
 * bins) or BIN_DATA (32-bit float FFT powers converted to dB and FFT-shifted
 * around DC), as well as baseband NOISE_DENSITY for audio SNR reporting.
 * ============================================================================ */

/*
 * Decode a radiod BIN_BYTE_DATA TLV (unsigned 8-bit quantized spectrum bins)
 * into a float array.
 * Inputs:  power - output array; npower - array capacity; cp/optlen - TLV bytes
 * Outputs: fills power[0..count-1]; returns 0 on success or -1 if count > npower
 */
static int handle_bin_byte_data(float *power, int npower, uint8_t const *cp, unsigned int optlen) {
  int l_count = (int)(optlen / sizeof(uint8_t));
  if (l_count > npower)
    return -1;
  for (int i = 0; i < l_count; i++) {
    power[i] = decode_int8(cp, sizeof(uint8_t));
    cp += sizeof(uint8_t);
  }
  return 0;
}

/*
 * Decode a radiod BIN_DATA TLV (32-bit float FFT powers), convert to dB
 * (floor -150 dB), and FFT-shift so DC lands in the center bin.
 * Inputs:  power/npower - output array and capacity; cp/optlen - TLV bytes; sp - session
 * Outputs: fills power[0..count-1], updates sp->bins_min_db/bins_max_db; returns 0 or -1
 */
static int handle_bin_data(float *power, int npower, uint8_t const *cp, unsigned int optlen, struct session *sp) {
  int l_count = (int)(optlen / sizeof(float));
  if (l_count > npower)
    return -1;
  if (l_count == 0)
    return 0;
  sp->bins_max_db = -INFINITY;
  sp->bins_min_db = +INFINITY;
  int i = l_count / 2; /* DC */
  do {
    double p = power2dB(decode_float(cp, sizeof(float)));
    if (p == -INFINITY)
      p = -150;
    power[i] = (float)p;
    if (p > sp->bins_max_db) sp->bins_max_db = p;
    if (p < sp->bins_min_db) sp->bins_min_db = p;
    cp += sizeof(float);
    if (++i == l_count)
      i = 0;
  } while (i != l_count / 2);
  return 0;
}

/*
 * Parse a radiod spectrum STATUS TLV payload to extract FFT power bins and
 * associated metadata (timestamp, center frequency, resolution BW, IF power).
 * Inputs:  power/npower - output bin buffer; ssrc - expected spectrum SSRC;
 *          buffer/length - TLV payload; sp - session
 * Outputs: populates power[], *time_out, *freq, *bin_bw, and sp->if_power;
 *          returns bin count on success or negative error (-1/-2/-3) on mismatch
 */
static int extract_powers(float *power, int npower, uint64_t *time_out, double *freq,
                          double *bin_bw, uint32_t ssrc, uint8_t const *buffer,
                          int length, struct session *sp) {
  int l_ccount = 0;
  uint8_t const *cp = buffer;
  int l_count = 1234567;
  int64_t N = (Frontend.L + Frontend.M - 1);

  while (cp - buffer < length) {
    enum status_type const type = (enum status_type)*cp++;
    if (type == EOL)
      break;
    if (cp - buffer >= length)
      break;
    unsigned int optlen = *cp++;
    if (optlen & 0x80) {
      int n = optlen & 0x7f;
      optlen = 0;
      while (n > 0 && cp - buffer < length) {
        optlen = (optlen << 8) | *cp++;
        n--;
      }
    }
    if (cp - buffer + (ptrdiff_t)optlen >= length)
      break;

    switch (type) {
      case EOL:
        goto done;
      case GPS_TIME:
        *time_out = decode_int64(cp, optlen);
        break;
      case OUTPUT_SSRC:
        if (decode_int32(cp, optlen) != ssrc)
          return -1;
        break;
      case DEMOD_TYPE: {
        int d = decode_int(cp, optlen);
        if (d != SPECT_DEMOD && d != SPECT2_DEMOD)
          return -3;
        break;
      }
      case RADIO_FREQUENCY:
        *freq = decode_double(cp, optlen);
        break;
      case BIN_BYTE_DATA:
        l_count = (int)(optlen / sizeof(uint8_t));
        if (l_count > npower)
          return -2;
        if (N == 0)
          break;
        if (handle_bin_byte_data(power, npower, cp, optlen) < 0)
          return -2;
        break;
      case BIN_DATA:
        l_count = (int)(optlen / sizeof(float));
        if (l_count > npower)
          return -2;
        if (N == 0)
          break;
        if (handle_bin_data(power, npower, cp, optlen, sp) < 0)
          return -2;
        break;
      case RESOLUTION_BW:
        *bin_bw = decode_float(cp, optlen);
        break;
      case IF_POWER:
        sp->if_power = decode_float(cp, optlen);
        break;
      case BIN_COUNT:
        l_ccount = decode_int(cp, optlen);
        break;
      default:
        break;
    }
    cp += optlen;
  }
done:
  if (l_count != l_ccount || l_count > MAX_BINS)
    return -1;
  return l_ccount;
}

/*
 * Scan a radiod STATUS TLV payload for NOISE_DENSITY (N0).
 * Inputs:  n0 - destination pointer; buffer/length - TLV payload bytes
 * Outputs: writes *n0 if NOISE_DENSITY is present; returns 0
 */
static int extract_noise(double *n0, uint8_t const *buffer, int length) {
  uint8_t const *cp = buffer;
  while (cp - buffer < length) {
    enum status_type const type = (enum status_type)*cp++;
    if (type == EOL)
      break;
    if (cp - buffer >= length)
      break;
    unsigned int optlen = *cp++;
    if (optlen & 0x80) {
      int n = optlen & 0x7f;
      optlen = 0;
      while (n > 0 && cp - buffer < length) {
        optlen = (optlen << 8) | *cp++;
        n--;
      }
    }
    if (cp - buffer + (ptrdiff_t)optlen >= length)
      break;
    if (type == NOISE_DENSITY)
      *n0 = decode_float(cp, optlen);
    cp += optlen;
  }
  return 0;
}

/* ============================================================================
 * 8. Session Background Threads & Backend-Authoritative Packet Processing
 *
 * All threads in this section belong exclusively to this client's process:
 *   - spectrum_thread:         polls radiod for SPECT2_DEMOD bins + audio status
 *                              at sp->spectrum_poll_us (default 100 ms).
 *   - lifetime_refresh_thread: polls audio status every 1 s and refreshes
 *                              CHANNEL_LIFETIME every 10 s on ssrc and ssrc+1.
 *   - ws_ping_thread:          sends "PING" text every 500 ms for the browser's
 *                              3 s heartbeat watchdog.
 *   - status_reader_thread:    drains Status_fd, filters immediately to this
 *                              session's SSRC pair, stamps pkt_seq, updates
 *                              tag_cache[], and queues packets for ctrl_thread.
 *   - ctrl_thread:             dispatches queued packets to
 *                              process_spectrum_packet() (RTP 0x47 binary) and
 *                              process_status_packet() (tag barrier resolution,
 *                              retries, and authoritative RTP 0x46 TLV frame).
 *   - audio_thread:            joins the audio multicast stream once radiod
 *                              reports OUTPUT_DATA_DEST_SOCKET and forwards
 *                              matching RTP PCM/Opus frames when audio_active.
 * ============================================================================ */

/*
 * Spectrum polling thread (active while client has spectrum running); periodically
 * requests SPECT2_DEMOD bins on sp->ssrc + 1 and polls audio status on sp->ssrc.
 * Inputs:  arg - (struct session *)
 * Outputs: sends periodic UDP CMD polls at sp->spectrum_poll_us; returns NULL on stop
 */
static void *spectrum_thread(void *arg) {
  struct session *sp = (struct session *)arg;
  while (sp->running && sp->spectrum_active) {
    pthread_mutex_lock(&sp->spectrum_mutex);
    double center = sp->center_frequency;
    int bins = sp->bins;
    double bw = sp->bin_width;
    useconds_t poll_us = sp->spectrum_poll_us;
    pthread_mutex_unlock(&sp->spectrum_mutex);

    control_get_powers_with_demod(sp, center, bins, bw, SPECT2_DEMOD);
    control_poll_ssrc(sp->ssrc);
    if (sp->running && sp->spectrum_active)
      usleep(poll_us);
  }
  return NULL;
}

/*
 * Background keepalive thread: polls audio status every 1 s (keeping telemetry
 * live when spectrum is paused) and refreshes radiod channel lifetime every 10 s.
 * Inputs:  arg - (struct session *)
 * Outputs: transmits periodic poll and LIFETIME UDP CMDs; returns NULL on shutdown
 */
static void *lifetime_refresh_thread(void *arg) {
  struct session *sp = (struct session *)arg;
  const unsigned refresh_interval_ms = (unsigned)(DEFAULT_CHANNEL_LIFETIME * 20UL / 2UL);
  unsigned elapsed_ms = 0;

  while (sp->running) {
    usleep(1000000); /* 1 s cadence */
    if (!sp->running)
      break;
    control_poll_ssrc(sp->ssrc);
    service_freedv(sp);
    if (elapsed_ms >= refresh_interval_ms) {
      if (sp->spectrum_requested_by_client)
        control_refresh_lifetime_ssrc(sp->ssrc + 1);
      control_refresh_lifetime_ssrc(sp->ssrc);
      elapsed_ms = 0;
    } else {
      elapsed_ms += 1000;
    }
  }
  return NULL;
}

/*
 * Periodic WebSocket heartbeat thread: enqueues a "PING" text message every
 * 500 ms so the browser's 3 s silence watchdog knows the connection is alive.
 * Inputs:  arg - (struct session *)
 * Outputs: enqueues "PING" WS text frames until sp->running clears; returns NULL
 */
static void *ws_ping_thread(void *arg) {
  struct session *sp = (struct session *)arg;
  unsigned long iter = 0;
  /* 2-second sliding window (4 x 500 ms) for server-measured WS wire bitrate */
  enum { RATE_RING = 5 };
  unsigned long ring_ms[RATE_RING];
  uint64_t ring_bytes[RATE_RING];
  ring_ms[0] = now_ms();
  ring_bytes[0] = ws_get_tx_wire_bytes();
  int ring_count = 1;
  int ring_head = 0;

  while (sp->running) {
    usleep(500000); /* 500 ms */
    if (!sp->running)
      break;
    unsigned long cur_ms = now_ms();
    uint64_t cur_bytes = ws_get_tx_wire_bytes();
    int old_idx = (ring_count < RATE_RING) ? 0 : ((ring_head + 1) % RATE_RING);
    unsigned long dt_ms = (cur_ms > ring_ms[old_idx]) ? (cur_ms - ring_ms[old_idx]) : 1UL;
    uint64_t dbytes = (cur_bytes >= ring_bytes[old_idx]) ? (cur_bytes - ring_bytes[old_idx]) : 0ULL;
    double wire_kbps = ((double)dbytes * 8.0) / (double)dt_ms;

    ring_head = (ring_head + 1) % RATE_RING;
    ring_ms[ring_head] = cur_ms;
    ring_bytes[ring_head] = cur_bytes;
    if (ring_count < RATE_RING)
      ring_count++;

    bool deflate_neg = ws_deflate_active();
    bool compress_on = deflate_neg && atomic_load_explicit(&sp->ws_compress_enabled, memory_order_relaxed);
    int cur_delay = atomic_load_explicit(&sp->opus_maxdelay, memory_order_relaxed);
    char ping_msg[64];
    snprintf(ping_msg, sizeof(ping_msg), "PING:%.1f:%d:%d:%d",
             wire_kbps, compress_on ? 1 : 0, deflate_neg ? 1 : 0, cur_delay);
    send_ws_text(sp, ping_msg);
    if (debug_ws_ping)
      fprintf(stderr, "ws_ping: iter=%lu ssrc=%u wire_kbps=%.1f\n", iter, sp->ssrc, wire_kbps);
    iter++;
  }
  return NULL;
}

/*
 * Elevate calling thread scheduling priority (SCHED_FIFO mid-priority on Linux
 * when CAP_SYS_NICE is available, falling back to nice -10) when -r is passed.
 * Inputs:  none
 * Outputs: adjusts OS scheduling priority of the calling thread
 */
static void set_realtime(void) {
#ifdef __linux__
  static int minprio = -1, maxprio = -1;
  if (minprio == -1 || maxprio == -1) {
    minprio = sched_get_priority_min(SCHED_FIFO);
    maxprio = sched_get_priority_max(SCHED_FIFO);
  }
  struct sched_param param = { .sched_priority = (minprio + maxprio) / 2 };
  if (sched_setscheduler(0, SCHED_FIFO | SCHED_RESET_ON_FORK, &param) == 0)
    return;
#endif
  int base = getpriority(PRIO_PROCESS, 0);
  (void)setpriority(PRIO_PROCESS, 0, base - 10);
}

/*
 * Read one UDP multicast status packet from Status_fd and peek its OUTPUT_SSRC.
 * Inputs:  buffer/buflen - receive buffer; out_ssrc - destination for packet SSRC
 * Outputs: returns received byte count (>0) and sets *out_ssrc, or -1 on error/timeout
 */
static ssize_t recv_status_packet(uint8_t *buffer, size_t buflen, uint32_t *out_ssrc) {
  if (Status_fd == -1)
    return -1;
  ssize_t rx_length = recv(Status_fd, buffer, buflen, 0);
  if (rx_length <= 0) {
    if (rx_length == -1 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK && errno != EBADF)
      perror("recv(status)");
    return -1;
  }
  if (rx_length > 2 && (enum pkt_type)buffer[0] == STATUS)
    *out_ssrc = get_ssrc(buffer + 1, (int)rx_length - 1);
  else
    *out_ssrc = 0;
  return rx_length;
}

/*
 * Sole reader of multicast Status_fd: discards packets not matching this session's
 * SSRC pair, assigns monotonic pkt_seq, records echoed COMMAND_TAG in tag_cache[],
 * and pushes matching packets onto status_queue[] for ctrl_thread.
 * Inputs:  arg - (struct session *)
 * Outputs: populates tag_cache[] and status_queue[] and signals status_queue_cond; returns NULL
 */
static void *status_reader_thread(void *arg) {
  struct session *sp = (struct session *)arg;
  uint64_t status_pkt_seq = 0;
  uint8_t buffer[PKTSIZE / sizeof(float)];

  while (sp->running) {
    uint32_t ssrc = 0;
    ssize_t rx_length = recv_status_packet(buffer, sizeof(buffer), &ssrc);
    if (rx_length <= 2) {
      if (rx_length < 0 && sp->running)
        usleep(10000);
      continue;
    }

    /* Filter multicast packets immediately to this process's SSRC pair!
       Other radiod channels never touch our tag_cache or status_queue. */
    if (ssrc != sp->ssrc && ssrc != sp->ssrc + 1)
      continue;

    uint64_t pkt_seq = ++status_pkt_seq;
    if ((enum pkt_type)buffer[0] == STATUS) {
      uint32_t tag;
      if (peek_command_tag(buffer + 1, (int)rx_length - 1, &tag))
        tag_cache_add(tag, now_ms(), pkt_seq);
    }

    pthread_mutex_lock(&status_queue_mutex);
    if (status_queue_count >= STATUS_QUEUE_SIZE) {
      status_queue_tail = (status_queue_tail + 1) % STATUS_QUEUE_SIZE;
      status_queue_count--;
      status_queue_drops++;
      if (debug_mode)
        fprintf(stderr, "status_reader_thread: queue full, dropped oldest (drops=%lu)\n",
                status_queue_drops);
    }
    struct status_queue_entry *e = &status_queue[status_queue_head];
    memcpy(e->buffer, buffer, (size_t)rx_length);
    e->rx_length = (int)rx_length;
    e->ssrc = ssrc;
    e->seq = pkt_seq;
    status_queue_head = (status_queue_head + 1) % STATUS_QUEUE_SIZE;
    status_queue_count++;
    pthread_cond_signal(&status_queue_cond);
    pthread_mutex_unlock(&status_queue_mutex);
  }
  return NULL;
}

/*
 * Dispatch a timed-out pending command retry to the corresponding control_set_*_ex().
 * Inputs:  sp - session; id - pending_cmd_id slot; arg1/arg2 - saved argument strings
 * Outputs: retransmits UDP CMD with a fresh COMMAND_TAG (called without state_mutex)
 */
static void pending_cmd_resend(struct session *sp, enum pending_cmd_id id,
                               const char *arg1, const char *arg2) {
  switch (id) {
    case CMD_MODE:     control_set_mode_ex(sp, arg1, true); break;
    case CMD_FREQ:     control_set_frequency_ex(sp, arg1, true); break;
    case CMD_SHIFT:    control_set_shift_ex(sp, arg1, true); break;
    case CMD_EDGES:    control_set_filter_edges_ex(sp, arg1, arg2, true); break;
    case CMD_SAMPRATE: control_set_samprate_ex(sp, arg1, true); break;
    case CMD_FILTER2:  control_set_filter2_ex(sp, arg1, true); break;
    default: break;
  }
}

/*
 * Advance all 6 per-parameter COMMAND_TAG barriers against tag_cache[] at pkt_seq:
 * clears confirmed commands, schedules retries on timeout (outside state_mutex),
 * and clears commands whose retry budgets are exhausted.
 * Inputs:  sp - session; pkt_seq - sequence number of the status packet being decoded
 * Outputs: updates sp->pending_cmds[] and triggers UDP retransmits when timed out
 */
static void pending_cmd_process_all(struct session *sp, uint64_t pkt_seq) {
  static const struct {
    const char *name;
    unsigned long timeout_ms;
    int max_retries;
  } cfg[CMD_COUNT] = {
    [CMD_MODE]     = { "mode",      MODE_COMMAND_TIMEOUT_MS,  MODE_COMMAND_MAX_RETRIES },
    [CMD_FREQ]     = { "frequency", TAG_COMMAND_TIMEOUT_MS,   FREQUENCY_COMMAND_MAX_RETRIES },
    [CMD_SHIFT]    = { "shift",     PARAM_COMMAND_TIMEOUT_MS, PARAM_COMMAND_MAX_RETRIES },
    [CMD_EDGES]    = { "edges",     PARAM_COMMAND_TIMEOUT_MS, PARAM_COMMAND_MAX_RETRIES },
    [CMD_SAMPRATE] = { "samprate",  PARAM_COMMAND_TIMEOUT_MS, PARAM_COMMAND_MAX_RETRIES },
    [CMD_FILTER2]  = { "filter2",   PARAM_COMMAND_TIMEOUT_MS, PARAM_COMMAND_MAX_RETRIES },
  };

  unsigned long const now = now_ms();
  for (int id = 0; id < CMD_COUNT; id++) {
    bool do_resend = false;
    char arg1_copy[64] = {0};
    char arg2_copy[32] = {0};

    pthread_mutex_lock(&sp->state_mutex);
    struct pending_cmd *pc = &sp->pending_cmds[id];
    if (pc->pending) {
      bool const log = debug_tag || (id == CMD_MODE && debug_mode);
      enum tag_status st = tag_cache_lookup(pc->tag, pc->sent_ms, pkt_seq);
      if (st == TAG_CONFIRMED) {
        if (log)
          fprintf(stderr, "SSRC %u: %s command tag %u confirmed\n",
                  sp->ssrc, cfg[id].name, pc->tag);
        pc->pending = false;
        pc->retries = 0;
      } else if (st == TAG_NOT_SEEN && now - pc->sent_ms >= cfg[id].timeout_ms) {
        if (pc->retries < cfg[id].max_retries) {
          pc->retries++;
          if (log)
            fprintf(stderr, "SSRC %u: %s command tag %u not observed, retry %d/%d\n",
                    sp->ssrc, cfg[id].name, pc->tag, pc->retries, cfg[id].max_retries);
          strlcpy(arg1_copy, pc->arg1, sizeof(arg1_copy));
          strlcpy(arg2_copy, pc->arg2, sizeof(arg2_copy));
          do_resend = true;
        } else {
          pc->pending = false;
          if (log)
            fprintf(stderr, "SSRC %u: %s command retries exhausted (%s)\n",
                    sp->ssrc, cfg[id].name, pc->arg1);
        }
      }
    }
    pthread_mutex_unlock(&sp->state_mutex);

    if (do_resend)
      pending_cmd_resend(sp, (enum pending_cmd_id)id, arg1_copy, arg2_copy);
  }
}

/*
 * Decode an odd-SSRC spectrum STATUS packet from radiod and pack an RTP 0x47
 * binary frame (12B RTP hdr + 16B BE geometry + 76B native telemetry/scaling
 * + uint8 quantized bins) for the browser waterfall/spectrum display.
 * Inputs:  sp - session; buffer/rx_length - raw radiod STATUS packet bytes
 * Outputs: updates Frontend/Channel and enqueues an RTP 0x47 binary WS frame
 */
static void process_spectrum_packet(struct session *sp, uint8_t *buffer, int rx_length) {
  struct rtp_header rtp;
  uint8_t output_buffer[PKTSIZE];
  float powers[PKTSIZE / sizeof(float)];
  uint64_t time_val = 0;
  double r_freq = 0, r_bin_bw = 0;

  decode_radio_status(&Frontend, &Channel, buffer + 1, rx_length - 1);

  memset(&rtp, 0, sizeof(rtp));
  rtp.type = WS_RTP_TYPE_SPECTRUM;
  rtp.version = RTP_VERS;
  rtp.ssrc = sp->ssrc + 1;
  rtp.marker = true;
  rtp.seq = rtp_seq++;

  uint8_t *bp = (uint8_t *)hton_rtp((char *)output_buffer, &rtp);
  uint32_t *ip = (uint32_t *)bp;

  pthread_mutex_lock(&sp->state_mutex);
  uint32_t s_bins = (uint32_t)sp->bins;
  uint32_t s_center = sp->center_frequency;
  uint32_t s_freq = sp->frequency;
  uint32_t s_bw = sp->bin_width;
  uint32_t s_zoom = (uint32_t)sp->zoom_index;
  float s_n0 = (float)sp->noise_density_audio;
  pthread_mutex_unlock(&sp->state_mutex);

  uint32_t *hdr_bins = ip;
  *ip++ = htonl(s_bins);
  *ip++ = htonl(s_center);
  *ip++ = htonl(s_freq);
  uint32_t *hdr_bw = ip;
  *ip++ = htonl(s_bw);

  *ip++ = (uint32_t)round(fabs(Frontend.samprate));
  *ip++ = (uint32_t)Frontend.rf_agc;
  *(uint64_t *)ip = (uint64_t)Frontend.samples; ip += 2;
  *(uint64_t *)ip = (uint64_t)Frontend.overranges; ip += 2;
  *(uint64_t *)ip = (uint64_t)Frontend.samp_since_over; ip += 2;
  *(uint64_t *)ip = (uint64_t)Channel.clocktime; ip += 2;
  *(float *)ip++ = (float)Channel.spectrum.noise_bw;
  *(float *)ip++ = (float)Frontend.rf_atten;
  *(float *)ip++ = (float)Frontend.rf_gain;
  *(float *)ip++ = (float)Frontend.rf_level_cal;
  *(float *)ip++ = (float)power2dB(Frontend.if_power);
  *(float *)ip++ = s_n0;
  *ip++ = s_zoom;

  double const spec_base = (Channel.spectrum.step != 0.0) ? Channel.spectrum.base : -150.0;
  double const spec_step = (Channel.spectrum.step != 0.0) ? Channel.spectrum.step :   0.5;
  *(float *)ip++ = (float)spec_base;
  *(float *)ip++ = (float)spec_step;

  int header_size = (int)((uint8_t *)ip - output_buffer);
  int length = (int)((PKTSIZE - header_size) / sizeof(float));

  uint8_t const *scan = buffer + 1;
  uint8_t const *end = buffer + rx_length;
  int found_demod = -1, found_bin_byte_len = 0, found_bin_data_len = 0;
  while (scan < end) {
    uint8_t t = *scan++;
    if (t == EOL || scan >= end) break;
    unsigned int optlen = *scan++;
    if (optlen & 0x80) {
      int n = optlen & 0x7f;
      optlen = 0;
      while (n > 0 && scan < end) {
        optlen = (optlen << 8) | *scan++;
        n--;
      }
    }
    if (t == DEMOD_TYPE && scan + optlen <= end)
      found_demod = decode_int(scan, optlen);
    else if (t == BIN_BYTE_DATA)
      found_bin_byte_len = (int)optlen;
    else if (t == BIN_DATA)
      found_bin_data_len = (int)optlen;
    scan += optlen;
  }

  int npower = -1;
  if ((found_demod == SPECT_DEMOD || found_demod == SPECT2_DEMOD)
      && (found_bin_byte_len > 0 || found_bin_data_len > 0)) {
    npower = extract_powers(powers, length, &time_val, &r_freq, &r_bin_bw,
                            sp->ssrc + 1, buffer + 1, rx_length - 1, sp);
  }
  if (npower < 0) {
    int use_bins = (s_bins > 0) ? (int)s_bins : length;
    if (use_bins > length) use_bins = length;
    if (use_bins <= 0) return;
    for (int i = 0; i < use_bins; i++) powers[i] = 128.0f;
    npower = use_bins;
  }

  int dec = atomic_load_explicit(&sp->bin_decimate, memory_order_relaxed);
  if (dec != 2 && dec != 4)
    dec = 1;

  uint8_t *fp = (uint8_t *)ip;
  if (dec > 1 && npower >= dec) {
    int out_bins = npower / dec;
    *hdr_bins = htonl((uint32_t)out_bins);
    *hdr_bw = htonl((uint32_t)(s_bw * (uint32_t)dec));
    for (int i = 0; i < out_bins; i++) {
      float mx = powers[i * dec];
      for (int j = 1; j < dec; j++) {
        if (powers[i * dec + j] > mx)
          mx = powers[i * dec + j];
      }
      *fp++ = (uint8_t)roundf(mx);
    }
  } else {
    *hdr_bins = htonl((uint32_t)npower);
    for (int i = 0; i < npower; i++)
      *fp++ = (uint8_t)roundf(powers[i]);
  }

  send_ws_binary_compressed(sp, output_buffer, (size_t)(fp - output_buffer));
}

/*
 * Decode an even-SSRC audio/radio STATUS packet from radiod, advance pending
 * COMMAND_TAG barriers and retries, mirror settled backend parameters onto
 * Session, and emit an authoritative RTP 0x46 TLV frame to the browser.
 * Inputs:  sp - session; buffer/rx_length - raw STATUS packet; pkt_seq - monotonic seq
 * Outputs: updates Frontend/Channel/Session, wakes audio_thread if dest_socket is set,
 *          and enqueues an RTP 0x46 binary WS frame
 */
static void process_status_packet(struct session *sp, uint8_t *buffer, int rx_length, uint64_t pkt_seq) {
  uint8_t output_buffer[PKTSIZE];
  const uint8_t *status = buffer + 1;
  int const status_len = rx_length - 1;
  bool have_shift = find_status_tlv(status, status_len, SHIFT_FREQUENCY, NULL) != NULL;
  unsigned int agc_enable_len = 0;
  const uint8_t *agc_enable_tlv = find_status_tlv(status, status_len, AGC_ENABLE, &agc_enable_len);
  Channel.preset[0] = '\0';
  Channel.tune.freq = NAN;
  decode_radio_status(&Frontend, &Channel, buffer + 1, rx_length - 1);

  pending_cmd_process_all(sp, pkt_seq);

  pthread_mutex_lock(&sp->state_mutex);
  bool const startup_quiet = (sp->startup_quiet_until_ms != 0 && now_ms() < sp->startup_quiet_until_ms);
  if (!startup_quiet)
    sp->startup_quiet_until_ms = 0;

  bool const mode_in_flight     = startup_quiet || sp->pending_cmds[CMD_MODE].pending;
  bool const freq_in_flight     = mode_in_flight || sp->pending_cmds[CMD_FREQ].pending;
  bool const shift_in_flight    = mode_in_flight || sp->pending_cmds[CMD_SHIFT].pending;
  bool const edges_in_flight    = mode_in_flight || sp->pending_cmds[CMD_EDGES].pending;
  bool const samprate_in_flight = mode_in_flight || sp->pending_cmds[CMD_SAMPRATE].pending;
  bool const filter2_in_flight  = mode_in_flight || sp->pending_cmds[CMD_FILTER2].pending;
  bool const report_agc = !mode_in_flight && agc_enable_tlv && agc_enable_len <= 1 &&
                          agc_mode_supported(Channel.preset);
  uint32_t const mode_tag = sp->pending_cmds[CMD_MODE].tag;
  sp->agc_controls_ready = report_agc;

  if (!mode_in_flight && Channel.preset[0] != '\0'
      && strcasecmp(sp->requested_preset, Channel.preset) != 0) {
    strlcpy(sp->requested_preset, Channel.preset, sizeof(sp->requested_preset));
    if (debug_tag || debug_mode)
      fprintf(stderr, "SSRC %u: adopting backend mode '%s'\n", sp->ssrc, Channel.preset);
  }

  if (have_shift && !shift_in_flight && isfinite(Channel.tune.shift)) {
    if (isnan(sp->shift) || sp->shift != Channel.tune.shift) {
      sp->shift = Channel.tune.shift;
      if (verbose)
        fprintf(stderr, "SSRC %u: received shift %.6f Hz\n", sp->ssrc, sp->shift);
    }
  }

  double n0 = 0.0;
  if (extract_noise(&n0, buffer + 1, rx_length - 1) == 0)
    sp->noise_density_audio = n0;
  double noise_audio = sp->noise_density_audio;

  if (!freq_in_flight && isfinite(Channel.tune.freq)) {
    const double FREQ_EPS_HZ = 0.5;
    if (fabs(Channel.tune.freq - (double)sp->frequency) > FREQ_EPS_HZ) {
      if (verbose || debug_tag)
        fprintf(stderr, "SSRC %u: adopting backend freq %.3f kHz (was %.3f kHz)\n",
                sp->ssrc, Channel.tune.freq * 0.001, sp->frequency * 0.001);
      sp->frequency = (uint32_t)lround(Channel.tune.freq);
    }
  }

  bool send_desc = !sp->once;
  sp->once = true;
  pthread_mutex_unlock(&sp->state_mutex);

  if (!freq_in_flight && isfinite(Channel.tune.freq) &&
      Channel.tune.freq > 0 && Channel.tune.freq <= UINT32_MAX)
    freedv_follow_frequency(sp, (uint32_t)lround(Channel.tune.freq));

  pthread_mutex_lock(&output_dest_socket_mutex);
  if (Channel.output.dest_socket.sa_family != 0)
    pthread_cond_broadcast(&output_dest_socket_cond);
  pthread_mutex_unlock(&output_dest_socket_mutex);

  struct rtp_header rtp;
  memset(&rtp, 0, sizeof(rtp));
  rtp.type = WS_RTP_TYPE_STATUS;
  rtp.version = RTP_VERS;
  rtp.ssrc = sp->ssrc;
  rtp.marker = true;
  rtp.seq = rtp_seq++;

  uint8_t *bp = (uint8_t *)hton_rtp((char *)output_buffer, &rtp);
  encode_float(&bp, BASEBAND_POWER, Channel.sig.bb_power);
  if (!freq_in_flight && isfinite(Channel.tune.freq))
    encode_double(&bp, RADIO_FREQUENCY, Channel.tune.freq);
  if (have_shift && !shift_in_flight && isfinite(Channel.tune.shift))
    encode_double(&bp, SHIFT_FREQUENCY, Channel.tune.shift);
  if (!mode_in_flight && Channel.preset[0] != '\0')
    encode_string(&bp, PRESET, Channel.preset, strlen(Channel.preset));
  if (report_agc) {
    // A PRESET command can reset AGC even if the mode name did not change.
    encode_int32(&bp, COMMAND_TAG, mode_tag);
    encode_bool(&bp, AGC_ENABLE, decode_bool(agc_enable_tlv, agc_enable_len));
    for (size_t i = 0; i < sizeof(agc_parameters) / sizeof(agc_parameters[0]); i++) {
      enum status_type field = agc_parameters[i].field;
      unsigned int len;
      const uint8_t *value = find_status_tlv(status, status_len, field, &len);
      if (value && len <= sizeof(float))
        encode_string(&bp, field, value, len);
    }
  }
  if (!edges_in_flight) {
    encode_float(&bp, LOW_EDGE, Channel.filter.min_IF);
    encode_float(&bp, HIGH_EDGE, Channel.filter.max_IF);
  }
  if (!samprate_in_flight)
    encode_int(&bp, OUTPUT_SAMPRATE, Channel.output.samprate);
  encode_int(&bp, OUTPUT_CHANNELS, Channel.output.channels);
  encode_int(&bp, OUTPUT_ENCODING, Channel.output.encoding);
  if (!filter2_in_flight)
    encode_int(&bp, FILTER2, Channel.filter2.blocking);
  encode_int(&bp, FILTER_BLOCKSIZE, Frontend.L);
  if (send_desc) {
    const char *desc = description_override ? description_override : Frontend.description;
    encode_string(&bp, DESCRIPTION, desc, strlen(desc));
  }
  encode_int32(&bp, INPUT_SAMPRATE, (uint32_t)round(fabs(Frontend.samprate)));
  encode_int64(&bp, INPUT_SAMPLES, (uint64_t)Frontend.samples);
  encode_int64(&bp, GPS_TIME, (uint64_t)Channel.clocktime);
  encode_float(&bp, IF_POWER, power2dB(Frontend.if_power));
  encode_float(&bp, NOISE_DENSITY, noise_audio);
  encode_int64(&bp, AD_OVER, (uint64_t)Frontend.overranges);
  encode_int64(&bp, SAMPLES_SINCE_OVER, (uint64_t)Frontend.samp_since_over);
  encode_float(&bp, RF_ATTEN, Frontend.rf_atten);
  encode_float(&bp, RF_GAIN, Frontend.rf_gain);
  encode_bool(&bp, RF_AGC, (bool)Frontend.rf_agc);
  encode_float(&bp, RF_LEVEL_CAL, Frontend.rf_level_cal);
  encode_float(&bp, NOISE_BW, Channel.spectrum.noise_bw);

  send_ws_binary_compressed(sp, output_buffer, (size_t)(bp - output_buffer));
}

/*
 * Consumer thread for status_queue[]: pops queued radiod STATUS packets and
 * routes odd SSRC packets to process_spectrum_packet() and even SSRC packets
 * to process_status_packet().
 * Inputs:  arg - (struct session *)
 * Outputs: drives spectrum and status WS frame generation until shutdown; returns NULL
 */
static void *ctrl_thread(void *arg) {
  struct session *sp = (struct session *)arg;
  uint8_t buffer[PKTSIZE / sizeof(float)];

  if (run_with_realtime)
    set_realtime();

  while (sp->running) {
    pthread_mutex_lock(&status_queue_mutex);
    while (status_queue_count == 0 && sp->running)
      pthread_cond_wait(&status_queue_cond, &status_queue_mutex);
    if (!sp->running) {
      pthread_mutex_unlock(&status_queue_mutex);
      break;
    }
    struct status_queue_entry *e = &status_queue[status_queue_tail];
    int rx_length = e->rx_length;
    uint32_t ssrc = e->ssrc;
    uint64_t pkt_seq = e->seq;
    memcpy(buffer, e->buffer, (size_t)rx_length);
    status_queue_tail = (status_queue_tail + 1) % STATUS_QUEUE_SIZE;
    status_queue_count--;
    pthread_mutex_unlock(&status_queue_mutex);

    if (ssrc == sp->ssrc + 1)
      process_spectrum_packet(sp, buffer, rx_length);
    else if (ssrc == sp->ssrc)
      process_status_packet(sp, buffer, rx_length, pkt_seq);
  }
  return NULL;
}

/*
 * Wait for radiod to advertise OUTPUT_DATA_DEST_SOCKET, join the audio RTP
 * multicast group, and forward raw PCM/Opus RTP frames matching Session.ssrc
 * to the browser whenever audio_active is enabled.
 * Inputs:  arg - (struct session *)
 * Outputs: opens Input_fd and enqueues raw audio RTP binary WS frames; returns NULL
 */
static void *audio_thread(void *arg) {
  struct session *sp = (struct session *)arg;
  struct packet *pkt = malloc(sizeof(*pkt));
  if (!pkt)
    return NULL;

  /* Wait for radiod to report audio multicast dest_socket */
  while (sp->running) {
    pthread_mutex_lock(&output_dest_socket_mutex);
    while (Channel.output.dest_socket.sa_family == 0 && sp->running)
      pthread_cond_wait(&output_dest_socket_cond, &output_dest_socket_mutex);
    if (!sp->running) {
      pthread_mutex_unlock(&output_dest_socket_mutex);
      free(pkt);
      return NULL;
    }
    if (Input_fd == -1) {
      Input_fd = listen_mcast(NULL, &Channel.output.dest_socket, NULL);
      if (Input_fd != -1) {
        int rcv = 256 * 1024;
        (void)setsockopt(Input_fd, SOL_SOCKET, SO_RCVBUF, &rcv, sizeof(rcv));
        struct timeval tv = { .tv_sec = 1, .tv_usec = 0 };
        (void)setsockopt(Input_fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
      }
    }
    pthread_mutex_unlock(&output_dest_socket_mutex);
    if (Input_fd != -1)
      break;
    usleep(500000);
  }

  while (sp->running) {
    struct sockaddr_storage sender;
    socklen_t socksize = sizeof(sender);
    ssize_t size = recvfrom(Input_fd, &pkt->content, sizeof(pkt->content), 0,
                            (struct sockaddr *)&sender, &socksize);
    if (size == -1) {
      if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)
        continue;
      if (sp->running)
        perror("recvfrom(audio)");
      usleep(1000);
      continue;
    }
    if (size <= RTP_MIN_SIZE)
      continue;

    size_t header_size = RTP_MIN_SIZE + 4 * (pkt->content[0] & 15);
    if ((pkt->content[0] >> 6) != RTP_VERS || header_size >= (size_t)size)
      continue;
    if (pkt->content[0] & 0x10) {
      if ((size_t)size - header_size < 4)
        continue;
      const size_t words = (pkt->content[header_size + 2] << 8) | pkt->content[header_size + 3];
      header_size += 4 + 4 * words;
      if (header_size >= (size_t)size)
        continue;
    }

    uint8_t const *dp = ntoh_rtp(&pkt->rtp, pkt->content);
    pkt->data = dp;
    pkt->len = size - (dp - pkt->content);
    if (pkt->rtp.pad) {
      const uint8_t padding = dp[pkt->len - 1];
      if (!padding || padding >= pkt->len)
        continue;
      pkt->len -= padding;
    }

    if (pkt->rtp.ssrc && pkt->rtp.ssrc == atomic_load(&sp->freedv_ssrc))
      receive_freedv(sp, pkt);
    else if (pkt->rtp.ssrc == sp->ssrc && sp->audio_active &&
        pkt->rtp.type != WS_RTP_TYPE_STATUS &&
        pkt->rtp.type != WS_RTP_TYPE_SPECTRUM &&
        pkt->rtp.type != WS_RTP_TYPE_FREEDV)
      send_ws_binary(sp, pkt->content, (size_t)size);
  }

  free(pkt);
  return NULL;
}

/* ============================================================================
 * 9. WebSocket Client Command Dispatcher
 *
 * Parses single-letter colon-delimited text commands sent from html/radio.js
 * and html/spectrum.js (S, A, O, F, M, T/t, e/E, Z, R, g, w, v, Y, X) and
 * translates them into local geometry updates or radiod UDP control commands.
 * ============================================================================ */

/*
 * Stop and join spectrum_thread if running, then instruct radiod to halt the
 * spectrum stream on sp->ssrc + 1.
 * Inputs:  sp - session
 * Outputs: clears sp->spectrum_active, joins sp->spectrum_task, stops radiod spectrum
 */
static void stop_spectrum_if_running(struct session *sp) {
  pthread_t to_join = 0;
  pthread_mutex_lock(&sp->spectrum_mutex);
  if (sp->spectrum_active) {
    sp->spectrum_active = false;
    to_join = sp->spectrum_task;
  }
  pthread_mutex_unlock(&sp->spectrum_mutex);
  if (to_join)
    pthread_join(to_join, NULL);
  stop_spectrum_stream(sp);
}

/*
 * Parse and execute a colon-delimited WebSocket text command from the browser,
 * including the AGC and DV command families.
 * Inputs:  sp - session; tmp - mutable NUL-terminated command string (tokenized in place)
 * Outputs: updates local session geometry/flags, sends WS text replies (S:/ZSIZE:),
 *          and/or dispatches UDP control commands to radiod
 */
static void handle_ws_message(struct session *sp, char *tmp) {
  if (strncmp(tmp, "AGC:", 4) == 0) {
    tmp += 4;
    char *id = strsep(&tmp, ":");
    if (!tmp || !*id || strlen(id) > 10 || id[strspn(id, "0123456789")] != '\0')
      return;
    const char *error = control_set_agc(sp, tmp);
    if (error) {
      char reply[128];
      snprintf(reply, sizeof(reply), "AGC:%s:%s", id, error);
      send_ws_text(sp, reply);
    }
    return;
  }
  if (strncmp(tmp, "DV:", 3) == 0) {
    control_freedv(sp, tmp + 3);
    return;
  }
  char *saveptr = NULL;
  char *token = strtok_r(tmp, ":", &saveptr);
  if (!token || strlen(token) != 1)
    return;

  switch (*token) {
    case 'S':
    case 's': {
      char *param = strtok_r(NULL, ":", &saveptr);
      char sbuf[24];
      snprintf(sbuf, sizeof(sbuf), "S:%u", sp->ssrc);
      send_ws_text(sp, sbuf);

      if (param && strcasecmp(param, "STOP") == 0) {
        sp->spectrum_requested_by_client = false;
        stop_spectrum_if_running(sp);
        if (verbose)
          fprintf(stderr, "SSRC %u: spectrum stop requested by client\n", sp->ssrc);
        break;
      }

      pthread_mutex_lock(&sp->spectrum_mutex);
      bool already = sp->spectrum_active;
      if (!already) {
        sp->spectrum_requested_by_client = true;
        sp->spectrum_active = true;
        if (pthread_create(&sp->spectrum_task, NULL, spectrum_thread, sp) != 0) {
          perror("pthread_create: spectrum_thread");
          sp->spectrum_active = false;
        } else {
          char tname[16];
          snprintf(tname, sizeof(tname), "spec_%u", sp->ssrc + 1);
          pthread_setname_np(sp->spectrum_task, tname);
        }
      }
      pthread_mutex_unlock(&sp->spectrum_mutex);
      break;
    }

    case 'A':
    case 'a':
      token = strtok_r(NULL, ":", &saveptr);
      if (token && strcmp(token, "START") == 0)
        sp->audio_active = true;
      else if (token && strcmp(token, "STOP") == 0)
        sp->audio_active = false;
      break;

    case 'H':
      token = strtok_r(NULL, ":", &saveptr);
      if (token && strcmp(token, "START") == 0) {
        start_hfdl(sp, strtok_r(NULL, ":", &saveptr));
      } else if (token && strcmp(token, "STOP") == 0) {
        pthread_mutex_lock(&sp->hfdl_mutex);
        stop_hfdl(sp);
        pthread_mutex_unlock(&sp->hfdl_mutex);
      }
      break;

    case 'O':
    case 'o':
      token = strtok_r(NULL, ":", &saveptr);
      if (token && strcasecmp(token, "OPUS") == 0) {
        pthread_mutex_lock(&sp->state_mutex);
        sp->opus_active = true;
        pthread_mutex_unlock(&sp->state_mutex);
        control_set_encoding(sp, true);
      } else if (token && strcasecmp(token, "PCM") == 0) {
        pthread_mutex_lock(&sp->state_mutex);
        sp->opus_active = false;
        pthread_mutex_unlock(&sp->state_mutex);
        control_set_encoding(sp, false);
      }
      break;

    case 'e': {
      char *low = strtok_r(NULL, ":", &saveptr);
      char *high = strtok_r(NULL, ":", &saveptr);
      if (low && high)
        control_set_filter_edges_throttled(sp, low, high, false);
      break;
    }

    case 'E': {
      char *low = strtok_r(NULL, ":", &saveptr);
      char *high = strtok_r(NULL, ":", &saveptr);
      if (low && high)
        control_set_filter_edges_throttled(sp, low, high, true);
      break;
    }

    case 'g':
    case 'G': {
      char *avg = strtok_r(NULL, ":", &saveptr);
      if (avg)
        control_set_spectrum_average(sp, avg);
      break;
    }

    case 'w':
    case 'W': {
      char *type = strtok_r(NULL, ":", &saveptr);
      char *param = strtok_r(NULL, ":", &saveptr);
      if (type)
        control_set_window_type(sp, type, param ? param : "");
      break;
    }

    case 'v':
    case 'V': {
      char *ov = strtok_r(NULL, ":", &saveptr);
      if (ov)
        control_set_spectrum_overlap(sp, ov);
      break;
    }

    case 'Y':
    case 'y': {
      char *rate = strtok_r(NULL, ":", &saveptr);
      if (rate)
        control_set_samprate_ex(sp, rate, false);
      break;
    }

    case 'X':
    case 'x': {
      char *idx = strtok_r(NULL, ":", &saveptr);
      if (idx)
        control_set_filter2_ex(sp, idx, false);
      break;
    }

    case 'F':
    case 'f': {
      uint32_t new_freq = (uint32_t)lround(fabs(strtod(&tmp[2], NULL) * 1000.0));
      pthread_mutex_lock(&sp->state_mutex);
      sp->frequency = new_freq;
      int32_t span = (int32_t)(sp->bin_width * sp->bins);
      int32_t min_f = (int32_t)sp->center_frequency - (span / 2);
      int32_t max_f = (int32_t)sp->center_frequency + (span / 2);
      int32_t edge_outside = 50 * (int32_t)sp->bin_width;
      int32_t edge_margin = 30 * (int32_t)sp->bin_width;
      if ((int32_t)sp->frequency < min_f + edge_margin) {
        if ((min_f + edge_margin) - (int32_t)sp->frequency <= edge_outside) {
          int32_t shift = ((min_f + edge_margin - (int32_t)sp->frequency + (int32_t)sp->bin_width - 1) / (int32_t)sp->bin_width);
          sp->center_frequency -= (uint32_t)(shift * (int32_t)sp->bin_width);
        } else {
          sp->center_frequency = sp->frequency;
        }
      } else if ((int32_t)sp->frequency > max_f - edge_margin) {
        if ((int32_t)sp->frequency - (max_f - edge_margin) <= edge_outside) {
          int32_t shift = (((int32_t)sp->frequency - (max_f - edge_margin) + (int32_t)sp->bin_width - 1) / (int32_t)sp->bin_width);
          sp->center_frequency += (uint32_t)(shift * (int32_t)sp->bin_width);
        } else {
          sp->center_frequency = sp->frequency;
        }
      }
      check_frequency(sp);
      sp->startup_quiet_until_ms = 0;
      pthread_mutex_unlock(&sp->state_mutex);
      control_set_frequency_ex(sp, &tmp[2], false);
      break;
    }

    case 'M':
    case 'm':
      control_set_mode_ex(sp, &tmp[2], false);
      break;

    case 'T':
    case 't':
      control_set_shift_ex(sp, &tmp[2], false);
      break;

    case 'R':
    case 'r': {
      char *endptr = NULL;
      long v = strtol(&tmp[2], &endptr, 10);
      if (&tmp[2] != endptr && v > 0) {
        pthread_mutex_lock(&sp->spectrum_mutex);
        sp->spectrum_poll_us = (useconds_t)(v * 1000L);
        pthread_mutex_unlock(&sp->spectrum_mutex);
      }
      break;
    }

    case 'B':
    case 'b': {
      char *val = strtok_r(NULL, ":", &saveptr);
      if (val) {
        char *endptr = NULL;
        long v = strtol(val, &endptr, 10);
        if (val != endptr && (v == 1 || v == 2 || v == 4)) {
          atomic_store_explicit(&sp->bin_decimate, (int)v, memory_order_relaxed);
          if (verbose)
            fprintf(stderr, "SSRC %u: bin_decimate=%ld\n", sp->ssrc, v);
        }
      }
      break;
    }

    case 'K':
    case 'k': {
      char *val = strtok_r(NULL, ":", &saveptr);
      if (val) {
        char *endptr = NULL;
        long v = strtol(val, &endptr, 10);
        if (val != endptr && (v == 0 || (v >= 6000 && v <= 128000))) {
          atomic_store_explicit(&sp->opus_bitrate, (int)v, memory_order_relaxed);
          pthread_mutex_lock(&sp->state_mutex);
          bool use_opus = sp->opus_active;
          pthread_mutex_unlock(&sp->state_mutex);
          if (use_opus)
            control_set_encoding(sp, true);
          if (verbose)
            fprintf(stderr, "SSRC %u: opus_bitrate=%ld\n", sp->ssrc, v);
        }
      }
      break;
    }

    case 'C':
    case 'c': {
      char *val = strtok_r(NULL, ":", &saveptr);
      if (val) {
        bool enable = (atoi(val) != 0) && ws_deflate_active();
        atomic_store_explicit(&sp->ws_compress_enabled, enable, memory_order_relaxed);
        if (verbose)
          fprintf(stderr, "SSRC %u: ws_compress_enabled=%d (deflate_negotiated=%d)\n",
                  sp->ssrc, enable ? 1 : 0, ws_deflate_active() ? 1 : 0);
      }
      break;
    }

    case 'D':
    case 'd': {
      char *val = strtok_r(NULL, ":", &saveptr);
      if (val) {
        char *endptr = NULL;
        long v = strtol(val, &endptr, 10);
        if (val != endptr && v >= 0 && v <= 5) {
          atomic_store_explicit(&sp->opus_maxdelay, (int)v, memory_order_relaxed);
          pthread_mutex_lock(&sp->state_mutex);
          bool use_opus = sp->opus_active;
          pthread_mutex_unlock(&sp->state_mutex);
          if (use_opus)
            control_set_encoding(sp, true);
          if (verbose)
            fprintf(stderr, "SSRC %u: opus_maxdelay=%ld\n", sp->ssrc, v);
        }
      }
      break;
    }

    case 'Z':
    case 'z': {
      token = strtok_r(NULL, ":", &saveptr);
      if (token && strcmp(token, "+") == 0) {
        pthread_mutex_lock(&sp->spectrum_mutex);
        pthread_mutex_lock(&sp->state_mutex);
        zoom(sp, 1);
        check_frequency(sp);
        pthread_mutex_unlock(&sp->state_mutex);
        pthread_mutex_unlock(&sp->spectrum_mutex);
      } else if (token && strcmp(token, "-") == 0) {
        pthread_mutex_lock(&sp->spectrum_mutex);
        pthread_mutex_lock(&sp->state_mutex);
        zoom(sp, -1);
        check_frequency(sp);
        pthread_mutex_unlock(&sp->state_mutex);
        pthread_mutex_unlock(&sp->spectrum_mutex);
      } else if (token && strcmp(token, "c") == 0) {
        token = strtok_r(NULL, ":", &saveptr);
        double center_copy = 0;
        int bins_copy = 0;
        double bw_copy = 0;
        pthread_mutex_lock(&sp->spectrum_mutex);
        pthread_mutex_lock(&sp->state_mutex);
        if (token) {
          char *endptr = NULL;
          double f = strtod(token, &endptr) * 1000.0;
          if (token != endptr)
            sp->center_frequency = (uint32_t)llround(fabs(f));
        }
        adjust_center_within_bounds(sp);
        center_copy = sp->center_frequency;
        bins_copy = sp->bins;
        bw_copy = sp->bin_width;
        pthread_mutex_unlock(&sp->state_mutex);
        pthread_mutex_unlock(&sp->spectrum_mutex);
        control_get_powers(sp, center_copy, bins_copy, bw_copy);
        control_poll_ssrc(sp->ssrc);
      } else if (token && strcmp(token, "SIZE") == 0) {
        int table_size = (int)(sizeof(zoom_table) / sizeof(zoom_table[0]));
        char resp[24];
        snprintf(resp, sizeof(resp), "ZSIZE:%d", table_size);
        send_ws_text(sp, resp);
      } else {
        char *endptr = NULL;
        long zl = strtol(&tmp[2], &endptr, 10);
        if (&tmp[2] != endptr) {
          pthread_mutex_lock(&sp->spectrum_mutex);
          pthread_mutex_lock(&sp->state_mutex);
          zoom_to(sp, (int)zl);
          check_frequency(sp);
          pthread_mutex_unlock(&sp->state_mutex);
          pthread_mutex_unlock(&sp->spectrum_mutex);
        }
      }
      break;
    }

    default:
      break;
  }
}

/* ============================================================================
 * 10. Multicast Socket Initialization & Audio Destination Derivation
 *
 * Derives the audio multicast destination (-D or <status-base>-pcm.local:5004),
 * resolves the radiod status multicast group (-m, default hf.local:5006), and
 * opens Status_fd (256 KiB receive buffer, 1 s recv timeout) and Ctl_fd.
 * ============================================================================ */

/*
 * Compute the audio RTP multicast destination (Data_dest_socket) from -D or by
 * deriving <status-base>-pcm.local:5004 from the status multicast hostname.
 * Inputs:  data_name - optional explicit -D hostname; status_name - -m status hostname
 * Outputs: populates Data_dest_socket (IPv4 multicast addr + DEFAULT_RTP_PORT)
 */
static void set_data_dest(char const *data_name, char const *status_name) {
  char name[256];
  if (data_name && data_name[0] != '\0') {
    snprintf(name, sizeof(name), "%s", data_name);
  } else {
    char base[256];
    snprintf(base, sizeof(base), "%s", status_name);
    size_t len = strlen(base);
    if (len > 6 && strcasecmp(base + len - 6, ".local") == 0)
      base[len -= 6] = '\0';
    if (len > 7 && strcasecmp(base + len - 7, "-status") == 0)
      base[len -= 7] = '\0';
    snprintf(name, sizeof(name), "%s-pcm.local", base);
  }
  struct sockaddr_in *sin = (struct sockaddr_in *)&Data_dest_socket;
  memset(&Data_dest_socket, 0, sizeof(Data_dest_socket));
  sin->sin_family = AF_INET;
  sin->sin_addr.s_addr = htonl(make_maddr(name));
  sin->sin_port = htons(DEFAULT_RTP_PORT);
  char addr[INET_ADDRSTRLEN];
  inet_ntop(AF_INET, &sin->sin_addr, addr, sizeof(addr));
  fprintf(stderr, "audio: asking radiod to send to %s (%s:%u)\n", name, addr, DEFAULT_RTP_PORT);
}

/*
 * Resolve the radiod status multicast address and open Status_fd (listen) and
 * Ctl_fd (command send), retrying every 2 s until success, ConnTimeoutSeconds,
 * or session shutdown.
 * Inputs:  multicast_group - radiod status hostname/address (e.g. "web.local")
 * Outputs: populates Metadata_dest_socket, Status_fd, Ctl_fd; returns EX_OK or EX_IOERR
 */
static int init_mcast_sockets(const char *multicast_group) {
  time_t start = time(NULL);

  for (;;) {
    if (!Session.running)
      return EX_IOERR;
    resolve_mcast(multicast_group, &Metadata_dest_socket, DEFAULT_STAT_PORT,
                  stream_iface, sizeof(stream_iface), 0);
    Status_fd = listen_mcast(NULL, &Metadata_dest_socket, stream_iface);
    if (Status_fd != -1)
      break;
    if (ConnTimeoutSeconds > 0 && (int)(time(NULL) - start) >= ConnTimeoutSeconds) {
      fprintf(stderr, "Timed out (%ds) trying to listen to mcast status %s\n",
              ConnTimeoutSeconds, multicast_group);
      return EX_IOERR;
    }
    fprintf(stderr, "Can't listen to mcast status %s - retrying in 2s\n", multicast_group);
    sleep(2);
  }

  int rcv = 256 * 1024;
  (void)setsockopt(Status_fd, SOL_SOCKET, SO_RCVBUF, &rcv, sizeof(rcv));
  struct timeval tv = { .tv_sec = 1, .tv_usec = 0 };
  (void)setsockopt(Status_fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

  for (;;) {
    if (!Session.running)
      return EX_IOERR;
    Ctl_fd = connect_mcast(&Metadata_dest_socket, stream_iface, Mcast_ttl, IP_tos);
    if (Ctl_fd >= 0)
      break;
    if (ConnTimeoutSeconds > 0 && (int)(time(NULL) - start) >= ConnTimeoutSeconds) {
      fprintf(stderr, "Timed out (%ds) trying to connect control mcast\n", ConnTimeoutSeconds);
      return EX_IOERR;
    }
    fprintf(stderr, "connect to mcast control failed - retrying in 2s\n");
    sleep(2);
  }
  return EX_OK;
}

/* ============================================================================
 * 11. Single-Session Worker Entry Point
 *
 * Runs the full lifecycle for one accepted client socket (ws_fd):
 *   1. Performs the RFC 6455 HTTP Upgrade handshake before touching radiod.
 *   2. Allocates a random even/odd SSRC pair, joins multicast, and spawns all
 *      session threads.
 *   3. Reads WebSocket messages until Close/EOF/timeout/signal, stops the
 *      spectrum stream on radiod, closes ws_fd, and exits via _exit(0) so the
 *      kernel immediately reclaims all process resources.
 * ============================================================================ */

/*
 * SIGTERM/SIGINT signal handler that asks the active single-session loop to exit.
 * Inputs:  sig - signal number (unused)
 * Outputs: clears Session.running = 0
 */
static void on_term_signal(int sig) {
  (void)sig;
  Session.running = 0;
}

/*
 * Execute the complete single-client WebSocket session on an accepted TCP socket:
 * RFC 6455 handshake, SSRC allocation, multicast setup, background thread launch,
 * WebSocket receive loop, and clean radiod/socket teardown followed by _exit(0).
 * Inputs:  ws_fd - accepted client TCP socket (fd 0 under systemd Accept=yes);
 *          mcast - radiod status multicast address; data_name - optional -D override
 * Outputs: serves client until disconnect/error/signal; returns 0/EX_IOERR or calls _exit(0)
 */
static int run_single_session(int ws_fd, const char *mcast, const char *data_name) {
  /* Complete RFC 6455 handshake before joining multicast or allocating radiod channels */
  char client_ip[64] = "unknown";
  if (ws_handshake(ws_fd, 5000, client_ip, sizeof(client_ip)) != 0) {
    fprintf(stderr, "ka9q-web: WebSocket handshake failed (client=%s pid=%d)\n",
            client_ip, (int)getpid());
    close(ws_fd);
    return 0;
  }

  struct session *sp = &Session;
  memset(sp, 0, sizeof(*sp));
  sp->ws_fd = ws_fd;
  sp->running = 1;
  sp->ssrc = (arc4random() & 0x7ffffffeU);
  if (sp->ssrc == 0)
    sp->ssrc = START_SESSION_ID;

  sp->frequency = 10000000;
  sp->zoom_index = 6;
  sp->bins = zoom_table[6].bin_count;
  sp->bin_width = (uint32_t)zoom_table[6].bin_width;
  sp->shift = NAN;
  sp->bins_min_db = -120;
  sp->bins_max_db = 0;
  strlcpy(sp->requested_preset, "am", sizeof(sp->requested_preset));
  sp->spectrum_poll_us = default_spectrum_poll_us;
  atomic_store_explicit(&sp->ws_compress_enabled, ws_deflate_active(), memory_order_relaxed);
  atomic_store_explicit(&sp->opus_maxdelay, get_opus_maxdelay(), memory_order_relaxed);
  atomic_store_explicit(&sp->opus_bitrate, 0, memory_order_relaxed);
  atomic_store_explicit(&sp->bin_decimate, 1, memory_order_relaxed);

  pthread_mutex_init(&sp->spectrum_mutex, NULL);
  pthread_mutex_init(&sp->state_mutex, NULL);
  pthread_mutex_init(&sp->hfdl_mutex, NULL);
  pthread_mutex_init(&sp->freedv_mutex, NULL);
  sp->hfdl.input_fd = sp->hfdl.output_fd = -1;
  pthread_mutex_init(&sp->out_mutex, NULL);
  pthread_cond_init(&sp->out_cond, NULL);

  struct sigaction sa = { .sa_handler = on_term_signal };
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);

  set_data_dest(data_name, mcast);
  if (init_mcast_sockets(mcast) != EX_OK) {
    close(ws_fd);
    return EX_IOERR;
  }

  fprintf(stderr, "ka9q-web v%s: session started (client=%s pid=%d ssrc=%u/%u deflate=%s opus_maxdelay=%d)\n",
          webserver_version, client_ip, (int)getpid(), sp->ssrc, sp->ssrc + 1,
          ws_deflate_active() ? "on" : "off", get_opus_maxdelay());

  control_set_spectrum_average(sp, "10");
  init_control(sp);

  pthread_t ctrl_task = 0, status_reader_task = 0, audio_task = 0;
  pthread_t lifetime_task = 0, ping_task = 0;

  if (pthread_create(&sp->writer_task, NULL, ws_writer_thread, sp) == 0)
    pthread_setname_np(sp->writer_task, "ws_writer");
  if (pthread_create(&ctrl_task, NULL, ctrl_thread, sp) == 0)
    pthread_setname_np(ctrl_task, "ctrl");
  if (pthread_create(&status_reader_task, NULL, status_reader_thread, sp) == 0)
    pthread_setname_np(status_reader_task, "status_reader");
  if (pthread_create(&audio_task, NULL, audio_thread, sp) == 0)
    pthread_setname_np(audio_task, "audio");
  if (pthread_create(&lifetime_task, NULL, lifetime_refresh_thread, sp) == 0)
    pthread_setname_np(lifetime_task, "lifetime");
  if (pthread_create(&ping_task, NULL, ws_ping_thread, sp) == 0)
    pthread_setname_np(ping_task, "ws_ping");

  /* Main WebSocket read loop */
  uint8_t msgbuf[MAX_BINS + 1];
  while (sp->running) {
    uint8_t opcode = 0;
    size_t len = 0;
    int rc = ws_recv_message(ws_fd, &opcode, msgbuf, MAX_BINS, &len,
                             &sp->running, ws_pong_enqueue, sp);
    if (rc <= 0)
      break;
    if (opcode == WS_OP_TEXT && len > 0) {
      msgbuf[len] = '\0';
      if (verbose)
        fprintf(stderr, "ws recv (ssrc=%u): '%s'\n", sp->ssrc, (char *)msgbuf);
      handle_ws_message(sp, (char *)msgbuf);
    }
  }

  /* Clean teardown: stop spectrum stream on radiod and exit; kernel reclaims everything */
  request_session_shutdown(sp);
  pthread_mutex_lock(&sp->hfdl_mutex);
  stop_hfdl(sp);
  pthread_mutex_unlock(&sp->hfdl_mutex);
  control_freedv(sp, "STOP");
  stop_spectrum_if_running(sp);
  if (ws_fd >= 0)
    close(ws_fd);
  ws_cleanup();
  fprintf(stderr, "ka9q-web: session ended (client=%s pid=%d ssrc=%u)\n",
          client_ip, (int)getpid(), sp->ssrc);
  _exit(0);
}

/* ============================================================================
 * 12. Standalone Fork-Per-Connection Listener (CLI / Local Debug Mode)
 *
 * Used when ka9q-web is launched interactively from a terminal rather than by
 * systemd Accept=yes. Listens on [bind_addr]:port (default 127.0.0.1:8082),
 * enforces max_clients (default 5), reaps exited children, and forks one
 * isolated run_single_session() worker process per accepted connection.
 * ============================================================================ */

/*
 * Check whether fd is an already-connected socket (used to detect systemd
 * Accept=yes socket activation on STDIN_FILENO).
 * Inputs:  fd - file descriptor to probe via getpeername()
 * Outputs: returns true if fd has a connected peer socket; false otherwise
 */
static bool fd_is_connected_socket(int fd) {
  struct sockaddr_storage peer;
  socklen_t len = sizeof(peer);
  return getpeername(fd, (struct sockaddr *)&peer, &len) == 0;
}

/*
 * Standalone TCP listener for interactive CLI debugging: binds [bind_addr]:port,
 * enforces max_clients, reaps exited children, and forks one isolated
 * run_single_session() child process per accepted connection.
 * Inputs:  bind_addr/port_str - listen address and port; max_clients - concurrency cap;
 *          mcast/data_name - radiod multicast arguments forwarded to each child
 * Outputs: runs accept loop indefinitely; returns EX_USAGE/EX_OSERR on setup failure
 */
static int run_standalone_listener(const char *bind_addr, const char *port_str,
                                   int max_clients, const char *mcast, const char *data_name) {
  int port = atoi(port_str);
  if (port <= 0 || port > 65535) {
    fprintf(stderr, "Invalid port: %s\n", port_str);
    return EX_USAGE;
  }

  int lfd = socket(AF_INET6, SOCK_STREAM, 0);
  if (lfd < 0) {
    perror("socket");
    return EX_OSERR;
  }
  int one = 1, zero = 0;
  (void)setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  (void)setsockopt(lfd, IPPROTO_IPV6, IPV6_V6ONLY, &zero, sizeof(zero));

  struct sockaddr_in6 addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin6_family = AF_INET6;
  addr.sin6_port = htons((uint16_t)port);
  if (!bind_addr || strcmp(bind_addr, "::") == 0 || strcmp(bind_addr, "0.0.0.0") == 0) {
    addr.sin6_addr = in6addr_any;
  } else if (strcmp(bind_addr, "127.0.0.1") == 0 || strcmp(bind_addr, "localhost") == 0) {
    /* IPv4-mapped loopback ::ffff:127.0.0.1 */
    struct in_addr in4;
    inet_pton(AF_INET, "127.0.0.1", &in4);
    addr.sin6_addr.s6_addr[10] = 0xff;
    addr.sin6_addr.s6_addr[11] = 0xff;
    memcpy(&addr.sin6_addr.s6_addr[12], &in4.s_addr, 4);
  } else if (inet_pton(AF_INET6, bind_addr, &addr.sin6_addr) != 1) {
    struct in_addr in4;
    if (inet_pton(AF_INET, bind_addr, &in4) != 1) {
      fprintf(stderr, "Invalid bind address: %s\n", bind_addr);
      close(lfd);
      return EX_USAGE;
    }
    addr.sin6_addr.s6_addr[10] = 0xff;
    addr.sin6_addr.s6_addr[11] = 0xff;
    memcpy(&addr.sin6_addr.s6_addr[12], &in4.s_addr, 4);
  }

  if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    perror("bind");
    close(lfd);
    return EX_OSERR;
  }
  if (listen(lfd, 16) != 0) {
    perror("listen");
    close(lfd);
    return EX_OSERR;
  }

  fprintf(stderr, "ka9q-web v%s: listening on [%s]:%d (fork-per-client, max=%d)\n",
          webserver_version, bind_addr ? bind_addr : "::", port, max_clients);

  int active_children = 0;
  for (;;) {
    /* Reap any exited session children */
    int status;
    while (waitpid(-1, &status, WNOHANG) > 0) {
      if (active_children > 0)
        active_children--;
    }

    struct pollfd pfd = { .fd = lfd, .events = POLLIN };
    int pr = poll(&pfd, 1, 500);
    if (pr <= 0)
      continue;

    int cfd = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
    if (cfd < 0)
      continue;

    /* Reap again right before enforcing max_clients */
    while (waitpid(-1, &status, WNOHANG) > 0) {
      if (active_children > 0)
        active_children--;
    }

    if (max_clients > 0 && active_children >= max_clients) {
      fprintf(stderr, "ka9q-web: rejecting connection (max clients %d reached)\n", max_clients);
      close(cfd);
      continue;
    }

    pid_t pid = fork();
    if (pid < 0) {
      perror("fork");
      close(cfd);
      continue;
    }
    if (pid == 0) {
      close(lfd);
      _exit(run_single_session(cfd, mcast, data_name));
    }
    close(cfd);
    active_children++;
  }
}

/* ============================================================================
 * 13. Program Entry Point (CLI Parsing & Execution Mode Auto-Detection)
 *
 * Parses command-line options and KA9Q_DEBUG* environment variables, ignores
 * SIGPIPE, and inspects STDIN_FILENO via getpeername():
 *   - Connected socket on fd 0 -> systemd Accept=yes single-session worker.
 *   - Otherwise                -> standalone fork-per-client listener (-p).
 * ============================================================================ */

/*
 * Program entry point: parses CLI flags and KA9Q_DEBUG* env vars, then either
 * serves a single systemd-activated client on stdin fd 0 or launches the
 * standalone fork-per-connection listener.
 * Inputs:  argc/argv - standard command-line arguments
 * Outputs: returns EX_OK/EX_USAGE/EX_IOERR/EX_OSERR (or exits via _exit(0) in worker)
 */
int main(int argc, char **argv) {
  const char *port = NULL;
  const char *bind_addr = "127.0.0.1";
  const char *mcast = "hf.local";
  const char *data_name = NULL;
  int max_clients = DEFAULT_STANDALONE_MAX_CLIENTS;
  App_path = argv[0];

  signal(SIGPIPE, SIG_IGN);
  openlog(App_path, LOG_PID | LOG_CONS, LOG_USER);
#ifdef GIT_COMMIT_INDEX
  syslog(LOG_INFO, "ka9q-web commit-index: %s (build)", GIT_COMMIT_INDEX);
#endif

  int c;
  while ((c = getopt(argc, argv, "b:c:d:D:p:m:hn:vrT:")) != -1) {
    switch (c) {
      case 'b': bind_addr = optarg; break;
      case 'c': max_clients = atoi(optarg); break;
      case 'd': /* static HTML dir now served by nginx; accepted for CLI compatibility */ break;
      case 'D': data_name = optarg; break;
      case 'p': port = optarg; break;
      case 'm': mcast = optarg; break;
      case 'n': description_override = optarg; break;
      case 'T':
        ConnTimeoutSeconds = atoi(optarg);
        if (ConnTimeoutSeconds < 0) ConnTimeoutSeconds = 0;
        break;
      case 'v': ++verbose; break;
      case 'r': run_with_realtime = true; break;
      case 'h':
      default:
        fprintf(stderr,
                "Usage: %s [-m status_mcast] [-D data_mcast] [-n description] [-r] [-v] [-T timeout]\n"
                "       Standalone debug mode: %s -p <port> [-b bind_addr] [-c max_clients] ...\n"
                "       (Under systemd Accept=yes, client socket is taken from stdin fd 0.)\n",
                App_path, App_path);
        return EX_USAGE;
    }
  }

  const char *e;
  if ((e = getenv("KA9Q_DEBUGSSRC")) && atoi(e)) debugSSRC = 1;
  if ((e = getenv("KA9Q_DEBUGSEND")) && atoi(e)) debug_send = 1;
  if ((e = getenv("KA9Q_DEBUG_WSPING")) && atoi(e)) debug_ws_ping = 1;
  if ((e = getenv("KA9Q_DEBUGMODE")) && atoi(e)) debug_mode = 1;
  if ((e = getenv("KA9Q_DEBUGTAG")) && atoi(e)) debug_tag = 1;

  if (fd_is_connected_socket(STDIN_FILENO)) {
    /* systemd Accept=yes (or socat/inetd) mode: handle this single client on fd 0 */
    return run_single_session(STDIN_FILENO, mcast, data_name);
  }

  if (!port)
    port = "8082";
  return run_standalone_listener(bind_addr, port, max_clients, mcast, data_name);
}
