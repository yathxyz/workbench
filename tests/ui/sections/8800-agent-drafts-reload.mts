import fs from 'node:fs';
import type { Page } from 'playwright-core';
import { acpIdle, acpShow, gatedPage, stubSection } from '../acp.mts';
import { dpage, forgetFixtureSession, H, ORIGIN, sessions, tidied } from '../daemon.mts';
import { check, sleep, TMP, until } from '../shared.mts';

type Marked = Window & { stillHere?: boolean; storedAtStart?: [string, string][] };
/* Closes the tab as its owner would: what the browser asks, or 'closed'. */
async function closeTab(p: Page): Promise<string> {
  const outcome = Promise.race([
    p.waitForEvent('dialog', { timeout: 0 }).then(async d => { const type = d.type(); await d.dismiss(); return type; }),
    p.waitForEvent('close', { timeout: 0 }).then(() => 'closed'),
  ]);
  await p.close({ runBeforeUnload: true });
  return outcome;
}
async function start(sid: string) {
  const res = await fetch(H.api + '/v1/sessions', { method: 'POST', body: JSON.stringify({ sid, agent: 'stub', cwd: TMP }),
    headers: { Authorization: 'Bearer ' + fs.readFileSync(H.apiTokenFiles.near, 'utf8').trim(), 'Content-Type': 'application/json' } });
  if (!res.ok) throw new Error(`Start fixture: ${res.status} ${await res.text()}`);
}

const addCard = (p: Page, sid: string) => p.evaluate(({ sid, cwd }) => {
  window.__canvas.addNode({ id: sid, kind: 'acp', agent: 'stub', name: 'Kept drafts', cwd, x: 3000, y: 3000, w: 680, h: 490, _spawn: false });
}, { sid, cwd: TMP });
/* Whether the browser would ask before this page goes. The board is saved first: it asks for that too. */
const asks = async (p: Page) => { await tidied(p); return p.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; }); };
const command = (p: Page, name: string, args: string[] = []) => p.evaluate(async ({ name, args }) => { await window.L.call(name, args); }, { name, args });
const removeCard = async (p: Page, sid: string) => { await p.evaluate(id => { if (window.__canvas.S.nodes[id]) window.__canvas.removeNode(id); }, sid); await tidied(p); };
const openAgents = async (p: Page, sid: string) => {
  await p.evaluate(sid => window.__canvas.openView('agents', { kind: 'session', sid }), sid);
  if (!await acpIdle(p, '$agents')) throw new Error('No idle composer in Agents');
};

