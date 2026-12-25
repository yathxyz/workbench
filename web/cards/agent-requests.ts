import { $, $$, el } from '../core/dom';
import { runCommand } from '../shell/view-commands';
import { viewNavigation } from '../views/switch';
import { vtext } from './agent-items';

// What an agent asks of the user: the state panel, the parts of a request's panel, its guarded buttons and the form of a question.

export type AcpAnswerRoute = { ws: WebSocket; epoch: number; host: string };
// The state panel labels ordinary commands; agent-supplied logins remain explicit controls.
export type AcpStateAct = [string, 'wb-agent-restart' | 'wb-agent-reconnect', string];
export interface AcpStateSpec { key: string; text: string; hint?: string; auth?: boolean; acts?: AcpStateAct[] }
export function acpStatePanel(box: HTMLElement, sp: AcpStateSpec | null, b: { session: AcpSessionInfo; readonly commandTarget: string }, authenticate: (m: JsonObject) => HTMLButtonElement) {
  box.hidden = !sp; box.replaceChildren(); if (!sp) return;
  if (sp.auth) box.append(requestHeading('Authentication'));
  box.append(el('div', 'msg', acpRequestText(sp.text, true)));
  if (sp.auth) {
    const methods = Array.isArray(b.session.authMethods)
      ? b.session.authMethods.filter((m): m is JsonObject => !!m && typeof m === 'object' && !Array.isArray(m)) : [];
    for (const m of methods) {
      const label = acpRequestText(m.name || m.id), description = acpRequestText(m.description, true);
      if (!Object.hasOwn(m, 'type')) {
        const desc = el('div', 'hint', (description ? description + ' · ' : '') + 'Starts login on this agent session.');
        if (typeof m.id !== 'string' || !m.id || methods.some(other => other !== m && other.id === m.id)) {
          box.append(el('div', 'warn', (label || 'Login') + ': this method is unavailable.'), desc);
        } else box.append(authenticate(m), desc);
      } else box.append(el('div', 'hint', label + (description ? ': ' + description : '') + '. Log in from a shell card on this server, then Start new session.'));
    }
  }
  if (sp.hint) box.append(el('div', 'hint', acpRequestText(sp.hint)));
  if (sp.acts) {
    const row = el('div', 'acts');
    for (const [label, command, cls] of sp.acts) {
      const x = el('button', cls, label); x.type = 'button';
      x.onclick = () => runCommand(command, b.commandTarget); row.append(x);
    }
    box.append(row);
  }
}

