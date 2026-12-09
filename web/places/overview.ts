import { DESK, WIN } from '../board/persistence';
import { AGENT_TOOLS, findNode } from '../board/tools';
import { depthOf, descendants, fullPath, LABEL_H, stashed } from '../canvas/layout';
import { jumpNode } from '../canvas/nodes';
import { findFolder } from '../canvas/selection';
import { $, $$, clamp, el } from '../core/dom';
import { pathOf, S } from '../core/state';
import { attnBad, attnNext, deskAlso, deskAt, deskAttention, deskDelete, deskFree, deskGo, deskHolds, deskLayout,
  deskList, deskName, deskNew, deskOpenFolder, deskPin, deskPinned, deskPlace, deskPromote, deskQuery, deskQueryAsk,
  deskQueryParse, deskQuerySet, deskRename, deskRevert, deskSaveState, deskSend, deskSticky, deskTargets, isSticky,
  ovlHas, tileRects } from './desks';
import { ovlSend, ovlToggle, ringOpen } from './ring';
import { toast } from '../shell/chrome';
import { KC } from '../shell/keymap';
import { askName, cmd } from '../shell/palette';
import { setView, VIEW } from '../views/switch';

// ---- the overview (leader g): every desk as a far-zoom drawing (folders as frames, cards as named boxes), the Board first
// and the attention desk last. Arrows move between desks, letters search card names across all of them, Backspace takes
// a letter back, a digit goes to that desk, Enter goes to the selected desk (with a search, to its first match), Esc stays.
/* A card or folder as a desk's overview drawing places it. */
interface DeskItemBox { n: BoardNode; x: number; y: number; w: number; h: number }
export const OVW: { on: boolean; sel: number; q: string; slots: number[] } = { on: false, sel: 0, q: '', slots: [] };
export function deskItems(slot: number): DeskItemBox[] {
  const board = (n: BoardNode) => { const p = DESK.snap?.pos[n.id]; return p ? { x: p[0], y: p[1], w: p[2], h: p[3] } : { x: n.x, y: n.y, w: n.w, h: n.h }; };
  const all = Object.values(S.nodes).filter(n => n.kind !== 'ghost' && !ovlHas(n));   // the overlay's cards are on no desk
  if (slot === DESK.cur) return all.filter(n => !stashed(n)).map(n => ({ n, x: n.x, y: n.y, w: n.w, h: n.h }));
  if (slot === 0) return all.map(n => ({ n, ...board(n) }));
  let d = slot === 9 ? deskAttention() : deskAt(slot); if (!d) return [];
  if (d.query) { const was = d.members; d = { ...d, members: Object.fromEntries(deskQuery(d.query).map(id => [id, was[id] || null])) }; }   // what entering it would show
  const out: DeskItemBox[] = [], seen = new Set<string>(), ids = Object.keys(d.members).map(id => S.nodes[id]).filter(Boolean).sort((a, b) => depthOf(a) - depthOf(b));
  const vr = slot === 9 ? tileRects(ids.length, 1600, 900, 0, 0) : null;
  ids.forEach((m, i) => {
    const b = board(m), r = vr ? { x: vr[i][0], y: vr[i][1], w: vr[i][2], h: vr[i][3] } : d.members[m.id] ? { x: d.members[m.id]![0], y: d.members[m.id]![1], w: d.members[m.id]![2], h: d.members[m.id]![3] } : b;
    if (!seen.has(m.id)) { out.push({ n: m, ...r }); seen.add(m.id); }
    if (m.kind === 'frame' && !vr) for (const k of descendants(m.id)) if (!seen.has(k.id) && !(k.id in d.members)) { const q = board(k); out.push({ n: k, x: q.x + r.x - b.x, y: q.y + r.y - b.y, w: q.w, h: q.h }); seen.add(k.id); }
  });
  for (const id of S.sticky || []) { const n = S.nodes[id]; if (n && !seen.has(id)) out.push({ n, ...board(n) }); }
  return out;
}
export function ovwOpen() {
  if (VIEW !== 'canvas') setView('canvas');
  OVW.slots = [0, ...deskList().map(d => d.slot), ...(attnBad().size ? [9] : [])];
  OVW.on = true; OVW.q = ''; OVW.sel = Math.max(0, OVW.slots.indexOf(DESK.cur)); ovwRender();
}
export function ovwClose() { OVW.on = false; $('#overview')?.remove(); }
const ovwMatch = (n: BoardNode) => !!OVW.q && (n.name || '').toLowerCase().includes(OVW.q);
export function ovwRender() {
  let box = $('#overview') as HTMLElement | null; if (!box) { box = el('div'); box.id = 'overview'; document.body.append(box); }
  const head = el('div', 'ov-head'); head.textContent = OVW.q ? 'Search: ' + OVW.q : 'Desks: arrows move · letters search · a digit goes there · Enter goes · Esc stays';
  const grid = el('div', 'ov-grid'), PW = 240, PH = 140, bad = attnBad();
  OVW.slots.forEach((slot, i) => {
    const items = deskItems(slot), hits = items.filter(it => ovwMatch(it.n)).length;
    const p = el('div', 'ov-desk' + (i === OVW.sel ? ' sel' : '') + (slot === DESK.cur ? ' cur' : '') + (OVW.q && !hits ? ' miss' : '')); p.dataset.slot = slot as unknown as string;
    const t = el('div', 'ov-title'); const nc = items.filter(it => it.n.kind !== 'frame').length; t.textContent = (slot === 9 ? '9 attention' : deskName(deskAt(slot))) + ' · ' + nc + ' card' + (nc === 1 ? '' : 's') + (OVW.q ? ' · ' + hits + ' match' + (hits === 1 ? '' : 'es') : '');
    const map = el('div', 'ov-map');
    if (items.length) {
      const top = (it: DeskItemBox) => it.y - (it.n.kind === 'frame' ? LABEL_H : 0);
      const x0 = Math.min(...items.map(it => it.x)), y0 = Math.min(...items.map(top)), x1 = Math.max(...items.map(it => it.x + it.w)), y1 = Math.max(...items.map(it => it.y + it.h));
      const k = Math.min(PW / Math.max(1, x1 - x0), PH / Math.max(1, y1 - y0));
      for (const it of items.sort((a, b) => ((b.n.kind === 'frame') as unknown as number) - ((a.n.kind === 'frame') as unknown as number) || depthOf(a.n) - depthOf(b.n))) {
        const b = el('div', 'ov-box' + (it.n.kind === 'frame' ? ' f' : '') + (ovwMatch(it.n) ? ' hit' : '') + (bad.has(it.n.id) ? ' bad' : '') + (isSticky(it.n) ? ' sticky' : ''));
        Object.assign(b.style, { left: Math.round((it.x - x0) * k) + 'px', top: Math.round((top(it) - y0) * k) + 'px', width: Math.max(3, Math.round(it.w * k)) + 'px', height: Math.max(3, Math.round((it.y + it.h - top(it)) * k)) + 'px' });
        if (it.w * k > 40 && it.h * k > 12) b.textContent = it.n.name || ''; b.title = it.n.name || ''; map.append(b);
      }
    }
    p.append(t, map); p.onclick = () => { OVW.sel = i; ovwGo(); }; grid.append(p);
  });
  box.replaceChildren(head, grid);
}
export function ovwMove(dx: number, dy: number) {
  const ps = $$('#overview .ov-desk'); if (!ps.length) return;
  const cols = Math.max(1, ps.filter(p => p.offsetTop === ps[0].offsetTop).length);
  OVW.sel = clamp(OVW.sel + dx + dy * cols, 0, ps.length - 1); ovwRender();
}
export function ovwType(ch: string) {
  OVW.q += ch.toLowerCase();
  const has = (i: number) => deskItems(OVW.slots[i]).some(it => ovwMatch(it.n));
  if (!has(OVW.sel)) { const j = OVW.slots.findIndex((_, i) => has(i)); if (j >= 0) OVW.sel = j; }
  ovwRender();
}
export function ovwGo(slot?: number) {
  if (slot === undefined) slot = OVW.slots[OVW.sel];
  const hit = OVW.q && deskItems(slot).map(it => it.n).find(n => n.kind !== 'frame' && ovwMatch(n)) || null;
  ovwClose();
  if (slot === 9 && !attnBad().size) return toast('Nothing needs a look.');
  if (slot !== DESK.cur) deskGo(slot, !!hit);
  if (hit && S.nodes[hit.id]) jumpNode(S.nodes[hit.id]);
}
// D3: desks for agents and for `wb desk` (which runs these over web.sock in the tab used last)
const deskItemName = (n: BoardNode) => n.kind === 'frame' ? fullPath(n) + '/' : pathOf(n.id);
export function deskDescribe(): string {
  const here = deskPlace(), bad = attnBad(), out: string[] = [];
  const line = (d: Desk | null, slot: number) => {
    const ids = d ? Object.keys(d.members).filter(id => S.nodes[id]) : [];
    const what = !d ? `0 Board: every card at its place` : d.smart ? `9 attention: ${ids.length} card(s) that need a look, tiled` : `${deskName(d)}: ${ids.length} item(s)${d.query ? ` matching the query ${d.query}` : ''}, ${deskPinned(d) ? 'pinned in the board' + (d.saved ? ', with a saved state' : '') : 'this device only'}, ${d.layout || 'free'}`;
    const k = slot === 9 ? 0 : [...bad].filter(id => deskHolds(d, S.nodes[id])).length;
    const marks = [slot === here ? 'shown' : '', WIN.others(slot) ? 'shown in another window' : '', k ? k + ' need a look' : ''].filter(Boolean);
    out.push(what + (marks.length ? ` [${marks.join('; ')}]` : ''));
    for (const id of ids) out.push('  ' + deskItemName(S.nodes[id]));
  };
  line(null, 0);
  for (const d of deskList()) line(d, d.slot);
  if (bad.size) line(DESK.cur === 9 ? deskAt(9) : deskAttention(), 9);
  if (typeof here === 'string') out.push(`perspective ${here.slice(6)}: shown (the Board is kept as made)`);
  if (S.sticky?.length) out.push('sticky on every desk: ' + S.sticky.filter(id => S.nodes[id]).map(id => deskItemName(S.nodes[id])).join(', '));
  return out.join('\n');
}
const deskArg = (v: unknown): number => { const k = typeof v === 'number' ? v : /^\s*\d\s*$/.test(String(v ?? '')) ? +(v as string) : NaN; if (!(Number.isInteger(k) && k >= 0 && k <= 9)) throw new Error('desk must be a digit 0-9 (0 is the Board, 9 the attention desk)'); return k; };

