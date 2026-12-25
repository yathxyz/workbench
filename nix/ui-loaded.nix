# Opt-in reliability run; never parallelize these builds. For a committed checkout:
# for n in 1 2 3 4 5; do
#   nix build --no-link --max-jobs 2 --cores 4 -L --impure --expr "let f = builtins.getFlake (toString ./.); in import ./nix/ui-loaded.nix { ui = f.checks.x86_64-linux.ui; trial = $n; }" || break
# done
{ ui, trial, workers ? 8 }:
assert builtins.isInt trial && trial > 0;
assert builtins.isInt workers && workers > 0;
ui.overrideAttrs (old: {
  # Separate derivations: five trials require five actual suite executions.
  name = "workbench-ui-loaded-${toString trial}";
  buildCommand = ''
    python3 -c 'import os; cpus=sorted(os.sched_getaffinity(0))[:${toString workers}]; os.sched_setaffinity(os.getppid(),cpus)'
    n=$(python3 -c 'import os; print(len(os.sched_getaffinity(0)))')
    echo "UI trial ${toString trial}: $n runnable competitors on $n CPUs"
    load_pids=""
    for i in $(seq "$n"); do yes >/dev/null & load_pids="$load_pids $!"; done
    trap 'kill $load_pids 2>/dev/null || true; wait || true' EXIT
    export WB_UI_ONCE=1   # a trial counts every failure
  '' + old.buildCommand;
})
