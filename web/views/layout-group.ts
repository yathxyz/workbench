import { el } from '../core/dom';
import type { ViewContext } from './registry';
import { LayoutText, sameText, textLabel, textRef } from './layout-text';

export class LayoutGroup {
  readonly element = el('section', 'layout-group');
  private readonly heading = el('div', 'layout-heading');
  private text?: LayoutText;
  private point?: number;
  constructor(privateContext: ViewContext) {
    this.ctx = privateContext;
    this.element.setAttribute('aria-label', 'Editor group'); this.element.append(this.heading);
  }
  private readonly ctx: ViewContext;
  async open(target: JsonObject, focus = true) {
    const ref = textRef(target);
    if (!this.text || !sameText(this.text.ref, ref)) {
      this.hide(); this.text?.element.remove(); this.point = undefined;
      this.text = new LayoutText(this.ctx, ref); this.element.append(this.text.element);
    }
    this.heading.textContent = textLabel(ref);
    await this.text.open({ pos: typeof target.pos === 'number' ? target.pos : this.text.frame ? undefined : this.point, line: target.line as number | undefined }, focus);
  }
  syncBoard() { this.text?.rebindPage(); }
  show() { void this.open(this.text?.ref ?? { kind: 'scratch', id: 'scratch' }, false).catch(() => {}); }
  hide() { if (this.text?.frame) this.point = this.text.frame.point(); this.text?.close(); }
}