export function registerOverview(): void {
  cmd('Desk: overview of every desk', () => ovwOpen(), '@overview');
  cmd('Desk: recent places (desks, focus tabs, views)', () => ringOpen(), '@ring');
  cmd('Desk: the attention desk (cards that need a look)', () => deskGo(9), '@desk.9');
  cmd('Attention: next item that needs a look (across desks)', () => attnNext(), '@attn.next');
  cmd('Desk: promote the selection to the Board (its place on this desk)', () => deskPromote(), '@desk.promote', () => !!DESK.cur);
  cmd('Desk: sticky (the selected cards on every desk) on or off', () => deskSticky(), '@desk.sticky');
  cmd('Desk: layout: free, tile, columns (cycles)', () => deskLayout(), '@desk.layout', () => !!DESK.cur);
  cmd('Desk: open the active folder as a desk', () => deskOpenFolder(), '@desk.open');
  cmd('Scratch overlay: show or hide', () => ovlToggle(), '@overlay');
  cmd('Scratch overlay: put the selected cards in (again: take them out)', () => ovlSend(), '@overlay.send');
  cmd('Desk: go to…', () => askName('Desk number: 0 Board' + deskList().map(d => '  ·  ' + deskName(d)).join(''), '', v => deskGo(+String(v).trim())));
  cmd('Desk: previous', () => KC['desk.prev'](), '@desk.prev');
  cmd('Desk: send the selection to…', () => askName('Send to desk number (0 takes it off this desk)', '', v => deskSend(+String(v).trim())));
  cmd('Desk: new desk with the selection', () => deskNew(), '@desk.new');
  cmd('Desk: query desk: new, or change the shown one\'s query', () => deskQueryAsk(), '@desk.query');
  cmd('Desk: rename this desk', () => deskRename(), '@desk.rename', () => !!DESK.cur);
  cmd('Desk: pin or unpin this desk', () => deskPin(), '@desk.pin', () => !!DESK.cur);
  cmd('Desk: take the selection off this desk', () => deskSend(0), '@desk.off', () => !!DESK.cur);
  cmd('Desk: which desks hold the active item', () => deskAlso(), '@desk.which');
  cmd('Desk: delete this desk', () => deskDelete(), '@desk.delete', () => !!DESK.cur);
  cmd('Desk: revert to its saved state (pinned desks)', () => deskRevert(), '@desk.revert', () => !!DESK.cur);
  cmd('Desk: make this its saved state (pinned desks)', () => deskSaveState(), '@desk.keep', () => !!DESK.cur);
  AGENT_TOOLS.push(
    { name: 'list_desks', description: 'List the desks (§10.8): 0 the Board, 1-8 named arrangements of some cards, 9 the cards that need a look. Each line gives the desk, its item count, pinned or this device only, its layout (free, tile, columns), and whether it is shown; the item paths follow, indented.', inputSchema: { type: 'object', properties: {} },
      run: () => deskDescribe() },
    { name: 'go_to_desk', description: 'Show a desk in the user\'s view: 0 the Board, 1-8 a desk (an unused number makes an empty one on this device), 9 the cards that need a look.', inputSchema: { type: 'object', properties: { desk: { type: 'integer', minimum: 0, maximum: 9 } }, required: ['desk'] },
      run: ({ desk }: { desk?: unknown }) => { const k = deskArg(desk); if (k === 9 && !attnBad().size) throw new Error('nothing needs a look: desk 9 is empty'); if (k !== deskPlace()) deskGo(k, true); return 'showing desk ' + (k === 9 ? '9 attention' : deskName(deskAt(k))); } },
    { name: 'query_desk', description: 'Make a query desk, or change one\'s query: its cards are the ones the query matches, found again each time it is shown. Words must all match; -word negates; commas give alternatives: tag:T kind:K (page, shell, agent, folder, artifact, web, sketch, image, ref) host:H (local is the serving daemon) board:/PATH state:S (bad: needs a look; or a session state such as running, waiting_permission, done) name:TEXT, a bare word is name:. desk: 1-8 (default: the shown query desk, else a free number). An empty query makes it a plain desk. The desk is then shown.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, desk: { type: 'integer', minimum: 1, maximum: 8 } }, required: ['query'] },
      run: ({ query, desk }: { query?: unknown; desk?: unknown }) => {
        const k = desk === undefined || desk === null ? (deskAt(DESK.cur)?.query ? DESK.cur : deskFree()) : deskArg(desk);
        if (!k) throw new Error('every desk 1-8 is in use');
        if (k === 9) throw new Error('desk 9 is the attention desk: its query is fixed');
        const err = String(query ?? '').trim() && deskQueryParse(String(query)); if (typeof err === 'string') throw new Error(err);
        return deskQuerySet(k, String(query ?? '').trim());
      } },
    { name: 'send_to_desk', description: 'Put cards or folders on desk 1-8 at the places they have now; desk 0 takes them off the shown desk. items are node or folder paths (default: the user\'s selection). From a desk they move, unless keep; follow then shows that desk.', inputSchema: { type: 'object', properties: { desk: { type: 'integer', minimum: 0, maximum: 9 }, items: { type: 'array', items: { type: 'string' } }, keep: { type: 'boolean' }, follow: { type: 'boolean' } }, required: ['desk'] },
      run: ({ desk, items, keep, follow }: { desk?: unknown; items?: unknown; keep?: unknown; follow?: unknown }) => {
        const k = deskArg(desk), ns = Array.isArray(items) && items.length ? items.map(p => { const n = findNode(p) || findFolder(p); if (!n) throw new Error('nothing at ' + p); return n; }) : deskTargets();
        if (k === 9) throw new Error('desk 9 holds the cards that need a look: nothing can be sent there');
        if (!ns.length) throw new Error('no items given and nothing selected');
        if (k && k === DESK.cur) throw new Error('desk ' + k + ' is the one shown: the items are on it');
        if (!k && (!DESK.cur || keep)) throw new Error('every item is on the Board already: desk 0 takes items off the shown desk');
        return deskSend(k, { items: ns, keep: !!keep, follow: !!follow });
      } },
  );
}
