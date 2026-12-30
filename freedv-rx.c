#include "freedv-rx.h"

#ifdef HAVE_FREEDV

#include <stdlib.h>

#include "freedv/decoder.h"
#include "rtp.h"

enum { MAX_SAMPLES = 2048, IDLE_MS = 1500 };

struct freedv_rx {
  struct decoder decoder;
  int rate;
  uint64_t packets;
  unsigned long last_packet;
  uint32_t next_timestamp;
  uint16_t next_sequence;
};

bool freedv_rx_available(void) { return true; }

struct freedv_rx *freedv_rx_open(bool (*output)(void *, const int16_t *, size_t), void *context) {
  struct freedv_rx *rx = calloc(1, sizeof(*rx));
  if (rx && !decoder_open(&rx->decoder, output, context)) {
    freedv_rx_close(rx);
    return NULL;
  }
  return rx;
}

void freedv_rx_close(struct freedv_rx *rx) {
  if (rx) {
    decoder_close(&rx->decoder);
    free(rx);
  }
}

bool freedv_rx_feed(struct freedv_rx *rx, const struct rtp_header *rtp, const uint8_t *data,
                    size_t length, unsigned long now) {
  const size_t count = length / 2;
  const int rate = samprate_from_pt(rtp->type);
  if (rate <= 0 || rate > 48000 || encoding_from_pt(rtp->type) != S16BE || channels_from_pt(rtp->type) != 1 ||
      !count || length % 2 || count > MAX_SAMPLES)
    return true;

  const bool continuous = rx->packets && now - rx->last_packet < IDLE_MS && rate == rx->rate;
  const uint32_t gap = rtp->timestamp - rx->next_timestamp;
  if (continuous && ((uint16_t)(rtp->seq - rx->next_sequence) >= 0x8000 || gap >= 0x80000000u))
    return true;
  if (rx->packets && (!continuous || gap > (uint32_t)rate / 10)) {
    if (!decoder_reset(&rx->decoder))
      return false;
  } else if (continuous && gap) {
    const float silence[4800] = {0};
    if (!decoder_feed(&rx->decoder, rate, silence, gap, false))
      return false;
  }

  float samples[MAX_SAMPLES];
  for (size_t i = 0; i < count; i++) {
    const int value = (data[2 * i] << 8) | data[2 * i + 1];
    samples[i] = (float)(value < 32768 ? value : value - 65536) / 32768;
  }
  rx->rate = rate;
  rx->packets++;
  rx->last_packet = now;
  rx->next_timestamp = rtp->timestamp + (uint32_t)count;
  rx->next_sequence = (uint16_t)(rtp->seq + 1);
  return decoder_feed(&rx->decoder, rate, samples, count, false);
}

struct freedv_status freedv_rx_status(const struct freedv_rx *rx, unsigned long now) {
  const bool active = rx->packets && now - rx->last_packet < IDLE_MS;
  return (struct freedv_status){
    .packets = rx->packets, .rate = active ? rx->rate : 0, .active = active,
    .sync = active && rx->decoder.sync, .snr = rx->decoder.snr, .offset = rx->decoder.offset
  };
}

#else

bool freedv_rx_available(void) { return false; }
struct freedv_rx *freedv_rx_open(bool (*output)(void *, const int16_t *, size_t), void *context) {
  (void)output;
  (void)context;
  return NULL;
}
void freedv_rx_close(struct freedv_rx *rx) { (void)rx; }
bool freedv_rx_feed(struct freedv_rx *rx, const struct rtp_header *rtp, const uint8_t *data,
                    size_t length, unsigned long now) {
  (void)rx; (void)rtp; (void)data; (void)length; (void)now;
  return false;
}
struct freedv_status freedv_rx_status(const struct freedv_rx *rx, unsigned long now) {
  (void)rx; (void)now;
  return (struct freedv_status){0};
}

#endif
