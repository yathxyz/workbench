import { ORIGIN, newDaemonPage } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Navigator commands and native Ranger prefixes', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(5000);
  const frame = { kind: 'frame', mode: 'free', shape: 'folder', x: 0, y: 0, w: 340, h: 220 };
  const ref = { kind: 'ref', in: 'src', text: 'fixture', x: 20, y: 30, w: 160, h: 50 };
  const day = { kind: 'buffer', text: '', x: 20, y: 280, w: 300, h: 150 };
  const nodes = {
    src: { ...frame, id: 'src', name: 'Source' }, dst: { ...frame, id: 'dst', name: 'Destination', x: 400 },
    a: { ...ref, id: 'a', name: 'Alpha' }, b: { ...ref, id: 'b', name: 'Beta', y: 100 }, c: { ...ref, id: 'c', name: 'Gamma', y: 180 },
    dayA: { ...day, id: 'dayA', name: '2000-05-01', buf: 'journal/2000-05-01.md' },
    dayB: { ...day, id: 'dayB', name: '2000-05-02', buf: 'journal/2000-05-02.md', x: 360 },
  };
  const press = async (...keys: string[]) => { for (const key of keys) await p.keyboard.press(key); };
  const dir = () => p.evaluate(() => window.__canvas.RG.dir);
  const go = (key: string) => p.evaluate(key => { window.__canvas.setView('ranger'); window.__canvas.rgGo(key); }, key);
  const choice = () => p.locator('#rg-cur .rg-row.on').getAttribute('data-key');
  const row = (key: string) => p.locator(`#rg-cur .rg-row[data-key="${key}"]`);
  const marks = () => p.locator('#rg-cur .rg-row.marked').evaluateAll(rows => rows.map(e => (e as HTMLElement).dataset.key));
  let retries = 0;
  try {
    const headers = { etag: '"navigator-commands"', 'x-workbench-board-scope': 'navigator-commands' };
    await p.route('**/api/board', r => r.fulfill(r.request().method() === 'GET'
      ? { json: { v: 5, nodes, side: false, cam: { x: 0, y: 0, z: 1 }, views: {}, edges: [], strokes: [], shapes: [] }, headers }
      : { status: 204, headers }));
    await p.route('**/api/info', async r => {
      const response = await r.fetch();
      await r.fulfill({ response, json: { ...await response.json(), edit: false } });
    });
    await p.route(u => u.pathname === '/api/ls', r => {
      const path = new URL(r.request().url()).searchParams.get('path');
      if (path === '/unavailable' && ++retries % 2) return r.fulfill({ status: 503, json: { error: 'Listing unavailable' } });
      return r.fulfill({ json: { path: path === '~' ? '/key-home' : path, entries: [{ name: 'fixture.txt', dir: false }] } });
    });
    await p.route(u => u.pathname === '/api/cat', r => r.fulfill({ json: { text: 'file fixture' } }));
    await p.goto(ORIGIN);
    await p.waitForFunction(() => window.__canvas?.BOOTED && window.L?.get('wb-ranger-map'));
    await go('src');
    for (const [key, expected] of [['j', 'b'], ['ArrowDown', 'c'], ['k', 'b'], ['ArrowUp', 'a'], ['End', 'c'], ['Home', 'a'], ['PageDown', 'c'], ['PageUp', 'a'], ['Shift+G', 'c']]) {
      await press(key); check(`Navigator ${key} selects ${expected}`, await choice() === expected);
    }
    await press('g'); const waiting = await choice();
    await press('g');
    check('g waits for a prefix leaf; g g selects the first entry', waiting === 'c' && await choice() === 'a');
    await press('g', 'Escape', 'j');
    check('Escape cancels an incomplete prefix without swallowing the next command', await choice() === 'b');
    await press('/', 'g', 'a');
    const filter = p.getByRole('textbox', { name: 'Filter Navigator entries' });
    const textStayed = await filter.inputValue() === 'ga' && await p.locator('#ask').isHidden() && await choice() === 'c';
    await press('Enter');
    check('Filter typing is native and Enter retains the result without opening it', textStayed && await filter.isHidden() && await dir() === 'src' && await choice() === 'c');
    await press('/', 'x', 'Escape');
    check('Escape inside the filter restores all entries', await filter.isHidden() && await p.locator('#rg-cur .rg-row').count() === 3);
    await press('Home', 'Space');
    check('Space marks the current item and advances', await choice() === 'b' && String(await marks()) === 'a');
    await press('v');
    check('v inverts visible marks', String(await marks()) === 'b,c');
    await go('root'); await row('src').click();
    await p.locator('#rg-prev [data-key="b"]').click();
    const preview = await dir() === 'src' && await choice() === 'b';
    await p.locator('#rg-parent [data-key="dst"]').click();
    check('Parent and preview clicks navigate and select their exact row', preview && await dir() === 'root' && await choice() === 'dst');
    await go('src');
    await press('Escape', 'Home', 'd', 'd', 'g', 'w');
    await row('dst').click(); await press('l', 'p', 'p');
    check('d d cuts and p p moves that actual item into the destination', await choice() === 'a' && await p.evaluate(() => window.__canvas.S.nodes.a.in) === 'dst');
    await press('y', 'p');
    check('y p copies the selected node path', !!await until(async () => /^(?:Copied: )?Alpha$/.test(await p.locator('#toast').innerText()), 1200, 25));
    await press('Shift+D', 'Shift+D');
    check('D D removes the selected item without a confirmation', await p.evaluate(() => !window.__canvas.S.nodes.a) && !await p.locator('dialog:modal').count());
    await press('m', 'Shift+A', 'g', 'r');
    const root = await dir();
    await press("'", 'Shift+A');
    check('m A and apostrophe A write and follow the same case-sensitive register', root === 'root' && await dir() === 'dst' && await p.evaluate(() => window.__canvas.S.rgBookmarks?.A) === 'dst');
    for (const [key, register] of [['5', '5'], ["'", "'"], ['Space', ' ']]) {
      await press('m', key, 'g', 'r', "'", key);
      check(`A ${key === 'Space' ? 'space' : key} register is data, not a second view command`, await dir() === 'dst' &&
        await p.evaluate(register => window.__canvas.S.rgBookmarks?.[register], register) === 'dst');
    }
    const prompt = p.locator('#ask-in');
    const showRegister = async (prefix: string, operation: string) => {
      await press(prefix, 'Enter');
      try { await prompt.waitFor({ state: 'visible' }); }
      catch (e) { throw new Error(`Cannot open the register prompt to ${operation}`, { cause: e }); }
    };
    await showRegister('m', 'set Unicode'); await prompt.fill('λ'); await prompt.press('Enter');
    await press('g', 'r'); await showRegister("'", 'jump to Unicode'); await prompt.fill('λ'); await prompt.press('Enter');
    check('Prompted registers can contain a Unicode character', await dir() === 'dst' && await p.evaluate(() => window.__canvas.S.rgBookmarks?.['λ']) === 'dst');
    await showRegister('m', 'submit empty'); await prompt.press('Enter');
    check('An empty register is rejected instead of stored', !!await until(async () => await p.locator('#toast').innerText() === 'A Navigator bookmark register is one character.', 1000, 25) &&
      await p.evaluate(() => !window.__canvas.S.rgBookmarks?.['']));
    await showRegister('m', 'cancel'); await prompt.fill('q'); await prompt.press('Escape');
    check('Cancelling a register prompt does not set that bookmark', await prompt.isHidden() && await p.evaluate(() => !window.__canvas.S.rgBookmarks?.q));
    for (const [up, down] of [['h', 'Enter'], ['ArrowLeft', 'ArrowRight'], ['Backspace', 'l']]) {
      await press(up); const parent = await dir();
      await press(down);
      check(`${up} selects the parent row, ${down} reopens it`, parent === 'root' && await dir() === 'dst');
    }
    await press('g', 'h');
    check('g h lists the local home directory', !!await until(async () => await dir() === 'fs:/key-home', 1600, 25));
    await press('g', 'a');
    await p.locator('#ask-in').fill('fs:/unavailable'); await press('Enter');
    const retry = p.locator('#rg-cur').getByRole('button', { name: 'Retry' });
    await retry.waitFor(); await retry.click();
    await p.getByText('fixture.txt', { exact: true }).first().waitFor();
    check('g a submits an address and the dynamic Retry acts on that directory', retries === 2 && await dir() === 'fs:/unavailable');
    await go('journal:2000/05/01'); await press(']', 'd'); const next = await dir();
    await press('[', 'd');
    check('Native bracket prefixes walk to adjacent journal days', next === 'journal:2000/05/02' && await dir() === 'journal:2000/05/01');
    await go('root'); await row('src').click();
    for (const [key, mode] of [['2', 'pack'], ['3', 'tile'], ['4', 'stack'], ['1', 'free'], ['5', 'tile']]) {
      await press(key); check(`Navigator ${key} sets the selected folder to ${mode}`, await p.evaluate(() => window.__canvas.S.nodes.src.mode) === mode);
    }
    await press('r'); await p.locator('#ask-in').fill('Renamed'); await press('Enter');
    check('r renames the selected folder', await p.evaluate(() => window.__canvas.S.nodes.src.name) === 'Renamed');
    await press('Shift+Equal'); await p.locator('#ask-in').fill('Created folder'); await press('Enter');
    await p.locator('#rg-cur .rg-row.on').getByText('Created folder', { exact: true }).waitFor();
    await press('n'); await p.locator('#ask-in').fill('Created page'); await press('Enter');
    await p.locator('#rg-cur .rg-row.on').getByText('Created page', { exact: true }).waitFor();
    await press('e');
    await p.locator('#v-editor').waitFor();
    await go('src'); await row('b').click(); await press('o');
    check('o opens the selected item on the canvas', await p.locator('#viewport .node.active[data-id="b"]').count() === 1);
    await go('src'); await press('Home', 'f');
    check('f focuses the selected card', await p.evaluate(() => !!window.__canvas.FOCUS.cur));
    await go('src'); await press('Shift+Slash');
    await p.locator('#help').waitFor(); await press('Escape');
    check('Closing Help releases its focused control before another surface can start a prefix', await p.evaluate(() => {
      window.L.call('wb-help');
      const owner = document.activeElement;
      window.L.call('wb-overlay-close');
      return owner === document.getElementById('help-close') && owner !== document.activeElement;
    }));
    await p.evaluate(() => {
      const L = window.L;
      L.call('define-key', [L.get('wb-ranger-map'), 'g g', L.intern('wb-ranger-last')]);
    });
    await press('Home', 'g', 'g');
    check('A Scheme define-key replaces a Ranger native leaf without a shadow JS switch', await choice() === 'c');
  } finally { await p.close(); }
});
