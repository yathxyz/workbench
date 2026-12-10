import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { api, newTerm, typeIn } from './daemon.mts';
import { check } from './shared.mts';

// Seed the harness HOME before the board can cache a directory listing.
export async function seedBoardFiles(): Promise<string> {
  const { path: home } = await (await api('/api/ls?path=~')).json() as { path: string };
  const root = path.join(home, 'files'), project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'README.md'), 'project readme\n');
  fs.writeFileSync(path.join(root, 'memo.txt'), 'buy pens\n');
  fs.linkSync(path.join(project, 'README.md'), path.join(root, 'readme-hard'));
  fs.symlinkSync('project', path.join(root, 'notes'));
  fs.symlinkSync('project/README.md', path.join(root, 'readme-link'));
  return project;
}

// Exercise the directory relation against the same HOME as the PTY and edwind.
export async function boardFiles(p: Page, project: string) {
  const root = path.dirname(project);
  const sid = await newTerm(p, 'files-shell'), sh = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  await typeIn(p, sid, `cd ${sh(root)}\r`);
  await p.waitForFunction(({ sid, root }) => window.__canvas.S.nodes[sid]?._cwdLive === root, { sid, root });
  const st = await p.evaluate(async ({ sid, root, project }) => {
    const c = window.__canvas, s = c.S;
    c.perspSet('fs', true);
    const frame = Object.values<FrameNode>(s.nodes).find(n => n.derived === 'fs' && n.fsPath === root)!;
    const shellIn = s.nodes[sid].in === frame.id;
    const count = await c.fsExpand(frame), again = await c.fsExpand(frame);
    const ghost = (name: string) => c.kidsOf(frame.id).find((n: BoardNode) => n.kind === 'ghost' && n.name === name);
    const hard = ghost('readme-hard'), link = ghost('notes'), memo = ghost('memo.txt');
    const dir = c.ghostOpen(ghost('project'));
    return { sid, shellIn, count, again, frame: frame.id, project: dir.id, nested: dir.in === frame.id && dir.fsPath === project,
      hard: hard.id, hardBadge: c.live[hard.id].body.textContent, link: link.id, memo: memo.id };
  }, { sid, root, project });
  check('filesystem perspective: shells sit in their cwd, directory folders nest, and entries are listed only once', st.shellIn && st.nested && st.count === 5 && st.again === 0, JSON.stringify(st));
  await p.waitForFunction(({ project }) => window.__canvas.kidsOf(project).some((n: BoardNode) => n.name === 'README.md'), st);
  const edges = await p.evaluate(({ hard, link, project, sid, memo }) => {
    const c = window.__canvas, s = c.S, readme = c.kidsOf(project).find((n: BoardNode) => n.name === 'README.md');
    const has = (from: string, to: string, type: string) => c.PERSP.edges.some((e: Edge) => e.from === from && e.to === to && e.type === type);
    const r = { symlink: has(link, project, 'symlink'), hardlink: readme.hardlink === hard && readme.nlink === 2 && has(readme.id, hard, 'hardlink'), detail: c.live[readme.id].body.textContent };
    c.adopt(s.nodes[sid], s.nodes[project], null, true);
    c.adopt(s.nodes[memo], s.nodes[project], null, true);
    return r;
  }, st);
  check('filesystem perspective: symlinks connect to their target; two names of an inode carry a count, a second-name badge and a hardlink edge', edges.symlink && edges.hardlink && /×2/.test(st.hardBadge) && edges.detail.includes(path.join(root, 'readme-hard')), JSON.stringify(edges));
  await p.waitForFunction(({ sid, project }) => { const c = window.__canvas, n = c.S.nodes[sid]; return n._cwdLive === project && c.S.nodes[n.in]?.fsPath === project; }, { sid, project });
  check('dropping a shell changes its real cwd; a file drop asks before moving anything', (await p.textContent('#ask-label'))?.startsWith(`Move ${root}/memo.txt into ${project}?`) && fs.existsSync(path.join(root, 'memo.txt')));
  await p.fill('#ask-in', 'yes'); await p.keyboard.press('Enter');
  await p.waitForFunction(({ memo, project }) => window.__canvas.S.nodes[memo]?.in === project, st);
  const opened = await p.evaluate(async memo => {
    const c = window.__canvas;
    const ghost = c.S.nodes[memo], pos = [ghost.in, ghost.x, ghost.y].join();
    const files = Object.keys(c.S.nodes).length;
    const shown = await c.ghostOpen(ghost);
    const frame = window.Ed.E.frames.find(f => f.root.closest('#v-editor-layout'));
    const r = { shown, buf: frame?.buffer.id, text: frame?.buffer.text, unchanged: c.S.nodes[memo] === ghost &&
      [ghost.in, ghost.x, ghost.y].join() === pos && Object.keys(c.S.nodes).length === files };
    await c.openView('canvas');
    c.perspSet('manual', true);
    return { ...r, clean: !Object.values<BoardNode & { derived?: string }>(c.S.nodes).some(x => x.derived || x.kind === 'ghost') && !c.PERSP.edges.length };
  }, st.memo);
  check('confirmed move reaches disk; opening the ghost browses text without altering the board and manual clears the derived layout', !fs.existsSync(path.join(root, 'memo.txt')) && fs.readFileSync(path.join(project, 'memo.txt'), 'utf8') === 'buy pens\n' && opened.shown && opened.buf?.endsWith('/project/memo.txt') && opened.text === 'buy pens\n' && opened.unchanged && opened.clean, JSON.stringify(opened));

  const key = 'fs:' + root;
  const preview = (name: string, text: string) => p.waitForFunction(({ key, name, text }) => {
    const c = window.__canvas, row = c.rgEntries(key).find((e: RgEntry) => e.name === name);
    if (!row) return false;
    c.rgPreview(row); return document.querySelector('#rg-prev')?.textContent?.includes(text);
  }, { key, name, text });
  await preview('readme-link', 'project readme'); await preview('notes', 'README.md');
  const rows = await p.evaluate(key => window.__canvas.rgEntries(key).map((e: RgEntry) => [e.name, e.meta]), key);
  check('navigator previews file and directory symlink targets and labels hard links', rows.some(([name, meta]: string[]) => name === 'readme-hard' && meta === 'hardlink ×2'), JSON.stringify(rows));
  // Linux's procfs is a mount in both the checkout and the check sandbox; no privileged mount setup needed.
  const mount = await p.evaluate(async () => {
    const c = window.__canvas; c.perspSet('fs', true);
    const f = c.fsFrameFor('', '/'); await c.fsExpand(f);
    const m = c.kidsOf(f.id).find((n: BoardNode) => n.kind === 'ghost' && n.mount && n.dir);
    if (!m) return null;
    const badge = c.live[m.id].body.textContent, dir = c.ghostOpen(m);
    return { name: m.name, id: dir.id, badge, mounted: dir.mount && c.live[dir.id].el.classList.contains('d-mount') };
  });
  if (mount) await p.waitForFunction(id => window.__canvas.S.nodes[id]?.fsListed, mount.id);
  const mountRow = mount && await p.waitForFunction(name => window.__canvas.rgEntries('fs:/').some((e: RgEntry) => e.name === name && e.meta === 'mount'), mount.name);
  check('a mounted directory has a badge as a ghost, a folder and a navigator entry', mount?.mounted && /⛁/.test(mount.badge) && !!mountRow, JSON.stringify(mount));
  await p.evaluate(sid => { const c = window.__canvas; c.perspSet('manual', true); c.removeNode(sid); }, sid);
}
