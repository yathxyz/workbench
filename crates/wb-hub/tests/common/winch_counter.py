"""PTY child for the resize tests; each report acknowledges one SIGWINCH."""

import itertools
import os
import signal
import sys

# Block before READY: a resize after any report stays pending until the next wait.
winch = {signal.SIGWINCH}
signal.pthread_sigmask(signal.SIG_BLOCK, winch)
if "--alt" in sys.argv:
    sys.stdout.write("\x1b[?1049h")
print("READY42", flush=True)
for n in itertools.count(1):
    if "--gated" in sys.argv:
        sys.stdin.readline()
        print(f"pending={int(signal.SIGWINCH in signal.sigpending())}.", flush=True)
        sys.stdin.readline()  # The client resizes before releasing this wait.
    signal.sigwait(winch)
    cols, rows = os.get_terminal_size()
    print(f"W{n}={rows} {cols}.", flush=True)
