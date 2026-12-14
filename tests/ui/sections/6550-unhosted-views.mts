import { spawnSync } from 'node:child_process';
import { H, ORIGIN, newDaemonPage } from '../daemon.mts';
import { check, section } from '../shared.mts';

const calls = [['wb-open-view', '(wb-open-view "canvas")'], ['wb-views', '(wb-views)']] as const;

await section('Workbench view procedures in the standalone Edwin console', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await p.goto(ORIGIN + '/edwin/');
    await p.waitForFunction(() => window.__edwin?.state === 'online');
    const results = await p.evaluate(calls => calls.map(([name, form]) => {
      const L = window.L;
      const offered = typeof L.get(name) !== 'undefined' || L.commandNames().includes(name);
      try { L.resetOps(); L.evalText(form); return { offered }; }
      catch (e) { return { offered, kind: e?.kind, message: e?.message }; }
    }), calls);
    for (const [i, result] of results.entries()) {
      const [name] = calls[i];
      check(`Console: ${name} is absent`, !result.offered && result.kind === 'unbound-variable' && result.message?.includes(name), result);
    }
  } finally { await p.close(); }
});

await section('Workbench view procedures in the edwind Scheme image', () => {
  if (!H.editSocket) throw new Error('test harness has no edwind socket');
  for (const [name, form] of calls) {
    const run = spawnSync('wb', ['eval', form, '--json'], {
      env: { ...process.env, WB_EDIT_SOCK: H.editSocket }, encoding: 'utf8', timeout: 5000,
    });
    const error = run.stdout && JSON.parse(run.stdout).error;
    check(`Daemon: ${name} is unbound`, run.status === 1 && error?.code === 'unbound-variable' && error.message?.includes(name),
      { status: run.status, stdout: run.stdout, stderr: run.stderr, error: run.error });
  }
});
