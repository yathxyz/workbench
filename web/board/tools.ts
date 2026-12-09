import { dirty, syncBuffers } from './persistence';
import { daemonSample, INFO } from './rpc';
import { termLines } from '../canvas/camera';
import { updateAllTitles } from '../canvas/cards';
import { renderLinks } from '../canvas/edges';
import { strokeWorldPts } from '../canvas/ink';
import { shellDefault } from '../canvas/input';
import { FSHAPES, fullPath, setMode } from '../canvas/layout';
import { addNode, type AddNodeArg, spawnChild, viewCenterWorld } from '../canvas/nodes';
import { adopt, findFolder } from '../canvas/selection';
import { addShape, arrowEnds } from '../canvas/shapes';
import { pdfText } from '../cards/pdf';
import { uid } from '../core/dom';
import { activeId, clean, FR, live, nodeList, pathOf, S } from '../core/state';
import { frAppend, frReplaceAll, frWhenWritable } from '../pages/edwin';
import { freeSpot, openPage } from '../pages/links';
import { pageEdit, pageSetText, pageTextFull } from '../pages/text-doc';
import { palSearch } from '../shell/palette';
import { boardAt } from '../views/navigator';

// ------------------------------------------------------------------ agent
// Runs on the server's model through the `sample` capability. Tools are page functions over the board.
/* The page's `sample` capability (daemonSample): a model call that streams text and runs tools. */
interface PageSampleFn {
  (input: unknown, opts?: PageSampleOpts): Promise<SampleResult>;
  limits?(): Promise<{ maxPromptBytes?: number; images?: boolean; tools?: boolean } | null>;
}
/* What a page passes to its `sample` call. */
interface PageSampleOpts {
  modelTier?: string; model?: string; effort?: string; cache?: boolean;
  images?: Blob[]; tools?: PageSampleTool[]; signal?: AbortSignal;
  onText?: (d: { text: string; delta?: string }) => void;
}
/* A tool as a page hands it to `sample`: the spec and the function that runs a call. */
interface PageSampleTool extends AgentToolSpec { execute(input: AgentToolInput | undefined, ctx: { signal?: AbortSignal }): Promise<unknown> }
let samplePromise: Promise<PageSampleFn | null> | null = null;
export function getSample(): Promise<PageSampleFn | null> {
  if (!samplePromise) samplePromise = INFO?.sample ? Promise.resolve(daemonSample()) : Promise.resolve(null);
  return samplePromise;
}
export function findNode(p: string | null | undefined): BoardNode | null {
  if (!p) return null;
  p = String(p).trim().replace(/^\[\[|\]\]$/g, '');
  if (p === 'dock' && S.dockTerm) return S.dockTerm;
  const all = nodeList(), low = p.toLowerCase();
  const hit = all.find(n => pathOf(n.id) === p) || all.find(n => pathOf(n.id).toLowerCase() === low) || all.find(n => n.name.toLowerCase() === low) || all.find(n => n.id === p) || null;
  if (hit) return hit;
  return boardAt(p.replace(/^board:/, '').replace(/^\/+/, '')) || null;   // folder path as addresses write it (board:/folder/name)
}
export const str = (v: unknown) => (v == null ? '' : String(v));
export const AGENT_TOOLS: AgentTool[] = [];
export const n0 = () => (activeId && S.nodes[activeId]) || null;
export function pulse(id: string) { const L = live[id]; if (!L) return; L.el!.classList.remove('pulse'); void L.el!.offsetWidth; L.el!.classList.add('pulse'); }

export function inkBox(ids: string[]): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of S.strokes) if (ids.includes(s.id)) for (const [x, y] of strokeWorldPts(s)) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return x0 < Infinity ? { x0, y0, x1, y1 } : null;
}

