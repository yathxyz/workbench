import { el, uid } from '../core/dom';
import { S } from '../core/state';
import { FrParkedViewPosition, type TextRef } from '../pages/edwin';
import { toast } from '../shell/chrome';
import { checkedFile, stillAtSearchPoint, type SearchPoint } from './checked-file';
import { LayoutArtifact } from './layout-artifact';
import { LayoutMail, mailLabel } from './layout-mail';
import { LayoutText, moveTextRef, sameText, textLabel, textRef } from './layout-text';
import type { ViewContext } from './registry';
import { advanceViewNavigation } from './switch';
import { targetKind } from './targets';

export const layoutTabKinds = ['file', 'page', 'buffer', 'scratch', 'artifact'] as const;
// A mail tab is the host's own: never a public target, never saved, closed by a reload.
type MailRef = { kind: 'mail'; id: string; label: string };
type Target = TextRef | { kind: 'artifact'; id: string } | MailRef;
type SavedTab = { target: Target; pos?: number; line?: number; start?: number };
interface Tab { state: SavedTab; button: HTMLButtonElement; panel: HTMLElement; text?: LayoutText; parked?: FrParkedViewPosition; searchPoint?: SearchPoint; artifact?: LayoutArtifact; mail?: LayoutMail }
const TAB_LIMIT = 64;
const NO_TABS = 'No open tabs. Choose a file or open a scratch tab.';
const label = (ref: Target) => ref.kind === 'mail' ? ref.label : ref.kind === 'artifact' ? S.nodes[ref.id]?.name ?? ref.id : textLabel(ref);
const targetOf = (t: JsonObject): Target => t.kind === 'artifact' ? { kind: 'artifact', id: t.id as string } : textRef(t);
const same = (a: Target, b: Target) => a.kind === 'artifact' || a.kind === 'mail' ? b.kind === a.kind && a.id === b.id
  : b.kind !== 'artifact' && b.kind !== 'mail' && sameText(a, b);
const saved = (tab: Tab) => tab.state.target.kind !== 'mail';
export const recordValue = (x: JsonValue | undefined): x is JsonObject => !!x && typeof x === 'object' && !Array.isArray(x);
const offset = (v: JsonValue | undefined) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const relabel = (tab: Tab) => { const name = label(tab.state.target); if (tab.button.textContent !== name) tab.button.textContent = name; };
const clearParked = (tab: Tab) => { tab.parked?.release(); tab.parked = undefined; };
const savedTab = ({ state, parked, searchPoint }: Tab): SavedTab => searchPoint ? { target: state.target }
  : parked ? { ...state, pos: parked.pos, start: parked.start } : state;

