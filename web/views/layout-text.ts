import { el } from '../core/dom';
import { S } from '../core/state';
import { frBufNow, frRestoreViewStart, frViewTextRef, frWatchViewFrame, type TextRef } from '../pages/edwin';
import { roText } from '../pages/readonly';
import type { CheckedFile, SearchPoint } from './checked-file';
import type { ViewContext } from './registry';
import { VIEW, viewFocusIntent, viewNavigation } from './switch';

export const textLabel = (t: TextRef) => t.kind === 'file' ? t.path : t.kind === 'page' ? S.nodes[t.id]?.name ?? t.id : t.id;
export function textRef(t: JsonObject): TextRef {
  if (t.kind !== 'file') return { kind: t.kind as 'page' | 'buffer' | 'scratch', id: t.id as string };
  const { fileId } = t, path = t.path as string;
  return typeof fileId === 'string' && fileId.length > 0 && fileId.length <= 8192 && !fileId.includes('\0')
    ? { kind: 'file', path, fileId } : { kind: 'file', path };
}
export const sameText = (a: TextRef, b: TextRef) => a.kind === b.kind && (a.kind === 'file' ? b.kind === 'file' && a.path === b.path : b.kind !== 'file' && a.id === b.id);
export function moveTextRef(t: TextRef, map: (id: string) => string): TextRef {
  if (t.kind === 'file') {
    const id = t.fileId ?? t.path, next = map(id);
    if (next !== id) return { kind: 'file', path: next };
  } else if (t.kind === 'buffer') {
    const id = map(t.id);
    if (id !== t.id) return { kind: 'buffer', id };
  }
  return t;
}
type TextState = { target: TextRef; pos?: number; start?: number };
type TextPosition = { pos?: number; line?: number; start?: number };

export class LayoutText {
  readonly element = el('div', 'layout-content');
  private controller?: AbortController;
  frame?: EdwinFrame;
  private opened?: { target: TextRef; id: string };
  private pageBuf?: string;
  private page?: PageNode;
  private state: TextState;
  private savedPageBuf?: string;
  private readonly ctx: ViewContext;
  private readonly changed?: () => void;
  readonly ref: TextRef;
  constructor(ctx: ViewContext, ref: TextRef, changed?: () => void) {
    this.ctx = ctx; this.ref = ref; this.state = { target: ref }; this.changed = changed;
  }

  snapshot(): TextState {
    const f = this.frame;
    return f ? { target: frViewTextRef(f.buffer, this.opened), pos: f.point(), start: f.sel.start } : this.state;
  }

  followMove(map: (id: string) => string) {
    const target = moveTextRef(this.state.target, map);
    if (target !== this.state.target) this.state = { ...this.state, target };
  }

  rebindPage() {
    if (!this.controller) return;
    const { target } = this.snapshot();
    if (target.kind !== 'page') return;
    const n = S.nodes[target.id];
    const page = n?.kind === 'buffer' ? n : undefined;
    if (page !== this.page || frBufNow(page?.buf ?? '') !== frBufNow(this.pageBuf ?? '')) {
      this.close();
      void this.open({}, false).catch(() => {});
    } else if (page && !this.frame) {
      const pre = this.element.querySelector('pre'); if (pre) pre.textContent = roText(page);
    }
  }
  async open(position: TextPosition, focus: boolean, hit?: CheckedFile, parkedHit?: SearchPoint) {
    const origin = document.activeElement, intent = viewFocusIntent, nav = viewNavigation;
    const shouldFocus = (frame: EdwinFrame) => focus && VIEW === 'editor-layout' && !frame.root.closest('[hidden], [inert]');
    const setPosition = (f: EdwinFrame, { pos, line, start }: TextPosition) => {
      if (line !== undefined) f.setPoint(f.buffer.rope.lineStart(line));
      else if (pos !== undefined) f.setPoint(pos);
      if (start !== undefined) frRestoreViewStart(f, start);
    };
    if (this.frame && (!hit || this.frame.buffer === hit.buffer)) {
      const point = hit?.jump(this.frame);
      if (!hit) setPosition(this.frame, position);
      if (shouldFocus(this.frame)) this.frame.focus();
      return point;
    }
    this.close();
    const { target, pos, start } = this.state;
    const n = target.kind === 'page' ? S.nodes[target.id] : undefined;
    this.page = n?.kind === 'buffer' ? n : undefined;
    this.pageBuf = this.page?.buf;
    const { signal } = this.controller = new AbortController();
    const host = el('div', 'layout-text'); this.element.replaceChildren(el('div', 'layout-notice', 'Opening…'), host);
    try {
      const { frame, buffer } = await this.ctx.frame(host, target, signal, hit ? { checked: hit } : undefined);
      if (signal.aborted) return;
      const point = hit?.jump(frame);
      this.frame = frame;
      const opened = { target: this.state.target, id: buffer.id };
      this.opened = { target: frViewTextRef(buffer, opened), id: opened.id };
      if (this.page) this.pageBuf = buffer.id;
      host.previousElementSibling?.remove();
      const { pos: requestedPos, line, start: requestedStart } = position;
      const suppliedPoint = requestedPos !== undefined || line !== undefined;
      // The page ID can return while its previous file or buffer does not.
      const restore = this.savedPageBuf === undefined || frBufNow(this.savedPageBuf) === buffer.id;
      this.savedPageBuf = undefined;
      if (!hit && (!parkedHit || parkedHit.owner.deref() === buffer)) setPosition(frame, { pos: requestedPos ?? (restore ? pos : undefined), line,
        start: requestedStart ?? (restore && !suppliedPoint ? start : undefined) });
      frWatchViewFrame(frame, signal, this.changed);
      this.changed?.();
      if (shouldFocus(frame) && intent === viewFocusIntent && nav === viewNavigation && document.activeElement === origin) frame.focus();
      return point;
    } catch (e) {
      if (signal.aborted) return;
      if (hit) this.close();
      const notice = el('div', 'layout-notice', e instanceof Error ? e.message : String(e));
      if (this.page) this.element.replaceChildren(notice, el('pre', 'ro-text', roText(this.page)));
      else { this.element.replaceChildren(notice); throw e; }
    }
  }
  close() {
    this.state = this.snapshot();
    if (this.frame) this.savedPageBuf = this.state.target.kind === 'page' ? this.frame.buffer.id : undefined;
    this.controller?.abort(); this.controller = undefined; this.frame = undefined;
    this.opened = undefined; this.page = undefined; this.pageBuf = undefined;
    this.element.replaceChildren();
  }
}
