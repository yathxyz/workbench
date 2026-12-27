#!/usr/bin/env bash
# record.sh HARNESS PROGRAM: tells the story to one real program, shut in with a made-up model. See README.md.
# TOLD_NODE names node when it is not on PATH. TOLD_WORK is the folder for the run (a new one by default).
set -euo pipefail
harness=${1:?claude, omp or codex} program=$(readlink -f "${2:?the program}")
here=$(cd "$(dirname "$0")" && pwd)
node=$(readlink -f "$(command -v "${TOLD_NODE:-node}")")
work=${TOLD_WORK:-$(mktemp -d)}
mkdir -p "$work"
run=$(mktemp -d "$work/$harness-XXXXXX")
mkdir "$run/me" "$run/log"
system=$(readlink -f /run/current-system)
tools=$(dirname "$(readlink -f "$(command -v tmux)")"):$(dirname "$(readlink -f "$(command -v git)")")
printf 'me:x:1000:1000:me:/home/me:/bin/sh\n' > "$run/passwd"
printf 'me:x:1000:\n' > "$run/group"
echo "record: $run" >&2
# Nothing of the machine's owner is inside: an empty home, another user name and host name, no network, no variables.
bwrap --unshare-all --die-with-parent --new-session --uid 1000 --gid 1000 --hostname garden --clearenv \
  --ro-bind /nix/store /nix/store --proc /proc --dev /dev --tmpfs /tmp \
  --symlink "$system" /run/current-system --symlink "$system/sw/bin/bash" /bin/sh --symlink "$system/sw/bin/bash" /bin/bash \
  --symlink "$system/sw/bin/env" /usr/bin/env \
  --ro-bind "$run/passwd" /etc/passwd --ro-bind "$run/group" /etc/group \
  --bind "$run/me" /home/me --bind "$run/log" /log --ro-bind "$here" /told \
  --setenv HOME /home/me --setenv USER me --setenv SHELL /bin/bash --setenv TERM xterm-256color --setenv LANG C.UTF-8 --setenv TZ UTC \
  --setenv PATH "$tools:$system/sw/bin" --setenv WB_REPORT_TOKEN_FILE /dev/null \
  --setenv PROGRAM "$program" --setenv AGENT_MEMORY_CAP 1 \
  --chdir /home/me "$node" "/told/$harness.mjs"
"$node" "$here/keep.mjs" "$harness" "$run/me" "$here/../../crates/wb-web/src/tree/told/$harness"