export function registerTools(): void {
  AGENT_TOOLS.push(
    { name: 'read_node', description: 'Read a node by path. A page returns its markdown; a shell returns its last 80 lines of output; a ref returns its text.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: async ({ path }: { path: string }) => {
        const n = findNode(path); if (!n) throw new Error('no node at ' + path);
        syncBuffers();
        if (n.kind === 'buffer') return (await pageTextFull(n)).slice(0, 8000);   // the replica is what every editor sees (R13.7)
        if (live[n.id]?.term) return termLines(live[n.id], 80).join('\n') || '(empty)';
        if (n.kind === 'acp') return live[n.id]?.backend?.text!(40) ?? '(not mounted)';
        if (n.kind === 'pdf') return pdfText(n, n.pos?.page || 1, (n.pos?.page || 1) + 1, 8000);   // read_pdf reads any pages
        return (n as RefNode).text || '';
      } },
    { name: 'run_in_shell', description: 'Type a command into a shell node and press Enter. Returns the new output, up to 60 lines.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, command: { type: 'string' } }, required: ['path', 'command'] },
      run: async ({ path, command }: { path: string; command: string }, ctx?: { signal?: AbortSignal }) => {
        const n = findNode(path), L = n && live[n.id]; if (!L?.term) throw new Error('not a shell: ' + path);
        const before = termLines(L, 2000);
        L.backend!.input(str(command).replace(/\n/g, '\r') + '\r'); pulse(n!.id);
        let last = '', stable = 0;
        for (let i = 0; i < 40 && stable < 3 && !ctx?.signal?.aborted; i++) { await new Promise(r => setTimeout(r, 200)); const cur = termLines(L, 2000).join('\n'); stable = cur === last ? stable + 1 : 0; last = cur; }
        const after = termLines(L, 2000); let k = 0;
        while (k < before.length - 1 && before[k] === after[k]) k++;
        return after.slice(k).slice(-60).join('\n') || '(no output)';
      } },
    { name: 'write_page', description: 'Write markdown to a page. mode "append" (default) adds at the end; "replace" replaces all text. Creates the page if it does not exist.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' }, mode: { type: 'string', enum: ['append', 'replace'] } }, required: ['path', 'text'] },
      run: async ({ path, text, mode }: { path: string; text: string; mode?: string }) => {
        let n = findNode(path); if (!n) n = openPage(str(path), live[activeId!] ? S.nodes[activeId!] : null, true);
        if (n.kind !== 'buffer') throw new Error(path + ' is not a page');
        if (FR.on) {   // one edit batch through the replica, one undo group (R13.7)
          const b = await frWhenWritable(n); if (!b) throw new Error(path + ': the page is not open in edwind');
          if (mode === 'replace') frReplaceAll(b, str(text)); else frAppend(b, str(text));
          pulse(n.id);
          return `ok, ${pathOf(n.id)} now has ${b.text.split('\n').length} lines`;
        }
        if (n.buf) throw new Error(path + ': page editing needs edwind');
        const doc = n.text || '', t = str(text);
        if (mode === 'replace') pageSetText(n, t);
        else pageEdit(n, doc.length, doc.length, (doc.length && !doc.endsWith('\n') ? '\n' : '') + t);
        pulse(n.id);
        return `ok, ${pathOf(n.id)} now has ${(n.text || '').split('\n').length} lines`;
      } },
    { name: 'create_node', description: 'Create a node. kind is page or shell. parent (a node path of the same kind) makes it a spawned child that inherits context; near (a node path) places it beside that node. Returns the new path.',
      inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['page', 'shell'] }, name: { type: 'string' }, text: { type: 'string', description: 'initial markdown for a page' }, parent: { type: 'string' }, near: { type: 'string' } }, required: ['kind', 'name'] },
      run: ({ kind, name, text, parent, near }: { kind: 'page' | 'shell'; name: string; text?: string; parent?: string; near?: string }) => {
        const k = { page: 'buffer', shell: 'term' }[kind] as 'buffer' | 'term'; if (!k) throw new Error('unknown kind ' + kind);
        const par = parent && findNode(parent), nr = near && findNode(near);
        if (par && par.kind === k) return pathOf(spawnChild(par, name).id);
        const extra = { term: { backend: 'pty', shell: shellDefault(), env: {} }, buffer: { text: str(text) || `# ${clean(name)}\n\n- ` } }[k];
        const w = k === 'buffer' ? 420 : 520, h = k === 'buffer' ? 300 : 340, base = nr || par || n0();
        const pos = base ? freeSpot(base.x + base.w + 60, base.y, w, h) : (c => freeSpot(c.x - w / 2, c.y - h / 2, w, h))(viewCenterWorld());
        const m = addNode({ kind: k, name: clean(name), ...pos, w, h, ...extra } as AddNodeArg);
        if (par) { S.edges.push({ id: uid('e'), from: par.id, to: m.id, type: 'spawn' }); renderLinks(); updateAllTitles(); dirty(); }
        return pathOf(m.id);
      } },
    { name: 'link_nodes', description: 'Add an edge between two nodes. type is spawn (tree lineage), pipe (data flows from -> to) or ref.',
      inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, type: { type: 'string', enum: ['spawn', 'pipe', 'ref'] } }, required: ['from', 'to', 'type'] },
      run: ({ from, to, type }: { from: string; to: string; type: string }) => {
        const a = findNode(from), b = findNode(to); if (!a || !b) throw new Error('unknown node');
        S.edges.push({ id: uid('e'), from: a.id, to: b.id, type: ['spawn', 'pipe', 'ref'].includes(type) ? type as EdgeType : 'pipe' });
        renderLinks(); updateAllTitles(); dirty(); return `ok: ${pathOf(a.id)} -${type}-> ${pathOf(b.id)}`;
      } },
    { name: 'draw_shape', description: 'Draw a hand-drawn shape. shape is rect, ellipse, diamond, text or arrow. An arrow needs from and to (node paths or shape ids) and binds to them. Other shapes take a label and either near (a node path) or x and y world coordinates. color is ink, red or blue. Returns the shape id.',
      inputSchema: { type: 'object', properties: { shape: { type: 'string', enum: ['rect', 'ellipse', 'diamond', 'text', 'arrow'] }, label: { type: 'string' }, near: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' }, color: { type: 'string', enum: ['ink', 'red', 'blue'] } }, required: ['shape'] },
      run: ({ shape, label, near, x, y, from, to, color }: { shape: string; label?: string; near?: string; x?: number; y?: number; from?: string; to?: string; color?: string }) => {
        const c = ['ink', 'red', 'blue'].includes(color!) ? color! : 'blue', t = str(label);
        if (shape === 'arrow') {
          const a = findNode(from) || S.shapes.find(s => s.id === from), b = findNode(to) || S.shapes.find(s => s.id === to);
          if (!a || !b) throw new Error('an arrow needs existing from and to');
          // an arrow has no box to bind to (bindTarget skips arrows too): that end sits unbound at its midpoint as drawn
          const mid = (o: BoardNode | Shape): BoardPoint | null => { if (!('type' in o) || o.type !== 'arrow') return null; const e = arrowEnds(o); return { x: (e.x1 + e.x2) / 2, y: (e.y1 + e.y2) / 2 }; };
          const pa = mid(a), pb = mid(b), down = (pb ? pb.y : b.y!) > (pa ? pa.y : a.y! + a.h!);
          const s = addShape({ type: 'arrow', color: c, text: t, x1: pa?.x ?? 0, y1: pa?.y ?? 0, x2: pb?.x ?? 0, y2: pb?.y ?? 0,
            a: pa ? null : { id: a.id, dx: down ? a.w! / 2 : a.w!, dy: down ? a.h! : a.h! / 2 }, b: pb ? null : { id: b.id, dx: down ? b.w! / 2 : 0, dy: down ? 0 : b.h! / 2 } });
          return s.id;
        }
        const nr = near && findNode(near), lines = t.split('\n'), longest = Math.max(...lines.map(l => l.length), 6);
        const w = Math.max(140, longest * 10 + 50), h = Math.max(70, lines.length * 24 + 40);
        const base = nr ? { x: nr.x + nr.w + 40, y: nr.y + nr.h - h } : { x: Number.isFinite(+x!) && x !== undefined ? +x : viewCenterWorld().x - w / 2, y: Number.isFinite(+y!) && y !== undefined ? +y : viewCenterWorld().y - h / 2 };
        const s = addShape({ type: ['rect', 'ellipse', 'diamond', 'text'].includes(shape) ? shape as ShapeType : 'rect', color: c, text: t, x: Math.round(base.x), y: Math.round(base.y), w, h });
        return s.id;
      } },
    { name: 'make_folder', description: 'Create a folder: a container on the canvas. mode is free (items stay where placed), pack (items flow into rows) or stack (collapsed deck). shape is folder, box or round. inside nests it in an existing folder. Returns its path.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, mode: { type: 'string', enum: ['free', 'pack', 'tile', 'stack'] }, shape: { type: 'string', enum: FSHAPES }, inside: { type: 'string' } }, required: ['name'] },
      run: ({ name, mode, shape, inside }: { name: string; mode?: FrameMode; shape?: FrameNode['shape']; inside?: string }) => {
        const par = inside ? findFolder(inside) : null; if (inside && !par) throw new Error('no folder ' + inside);
        const c = viewCenterWorld(), pos = freeSpot(c.x - 300, c.y - 160, 600, 320);
        const f = addNode({ kind: 'frame', name: clean(name), ...pos, w: 600, h: 320, mode: 'free', shape: FSHAPES.includes(shape!) ? shape : 'folder', in: undefined }) as FrameNode;
        if (par) adopt(f, par, null, true);
        if (mode && mode !== 'free') setMode(f, mode, true);
        pulse(f.id); return fullPath(f) + '/';
      } },
    { name: 'put_in_folder', description: 'Move a node or folder into a folder (it goes to the end, or on top of a deck), or onto the bare canvas when folder is empty. mode optionally changes that folder to free, pack or stack.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, folder: { type: 'string' }, mode: { type: 'string', enum: ['free', 'pack', 'tile', 'stack'] } }, required: ['path'] },
      run: ({ path, folder, mode }: { path: string; folder?: string; mode?: FrameMode }) => {
        const n = findNode(path) || findFolder(path); if (!n) throw new Error('nothing at ' + path);
        const f = folder ? findFolder(folder) : null; if (folder && !f) throw new Error('no folder ' + folder);
        if ((n.in || null) !== (f ? f.id : null)) adopt(n, f, null, true);
        if (f && mode) setMode(f, mode, true);
        return `${n.name} is now ${f ? 'in ' + fullPath(f) + '/ (' + (f.mode || 'free') + ')' : 'loose on the canvas'}`;
      } },
    { name: 'move_view', description: 'Move the user\'s view to show something: a node path, a folder path, a folder cell like machines/B2, a page address, an anchor like plans#freeze, or text to search.',
      inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
      run: ({ target }: { target: string }) => { const r = palSearch(str(target))[0]; if (!r) throw new Error('nothing matches ' + target); r.run(); return 'showing ' + r.l; } },
  );
}
