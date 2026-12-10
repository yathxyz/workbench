import { spawnSync } from 'node:child_process';
import { H, ORIGIN, newDaemonPage } from '../daemon.mts';
import { check, section } from '../shared.mts';

const forms = ['(wb-open-view "canvas" #f)', '(wb-views)'];
const frameRequired = (kind?: string, message?: string) => kind === 'user-error' && /requires a Workbench frame/i.test(message ?? '');

await section('Workbench view procedures in the standalone Edwin console', async () => {
  const p = await newDaemonPage({ isolated: true });
  try {
    await p.goto(ORIGIN + '/edwin/');
    await p.waitForFunction(() => window.__edwin?.state === 'online');
    const results = await p.evaluate(forms => forms.map(form => {
      const L = window.L;
      try { L.resetOps(); L.ev(L.read(form)); return null; }
      catch (e) { return { kind: e?.kind, message: e?.message }; }
    }), forms);
    for (const [i, result] of results.entries()) check(`Console: ${forms[i]} requires a Workbench frame`, frameRequired(result?.kind, result?.message), result);
  } finally { await p.close(); }
});

await section('Workbench view procedures in the edwind Scheme image', () => {
  if (!H.editSocket) throw new Error('test harness has no edwind socket');
  for (const form of forms) {
    const run = spawnSync('wb', ['eval', form, '--json'], {
      env: { ...process.env, WB_EDIT_SOCK: H.editSocket }, encoding: 'utf8', timeout: 5000,
    });
    const error = run.stdout && JSON.parse(run.stdout).error;
    check(`Daemon: ${form} requires a Workbench frame`, run.status === 1 && frameRequired(error?.code, error?.message),
      { status: run.status, stdout: run.stdout, stderr: run.stderr, error: run.error });
  }
});
