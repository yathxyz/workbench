import { el, isolatedText, randomId } from '../core/dom';

export type PromptTarget = { readonly sid: string; readonly source: string; readonly epoch: number };
// The journal’s ordered, exact ACP blocks remain unchanged until the editable text differs.
export type PromptSource = { readonly text: string; readonly blocks: readonly JsonObject[] };
export type PromptBody = { readonly text: string; readonly source?: PromptSource };
export type PromptEntry = { readonly id: string; readonly target: PromptTarget; readonly body: PromptBody;
  readonly state: 'draft' | 'queued' | 'pending' | 'uncertain'; readonly reason?: string };
export interface AcpComposerDraft extends PromptBody { submissionId?: string; target?: PromptTarget; outbox?: readonly PromptEntry[] }

export function hasComposerDraft(draft?: AcpComposerDraft): draft is AcpComposerDraft {
  return !!draft && !!(draft.text || hasPrompt(draft) || draft.outbox?.length);
}

// Other failures (including receipt_unavailable) do not establish non-delivery.
export function promptRefused(code: string): boolean {
  return code === 'busy' || code === 'bad_request' || code === 'not_alive' || code === 'not_found' || code === 'faulted' || code === 'stale';
}

export function samePromptTarget(a?: PromptTarget, b?: PromptTarget): boolean {
  return !!a && !!b && a.sid === b.sid && a.source === b.source && a.epoch === b.epoch;
}

export function recallPromptSource(blocks: readonly JsonValue[]): PromptSource | undefined {
  if (!blocks.length || !blocks.every((b): b is JsonObject => !!b && typeof b === 'object' && !Array.isArray(b) && typeof b.type === 'string')) return;
  const text = blocks.flatMap(b => b.type === 'text' && typeof b.text === 'string' ? [b.text] : []).join('\n\n');
  // Match a textarea's newline normalization without denormalizing the wire snapshot.
  return { text: text.replace(/\r\n?/g, '\n'), blocks };
}

export function promptBlocks({ text, source }: PromptBody): readonly JsonObject[] {
  if (!source) return text.trim() ? [{ type: 'text', text }] : [];
  if (text === source.text) return source.blocks;
  const blocks: JsonObject[] = [];
  let placed = false;
  for (const b of source.blocks) {
    if (b.type !== 'text') blocks.push(b);
    else if (!placed) { blocks.push({ type: 'text', text }); placed = true; }
  }
  if (!placed && text) blocks.unshift({ type: 'text', text });
  return blocks;
}

export const hasPrompt = ({ text, source }: PromptBody): boolean => !!text.trim() || !!source?.blocks.some(b => b.type !== 'text');

export function promptEntry(body: PromptBody, target: PromptTarget, state: PromptEntry['state'], id: string): PromptEntry {
  return { id, target, body, state };
}

// DRAFT as entries of an outbox alone: the words in its field are put aside, or count as possibly sent.
export function draftEntries({ text, source, target, submissionId, outbox = [] }: AcpComposerDraft): readonly PromptEntry[] {
  if (!target || !hasPrompt({ text, source })) return outbox;
  return [...outbox, promptEntry({ text, source }, target, submissionId ? 'uncertain' : 'draft', submissionId ?? randomId())];
}
// The later words are the ones in the field.
export function joinDrafts(before: AcpComposerDraft | undefined, draft: AcpComposerDraft): AcpComposerDraft {
  if (!before) return draft;
  return hasComposerDraft(draft) ? { ...draft, outbox: [...draftEntries(before), ...draft.outbox ?? []] } : before;
}

export const promptTargetLabel = (t: PromptTarget): string => `${t.source} · ${t.sid}@${t.epoch}`;

export function promptButton(label: string, act: () => void, cls = ''): HTMLButtonElement {
  const b = el('button', cls, label); b.type = 'button'; b.onclick = act; return b;
}

export function showPromptPreview(transcript: HTMLElement, body: PromptBody, target: PromptTarget, closed: () => void): HTMLElement {
  const root = el('div', 'ag-editor ag-prompt-preview'), head = el('div', 'ag-editor-head');
  const back = promptButton('Close preview', () => { root.remove(); closed(); });
  head.append(el('span', '', 'Prompt preview · '), isolatedText(promptTargetLabel(target)), back);
  root.setAttribute('role', 'region'); root.setAttribute('aria-label', 'Prompt preview');
  const content = el('pre', 'ag-log', JSON.stringify({ target, blocks: promptBlocks(body) }, null, 2));
  content.tabIndex = 0;
  root.append(head, content); transcript.append(root); content.focus(); return root;
}