await stubSection('Words typed to an agent and not sent come back after a reload (N114)', async () => {
  const sid = 'kept_drafts_8800', asked: string[] = [];
  await start(sid);
  const { P: p, g } = await gatedPage();
  const card = p.locator(`.node[data-id="${sid}"]`), ta = card.locator('.ag-in textarea');
  const button = (name: string, of = card) => of.getByRole('button', { name, exact: true });
  const row = (text: string) => card.locator('.ag-prompt-entry').filter({ hasText: text });
  const prompts = () => g.sent.filter(m => m?.t === 'prompt');
  // How often the agent's journal holds a prompt of this text, in all that this page was told.
  const received = (text: string) => new Set(g.recv.flatMap(m => m?.t === 'ev' && m.ev.e === 'prompt' && JSON.stringify(m.ev.prompt).includes(text) ? [m.ev.seq] : [])).size;
  const booted = () => p.waitForFunction(() => window.__canvas?.BOOTED && window.__perf?.frame?.online);
  const ready = async () => { await booted(); if (!await acpIdle(p, sid)) throw new Error('The card is not idle'); await acpShow(p, sid); };
  const reload = async () => { await p.reload(); await booted(); await until(() => p.evaluate(sid => window.__canvas.live[sid]?.backend.replayed, sid), 20000); await acpShow(p, sid); };
  const mark = () => p.evaluate(() => { (window as Marked).stillHere = true; });
  const here = () => p.evaluate(() => (window as Marked).stillHere === true).catch(() => false);
  const newEpoch = () => p.evaluate(() => { (window.Ed.sync as unknown as { emit(ev: string, o: unknown): void }).emit('epoch', { epoch: 'new', was: 'old' }); });
  const stored = (text: string) => p.evaluate(text => Object.values(sessionStorage).some(v => String(v).includes(text)), text);
  try {
    // Before any script of the page. A frame without an origin and the empty page have no storage to read.
    await p.addInitScript(() => { if (window === top && location.protocol !== 'about:') (window as Marked).storedAtStart = Object.entries(sessionStorage) as [string, string][]; });
    p.on('dialog', d => { asked.push(d.type()); void d.accept(); });
    await addCard(p, sid);
    await ready();

    // Typed words, by a reload of the person's.
    await ta.click(); await ta.fill('typed and not sent');
    check('What is typed is not in the tab\'s storage while the page is open', !await stored('typed and not sent'));
    const passes = (type: string) => p.evaluate(type => { dispatchEvent(new PageTransitionEvent(type, { persisted: true })); }, type);
    await passes('pagehide'); const left = await stored('typed and not sent'); await passes('pageshow');
    check('A page that the browser brings back whole takes them out of the storage again', left && !await stored('typed and not sent') && await ta.inputValue() === 'typed and not sent');
    await tidied(p); await reload();
    check('Typed words are in the same card after a reload', await ta.inputValue() === 'typed and not sent', await ta.inputValue());
    const keys = await p.evaluate(() => ({ at: (window as Marked).storedAtStart!.filter(([, v]) => v.includes('typed and not sent')).map(([k]) => k), now: Object.keys(sessionStorage) }));
    check('They were stored for this board alone, and are gone from the storage once the page is there',
      keys.at.length === 1 && keys.at[0].startsWith('wb-board:v1:[') && !await stored('typed and not sent'), keys);
    await ta.fill(''); await reload();
    check('They come back once: what was removed after that stays removed', await ta.inputValue() === '');

    // The same tab shows another board in between.
    await ta.fill('for this board'); await tidied(p);
    await p.route('**/api/board', async r => {
      const response = await r.fetch(); await r.fulfill({ response, headers: { ...response.headers(), 'x-workbench-board-scope': 'another-board-8800' } });
    });
    await reload();
    const other = await ta.inputValue();
    await p.unroute('**/api/board'); await reload();
    check('Another board in the same tab does not get them, and their own board still does', other === '' && await ta.inputValue() === 'for this board', { other, own: await ta.inputValue() });

    // A sent prompt that was called back and then deleted.
    const recall = (blocks: { type: string }[]) => p.evaluate(({ sid, blocks }) => window.__canvas.live[sid].backend.recallPrompt(blocks), { sid, blocks });
    await ta.fill(''); await recall([{ type: 'text', text: 'called back' } as { type: string }]); await ta.fill('');
    const emptied = await asks(p);
    await recall([{ type: 'text', text: 'called back' } as { type: string }, { type: 'resource_link', name: 'notes', uri: 'file:///notes' } as { type: string }]); await ta.fill('');
    check('A recalled prompt whose words were deleted counts only while it holds something else', !emptied && await asks(p), emptied);
    await button('Keep draft').click(); await button('Drafts and queue').click(); await button('Remove draft').click(); await button('Close drafts').click();

    // The card is mounted again, taken off or written in before its session has answered.
    const slowly = async () => { g.hold = true; await tidied(p); await p.reload(); await booted(); await acpShow(p, sid); };
    const answered = async () => { g.release(); await ready(); };
    await ta.fill('while another tab moved the card'); await tidied(p); g.hold = true;
    await p.evaluate(sid => {
      const C = window.__canvas, b = JSON.parse(C.serialize()), { createdAt, host } = C.SESS[sid];
      b.nodes[sid].sessionAttachment = { epoch: createdAt, host }; C.boardAdopt(b);
    }, sid);
    const unanswered = await p.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; });
    await p.reload(); await booted(); await answered();
    check('Words of a card that another tab\'s board mounts again survive a reload before the session answers', unanswered && await ta.inputValue() === 'while another tab moved the card', { unanswered, text: await ta.inputValue() });

    await ta.fill('taken off and back'); await slowly();
    await command(p, 'wb-card-remove', [sid]);
    const orphaned = await asks(p);
    await command(p, 'wb-selection-undo-remove'); g.release();
    const back = await acpIdle(p, sid, 10000);
    check('Words of a card that is removed before its session answers go with it, and Undo brings them back', !orphaned && await ta.inputValue() === 'taken off and back', { orphaned, text: await ta.inputValue() });
    if (!back) { await removeCard(p, sid); await addCard(p, sid); await ready(); }
    // A card that came out of Undo has its field open at once.
    await command(p, 'wb-card-remove', [sid]); await command(p, 'wb-selection-undo-remove'); await ready();

    // Back on the board, and the page goes again before the session has answered. The words are there once.
    const once = async (text: string) => await ta.inputValue() === text && !await button('Drafts and queue').isVisible();
    await ta.fill('back and loaded again'); await slowly();
    await command(p, 'wb-card-remove', [sid]); await command(p, 'wb-selection-undo-remove');
    const undone = await asks(p);
    await p.reload(); await booted(); await answered();
    check('Words of a card that Undo brought back survive a reload before its session answers, and are there once', undone && await once('back and loaded again'), { undone, text: await ta.inputValue() });

    const second = await dpage();
    try {
      if (!await acpIdle(second, sid)) throw new Error('The card is not idle in the other tab');
      const onBoard = (wanted: boolean) => p.waitForFunction(([sid, wanted]) => !!window.__canvas.live[sid as string] === wanted, [sid, wanted] as const, { timeout: 20000 });
      const elsewhere = async (name: string, args: string[] = []) => { await command(second, name, args); await tidied(second); };
      await ta.fill('taken off by another tab'); await tidied(p); g.hold = true;
      await elsewhere('wb-card-remove', [sid]); await onBoard(false);
      await elsewhere('wb-selection-undo-remove'); await onBoard(true);
      const again = await asks(p);
      await p.reload(); await booted(); await answered();
      check('and so do those of a card that another tab removed and put back', again && await once('taken off by another tab'), { again, text: await ta.inputValue() });

      // The other tab removes the card while this page is away.
      if (!await acpIdle(second, sid)) throw new Error('The card is not idle in the other tab');
      await ta.fill('for a card that is off the board'); await tidied(p); await p.goto('about:blank');
      await elsewhere('wb-card-remove', [sid]);
      await p.goto(ORIGIN + '/'); await booted();
      const off = await asks(p);
      await elsewhere('wb-selection-undo-remove'); await onBoard(true); await ready();
      check('Words of a card that was removed while the page was away ask nothing, and come back with the card', !off && await once('for a card that is off the board'), { off, text: await ta.inputValue() });
    } finally { await second.close(); }

    await ta.fill('the first words'); await slowly();
    await ta.fill('the second words'); await slowly();
    await ta.fill('the third words'); await answered();
    if (await button('Drafts and queue').isVisible()) await button('Drafts and queue').click();
    check('What is typed before the session answers stays in the field, and the words from before are drafts put aside',
      await ta.inputValue() === 'the third words' && await row('the first words').getByText('Draft', { exact: true }).isVisible() && await row('the second words').getByText('Draft', { exact: true }).isVisible() && !prompts().length,
      { field: await ta.inputValue(), rows: await card.locator('.ag-prompt-entry').allInnerTexts() });
    for (const text of ['the first words', 'the second words']) if (await row(text).isVisible()) await button('Remove draft', row(text)).click();
    await ta.fill('');

    // A draft put aside, and the big editor.
    await ta.fill('put aside'); await button('Keep draft').click();
    await button('Edwin').click();
    const editor = card.locator('.ag-editor-host.edwin-frame');
    await editor.locator('.ed-input').focus(); await p.keyboard.type('typed in the editor');
    await tidied(p); await reload();
    check('Words in the prompt editor are in the card\'s field after a reload', await ta.inputValue() === 'typed in the editor', await ta.inputValue());
    const drafts = button('Drafts and queue');
    if (await drafts.isVisible()) await drafts.click();
    check('A draft that was put aside is there again as a draft', await row('put aside').getByText('Draft', { exact: true }).isVisible());
    if (await row('put aside').isVisible()) await button('Remove draft', row('put aside')).click();
    await ta.fill('');

    // A queue behind a running turn.
    await ta.fill('slow turn 8800'); await ta.press('Enter');
    await until(() => received('slow turn 8800'), 20000);
    await until(() => ta.inputValue().then(v => v === ''), 20000);
    await ta.fill('queued words'); await button('Queue prompt').click();
    await tidied(p); await reload();
    if (await drafts.isVisible()) await drafts.click();
    const resume = button('Resume queue');
    check('A queued prompt is there again and its queue is paused', await row('queued words').getByText('Queued', { exact: true }).isVisible() && await resume.isVisible());
    await button('Stop').click(); await ready(); await sleep(1500);
    check('It is not sent by itself when the turn ends', received('queued words') === 0 && prompts().length === 1, prompts().length);
    if (await resume.isVisible()) {
      await resume.click(); await until(() => received('queued words'), 20000); await ready();
      check('and goes out once when the person resumes the queue', received('queued words') === 1 && prompts().length === 2, prompts().length);
    }

    // The page's own reload while a prompt has no answer: first one that the agent never got.
    g.drop = m => m?.t === 'prompt';
    let before = prompts().length;
    await ta.fill('lost on the way'); await ta.press('Enter');
    await until(() => prompts().length === before + 1);
    await tidied(p); await mark(); await newEpoch();
    await p.waitForFunction(() => !(window as Marked).stillHere);
    await reload();   // and once more by the person: a text that comes back is kept again
    g.drop = () => false;
    await ready();
    const retry = button('Send again — Earlier prompt may already have been delivered');
    check('A prompt without an answer comes back unconfirmed after the page\'s own reload, and is not sent by itself',
      await ta.inputValue() === 'lost on the way' && await retry.isVisible() && !await ta.isEditable() && prompts().length === before + 1, { text: await ta.inputValue(), sent: prompts().length - before });
    if (await retry.isVisible()) {
      await retry.click(); await until(() => ta.inputValue().then(v => v === ''), 20000);
      check('The agent gets it once when the person sends it again', received('lost on the way') === 1 && prompts().length === before + 2, received('lost on the way'));
    }
    // Then one that it did get, while its answer never reached the page.
    await ready(); before = prompts().length; g.hold = true;
    await ta.fill('arrived unseen'); await ta.press('Enter');
    await until(() => received('arrived unseen'), 20000);
    await mark(); await newEpoch(); await p.waitForFunction(() => !(window as Marked).stillHere);
    g.hold = false; await reload(); await ready();
    check('A prompt that the agent already had is known from its journal: nothing is left to send, and it got it once',
      await ta.inputValue() === '' && !await retry.isVisible() && received('arrived unseen') === 1 && prompts().length === before + 1);

    // The page's own reload with typed words, first where the browser stores nothing.
    await ta.fill('kept through its own reload');
    await p.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) { if (this === sessionStorage && v.includes('own reload')) throw new DOMException('full', 'QuotaExceededError'); set.call(this, k, v); };
      (window as Marked & { mend?: () => void }).mend = () => { Storage.prototype.setItem = set; };
    });
    await tidied(p); await mark(); asked.length = 0; await newEpoch(); await sleep(2500);
    const waited = await here();
    check('The page does not load itself again while the browser cannot store the words', waited && await ta.inputValue() === 'kept through its own reload');
    if (waited) {
      await p.evaluate(() => (window as Marked & { mend?: () => void }).mend!());
      await p.waitForFunction(() => !(window as Marked).stillHere); await ready();
    }
    check('Its own reload asks nothing and keeps them once it can', await ta.inputValue() === 'kept through its own reload' && !asked.length, { text: await ta.inputValue(), asked });

    // Agents has a composer of its own.
    await ta.fill('');
    const viewer = p.locator('#mesh-detail .ag-in textarea');
    await openAgents(p, sid);
    await viewer.fill('typed in Agents');
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await tidied(p); await reload();
    const inCard = await ta.inputValue();
    await openAgents(p, sid);
    check('Words typed in Agents are there again, and not in the card', await viewer.inputValue() === 'typed in Agents' && inCard === '', { agents: await viewer.inputValue(), inCard });
    await viewer.fill(''); await p.evaluate(() => window.__canvas.openView('canvas'));

    // So has the session panel of the editor layout.
    const panel = p.getByRole('region', { name: 'Session panel' }), inPanel = panel.locator('.ag-in textarea');
    const openPanel = async () => {
      await p.evaluate(sid => window.__canvas.openView('editor-layout', { kind: 'session', sid }), sid);
      if (!await until(() => inPanel.isEnabled(), 20000)) throw new Error('No composer in the panel');
    };
    await openPanel(); await inPanel.fill('typed in the panel');
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await tidied(p); await reload(); await openPanel();
    check('and so are words typed in the session panel', await inPanel.inputValue() === 'typed in the panel', await inPanel.inputValue());
    await inPanel.fill(''); await button('Close session tab', panel).click();
    await p.evaluate(() => window.__canvas.openView('canvas'));

    // The session is another one after the reload. The card is a new one: one out of Undo stays with its session.
    await removeCard(p, sid); await addCard(p, sid); await ready();
    await ta.fill('for the first session'); await tidied(p);
    await p.goto('about:blank');
    const old = (await sessions()).find(s => s.sid === sid)!.createdAt;
    await forgetFixtureSession(sid); await start(sid);
    await p.goto(ORIGIN + '/'); await ready();
    check('A new session under the same name does not get the words of the one before',
      (await sessions()).find(s => s.sid === sid)!.createdAt !== old && await ta.inputValue() === '' && !await drafts.isVisible());
    await reload();
    check('and they are not stored any longer', !await p.evaluate(() => (window as Marked).storedAtStart!.some(([, v]) => v.includes('for the first session'))));

    // The same, and the card on the board is attached to the new session already.
    await ta.fill('words for the one before'); await tidied(p); await p.goto('about:blank');
    await forgetFixtureSession(sid); await start(sid);
    const { createdAt: epoch, host } = (await sessions()).find(s => s.sid === sid)!;
    await p.route('**/api/board', async r => {
      if (r.request().method() !== 'GET') return r.fallback();
      const response = await r.fetch(), json = await response.json() as Board;
      (json.nodes[sid] as AcpNode).sessionAttachment = { epoch, host }; await r.fulfill({ response, json });
    });
    g.hold = true; g.rpcDrop = m => m.t === 'sessions' || m.t === 'session';
    await p.goto(ORIGIN + '/'); await booted(); await p.unroute('**/api/board'); await acpShow(p, sid);
    await ta.fill('words for the new one');
    await command(p, 'wb-card-remove', [sid]); await command(p, 'wb-selection-undo-remove');
    const unheard = await p.evaluate(sid => !window.__canvas.SESS[sid], sid);
    await answered(); g.rpcDrop = () => false;
    check('Undo brings a card back without the words for the session before', unheard && await once('words for the new one'), { unheard, text: await ta.inputValue() });
    await ta.fill(''); await tidied(p); await reload();

    // The session is gone after the reload, and nothing took its place.
    await openAgents(p, sid); await viewer.fill('for nobody any more');
    await p.evaluate(() => window.__canvas.openView('canvas')); await acpShow(p, sid); await ta.fill('nor in the card'); await tidied(p);
    await p.goto('about:blank'); await forgetFixtureSession(sid);
    g.rpcDrop = m => m.t === 'sessions';
    await p.goto(ORIGIN + '/'); await booted();
    const unknown = await asks(p);
    g.rpcDrop = () => false;
    await p.reload(); await booted();
    const listed = await until(async () => !await asks(p), 20000);
    check('Words for a session that is gone are let go once the hub has listed its sessions, and not before', unknown && !!listed, { unknown, listed });

    // It is forgotten while the page is open but hears nothing of it, except from the next list.
    await removeCard(p, sid); await start(sid);
    await p.waitForFunction(sid => window.__canvas.SESS[sid]?.alive, sid);
    await addCard(p, sid); await ready(); await ta.fill('in a card that is removed'); await command(p, 'wb-card-remove', [sid]);
    await openPanel(); await inPanel.fill('in the panel for nobody');
    const live = await asks(p);
    g.hold = true; g.rpcDrop = m => m.t === 'gone' || m.t === 'session'; await forgetFixtureSession(sid); g.rpcKick();
    await p.waitForFunction(sid => !window.__canvas.SESS[sid], sid, { timeout: 20000 });
    await panel.getByText('Session unavailable').waitFor({ timeout: 20000 });
    const lost = await asks(p);
    check('Words in the panel for a session that is gone after a connection was lost ask nothing any more', live && !lost, { live, lost });
    await p.evaluate(() => window.__canvas.openView('canvas')); await command(p, 'wb-selection-undo-remove');
    g.rpcDrop = () => false;
    check('nor do those that Undo brings back with a card of that session', await card.count() === 1 && !await asks(p), await card.count());

    // The same in the field of a card that is on the board and not attached.
    g.release(); await removeCard(p, sid); await start(sid);
    await p.waitForFunction(sid => window.__canvas.SESS[sid]?.alive, sid);
    await addCard(p, sid); await ready(); await ta.fill('in a card for nobody');
    const meant = await asks(p);
    g.hold = true; g.rpcDrop = m => m.t === 'gone' || m.t === 'session'; await forgetFixtureSession(sid); g.rpcKick();
    await p.waitForFunction(sid => !window.__canvas.SESS[sid], sid, { timeout: 20000 });
    check('nor do those in the field of a card that stays on the board', meant && !await asks(p), meant);
    g.rpcDrop = () => false; g.release();
  } finally {
    await removeCard(p, sid); await p.close();
    await forgetFixtureSession(sid);
  }
});

