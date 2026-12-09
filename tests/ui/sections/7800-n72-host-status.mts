import { check, section } from '../shared.mts';
import { api } from '../daemon.mts';

await section('N72', async () => {
  const { units } = await (await api('/api/status')).json();
  check('N72: status reports total, active and failed unit counts', Number.isInteger(units.total) && units.total >= 0
    && Number.isInteger(units.active) && units.active >= 0 && Number.isInteger(units.failed) && units.failed >= 0
    && units.active + units.failed <= units.total && units.failedNames.length === units.failed, JSON.stringify(units));
});
