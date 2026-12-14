import { ask } from '../board/connection';
import { el } from '../core/dom';
import { frFinderBuffer } from '../pages/edwin';
import { openCheckedFile } from '../views/checked-file';
import { presentImageBuffer } from '../views/image-reports';
import type { ViewContext } from '../views/registry';
import { currentVisit } from '../views/switch';
import { openPicker } from './palette';

// A name in Ed.Store is not a path on edwind. A live buffer is identified by
// its object, not its label (and not a scratch id that can recreate it).
type Target = { kind: 'live'; buffer: EdwinBuffer; id: string; version: number; file: string | null } |
  { kind: 'store'; key: string };
type LiveTarget = Extract<Target, { kind: 'live' }>;
const authority = (t: Target) => t.kind === 'store' ? 'Edwin Store' : t.buffer.shared ? 'edwind file' : 'Edwin buffer';

// Store visits are image-local. Never set buffer.file to a Store key: native
// save-buffer/write-file would treat it as a different filesystem authority.
const savedAs = new WeakMap<EdwinBuffer, string>();
const storeKey = (b: EdwinBuffer) => !b.shared && !b.file ? savedAs.get(b) ?? null : null;
const targetFile = (b: EdwinBuffer) => b.shared ? b.file : storeKey(b);
const hasVisitor = (Ed: EdwinApi, key: string, except?: EdwinBuffer) => Ed.E.buffers.some(b => b !== except && storeKey(b) === key);
const sameTarget = (Ed: EdwinApi, t: LiveTarget) => Ed.E.buffers.includes(t.buffer) && t.buffer.id === t.id &&
  targetFile(t.buffer) === t.file && frFinderBuffer(t.buffer);

function corpus(Ed: EdwinApi, buffers?: Target[]) {
  const files = new Set(Ed.Store.list()), visiting = new Map<string, Target | null>();
  for (const b of Ed.E.buffers) {
    const key = storeKey(b);
    if (!buffers && !key) continue;
    const target: LiveTarget | null = frFinderBuffer(b) ? { kind: 'live', buffer: b, id: b.id, version: b.ver, file: targetFile(b) } : null;
    if (target) buffers?.push(target);
    // Only a local visiting buffer shadows the corresponding Store key. An
    // internal buffer visiting that key must not reappear as a disk hit.
    if (key) visiting.set(key, visiting.has(key) ? null : target);
  }
  return { files, visiting };
}

// The pin's consult-grep uses smart-case regular expressions, quoting invalid
// patterns. Use its very same grep job (UTF-16 point, line, column, bounds)
// on the buffer mirrors, with the pool's local fallback on a workerless host.
function pattern(raw: string): RegExp {
  if (!raw) throw new Error('Enter an Edwin grep pattern.');
  const flags = raw === raw.toLowerCase() ? 'gi' : 'g';
  try { return new RegExp(raw, flags); }
  catch { return new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags); }
}

