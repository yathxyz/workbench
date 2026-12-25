import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { check, section, until } from '../shared.mts';
import { H, api, boardFile, dpage, pageText, settled, tidied } from '../daemon.mts';

// N93: a file made at a renamed file's old name is a file of its own.
const online = (p: Page) => until(() => p.evaluate(() => window.__perf?.frame?.online), 30000);
const filed = (p: Page) => until(() => p.evaluate(() => Object.values<BoardNode>(window.__canvas.S.nodes).every(n => n.kind !== 'buffer' || n.buf)), 30000);
const open = (p: Page, file: string, x: number) => p.evaluate(async ({ file, x }) => (await window.__canvas.frFileOpen(file, { x, y: 21000 }))!.id, { file, x });
const bufOf = (p: Page, id: string) => p.evaluate(id => { const n = window.__canvas.S.nodes[id]; return n?.kind === 'buffer' ? n.buf : undefined; }, id);
const rename = async (p: Page, from: string, to: string) => {
  const r = await p.evaluate(([from, to]) => window.Ed.sync.call({ cmd: 'rename-file', args: [from, to], ctx: {} }), [from, to]);
  if (r.error) throw new Error(`Could not rename the fixture: ${JSON.stringify(r.error)}`);
};

await section('A new file at a renamed file\'s old name', async () => {
  const folder = fs.mkdtempSync(path.join(H.notesDir, 'renamed-')), dir = path.basename(folder);
  const file = (name: string) => path.join(folder, name), read = (name: string) => fs.readFileSync(file(name), 'utf8');
  const p = await dpage(true, { isolated: true }), other = await dpage(true, { isolated: true });
  const made: string[] = [];
  try {
    await online(p); await online(other); await filed(p); await settled(p);
    // One tab: it follows the rename, and then opens the new file.
    fs.writeFileSync(file('todo.md'), 'old list\n');
    const first = await open(p, dir + '/todo.md', 21000); made.push(first);
    await until(async () => await pageText(p, first) === 'old list\n');
    await rename(p, dir + '/todo.md', dir + '/todo-old.md');
    const followed = await until(async () => await bufOf(p, first) === dir + '/todo-old.md'); await settled(p);
    fs.writeFileSync(file('todo.md'), 'new list\n');
    const second = await open(p, dir + '/todo.md', 21600); made.push(second);
    const shown = await until(async () => await pageText(p, second) || null);
    check('N93: the card opened for the new file shows the new file', followed && second !== first && shown === 'new list\n',
      JSON.stringify({ followed, name: await p.evaluate(id => window.__canvas.S.nodes[id].name, second), board: await bufOf(p, second), replica: await p.evaluate(id => window.__canvas.live[id]?.buf?.id, second), shown }));
    await p.evaluate(id => window.__canvas.jumpNode(window.__canvas.S.nodes[id], 1), second);
    await p.locator(`.node[data-id="${second}"] .edwin-frame .ln`).first().click();
    await until(() => p.evaluate(() => !!document.activeElement?.closest('.edwin-frame')));
    await p.keyboard.press('Shift+G'); await p.keyboard.press('Shift+A'); await p.keyboard.type(' typed'); await p.keyboard.press('Escape');
    await until(() => ['todo.md', 'todo-old.md'].some(f => read(f).includes('typed')));
    check('N93: what is typed on it goes into the new file, and the renamed one stays as it was',
      read('todo.md').includes('typed') && read('todo-old.md') === 'old list\n', JSON.stringify({ 'todo.md': read('todo.md'), 'todo-old.md': read('todo-old.md') }));
    const again = await open(p, dir + '/todo.md', 22200); if (!made.includes(again)) made.push(again);
    check('N93: opening the new file again shows the same card', again === second, JSON.stringify({ second, again }));
    await settled(p);
    // A device that never heard of the rename saves the board with the old name on the first card.
    const r = await api('/api/board'), stale: Board = await r.json(); (stale.nodes[first] as PageNode).buf = dir + '/todo.md';
    const put = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': r.headers.get('ETag')! }, body: JSON.stringify(stale) }), tag = put.headers.get('ETag');
    await until(() => boardFile()!.nodes[first] && (boardFile()!.nodes[first] as PageNode).buf === dir + '/todo-old.md'); await settled(p);
    const names = { 'renamed here': await bufOf(p, first), 'new here': await bufOf(p, second), 'renamed on the board': (boardFile()!.nodes[first] as PageNode).buf, 'new on the board': (boardFile()!.nodes[second] as PageNode).buf };
    check('N93: a board that still has the old name for the renamed file gives its card the new name, and the new file\'s card keeps its own', put.status === 204 && await p.evaluate(tag => window.__canvas.BOARD_ETAG !== tag, tag)
      && names['renamed here'] === dir + '/todo-old.md' && names['renamed on the board'] === dir + '/todo-old.md' && names['new here'] === dir + '/todo.md' && names['new on the board'] === dir + '/todo.md', JSON.stringify(names));
    // The new file is renamed as well, and that device saves the first card with its first name once more.
    await rename(p, dir + '/todo.md', dir + '/todo-second.md');
    await until(async () => await bufOf(p, second) === dir + '/todo-second.md'); await settled(p);
    const r2 = await api('/api/board'), stale2: Board = await r2.json(); (stale2.nodes[first] as PageNode).buf = dir + '/todo.md';
    const put2 = await api('/api/board', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': r2.headers.get('ETag')! }, body: JSON.stringify(stale2) });
    await until(() => (boardFile()!.nodes[first] as PageNode).buf !== dir + '/todo.md'); await settled(p);
    const two = { first: await bufOf(p, first), second: await bufOf(p, second), 'first on the board': (boardFile()!.nodes[first] as PageNode).buf };
    check('N93: when the new file is renamed too, that board does not lead the first card to the second file', put2.status === 204 && two.first === dir + '/todo-old.md' && two['first on the board'] === two.first && two.second === dir + '/todo-second.md', JSON.stringify(two));

    // Two devices: one follows the rename; the other opens the new file and saves the board.
    fs.writeFileSync(file('plan.md'), 'old plan\n');
    const plan = await open(p, dir + '/plan.md', 23000); made.push(plan);
    await until(async () => await pageText(p, plan) === 'old plan\n');
    await rename(p, dir + '/plan.md', dir + '/plan-old.md');
    await until(async () => await bufOf(p, plan) === dir + '/plan-old.md'); await settled(p);
    await until(async () => await bufOf(other, plan) === dir + '/plan-old.md'); await settled(other);
    await other.reload(); await until(() => other.evaluate(() => window.__canvas?.BOOTED)); await online(other);   // it never heard of the rename
    fs.writeFileSync(file('plan.md'), 'new plan\n');
    const theirs = await open(other, dir + '/plan.md', 23600); made.push(theirs);
    const right = await until(async () => await pageText(other, theirs) || null);
    const theirBuf = await bufOf(other, theirs); await settled(other);
    await until(() => p.evaluate(id => !!window.__canvas.S.nodes[id], theirs)); await settled(p); await settled(other);
    const kept = (boardFile()!.nodes[theirs] as PageNode).buf;
    check('N93: another device\'s card for the new file still names that file after this tab took the board',
      right === 'new plan\n' && theirBuf === dir + '/plan.md' && kept === dir + '/plan.md', JSON.stringify({ right, theirBuf, 'board file': kept, 'their card now': await bufOf(other, theirs) }));
  } finally {
    await p.evaluate(ids => { for (const id of ids) if (window.__canvas.S.nodes[id]) window.__canvas.removeNode(id); }, made);
    await tidied(p); await p.close(); await other.close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
