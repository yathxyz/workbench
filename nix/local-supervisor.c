/* Linux lifetime guard for one local Workbench daemon. The Python launcher
 * starts each guard in its own session, with the state lock still open. */
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/pidfd.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define GRACE_MS 10000 /* the hub gets eight seconds to snapshot and stop PTYs */

static void fail(const char *what) {
    perror(what);
    _exit(125);
}

static int64_t now_ms(void) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t) == -1)
        fail("wb-local-supervisor: clock_gettime");
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/* SIGKILL can orphan another layer of descendants (including setsid'd PTYs).
 * Re-scan just our own direct children after each reap, until ECHILD. Never
 * walk the machine's processes or act on a PID retained across a wait. */
static void kill_children(FILE *children) {
    rewind(children);
    int pid;
    while (fscanf(children, "%d", &pid) == 1) {
        int fd = pidfd_open(pid, 0);
        bool sent = fd >= 0 && pidfd_send_signal(fd, SIGKILL, NULL, 0) == 0;
        if (fd >= 0)
            close(fd);
        /* Even without pidfds (e.g. at the fd limit) a child PID is pinned:
         * this thread cannot reap it mid-scan, and SIGCHLD is not ignored. */
        if (!sent)
            kill(pid, SIGKILL);
    }
}

static int supervise(pid_t daemon, FILE *children, const sigset_t *signals) {
    bool forced = false, daemon_reaped = false;
    int daemon_status = 0;
    int64_t deadline = 0, next_scan = 0;
    for (;;) {
        /* Also reap adopted children during normal service. WNOWAIT keeps
         * the daemon PID (hence its private PGID) from being reused between
         * detecting its exit and sending the last group signal. */
        siginfo_t dead = {0};
        if (waitid(P_ALL, 0, &dead, WEXITED | WNOHANG | WNOWAIT | __WALL) == -1) {
            if (errno == ECHILD)
                return WIFEXITED(daemon_status) ? WEXITSTATUS(daemon_status)
                                                : 128 + WTERMSIG(daemon_status);
            if (errno == EINTR)
                continue;
            fail("wb-local-supervisor: waitid");
        }
        if (dead.si_pid) {
            bool root = dead.si_pid == daemon && !daemon_reaped;
            if (root) {
                if (!forced)
                    kill(-daemon, SIGKILL);
                forced = daemon_reaped = true;
            }
            while (waitpid(dead.si_pid, root ? &daemon_status : NULL, __WALL) == -1) {
                if (errno != EINTR)
                    fail("wb-local-supervisor: waitpid");
            }
        }

        int64_t now = forced || deadline ? now_ms() : 0;
        int64_t left = deadline ? deadline - now : 0;
        if (!forced && deadline && left <= 0) {
            kill(-daemon, SIGKILL); /* daemon is still unreaped */
            forced = true;
        }
        if (forced) {
            /* Adoption alone needn't deliver a SIGCHLD, and /proc/children
             * can skip an entry during concurrent exits. Always rescan. */
            if (!dead.si_pid || now >= next_scan) {
                kill_children(children);
                next_scan = now + 50;
            }
            left = next_scan - now;
        }
        if (dead.si_pid)
            left = 0; /* drain zombies without starving shutdown signals or the deadline */
        struct timespec timeout = {.tv_sec = left / 1000, .tv_nsec = (left % 1000) * 1000000};
        int sig = sigtimedwait(signals, NULL, dead.si_pid || forced || deadline ? &timeout : NULL);
        if (sig == -1) {
            if (errno != EINTR && errno != EAGAIN)
                fail("wb-local-supervisor: sigtimedwait");
        } else if (sig != SIGCHLD && !forced && !deadline) {
            kill(daemon, SIGTERM);
            deadline = now_ms() + GRACE_MS;
        }
    }
}

int main(int argc, char **argv) {
    if (argc < 3) {
        fputs("usage: wb-local-supervisor PARENT_PID DAEMON [ARG ...]\n", stderr);
        return 2;
    }
    char *end;
    long parent = strtol(argv[1], &end, 10);
    if (*end || parent <= 0 || parent > INT_MAX) {
        fputs("wb-local-supervisor: invalid parent PID\n", stderr);
        return 2;
    }

    sigset_t signals;
    int watched[] = {SIGTERM, SIGHUP, SIGINT, SIGCHLD};
    sigemptyset(&signals);
    for (size_t i = 0; i < sizeof watched / sizeof *watched; i++)
        sigaddset(&signals, watched[i]);
    if (sigprocmask(SIG_BLOCK, &signals, NULL) == -1)
        fail("wb-local-supervisor: block signals");
    for (size_t i = 0; i < sizeof watched / sizeof *watched; i++)
        if (signal(watched[i], SIG_DFL) == SIG_ERR)
            fail("wb-local-supervisor: reset signals");

    if (prctl(PR_SET_PDEATHSIG, SIGTERM) == -1)
        fail("wb-local-supervisor: parent death signal");
    if (getppid() != parent)
        return 1; /* launcher already died; do not start a daemon */
    if (prctl(PR_SET_CHILD_SUBREAPER, 1) == -1)
        fail("wb-local-supervisor: subreaper");
    if (getsid(0) != getpid() && setsid() == -1)
        fail("wb-local-supervisor: private session");
    FILE *children = fopen("/proc/thread-self/children", "re");
    if (!children)
        fail("wb-local-supervisor: open child list");

    pid_t guardian = getpid();
    pid_t daemon = fork();
    if (daemon < 0)
        fail("wb-local-supervisor: fork");
    if (!daemon) {
        if (prctl(PR_SET_PDEATHSIG, SIGKILL) == -1)
            fail("wb-local-supervisor: daemon parent death signal");
        if (getppid() != guardian)
            _exit(1);
        if (setpgid(0, 0) == -1)
            fail("wb-local-supervisor: daemon process group");
        /* In particular, keep the state directory lock out of PTY sessions. */
        if (close_range(3, UINT_MAX, 0) == -1)
            fail("wb-local-supervisor: close inherited descriptors");
        if (sigprocmask(SIG_UNBLOCK, &signals, NULL) == -1)
            fail("wb-local-supervisor: unblock daemon signals");
        execvp(argv[2], &argv[2]);
        fail("wb-local-supervisor: exec daemon");
    }
    close(STDIN_FILENO); /* only wb-web consumes the inherited listener */
    return supervise(daemon, children, &signals);
}
