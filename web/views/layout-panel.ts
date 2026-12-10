import { clamp, el, isolatedText, uid } from '../core/dom';
import { openPicker } from '../shell/palette';
import { commandButton, layoutCommand, sizeControl } from './layout-commands';
import { recordValue } from './layout-group';
import type { ViewContext } from './registry';
import type { SessionRef, SessionViewer } from './sessions';
import { targetKind } from './targets';

interface PanelTab { ref: SessionRef; tab: HTMLButtonElement; body: HTMLElement; viewer?: SessionViewer }
const TAB_LIMIT = 24, MIN_HEIGHT = 96, MAX_HEIGHT = 720;
const same = (a: SessionRef, b: SessionRef) => a.sid === b.sid && a.epoch === b.epoch && a.source === b.source;

// The panel borrows an incarnation. A hidden tab keeps its live screen; it
// cannot accept input, own PTY geometry, or acknowledge notifications.
export class LayoutPanel {
  readonly element = el('section', 'layout-panel');
  private readonly bar = el('div', 'layout-tabs');
  private readonly empty = el('p', 'layout-notice', 'No session selected. Add an existing terminal or agent session.');
  private readonly toggle: HTMLButtonElement;
  private readonly slider: HTMLInputElement;
  private readonly tabs: PanelTab[] = [];
  private active?: PanelTab;
  private watching?: AbortController;
  private shown = false;
  private expanded = false;
  private height = 220;
  private readonly ctx: ViewContext;
  private readonly changed: () => void;
  private readonly pick: (number: number) => void;