await stubSection('The browser asks before a tab with words for an agent closes (N114)', async () => {
  const sid = 'kept_drafts_8810';
  await start(sid);
  // A page for each question: one that closes without asking would take the other checks along.
  const closing = async (write: (p: Page) => Promise<unknown>) => {
    const p = await dpage();
    try {
      await until(() => p.evaluate(() => window.__perf?.frame?.online));
      if (!await acpIdle(p, sid)) throw new Error('The card is not idle');
      await acpShow(p, sid); await field(p).click();   // The browser asks only on a page that was used.
      await write(p); await tidied(p);
      return await closeTab(p);
    } finally { if (!p.isClosed()) await p.close(); }
  };
  const card = (p: Page) => p.locator(`.node[data-id="${sid}"]`), field = (p: Page) => card(p).locator('.ag-in textarea');
  const button = (p: Page, name: string) => card(p).getByRole('button', { name, exact: true });
  const P = await dpage();
  try {
    await addCard(P, sid); await tidied(P);
    const closes = async (name: string, write: (p: Page) => Promise<unknown>, wanted = 'beforeunload') => { const got = await closing(write); check(name, got === wanted, got); };
    await closes('Closing the tab asks nothing while a card is empty', async () => {}, 'closed');
    await closes('Closing the tab asks while a card has words that are not sent', p => field(p).fill('close to being lost'));
    await closes('and while they are in the prompt editor', async p => {
      await button(p, 'Edwin').click();
      await card(p).locator('.ag-editor-host .ed-input').focus(); await p.keyboard.type('close to being lost');
    });
    await closes('and while a card has only a draft that was put aside', async p => { await field(p).fill('put aside'); await button(p, 'Keep draft').click(); });
    await closes('and while words were left behind in Agents', async p => {
      await openAgents(p, sid); await p.locator('#mesh-detail .ag-in textarea').fill('left in Agents');
      await p.evaluate(() => window.__canvas.openView('canvas'));
    });
    // The reset is answered here and never reaches the server: the other sections go on with this board.
    const p = await dpage();
    try {
      if (!await acpIdle(p, sid)) throw new Error('The card is not idle');
      await openAgents(p, sid); const words = p.locator('#mesh-detail .ag-in textarea'); await words.fill('left before a reset');
      await p.evaluate(() => window.__canvas.openView('canvas')); await tidied(p);
      await p.route('**/api/board', r => r.request().method() === 'PUT' ? r.fulfill({ status: 204 }) : r.fallback());
      const answer = Promise.race([
        p.waitForEvent('dialog', { timeout: 0 }).then(async d => { const type = d.type(); await d.dismiss(); return type; }),
        p.waitForEvent('framenavigated', { timeout: 0 }).then(() => 'loaded'),
      ]);
      await p.evaluate(() => { void window.L.call('wb-board-reset'); });
      await p.locator('dialog.host-confirm').getByRole('button', { name: 'Reset board', exact: true }).click();
      const got = await answer;
      check('A reset of the board asks before it loads the new board over words left in Agents', got === 'beforeunload', got);
      if (got === 'beforeunload') {
        await openAgents(p, sid);
        check('and who stays still has them', await words.inputValue() === 'left before a reset');
      }
    } finally { await p.close(); }
    await closes('and nothing once the words were removed', async p => { await field(p).fill('changed my mind'); await field(p).fill(''); }, 'closed');
  } finally {
    await removeCard(P, sid); await P.close();
    await forgetFixtureSession(sid);
  }
});
