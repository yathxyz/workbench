import { mountArtifactPane, type ArtifactPresentation } from '../cards/artifact';
import { el } from '../core/dom';
import { S } from '../core/state';
import type { ViewContext } from './registry';
import { VIEW } from './switch';

export class LayoutArtifact {
  readonly element = el('div', 'layout-content layout-artifact');
  private readonly ctx: ViewContext;
  private readonly id: string;
  private pane?: ArtifactPresentation;
  private shown = false;

  constructor(ctx: ViewContext, id: string) {
    this.ctx = ctx; this.id = id; this.element.dataset.artifact = id;
  }
  show() {
    this.shown = true;
    this.syncBoard();
  }
  hide() {
    this.shown = false;
    this.pane?.hide();
  }
  close() {
    this.shown = false;
    this.pane?.close(); this.pane = undefined;
    this.element.replaceChildren();
  }
  syncBoard() {
    if (this.pane?.syncBoard()) return;
    this.pane?.close(); this.pane = undefined;
    if (!this.shown) return;
    const n = S.nodes[this.id];
    if (n?.kind === 'artifact') {
      this.element.replaceChildren();
      this.pane = mountArtifactPane(n, this.element, this.ctx.open, () => this.shown && VIEW === 'editor-layout');
      if (this.pane) return;
    }
    this.element.replaceChildren(el('div', 'layout-notice', 'Artifact is no longer on this board.'));
  }
  focus() { this.pane?.focus(); }
}