  constructor(ctx: ViewContext, tools: HTMLElement, changed: () => void, focusGroup: () => void) {
    this.ctx = ctx; this.changed = changed;
    const toggle = layoutCommand(ctx, 'toggle-panel', 'Toggle session panel', () => {
      const inside = this.element.contains(document.activeElement);
      this.expanded = !this.expanded; this.render(); this.changed();
      if (!this.expanded && inside) focusGroup();
    }, 'C-c l p');
    this.toggle = commandButton('Sessions', toggle); tools.append(this.toggle);
    this.element.id = uid('layout-panel-'); this.element.setAttribute('aria-label', 'Session panel');
    this.element.hidden = this.element.inert = true; this.toggle.setAttribute('aria-controls', this.element.id);
    const add = layoutCommand(ctx, 'open-session', 'Open session in panel', () => {
      const rows = Object.values(ctx.sessions.list().hub).filter(s => s.alive && ctx.sessions.canAttach(s));
      openPicker('Open session in panel', rows.map(s => ({ k: s.kind, l: s.acp?.title || s.sid,
        s: [s.sid, s.host, s.state].join(' · '), run: () => ctx.open('editor-layout', { kind: 'session', source: s.host, sid: s.sid, epoch: s.createdAt }),
      })));
    });
    this.pick = layoutCommand(ctx, 'select-session-tab', 'Go to session tab number', n => {
      if (!Number.isInteger(n) || !this.tabs[n - 1]) throw new Error('No such session tab');
      this.select(this.tabs[n - 1]);
    }, undefined, 'Session tab number: ');
    const close = layoutCommand(ctx, 'close-session-tab', 'Close session tab', () => this.closeTab());
    const size = layoutCommand(ctx, 'panel-height', 'Set panel height', n => {
      this.height = Math.round(clamp(n, MIN_HEIGHT, MAX_HEIGHT)); this.applyHeight(); this.changed();
    }, undefined, 'Panel height (pixels): ');
    const head = el('div', 'layout-panel-controls'), range = sizeControl('Panel height', MIN_HEIGHT, MAX_HEIGHT, size);
    this.slider = range.input; this.bar.setAttribute('role', 'tablist'); this.bar.setAttribute('aria-label', 'Sessions');
    head.append(commandButton('Add session…', add), commandButton('Close session tab', close), range.wrapper, this.bar);
    this.element.append(head, this.empty); this.applyHeight();
  }
  private applyHeight() { this.slider.value = String(this.height); this.element.style.setProperty('--panel-height', this.height + 'px'); }
  private append(ref: SessionRef) {
    if (this.tabs.length >= TAB_LIMIT) throw new Error(`The panel already has ${TAB_LIMIT} sessions`);
    const tab = el('button', 'layout-tab'), body = el('div', 'layout-session');
    tab.append(isolatedText(ref.sid)); tab.title = `${ref.source} · ${ref.epoch}`; tab.type = 'button'; tab.setAttribute('role', 'tab');
    body.id = uid('layout-session-'); tab.id = body.id + '-label'; tab.setAttribute('aria-controls', body.id);
    body.setAttribute('role', 'tabpanel'); body.setAttribute('aria-labelledby', tab.id); body.hidden = body.inert = true;
    tab.setAttribute('aria-selected', 'false');
    const item: PanelTab = { ref, tab, body }; tab.onclick = () => this.pick(this.tabs.indexOf(item) + 1);
    this.tabs.push(item); this.bar.append(tab); this.element.append(body); return item;
  }
  private visible(t: PanelTab) { return this.shown && this.expanded && this.active === t && !t.body.hidden && !this.element.hidden; }
  private reconcile = () => {
    const { hub } = this.ctx.sessions.list();
    for (const item of this.tabs) {
      const visible = this.visible(item);
      if (!item.viewer && !visible) continue;
      const { ref, body } = item, s = hub[ref.sid];
      if (!s || s.createdAt !== ref.epoch || s.host !== ref.source || !s.alive || !this.ctx.sessions.canAttach(s)) {
        item.viewer?.detach(); item.viewer = undefined;
        const reason = !s || !s.alive ? 'Session unavailable' : s.createdAt !== ref.epoch || s.host !== ref.source ? 'Session was replaced' : 'No viewer for this session';
        if (body.textContent !== reason) body.replaceChildren(el('p', 'layout-notice', reason));
      } else if (!item.viewer) {
        body.replaceChildren(); item.viewer = this.ctx.sessions.attach(body, ref, undefined, () => this.visible(item));
      }
    }
  };
  private render() {
    const showing = this.shown && this.expanded;
    const wasHidden = this.element.hidden;
    const item = this.active, wasParked = item?.body.hidden;
    this.element.hidden = this.element.inert = !showing;
    this.toggle.setAttribute('aria-expanded', String(this.expanded)); this.empty.hidden = !!item;
    for (const t of this.tabs) {
      t.body.hidden = t.body.inert = !showing || t !== item; t.tab.setAttribute('aria-selected', String(t === item));
    }
    if (!this.watching) {
      if (!showing) return;
      // Keep observing parked viewers so a dead incarnation does not retain its resources.
      this.watching = new AbortController(); this.ctx.sessions.watch(this.reconcile, this.watching.signal);
    } else this.reconcile();
    if (showing && (wasHidden || wasParked)) item?.viewer?.reveal();
  }
  private select(t: PanelTab) { this.active = t; this.expanded = true; this.render(); this.changed(); }
  open(t: JsonObject) {
    const s = this.ctx.sessions.resolve(t.sid as string, t.epoch as number | undefined, t.source as string | undefined);
    if (!this.ctx.sessions.canAttach(s)) throw new Error('No session viewer on ' + s.host);
    const ref = { source: s.host, sid: s.sid, epoch: s.createdAt };
    this.select(this.tabs.find(t => same(t.ref, ref)) ?? this.append(ref));
  }
  private closeTab() {
    const t = this.active; if (!t) return;
    const refocus = t.body.contains(document.activeElement) || t.tab === document.activeElement;
    const i = this.tabs.indexOf(t); this.tabs.splice(i, 1); this.active = this.tabs[Math.min(i, this.tabs.length - 1)];
    t.body.hidden = t.body.inert = true; t.viewer?.detach(); t.tab.remove(); t.body.remove(); this.render(); this.changed();
    if (refocus) (this.active?.tab ?? this.toggle).focus({ preventScroll: true });
  }
  snapshot(): JsonObject { return { open: this.expanded, height: this.height, selected: this.active ? this.tabs.indexOf(this.active) : -1, tabs: this.tabs.map(t => t.ref) }; }
  restore(value?: JsonValue) {
    if (!recordValue(value)) return;
    if (typeof value.height === 'number' && Number.isFinite(value.height)) this.height = Math.round(clamp(value.height, MIN_HEIGHT, MAX_HEIGHT));
    this.expanded = value.open === true; this.applyHeight();
    if (!Array.isArray(value.tabs)) return;
    for (let i = 0, end = Math.min(value.tabs.length, TAB_LIMIT); i < end; i++) {
      const t = value.tabs[i];
      if (!recordValue(t) || typeof t.sid !== 'string' || typeof t.source !== 'string' || typeof t.epoch !== 'number') continue;
      const ref = { sid: t.sid, source: t.source, epoch: t.epoch };
      try { targetKind({ kind: 'session', ...ref }); } catch { continue; }
      const item = this.tabs.find(tab => same(tab.ref, ref)) ?? this.append(ref);
      // Only a valid selected raw entry can attach a viewer.
      if (value.selected === i) this.active = item;
    }
  }
  show() { if (!this.shown) { this.shown = true; this.render(); } }
  hide() { this.shown = false; this.render(); }
  dispose() {
    this.watching?.abort(); this.watching = undefined;
    this.shown = false; this.active = undefined;
    this.element.hidden = this.element.inert = true;
    for (const t of this.tabs) {
      t.viewer?.detach(); t.viewer = undefined;
      t.body.remove();
    }
    this.tabs.length = 0; this.bar.replaceChildren(); this.element.remove();
  }
}