export function acpRequestText(value: unknown, multiline = false): string {
  return vtext(value).replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
    c === '\\' ? '\\\\' : c === '\n' && multiline ? c : '\\u' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'));
}
export function requestBlock(label: string, value: JsonValue): HTMLElement {
  const d = el('div', 'ag-request-block');
  // JSON already escapes literal backslashes and C0; expose the other controls it leaves literal.
  const text = typeof value === 'string' ? acpRequestText(value, true) : JSON.stringify(value, null, 2).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    c => c === '\n' ? c : '\\u' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'));
  d.append(el('div', 'hint', label), el('pre', 'raw', text));
  return d;
}
export function requestPanel(cls: string, req: number) {
  const p = el('section', cls); p.dataset.request = String(req); return p;
}
export function requestHeading(label: string, title?: string) {
  const h = el('div', 'ph'); h.tabIndex = -1; h.dataset.requestHeading = '';
  h.append(el('b', '', label));
  if (title) h.append(el('span', 'tt', title));
  return h;
}
export function acpHttpsUrl(raw: string): URL | undefined {
  if (!/^https:\/\//i.test(raw) || /[\\\s\p{Cc}\p{Cf}]/u.test(raw)) return;
  let url: URL; try { url = new URL(raw); } catch { return; }
  if (url.protocol === 'https:' && url.host && !url.username && !url.password) return url;
}
export function acpActionValid(button: HTMLButtonElement, valid: boolean) {
  button.toggleAttribute('data-invalid', !valid);
  button.disabled = !valid || button.hasAttribute('data-unavailable');
}
export function acpActionsAvailable(panel: HTMLElement, available: boolean) {
  for (const button of $$<HTMLButtonElement>('button[data-acp-action]', panel)) {
    button.toggleAttribute('data-unavailable', !available);
    button.disabled = !available || button.hasAttribute('data-invalid');
  }
}
export function nativeAcpAction(label: string, cls: string, panel: HTMLElement, route: () => AcpAnswerRoute | undefined,
  approve: (current: AcpAnswerRoute) => void, holdLayout: (e: PointerEvent) => void): HTMLButtonElement {
  const button = el('button', cls, label); button.type = 'button'; button.dataset.acpAction = '';
  const visible = (keyboard: boolean) => {
    if (!panel.contains(button) || !button.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        button.closest('[inert]') || $('dialog:modal') || document.visibilityState !== 'visible' || !document.hasFocus()) return false;
    if (!keyboard) return true;   // the pointer event already hit the actual control
    // Focus can outlive scrolling or an overlay. A key must not answer a control the user cannot see.
    const r = button.getBoundingClientRect(), box = panel.parentElement!.getBoundingClientRect();
    const left = Math.max(0, r.left, box.left), right = Math.min(innerWidth, r.right, box.right);
    const top = Math.max(0, r.top, box.top), bottom = Math.min(innerHeight, r.bottom, box.bottom);
    return left < right && top < bottom && button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  };
  let started: { route: AcpAnswerRoute; navigation: number; keyboard: boolean } | undefined;
  const begin = (keyboard: boolean) => {
    const r = !button.disabled && visible(keyboard) && route();
    started = r ? { route: r, navigation: viewNavigation, keyboard } : undefined;
  };
  button.onpointerdown = e => {
    if (!e.isTrusted || e.button !== 0 || !e.isPrimary) return;
    begin(false);
    if (started) { button.focus({ preventScroll: true }); holdLayout(e); }
  };
  button.onkeydown = e => {
    if (!e.isTrusted || e.key !== 'Enter' && e.key !== ' ' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if (e.repeat) { e.preventDefault(); return; }
    if (document.activeElement === button) begin(true);
  };
  button.onblur = button.onpointercancel = () => { started = undefined; };
  button.onclick = e => {
    const activation = started; started = undefined;
    if (!e.isTrusted || e.currentTarget !== button || !activation || activation.keyboard !== (e.detail === 0) ||
        activation.navigation !== viewNavigation || document.activeElement !== button || button.disabled || !visible(activation.keyboard)) return;
    const current = route();
    if (current && activation.route === current) approve(current);
  };
  return button;
}
// An elicitation form from requestedSchema (30 §1.4): one control per property, in object order.
/* A field of an elicitation form: its schema, its control and how to read its value; and what the form's check says. */
type AcpFormValue = string | number | boolean | string[];
interface AcpFormField { key: string; p: any; req: boolean; ctl?: HTMLElement; get?: () => AcpFormValue | undefined; bad?: boolean }   // any: the property's JSON Schema from the agent
type AcpFormCheck = { ok: true; content: JsonObject } | { ok: false; err: string };
export function elicitForm(schema: any): { el: HTMLElement; check: () => AcpFormCheck } {   // any: requestedSchema from the agent, a JSON Schema read by duck typing
  const props = schema && typeof schema.properties === 'object' && schema.properties ? schema.properties : {};
  const need = new Set<string>(Array.isArray(schema?.required) ? schema.required : []), box = el('div', 'fields'), fields: AcpFormField[] = [];
  const choices = (p: any): { v: string; t: string }[] | null => {   // any: an enum's schema from the agent
    if (Array.isArray(p.enum)) return p.enum.map((v: JsonValue, i: number) => ({ v: vtext(v), t: acpRequestText(Array.isArray(p.enumNames) ? p.enumNames[i] ?? v : v) }));
    const alt = p.oneOf || p.anyOf;
    return Array.isArray(alt) && alt.length && alt.every(o => o && typeof o === 'object' && 'const' in o) ? alt.map(o => ({ v: vtext(o.const), t: acpRequestText(o.title ?? o.const) })) : null;
  };
  for (const [key, raw] of Object.entries(props)) {
    const p: any = raw && typeof raw === 'object' ? raw : {}, req = need.has(key), row = el('div', 'fld'), f: AcpFormField = { key, p, req };   // any: the property's JSON Schema from the agent
    row.dataset.key = key;
    row.append(el('span', 'lbl', acpRequestText(p.title || key) + (req ? ' *' : '')));
    const opts = p.type === 'string' ? choices(p) : null, items = p.type === 'array' && p.items && typeof p.items === 'object' ? choices(p.items) : null;
    if (opts) {
      const s = f.ctl = el('select'); if (!req) s.append(Object.assign(el('option', '', ''), { value: '' }));
      for (const o of opts) s.append(Object.assign(el('option', '', o.t), { value: o.v }));
      if (p.default != null) s.value = vtext(p.default);
      f.get = () => s.selectedIndex < (req ? 0 : 1) ? undefined : s.value;
    } else if (p.type === 'string') {
      const type = ({ email: 'email', uri: 'url', date: 'date', 'date-time': 'datetime-local' } as Record<string, string>)[p.format] || 'text';
      const i = f.ctl = p.maxLength > 200 && type === 'text' ? el('textarea') : Object.assign(el('input'), { type });
      if (p.default != null) i.value = type === 'datetime-local' ? vtext(p.default).slice(0, 16) : vtext(p.default);
      f.get = () => (i.value === '' ? undefined : type === 'datetime-local' ? new Date(i.value).toISOString() : i.value);
    } else if (p.type === 'number' || p.type === 'integer') {
      const i = f.ctl = Object.assign(el('input'), { type: 'number' });
      if (p.minimum != null) i.min = vtext(p.minimum); if (p.maximum != null) i.max = vtext(p.maximum); i.step = p.type === 'integer' ? '1' : 'any';
      if (p.default != null) i.value = vtext(p.default);
      f.get = () => (i.value === '' ? undefined : Number(i.value));
    } else if (p.type === 'boolean') {
      const i = f.ctl = Object.assign(el('input'), { type: 'checkbox', checked: p.default === true });
      f.get = () => i.checked;
    } else if (items) {
      const g = f.ctl = el('div', 'multi'), def = Array.isArray(p.default) ? p.default.map(vtext) : [];
      for (const o of items) { const l = el('label'), c = Object.assign(el('input'), { type: 'checkbox', value: o.v, checked: def.includes(o.v) }); l.append(c, ' ' + o.t); g.append(l); }
      f.get = () => { const v = ($$('input:checked', g) as HTMLInputElement[]).map(c => c.value); return v.length ? v : undefined; };
    } else { f.ctl = el('span', 'warn', 'unsupported field (' + acpRequestText(p.type || 'no type') + ')'); f.get = () => undefined; f.bad = true; }
    row.append(f.ctl); if (p.description) row.append(el('span', 'hint', acpRequestText(p.description, true)));
    box.append(row); fields.push(f);
  }
  const check = (): AcpFormCheck => {
    for (const key of need) if (!Object.hasOwn(props, key)) {
      return { ok: false, err: acpRequestText(key) + ' is required but has no field definition' };
    }
    const content: JsonObject = Object.create(null);
    for (const { key, p, req, get, bad } of fields) {
      const v = get!(), name = acpRequestText(p.title || key);
      if (bad) { if (req) return { ok: false, err: name + ' cannot be filled in here' }; continue; }
      if (v === undefined) { if (req) return { ok: false, err: name + ' is required' }; continue; }
      if (typeof v === 'string') {
        if (p.minLength != null && v.length < p.minLength) return { ok: false, err: name + ': at least ' + p.minLength + ' characters' };
        if (p.maxLength != null && v.length > p.maxLength) return { ok: false, err: name + ': at most ' + p.maxLength + ' characters' };
        if (typeof p.pattern === 'string') return { ok: false, err: name + ' requires a pattern that cannot be checked here' };
      }
      if (typeof v === 'number') {
        if (!Number.isFinite(v) || (p.type === 'integer' && !Number.isInteger(v))) return { ok: false, err: name + ' must be ' + (p.type === 'integer' ? 'a whole number' : 'a number') };
        if (p.minimum != null && v < p.minimum) return { ok: false, err: name + ': at least ' + p.minimum };
        if (p.maximum != null && v > p.maximum) return { ok: false, err: name + ': at most ' + p.maximum };
      }
      if (Array.isArray(v)) {
        if (p.minItems != null && v.length < p.minItems) return { ok: false, err: name + ': pick at least ' + p.minItems };
        if (p.maxItems != null && v.length > p.maxItems) return { ok: false, err: name + ': pick at most ' + p.maxItems };
      }
      content[key] = v;
    }
    return { ok: true, content };
  };
  return { el: box, check };
}
