/* Run the KA9Q recording and decoding tools for one private FT4/FT8 receiver. */
#include "ftx.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static int spawn(pid_t *pid, const char *path, char *const args[], int output_fd) {
  posix_spawn_file_actions_t actions;
  int error = posix_spawn_file_actions_init(&actions);
  if (error != 0)
    return error;
  error = posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
  if (error == 0 && output_fd != -1)
    error = posix_spawn_file_actions_adddup2(&actions, output_fd, STDOUT_FILENO);
  if (error == 0)
    error = posix_spawn_file_actions_addclosefrom_np(&actions, STDERR_FILENO + 1);
  if (error == 0)
    error = posix_spawn(pid, path, &actions, NULL, args, environ);
  posix_spawn_file_actions_destroy(&actions);
  return error;
}

int ftx_spawn(struct ftx_process *process, const char *recorder, const char *decoder,
              const char *mode, const char *group, unsigned int ssrc) {
  *process = (struct ftx_process){.output_fd = -1, .spool = FTX_SPOOL_TEMPLATE};
  if (!mkdtemp(process->spool)) {
    process->spool[0] = '\0';
    return errno;
  }

  int pipefd[2];
  int error = 0;
  if (pipe2(pipefd, O_CLOEXEC) == -1) {
    error = errno;
  } else {
    process->output_fd = pipefd[0];
    if (fcntl(pipefd[0], F_SETFL, O_NONBLOCK) == -1)
      error = errno;
    if (error == 0) {
      char *const args[] = {(char *)decoder, (char *)mode, process->spool, NULL};
      error = spawn(&process->decoder, decoder, args, pipefd[1]);
    }
    close(pipefd[1]);
  }

  if (error == 0) {
    char stream_id[16];
    snprintf(stream_id, sizeof(stream_id), "%u", ssrc);
    char *const args[] = {
      (char *)recorder, (char *)mode, "--ssrc", stream_id, "-d", process->spool, (char *)group, NULL
    };
    error = spawn(&process->recorder, recorder, args, -1);
  }
  if (error != 0)
    ftx_stop(process);
  return error;
}

static void stop_child(pid_t pid) {
  if (pid > 0) {
    kill(pid, SIGKILL);
    while (waitpid(pid, NULL, 0) == -1 && errno == EINTR) {}
  }
}

void ftx_stop(struct ftx_process *process) {
  stop_child(process->recorder);
  stop_child(process->decoder);
  if (process->output_fd != -1)
    close(process->output_fd);
  if (process->spool[0]) {
    DIR *dir = opendir(process->spool);
    if (dir) {
      for (struct dirent *entry; (entry = readdir(dir)); )
        if (strcmp(entry->d_name, ".") != 0 && strcmp(entry->d_name, "..") != 0)
          unlinkat(dirfd(dir), entry->d_name, 0);
      closedir(dir);
    }
    rmdir(process->spool);
  }
  *process = (struct ftx_process){.output_fd = -1};
}

bool ftx_exited(pid_t *pid, int *status) {
  if (*pid <= 0)
    return false;
  pid_t result = waitpid(*pid, status, WNOHANG);
  if (result != *pid && !(result == -1 && errno == ECHILD))
    return false;
  *pid = 0;
  return true;
}

/* A recently written slot file confirms sample flow even on a quiet band. */
int ftx_check_spool(const struct ftx_process *process, bool *receiving) {
  *receiving = false;
  DIR *dir = opendir(process->spool);
  if (!dir)
    return -1;
  time_t recent = time(NULL) - 3;
  int pending = 0;
  for (struct dirent *entry; (entry = readdir(dir)); ) {
    size_t len = strlen(entry->d_name);
    bool complete = len > 4 && strcmp(entry->d_name + len - 4, ".wav") == 0;
    bool recording = len > 8 && strcmp(entry->d_name + len - 8, ".wav.tmp") == 0;
    if (!complete && !recording)
      continue;
    pending += complete;
    struct stat file;
    if (fstatat(dirfd(dir), entry->d_name, &file, AT_SYMLINK_NOFOLLOW) == 0 &&
        file.st_mtime >= recent && file.st_size > 44)
      *receiving = true;
  }
  closedir(dir);
  return pending;
}
