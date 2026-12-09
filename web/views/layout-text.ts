import { el } from '../core/dom';
import { S } from '../core/state';
import { frBufNow, type TextRef } from '../pages/edwin';
import { roText } from '../pages/readonly';
import type { ViewContext } from './registry';
import { VIEW, viewFocusIntent, viewNavigation } from './switch';

export const textLabel = (t: TextRef) => t.kind === 'file' ? t.path : t.kind === 'page' ? S.nodes[t.id]?.name ?? t.id : t.id;
export const textRef = (t: JsonObject): TextRef => t.kind === 'file' ? { kind: 'file', path: t.path as string } : { kind: t.kind as 'page' | 'buffer' | 'scratch', id: t.id as string };
export const sameText = (a: TextRef, b: TextRef) => a.kind === b.kind && (a.kind === 'file' ? b.kind === 'file' && a.path === b.path : b.kind !== 'file' && a.id === b.id);

export class LayoutText {
  readonly element = el('div', 'layout-content');
  private controller?: AbortController;
  frame?: EdwinFrame;
  private bound?: EdwinBuffer;
  private pageBuf?: string;
  private readonly ctx: ViewContext;
  readonly ref: TextRef;
  constructor(ctx: ViewContext, ref: TextRef) { this.ctx = ctx; this.ref = ref; }

  rebindPage() {
    if (this.ref.kind !== 'page' || !this.controller) return;
    const n = S.nodes[this.ref.id];
    if (!n || n.kind !== 'buffer' || (this.frame && (!n.buf || !this.pageBuf || frBufNow(n.buf) !== frBufNow(this.pageBuf)))) {
      void this.open({}, false).catch(() => {});
    } else if (!this.frame) {
      const pre = this.element.querySelector('pre'); if (pre) pre.textContent = roText(n);
    }
  }
  async open(position: { pos?: number; line?: number }, focus: boolean) {
    const page = this.ref.kind === 'page' ? S.nodes[this.ref.id] : undefined;
    const pageBuf = page?.kind === 'buffer' ? page.buf : undefined;
    const origin = document.activeElement, intent = viewFocusIntent, nav = viewNavigation;
    const setPosition = (f: EdwinFrame, b: EdwinBuffer) => {
      if (position.line !== undefined) f.setPoint(b.rope.lineStart(position.line));
      else if (position.pos !== undefined) f.setPoint(position.pos);
    };
    if (this.frame && this.bound && (this.ref.kind !== 'page' || (page?.kind === 'buffer' && pageBuf && frBufNow(pageBuf) === frBufNow(this.pageBuf!)))) {
      if (this.frame.buffer !== this.bound) this.frame.showBuffer(this.bound);
      setPosition(this.frame, this.bound);
      if (focus) this.frame.focus();
      return;
    }
    this.close();
    const { signal } = this.controller = new AbortController();
    const host = el('div', 'layout-text'); this.element.replaceChildren(el('div', 'layout-notice', 'Opening…'), host);
    try {
      const { frame, buffer } = await this.ctx.frame(host, this.ref, signal);
      if (signal.aborted) return;
      this.frame = frame; this.bound = buffer; this.pageBuf = page?.kind === 'buffer' ? page.buf : undefined;
      host.previousElementSibling?.remove(); setPosition(frame, buffer);
      if (focus && !host.closest('[hidden], [inert]') && VIEW === 'editor-layout' && intent === viewFocusIntent && nav === viewNavigation && document.activeElement === origin) frame.focus();
    } catch (e) {
      if (signal.aborted) return;
      const notice = el('div', 'layout-notice', e instanceof Error ? e.message : String(e));
      if (page?.kind === 'buffer') this.element.replaceChildren(notice, el('pre', 'ro-text', roText(page)));
      else { this.element.replaceChildren(notice); throw e; }
    }
  }
  close() {
    this.controller?.abort(); this.controller = undefined; this.frame = undefined; this.bound = undefined;
    this.element.replaceChildren();
  }
}
