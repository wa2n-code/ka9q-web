#ifndef KA9Q_WEB_FTX_H
#define KA9Q_WEB_FTX_H

#include <stdbool.h>
#include <sys/types.h>

#define FTX_SAMPLE_RATE 12000
#define FTX_SPOOL_TEMPLATE "/tmp/ka9q-web-ftx-XXXXXX"

struct ftx_process {
  pid_t recorder;
  pid_t decoder;
  int output_fd;
  char spool[sizeof(FTX_SPOOL_TEMPLATE)];
};

int ftx_spawn(struct ftx_process *process, const char *recorder, const char *decoder,
              const char *mode, const char *group, unsigned int ssrc);
void ftx_stop(struct ftx_process *process);
bool ftx_exited(pid_t *pid, int *status);
int ftx_check_spool(const struct ftx_process *process, bool *receiving);

#endif
