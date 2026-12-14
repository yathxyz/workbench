import { el, isolatedText, visibleControls } from '../core/dom';
import { toast } from '../shell/chrome';
import { viewNavigation } from '../views/switch';
import type { AcpBackend } from './agent';

type Choice = { id: string; label: string; value: string | boolean; name: string; selected: boolean };
const record = (v: JsonValue): v is JsonObject => !!v && typeof v === 'object' && !Array.isArray(v);
function choices(b: AcpBackend, mode: boolean): Choice[] {
  if (mode) return (b.session.modes?.availableModes ?? []).map(m => ({ id: 'mode', label: 'Mode', value: m.id, name: m.name, selected: m.id === b.mode() }));
  const rows: Choice[] = [];
  for (const o of Array.isArray(b.session.configOptions) ? b.session.configOptions : []) {
    if (!record(o) || typeof o.id !== 'string') continue;
    const id = o.id, label = typeof o.name === 'string' ? o.name : id;
    const add = (value: string | boolean, name: string) => rows.push({ id, label, value, name, selected: o.currentValue === value });
    if (o.type === 'boolean') { add(false, 'Off'); add(true, 'On'); }
    else for (const group of Array.isArray(o.options) ? o.options : []) {
      if (!record(group)) continue;
      for (const item of Array.isArray(group.options) ? group.options : [group]) {
        if (record(item) && typeof item.value === 'string') add(item.value, typeof item.name === 'string' ? item.name : item.value);
      }
    }
  }
  return rows;
}

// A supplied mode/configuration can change the agent's approval policy. A command may
// present the choices, but only activation of this modal's native Apply can send one.
export function reviewAgentSetting(b: AcpBackend, mode: boolean, proposed?: string): void {
  const epoch = b.endEpoch(), version = b.processVersion, nav = viewNavigation, ws = b.ws;
  const legacyModeControl = mode && proposed !== undefined && !b.incarnationActions;
  if ((!b.incarnationActions && !legacyModeControl) || epoch === undefined || !b.presented || document.querySelector('dialog:modal')) return;
  const offered = choices(b, mode);
  if (!offered.length) return toast('This agent offers no ' + (mode ? 'modes.' : 'configuration choices.'));
  const d = el('dialog', 'tk-dialog host-confirm'), heading = el('h3', '', mode ? 'Change agent mode' : 'Change agent setting');
  d.setAttribute('aria-label', heading.textContent!);
  const session = el('p'); session.append('Session: ', isolatedText(b.n.id), ' · ', isolatedText(b.sum!.host), ` · ${epoch}`);
  if (legacyModeControl) session.append(' · Legacy mode selection: the hub does not confirm the session identity.');
  const select = el('select'); select.setAttribute('aria-label', 'Offered setting and value');
  for (const r of offered) {
    const o = el('option', '', `${visibleControls(r.label)} (${visibleControls(r.id)}) — ${visibleControls(r.name)} (${visibleControls(String(r.value))})${r.selected ? ' · current' : ''}`);
    select.append(o);
    if (mode && (proposed === undefined ? r.selected : r.value === proposed)) select.selectedIndex = select.length - 1;
  }
  const close = () => { d.close(); d.remove(); };
  const cancel = el('button', 'tb', 'Cancel'), apply = el('button', 'tb', 'Apply');
  cancel.type = apply.type = 'button'; cancel.autofocus = true; cancel.onclick = close;
  apply.onclick = e => {
    if (!e.isTrusted || !d.matches(':modal') || (e.detail === 0 && document.activeElement !== apply)) return;
    const selected = offered[select.selectedIndex]; close();
    if (!b.presented || nav !== viewNavigation || b.ws !== ws || b.endEpoch() !== epoch || b.processVersion !== version ||
        !choices(b, mode).some(c => c.id === selected.id && c.value === selected.value && c.name === selected.name && c.label === selected.label && c.selected === selected.selected))
      return toast('Session or setting changed. Review the current choices.');
    if (mode) b.setMode(String(selected.value));
    else if (!b.send({ t: 'set_config_option', epoch, configId: selected.id, value: selected.value }, { t: 'set_config_option' })) toast('Agent not connected.');
  };
  d.addEventListener('close', () => d.remove(), { once: true });
  const actions = el('div', 'ex-btns'); actions.append(cancel, apply);
  d.append(heading, session, select, actions); document.body.append(d); d.showModal();
}