export function mountFileFinder(ctx: ViewContext): void {
  let request = 0, preview: HTMLDialogElement | undefined;
  const limit = 2000;
  ctx.onDispose(() => preview?.close());
  function readStore(key: string, text: string, nav: AbortSignal, point?: number) {
    // Served find-file would open (even create) a server file at this name.
    // Instead show the actual Store value literally; don't manufacture a
    // visiting buffer, run find-file-hook, or record a fictitious recent visit.
    preview?.close();
    const dialog = preview = el('dialog', 'tk-dialog'), title = `Edwin Store: ${key}`;
    dialog.setAttribute('aria-label', title);
    const pre = el('pre', 'tk-body ro-text');
    let mark: HTMLElement | undefined;
    if (point === undefined) pre.textContent = text;
    else {
      const end = point + ((text.codePointAt(point) ?? 0) > 0xffff ? 2 : 1);
      mark = el('mark', null, text.slice(point, end));
      pre.append(text.slice(0, point), mark, text.slice(end));
    }
    const close = el('button', 'tb', 'Close'); close.autofocus = true; close.onclick = () => dialog.close();
    const leave = () => dialog.close();
    nav.addEventListener('abort', leave, { once: true });
    dialog.addEventListener('close', () => {
      nav.removeEventListener('abort', leave); dialog.remove(); if (preview === dialog) preview = undefined;
    }, { once: true });
    dialog.append(el('h3', null, title), el('p', null, 'Read-only · this Edwin image’s saved text, not the server filesystem.'), pre, close);
    document.body.append(dialog); dialog.showModal(); mark?.scrollIntoView({ block: 'center' });
  }

  async function visit(t: Target, nav: AbortSignal, point?: number, snapshot?: string) {
    ctx.signal.throwIfAborted();
    if (nav.aborted) throw new Error('The view changed. Choose again.');
    const Ed = window.Ed;
    if (t.kind === 'live') {
      const b = t.buffer;
      const check = () => {
        if (!sameTarget(Ed, t)) throw new Error('This Edwin buffer closed or changed identity. Choose again.');
        if (point !== undefined && b.ver !== t.version) throw new Error('The buffer changed since this search. Search again.');
      };
      check();
      if (b.shared) return openCheckedFile(ctx, b, t.version, point);
      if (await presentImageBuffer(ctx, b, point, check) && t.file) Ed.hooks.visited?.(b, t.file, false);
      return;
    }
    const text = Ed.Store.get(t.key);
    if (text === null) throw new Error(`No longer in the Edwin Store: ${t.key}`);
    if ((snapshot !== undefined && text !== snapshot) || hasVisitor(Ed, t.key))
      throw new Error('The Store file changed or is now visiting a buffer. Choose again.');
    readStore(t.key, text, nav, point);
  }

  ctx.commands.register('wb-store-write-file', 'Save the selected Workbench scratch to this tab’s Edwin Store', async (name?: string) => {
    const Ed = window.Ed, frame = Ed.E.frame, win = frame?.sel, b = win?.buffer, nav = currentVisit();
    const selected = () => frame && frame === Ed.E.frame && frame.root.checkVisibility() && !frame.root.closest('[inert], [hidden]') &&
      frame.sel === win && b && win?.buffer === b && b === Ed.E.current && !b.shared && frFinderBuffer(b);
    if (!b || !selected()) throw new Error('Select a visible Workbench scratch to save to this tab’s Edwin Store.');
    let key = name;
    if (key === undefined) {
      const version = b.ver, { promise, resolve } = Promise.withResolvers<string | undefined>();
      ask(`Save ${b.name} to this tab’s Edwin Store (lost on reload):`, storeKey(b), resolve, { raw: true, cancel: () => resolve(undefined) });
      key = await promise;
      if (key === undefined) return;
      if (nav.aborted || ctx.signal.aborted || !selected() || b.ver !== version)
        throw new Error('The selected scratch changed. Choose again.');
    }
    if (!key.trim()) throw new Error('Enter a nonempty Edwin Store name.');
    if (hasVisitor(Ed, key, b) || (storeKey(b) !== key && Ed.Store.get(key) !== null))
      throw new Error(`The Edwin Store name is already in use: ${key}`);
    if (!Ed.Store.set(key, b.text)) throw new Error(`The Edwin Store refused to save ${key}.`);
    savedAs.set(b, key); Ed.hooks.wrote?.(b, key);
    Ed.message(`Saved ${key} in this tab’s Edwin Store (lost on reload)`);
  }, { optional: 'string' });

  ctx.commands.register('wb-consult-recent-file', 'Choose an Edwin Store file in recent visit order', () => {
    ++request;
    const Ed = window.Ed, { files, visiting } = corpus(Ed), items: PaletteItem[] = [], nav = currentVisit();
    if (!Ed.hooks.recentFiles) throw new Error('This Edwin image does not supply recent files.');
    // recentFiles() includes unvisited Store keys after the most recent ones.
    for (const key of Ed.hooks.recentFiles()) {
      if (!files.has(key)) continue;
      const t = visiting.has(key) ? visiting.get(key) : { kind: 'store' as const, key };
      if (t) items.push({ k: authority(t), l: key, run: () => visit(t, nav) });
      if (items.length === limit) break;
    }
    if (!items.length) throw new Error('There are no saved files in this Edwin Store.');
    openPicker(`Recent files · Edwin Store (not server files)${items.length === limit ? ` · first ${limit}` : ''}`, items);
  });

  ctx.commands.register('wb-consult-grep', 'Search Edwin file buffers, Workbench scratches and saved Edwin Store files', async (raw: string) => {
    const re = pattern(raw), ticket = ++request, nav = currentVisit(), Ed = window.Ed, pool = window.EdPool;
    const targets: Target[] = [], { files, visiting } = corpus(Ed, targets);
    for (const key of files) if (!visiting.has(key)) targets.push({ kind: 'store', key });
    type Job = { id: string } | { text: string };
    const choices: PaletteItem[] = [];
    const eligible = (t: LiveTarget) => t.buffer.ver === t.version && sameTarget(Ed, t);
    // Keep only a small batch of worker mirrors/hit arrays in flight. Once
    // the chooser is full, don't read more Store text or schedule more jobs.
    for (let base = 0; base < targets.length && choices.length < limit; base += 16) {
      const inputs: Job[] = [], batch: Target[] = [], sources = new Map<string, EdwinBuffer[]>();
      for (let i = base; i < Math.min(base + 16, targets.length); i++) {
        const t = targets[i];
        if (t.kind === 'live') {
          if (!eligible(t)) continue;
          inputs.push({ id: t.id }); sources.set(t.id, [t.buffer]);
        } else {
          if (hasVisitor(Ed, t.key)) continue;
          const text = Ed.Store.get(t.key); if (text === null) continue;
          inputs.push({ text });
        }
        batch.push(t);
      }
      if (!batch.length) continue;
      const matches = await pool.map<Job, { hits: Int32Array }>('grep', inputs, {
        buffersFor: it => 'id' in it ? sources.get(it.id)! : [], chunk: 1, priority: 'ui', fallback: 'local', timeout: pool.JOB_LIMIT,
        args: { source: re.source, flags: re.flags, max: limit - choices.length },
      });
      if (ctx.signal.aborted || ticket !== request || nav.aborted || document.querySelector('dialog:modal, .overlay:not([hidden])')) return;
      for (let j = 0; j < batch.length && choices.length < limit; ++j) {
        const t = batch[j], { hits } = matches[j]; if (!hits.length) continue;
        const input = inputs[j], stored = 'text' in input ? input.text : undefined;
        if (t.kind === 'live' ? !eligible(t) : Ed.Store.get(t.key) !== stored || hasVisitor(Ed, t.key)) continue;
        const source = authority(t), name = t.kind === 'store' ? t.key : t.buffer.shared ? t.id : `${t.file ?? t.buffer.name} [${t.id}]`;
        for (let i = 0; i < hits.length && choices.length < limit; i += 5) {
          const pos = hits[i], start = hits[i + 3], end = Math.min(hits[i + 4], start + 200);
          const s = (t.kind === 'live' ? t.buffer.rope.slice(start, end) : stored!.slice(start, end)).trim();
          choices.push({ k: source, l: `${name}:${hits[i + 1]}:${hits[i + 2] + 1}`, s, run: () => visit(t, nav, pos, stored) });
        }
      }
    }
    if (!choices.length) throw new Error('No matches in searchable open buffers or the Edwin Store.');
    openPicker(`Edwin grep · ${raw} · choose a hit${choices.length === limit ? ` (first ${limit})` : ''}`, choices);
  }, { string: 'Grep open Edwin buffers and the Edwin Store (regexp):' });
}
