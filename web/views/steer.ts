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
// What is in each field, and what was sent from it until its receipt is seen: the same text
// again goes under the same key, so a message whose answer was lost is not sent twice.
const drafts = new Map<string, { text: string; sent?: { text: string; key: string } }>();

function fate(r: Receipt): string {
  const { agent, parent } = r;
  if (agent.state === 'missed') return 'missed: the agent ended first';
  if (agent.state === 'unknown') return 'unknown: it may not have arrived';
  if (agent.state === 'queued') return r.takenAt ? 'waits for the agent’s next step' : 'queued';
  const told = !parent ? '' : parent.state === 'handed' ? ', and the agent that started it knows' : parent.state === 'queued' ? '; the agent that started it is told at its next step' : '';
  return `handed to the agent ${hhmm(agent.at)}${told}`;
}

/** What the server said no to; any other failure of a send leaves open whether it arrived. */
class Refused extends Error {}

async function call<T>(path: string, body?: object): Promise<T> {
  const r = await fetch(appPath('/api/observed/' + path), body
    ? { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : { redirect: 'manual', cache: 'no-store' });
  const answer = await r.json().catch(() => null);
  if (r.ok && answer) return answer;
  if (r.status >= 400 && r.status < 500) throw new Refused(answer?.error || 'refused (' + r.status + ')');
  throw new Error('Workbench did not answer');
}

/** The field and the receipts for the record `id`; it follows them while it is on the page. */
export function steerBox(id: string): HTMLElement {
  const box = el('div', 'mesh-steer'), form = el('form'), text = el('textarea'), send = el('button', 'tb', 'Send');
  const why = el('div', 'muted'), list = el('div', 'mesh-receipts');
  text.rows = 2; text.placeholder = 'Message this agent directly'; text.setAttribute('aria-label', text.placeholder);
  text.value = drafts.get(id)?.text || '';
  text.oninput = () => { drafts.set(id, { ...drafts.get(id), text: text.value }); };
  send.type = 'submit'; form.hidden = true;
  why.setAttribute('role', 'status'); list.setAttribute('role', 'status');
  form.append(text, send); box.append(form, why, list);
  const unanswered = 'No answer from Workbench: the message may have arrived. Sending the same text again does not send it twice.';
  let failure = drafts.get(id)?.sent ? unanswered : '', asked = 0, shown = 0;

  const show = (r: Receipts) => {
    const held = new Set(r.messages.map(m => m.id));
    const lost = (seen.get(id) || []).filter(m => !held.has(m.id));
    const last = [...lost, ...r.messages].slice(-5);
    seen.set(id, last);
    const draft = drafts.get(id), sent = draft?.sent;
    if (draft && sent && r.messages.some(m => m.key === sent.key)) {
      failure = '';
      if (draft.text === sent.text) drafts.delete(id); else drafts.set(id, { text: draft.text });
    }
    if (!drafts.has(id)) text.value = '';
    form.hidden = !r.steerable;
    why.textContent = r.reason ? 'Cannot be messaged from here: ' + r.reason + '.' : failure;
    list.replaceChildren(...last.map(m => {
      const row = el('div'), words = el('span', '', m.text);
      const open = m.agent.state === 'queued' && !held.has(m.id);
      row.append(words, el('span', 'muted', open ? 'unknown: Workbench was restarted' : fate(m)));
      words.title = m.text;
      return row;
    }));
  };
  const refresh = async () => {
    const turn = ++asked;
    // An answer that a later one has overtaken says nothing new.
    try { const r = await call<Receipts>(id + '/messages'); if (turn > shown) { shown = turn; show(r); } }
    catch (e) { if (turn > shown) why.textContent = (e as Error).message; }
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const words = text.value;
    if (!words.trim() || send.disabled) return;
    // Another box of this record has sent it meanwhile.
    if (!drafts.has(id)) { text.value = ''; return; }
    let sent = drafts.get(id)?.sent;
    if (sent?.text !== words) sent = { text: words, key: randomId() };
    drafts.set(id, { text: words, sent });
    send.disabled = true;
    try {
      await call<Receipt>(id + '/message', sent);
      await refresh();
    } catch (e) {
      if (e instanceof Refused) { failure = 'Not sent: ' + e.message + '.'; if (drafts.get(id)?.sent?.key === sent.key) drafts.set(id, { text: text.value }); } else failure = unanswered;
      why.textContent = failure;
    }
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
