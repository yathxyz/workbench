import { hhmm } from '../board/connection';
import { el, randomId } from '../core/dom';
import { appPath } from '../core/urls';

// The owner's messages to one observed agent (§3.8.3): a field, and what became of each.
type Fate = 'queued' | 'handed' | 'missed' | 'unknown';
interface Leg { state: Fate; at: number }
interface Receipt { id: string; key: string; text: string; at: number; takenAt: number | null; agent: Leg; parent: Leg | null }
interface Receipts { steerable: boolean; reason: string | null; messages: Receipt[] }

const REFRESH = 3000;
// By record, so what a restart of the server forgot can be told from what was never sent.
const seen = new Map<string, Receipt[]>();
const drafts = new Map<string, string>();

function fate(r: Receipt): string {
  const { agent, parent } = r;
  if (agent.state === 'missed') return 'missed: the agent ended first';
  if (agent.state === 'unknown') return 'unknown: it may not have arrived';
  if (agent.state === 'queued') return r.takenAt ? 'waits for the agent’s next step' : 'queued';
  const told = !parent ? '' : parent.state === 'handed' ? ', and the agent that started it knows' : parent.state === 'queued' ? '; the agent that started it is told at its next step' : '';
  return `handed to the agent ${hhmm(agent.at)}${told}`;
}

async function call<T>(path: string, body?: object): Promise<T> {
  const r = await fetch(appPath('/api/observed/' + path), body
    ? { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { redirect: 'manual', cache: 'no-store' });
  const answer = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(answer.error || 'Workbench did not answer');
  return answer;
}

/** The field and the receipts for the record `id`; it follows them while it is on the page. */
export function steerBox(id: string): HTMLElement {
  const box = el('div', 'mesh-steer'), form = el('form'), text = el('textarea'), send = el('button', 'tb', 'Send');
  const why = el('div', 'muted'), list = el('div', 'mesh-receipts');
  text.rows = 2; text.placeholder = 'Message this agent directly'; text.setAttribute('aria-label', text.placeholder);
  text.value = drafts.get(id) || '';
  text.oninput = () => { drafts.set(id, text.value); };
  send.type = 'submit'; form.hidden = true;
  why.setAttribute('role', 'status'); list.setAttribute('role', 'status');
  form.append(text, send); box.append(form, why, list);
  // The same key again after a failure, so a message that did arrive is not sent twice.
  let attempt: { text: string; key: string } | undefined, failure = '';

  const show = (r: Receipts) => {
    const held = new Set(r.messages.map(m => m.id));
    const lost = (seen.get(id) || []).filter(m => !held.has(m.id));
    seen.set(id, [...lost, ...r.messages]);
    form.hidden = !r.steerable;
    why.textContent = r.reason ? 'Cannot be messaged from here: ' + r.reason + '.' : failure;
    list.replaceChildren(...[...lost, ...r.messages].slice(-5).map(m => {
      const row = el('div'), words = el('span', '', m.text);
      const open = m.agent.state === 'queued' && !held.has(m.id);
      row.append(words, el('span', 'muted', open ? 'unknown: Workbench was restarted' : fate(m)));
      words.title = m.text;
      return row;
    }));
  };
  const refresh = async () => {
    try { show(await call<Receipts>(id + '/messages')); }
    catch (e) { why.textContent = (e as Error).message; }
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const words = text.value;
    if (!words.trim() || send.disabled) return;
    if (attempt?.text !== words) attempt = { text: words, key: randomId() };
    send.disabled = true;
    try {
      await call<Receipt>(id + '/message', attempt);
      attempt = undefined; failure = '';
      if (text.value === words) { text.value = ''; drafts.delete(id); }
      await refresh();
    } catch (e) { why.textContent = failure = 'Not sent: ' + (e as Error).message; }
    finally { send.disabled = false; }
  };
  text.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } };
  const timer = setInterval(() => {
    if (!box.isConnected) clearInterval(timer);
    else if (box.checkVisibility() && !document.hidden) void refresh();
  }, REFRESH);
  void refresh();
  return box;
}
