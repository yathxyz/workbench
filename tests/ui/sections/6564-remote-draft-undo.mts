import { routeSocket } from '../native-socket.mts';
import type { Page, WebSocketRoute } from 'playwright-core';
import { ORIGIN, settled } from '../daemon.mts';
import { check, section, state, until, watchErrors } from '../shared.mts';

type Open = Extract<AcpClientMsg, { t: 'open' }>;
interface Attachment { socket: WebSocketRoute; open: Open; commands: AcpClientMsg[] }
const ms = 5000;
const sid = 'remote-draft-undo', epoch = 51, host = 'draft-host';
const card: AcpNode = { id: sid, kind: 'acp', name: 'Draft undo', agent: 'stub', cwd: '/tmp', x: 180, y: 180, w: 550, h: 450 };
const boardWith = (node?: AcpNode): Board => ({ v: 5, nodes: node ? { [node.id]: node } : {}, edges: [], strokes: [], shapes: [], views: {}, cam: { x: 0, y: 0, z: 1 } });

await section('Remote removal undo restores only this tab’s draft and only for the original session', async () => {
  const context = await state.browser.newContext({ viewport: { width: 1500, height: 950 }, serviceWorkers: 'block' });
  const a = await context.newPage(), b = await context.newPage();
  watchErrors(a); watchErrors(b);
  let board = boardWith(card), revision = 0;
  const etag = () => `"draft-undo-${revision}"`;
  const fixture = async (p: Page) => {
    p.setDefaultTimeout(ms);
    await p.route('**/api/board', r => {
      const get = r.request().method() === 'GET';
      if (!get) { board = r.request().postDataJSON(); revision++; }
      const headers = { etag: etag(), 'x-workbench-board-scope': 'draft-undo' };
      return get ? r.fulfill({ json: board, headers }) : r.fulfill({ status: 204, headers });
    });
    const connections: Attachment[] = [];
    await routeSocket(p, /\/acp$/, socket => socket.onMessage(raw => {
      const msg: AcpClientMsg = JSON.parse(String(raw));
      if (msg.t === 'open') connections.push({ socket, open: msg, commands: [] });
      else connections.find(c => c.socket === socket)?.commands.push(msg);
    }));
    const opened = async (i: number) => {
      const conn = await until(() => connections[i], ms);
      if (!conn) throw new Error(`Missing ACP open ${i + 1}`);
      return conn;
    };
    const adopt = (data: Board) => p.evaluate(data => window.__canvas.boardAdopt(data), data);
    const sync = () => p.evaluate(tag => window.__canvas.boardChanged(tag), etag());
    const input = p.locator(`.node[data-id="${sid}"] .ag-in textarea`);
    const ready = () => p.waitForFunction(id => window.__canvas.live[id]?.backend.promptable(), sid);
    const boot = () => p.waitForFunction(() => window.__canvas?.BOOTED && window.__canvas.FR.ready, undefined, { timeout: 30000 });
    const prompts = () => connections.flatMap(c => c.commands.filter(m => m.t === 'prompt'));
    return { opened, adopt, sync, input, ready, boot, prompts };
  };
  const say = (c: Attachment, m: AcpServerMsg) => c.socket.send(JSON.stringify(m));
  const hello = (c: Attachment, source = host, createdAt = epoch, history = false) => {
    const info: AcpInfo = { sid, kind: 'acp', host: source, createdAt, updatedAt: createdAt, alive: true, viewers: 2, cwd: '/tmp', fault: null,
      state: 'idle', acp: { agent: 'stub', agentSessionId: null, revivable: false, activity: 'none', pending: [], last: null, headSeq: 0, seenSeq: 0, title: null, modeId: null } };
    say(c, { t: 'hello', status: 'attached', acpIncarnationActions: true, info, head: 0, from: 1, reset: false });
    if (!history) say(c, { t: 'replayed', head: 0, truncated: false });
  };
  const editorCommand = (name: string, args: string[] = []) => a.evaluate(async ({ name, args }) => { await window.L.call(name, args); }, { name, args });
  try {
    const A = await fixture(a), B = await fixture(b);
    await a.goto(ORIGIN + '/'); await b.goto(ORIGIN + '/');
    await Promise.all([A.boot(), B.boot()]);
    hello(await A.opened(0)); hello(await B.opened(0));
    await Promise.all([A.ready(), B.ready()]);
    const onlyA = 'private synthetic draft A', onlyB = 'private synthetic draft B';
    await A.input.fill(onlyA); await B.input.fill(onlyB);
    await editorCommand('wb-card-remove', [sid]);
    if (!await until(() => revision > 0 && !board.nodes[sid], ms) || !await settled(a)) throw new Error('Remote removal did not save');
    await B.sync();
    await B.input.waitFor({ state: 'detached' });
    const deletedRevision = revision;
    await editorCommand('wb-selection-undo-remove');
    if (!await until(() => revision > deletedRevision && board.nodes[sid], ms)) throw new Error('Undo did not save');
    const restored = board;
    await B.sync();
    const back = await B.opened(1);
    const beforeHello = await B.input.inputValue();
    hello(await A.opened(1)); hello(back);
    await Promise.all([A.ready(), B.ready()]);
    check('Remote undo restores each tab’s own text only after checking the attachment and sends neither draft',
      beforeHello === '' && await A.input.inputValue() === onlyA && await B.input.inputValue() === onlyB
      && back.open.epoch === epoch && !('agent' in back.open) && !A.prompts().length && !B.prompts().length,
      { beforeHello, a: await A.input.inputValue(), b: await B.input.inputValue(), open: back.open });
    const persisted = await b.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    check('Drafts are absent from board writes and shared or session storage',
      [onlyA, onlyB].every(text => !JSON.stringify(restored).includes(text) && !persisted.includes(text)));

    const pending = 'Already submitted in tab B';
    await B.input.fill(pending); await B.input.press('Enter');
    const submission = await until(() => B.prompts()[0], ms);
    if (!submission?.submissionId) throw new Error('Fixture submission did not start');
    await B.adopt(boardWith()); await B.adopt(restored);
    const replay = await B.opened(2);
    hello(replay, host, epoch, true);
    say(replay, { t: 'ev', ev: { e: 'prompt', seq: 1, ts: 1, prompt: submission.blocks, submissionId: 'other-submission' } });
    say(replay, { t: 'replayed', head: 1, truncated: false });
    await B.ready();
    check('Undo keeps an unacknowledged draft without sending again or confusing another tab’s identical prompt for its echo',
      await B.input.inputValue() === pending && B.prompts().length === 1);
    say(replay, { t: 'ev', ev: { e: 'prompt', seq: 2, ts: 2, prompt: submission.blocks, submissionId: submission.submissionId } });
    check('The original submission’s journal echo still clears the restored draft',
      !!await until(async () => await B.input.inputValue() === '', ms) && B.prompts().length === 1);

    const notForReplacements = 'Do not restore into a replacement';
    await B.input.fill(notForReplacements);
    await B.adopt(boardWith());
    for (const [index, attachment] of [undefined, { epoch: epoch + 1, host }, { epoch, host: 'different-draft-host' }].entries()) {
      await B.adopt(boardWith({ ...card, sessionAttachment: attachment }));
      const replacement = await B.opened(3 + index);
      await b.evaluate(id => { delete window.__canvas.SESS[id]; }, sid);
      hello(replacement, attachment?.host ?? host, attachment?.epoch ?? epoch);
      await B.ready();
      check(`A mount with ${!attachment ? 'no undo attachment' : index === 1 ? 'a different epoch' : 'a different host'} does not inherit the draft`,
        await B.input.inputValue() === '' && B.prompts().length === 1);
    }
    await B.adopt(restored);
    await b.evaluate(id => { delete window.__canvas.SESS[id]; }, sid);
    hello(await B.opened(6), 'different-draft-host');
    await b.waitForFunction(id => window.__canvas.live[id]?.backend.gone, sid);
    check('An undo attachment cannot expose a draft to a different host answering its open', await B.input.inputValue() === '');
    await B.adopt(boardWith());
    await b.reload(); await B.boot();
    hello(await B.opened(7));
    await B.ready();
    check('Reload does not recover the in-memory draft even for the same board and session', await B.input.inputValue() === '' && B.prompts().length === 1);

    await B.adopt(boardWith(card));
    hello(await B.opened(8)); await B.ready();
    await B.input.fill(onlyB);
    await B.adopt(restored);
    hello(await B.opened(9)); await B.ready();
    check('The draft also survives when the tab sees only the undone board and misses the deletion',
      await B.input.inputValue() === onlyB && B.prompts().length === 1);
  } finally { await context.close(); }
});