export class LayoutGroup {
  readonly element = el('section', 'layout-group');
  private readonly bar = el('div', 'layout-tabs');
  private readonly empty = el('div', 'layout-notice', NO_TABS);
  private readonly tabs: Tab[] = [];
  private current?: Tab;
  private readonly ctx: ViewContext;
  private readonly changed: () => void;
  private readonly activate: () => void;
  constructor(ctx: ViewContext, changed: () => void, activate: () => void) {
    this.ctx = ctx; this.changed = changed; this.activate = activate;
    this.element.tabIndex = -1;
    this.element.setAttribute('aria-label', 'Editor group'); this.bar.setAttribute('role', 'tablist');
    this.element.append(this.bar, this.empty);
  }
  private capture(tab: Tab) {
    if (tab.text?.frame) {
      clearParked(tab);
      if (tab.searchPoint && !stillAtSearchPoint(tab.searchPoint, tab.text.frame)) tab.searchPoint = undefined;
      tab.state = tab.text.snapshot(); relabel(tab);
    }
  }
  private append(state: SavedTab) {
    const button = el('button', 'layout-tab', label(state.target)), panel = el('div', 'layout-tab-panel');
    panel.id = uid('layout-tab-'); panel.setAttribute('role', 'tabpanel'); panel.hidden = panel.inert = true;
    button.id = panel.id + '-label'; button.type = 'button'; button.setAttribute('role', 'tab'); button.setAttribute('aria-controls', panel.id);
    panel.setAttribute('aria-labelledby', button.id); button.setAttribute('aria-selected', 'false');
    const tab: Tab = { state, button, panel };
    button.onclick = () => {
      this.activate();
      void this.select(this.tabs.indexOf(tab)).catch(e => toast(e.message || String(e)));
    };
    this.tabs.push(tab); this.bar.append(button); this.element.append(panel); return tab;
  }
  private park(tab: Tab) {
    if (tab.text?.frame) {
      this.capture(tab);
      tab.parked = new FrParkedViewPosition(tab.text.frame);
    }
    tab.panel.hidden = tab.panel.inert = true;
    tab.text?.close(); tab.text?.element.remove(); tab.text = undefined;
    tab.artifact?.hide(); tab.mail?.hide(); tab.button.setAttribute('aria-selected', 'false');
  }
  private async display(tab: Tab, focus: boolean, requested?: JsonObject) {
    if (this.current && this.current !== tab) this.park(this.current);
    this.current = tab; this.empty.hidden = true;
    tab.button.setAttribute('aria-selected', 'true'); tab.panel.hidden = tab.panel.inert = false;
    const target = tab.state.target;
    tab.button.textContent = label(target);
    if (target.kind === 'mail') {
      if (!tab.mail!.element.isConnected) tab.panel.append(tab.mail!.element);
      tab.mail!.show(); if (focus) tab.button.focus({ preventScroll: true });
    } else if (target.kind === 'artifact') {
      if (!tab.artifact) { tab.artifact = new LayoutArtifact(this.ctx, target.id); tab.panel.append(tab.artifact.element); }
      tab.artifact.show(); if (focus) tab.button.focus({ preventScroll: true });
    } else {
      if (!tab.text) {
        tab.text = new LayoutText(this.ctx, target, this.changed); tab.panel.replaceChildren(tab.text.element);
      } else if (tab.text.frame && !requested) {
        if (focus) tab.text.frame.focus(); return;
      }
      const pos = requested?.pos as number | undefined, line = requested?.line as number | undefined;
      const relocate = pos !== undefined || line !== undefined;
      if (relocate) {
        clearParked(tab); tab.state = { target, pos, line };
      }
      const text = tab.text;
      const hit = requested && checkedFile(requested);
      const point = await text.open(text.frame && !relocate ? {} : tab.parked ?? tab.state, focus, hit, relocate ? undefined : tab.searchPoint);
      if (tab.text === text) {
        if (hit) tab.searchPoint = point;
        this.capture(tab);
      }
    }
  }
  async open(request: JsonObject, focus = true) {
    if (this.current) this.capture(this.current);
    const target = targetOf(request);
    let tab = this.tabs.find(t => same(t.state.target, target));
    if (!tab) {
      if (this.tabs.length >= TAB_LIMIT) {
        // Targeted entry leaves the old selection parked. Restore it only if
        // the target cannot be admitted, and without taking focus.
        if (this.current?.panel.hidden) this.show();
        throw new Error(`This group already has ${TAB_LIMIT} tabs`);
      }
      tab = this.append({ target });
    }
    const opening = this.display(tab, focus, request); this.changed(); await opening;
  }
  /** Open one prepared HTML mail part in a new tab of this group. */
  async openMail(mail: LayoutMail) {
    if (this.current) this.capture(this.current);
    if (this.tabs.length >= TAB_LIMIT) {
      if (this.current?.panel.hidden) this.show();
      mail.close();
      throw new Error(`This group already has ${TAB_LIMIT} tabs`);
    }
    const tab = this.append({ target: { kind: 'mail', id: uid('mail-'), label: mailLabel(mail.info) } });
    tab.mail = mail;
    const opening = this.display(tab, true); this.changed(); await opening;
  }
  async select(index: number) {
    if (!Number.isInteger(index) || !this.tabs[index]) throw new Error('No such editor tab');
    advanceViewNavigation();
    const opening = this.display(this.tabs[index], true); this.changed(); await opening;
  }
  cycle(delta: number) {
    if (!this.tabs.length) return;
    const index = this.current ? (this.tabs.indexOf(this.current) + delta + this.tabs.length) % this.tabs.length
      : delta < 0 ? this.tabs.length - 1 : 0;
    return this.select(index);
  }
  closeTab() {
    const tab = this.current; if (!tab) return;
    advanceViewNavigation();
    const index = this.tabs.indexOf(tab); this.tabs.splice(index, 1);
    clearParked(tab);
    tab.text?.close(); tab.artifact?.close(); tab.mail?.close(); tab.mail = undefined;
    tab.panel.remove(); tab.button.remove(); this.current = undefined;
    this.changed();
    if (this.tabs.length) return this.select(Math.min(index, this.tabs.length - 1));
    this.empty.textContent = NO_TABS;
    this.empty.hidden = false; this.element.focus({ preventScroll: true });
  }
  snapshot(): JsonObject {
    if (this.current) this.capture(this.current);
    // Mail tabs are never saved. A selected one saves the nearest saved tab before it.
    const kept = this.tabs.filter(saved), at = this.current ? this.tabs.indexOf(this.current) : -1;
    const selected = at < 0 ? -1 : kept.length ? Math.max(0, kept.indexOf(this.tabs.slice(0, at + 1).findLast(saved) ?? kept[0])) : -1;
    return { selected, tabs: kept.map(savedTab) };
  }
  selectedState(): JsonObject {
    if (!this.current || !saved(this.current)) return { tabs: [], selected: -1 };
    this.capture(this.current);
    return { selected: 0, tabs: [savedTab(this.current)] };
  }
  focus() {
    const tab = this.current;
    if (tab?.text?.frame) tab.text.frame.focus();
    else (tab?.button ?? this.element).focus({ preventScroll: true });
  }
  restore(value?: JsonValue, seed = true) {
    if (!recordValue(value) || !Array.isArray(value.tabs)) {
      if (seed) this.current = this.append({ target: { kind: 'scratch', id: 'scratch' } });
      return;
    }
    for (let i = 0, end = Math.min(value.tabs.length, TAB_LIMIT); i < end; i++) {
      const raw = value.tabs[i];
      if (!recordValue(raw)) continue;
      const target = raw.target;
      if (!recordValue(target) || !layoutTabKinds.some(k => k === target.kind)) continue;
      try {
        if (target.kind === 'file' && Object.hasOwn(target, 'fileId')) {
          const { fileId: _, ...address } = target;
          targetKind(address);
        } else targetKind(target);
      } catch { continue; }
      const ref = targetOf(target), selected = value.selected === i;
      const existing = this.tabs.find(tab => same(tab.state.target, ref));
      if (existing && !selected) continue;
      const state = { target: ref, pos: offset(raw.pos), line: offset(raw.line) || undefined, start: offset(raw.start) };
      const tab = existing ?? this.append(state);
      if (selected) {
        if (existing) existing.state = state;
        this.current = tab;
      }
    }
    // A corrupt selection never opens a different retained tab.
    if (!this.current && this.tabs.length) this.empty.textContent = 'No tab selected. Choose a tab, a file, or open a scratch tab.';
  }
  followMove(map: (id: string) => string) {
    let changed = false;
    for (const tab of this.tabs) {
      tab.text?.followMove(map);
      if (tab.state.target.kind === 'artifact' || tab.state.target.kind === 'mail') continue;
      const target = moveTextRef(tab.state.target, map);
      if (target === tab.state.target) continue;
      tab.state = { ...tab.state, target }; relabel(tab); changed = true;
    }
    if (changed) this.changed();
  }
  syncBoard() {
    for (const tab of this.tabs) { tab.artifact?.syncBoard(); tab.text?.rebindPage(); relabel(tab); }
  }
  show() { if (this.current) void this.display(this.current, false).catch(() => {}); }
  hide() { if (this.current) this.park(this.current); }
  dispose() {
    for (const tab of this.tabs) { clearParked(tab); tab.text?.close(); tab.artifact?.close(); tab.mail?.close(); }
    this.element.remove();
  }
}
