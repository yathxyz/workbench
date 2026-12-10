import { check, section, sleep, until } from '../shared.mts';
import { dpage, ORIGIN, puts } from '../daemon.mts';
import { caddyMode, hasCaddyModes, skipCaddy } from '../caddy.mts';

if (!hasCaddyModes) for (const n of ['N1', 'N2']) skipCaddy(n);
else {
  for (const [n, mode, kind] of [['N1', 'loginpage', 'not_json'], ['N2', 'expired', 'signed_out']]) await section(n, async () => {
    caddyMode(mode); const t0 = Date.now();
    const P = await dpage(false, { isolated: true });
    try {
      await until(() => P.evaluate(() => !document.querySelector<HTMLElement>('#boot-msg')!.hidden), 8000); await sleep(800);
      const st = await P.evaluate(() => ({ shown: !document.querySelector<HTMLElement>('#boot-msg')!.hidden, kind: document.querySelector<HTMLElement>('#boot-msg')!.dataset.kind, s: !!window.__canvas.S }));
      check(`${n}: booting against the ${mode} mode shows the boot screen, keeps S null and sends no PUT`, st.shown && st.kind === kind && !st.s && !puts(t0).length, JSON.stringify(st));
      if (mode === 'expired') {
        const ctx = P.context();
        const [auth] = await Promise.all([
          ctx.waitForEvent('page', { timeout: 5000 }),
          ctx.waitForEvent('request', { predicate: r => r.isNavigationRequest() && r.url() === ORIGIN + '/api/info', timeout: 5000 }),
          P.getByRole('button', { name: 'Sign in', exact: true }).click(),
        ]);
        try {
          await auth.waitForURL(/\/oauth2\/sign_in$/, { timeout: 5000 });
          check('Sign-in opens the mounted protected route and follows the proxy’s redirect', (await auth.locator('body').innerText()).trim() === 'signed in');
        } finally { await auth.close(); }
      }
    } finally { await P.close(); caddyMode('live'); }
  });
}
