/* External decoder lifecycle and raw PCM transport. */
#include "hfdl.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL);
  return flags == -1 ? -1 : fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

int hfdl_spawn(struct hfdl_process *process, const char *path, uint32_t frequency) {
  int input[2], output[2];
  if (pipe2(input, O_CLOEXEC) == -1)
    return errno;
  if (pipe2(output, O_CLOEXEC) == -1) {
    int error = errno;
    close(input[0]);
    close(input[1]);
    return error;
  }

  int error = 0;
  if (nonblocking(input[1]) == -1 || nonblocking(output[0]) == -1) {
    error = errno;
  } else {
    char khz[16], rate[16];
    snprintf(khz, sizeof(khz), "%u.%03u", frequency / 1000, frequency % 1000);
    snprintf(rate, sizeof(rate), "%u", HFDL_SAMPLE_RATE);
    char *const args[] = {
      (char *)path, "--iq-file", "-", "--sample-format", "CS16", "--sample-rate", rate,
      "--read-buffer-size", "9600", "--centerfreq", khz, khz, NULL
    };
    posix_spawn_file_actions_t actions;
    error = posix_spawn_file_actions_init(&actions);
    if (error == 0) {
      if ((error = posix_spawn_file_actions_adddup2(&actions, input[0], STDIN_FILENO)) == 0 &&
          (error = posix_spawn_file_actions_adddup2(&actions, output[1], STDOUT_FILENO)) == 0) {
        error = posix_spawn(&process->pid, path, &actions, NULL, args, environ);
      }
      posix_spawn_file_actions_destroy(&actions);
    }
  }

  close(input[0]);
  close(output[1]);
  if (error != 0) {
    process->pid = 0;
    close(input[1]);
    close(output[0]);
    return error;
  }
  process->input_fd = input[1];
  process->output_fd = output[0];
  return 0;
}

void hfdl_stop(struct hfdl_process *process) {
  if (process->input_fd != -1) close(process->input_fd);
  if (process->output_fd != -1) close(process->output_fd);
  if (process->pid > 0) {
    kill(process->pid, SIGKILL);
    while (waitpid(process->pid, NULL, 0) == -1 && errno == EINTR) {}
  }
  *process = (struct hfdl_process){.input_fd = -1, .output_fd = -1};
}

bool hfdl_exited(struct hfdl_process *process, int *status) {
  if (process->pid <= 0)
    return false;
  pid_t result = waitpid(process->pid, status, WNOHANG);
  if (result != process->pid)
    return false;
  process->pid = 0;
  return true;
}

bool hfdl_feed(const struct hfdl_process *process, const uint8_t *data, size_t length) {
  // Pipe writes at most PIPE_BUF bytes are atomic. A stalled decoder drops
  // complete I/Q packets instead of blocking the receiver or splitting samples.
  if (length == 0 || length > PIPE_BUF || length % 4 != 0)
    return false;
  uint8_t samples[PIPE_BUF];
  for (size_t i = 0; i < length; i += 2) {
    samples[i] = data[i + 1];
    samples[i + 1] = data[i];
  }
  return write(process->input_fd, samples, length) == (ssize_t)length;
}
