import { acpSummary, backoff, latestSummary, NET, netKick, SESS, sessPut, WAKE } from '../board/connection';
import { dirty } from '../board/persistence';
import { INFO } from '../board/rpc';
import { badgeOf, updateTitle } from '../canvas/cards';
import { addNode, jumpNode, newAt, viewCenterWorld } from '../canvas/nodes';
import { $, el, isolatedText, randomId } from '../core/dom';
import { activeId, FR, live, nodeList, S } from '../core/state';
import { acpReaderActions, FR_FONT, frPromptAvailable, frRetireDraftBuffer, registerAcpEditorCommands } from '../pages/edwin';
import { freeSpot } from '../pages/links';
import { hWs } from '../places/filesystem';
import { toast } from '../shell/chrome';
import { nativeConfirm } from '../shell/confirm';
import { passKey } from '../shell/host-keys';
import { askName, openPicker } from '../shell/palette';
import { runCommand, viewCommands } from '../shell/view-commands';
import { meshRender } from '../views/agents';
import type { SessionRef } from '../views/sessions';
import { setView, VIEW, viewNavigation } from '../views/switch';
import { type AcpComposerDraft, hasPrompt, type PromptBody, promptBlocks, promptButton, type PromptEntry, promptEntry,
  promptRefused, type PromptSource, type PromptTarget, promptTargetLabel, recallPromptSource, samePromptTarget, showPromptPreview } from './agent-prompts';
import { restoredAttachment, takeAdoptedDraft, takeRestoredDraft } from './session-undo';
import { reviewAgentSetting } from './agent-settings';
import { ACP_FOLD_CHOICES, type AcpChunkItem, type AcpItem, type AcpItemSeed, acpJournalBlock, type AcpNoteItem, type AcpStatusItem, acpTextBlock,
  type AcpToolItem, blockText, vtext } from './agent-items';
import { acpFill, acpItemEl, disclosures } from './agent-item-view';
import { acpActionsAvailable, acpActionValid, type AcpAnswerRoute, acpHttpsUrl, acpRequestText, type AcpStateAct, acpStatePanel, type AcpStateSpec, elicitForm,
  nativeAcpAction, requestBlock, requestHeading, requestPanel } from './agent-requests';
import { AcpDiffHistory } from './agent-tool-diffs';
import { AcpTranscript } from './agent-transcript';

// ------------------------------------------------------------------ agent cards: the `acp` kind (30 §1, DESIGN §3.5.2)
// Agent output is untrusted. Every string from the agent, its tool calls and its requests reaches the page through
// textContent (el()), never innerHTML. URLs stay text; only an https: one opens, and only on an explicit click (F-A19).
/* A permission or elicitation request waiting for its answer, keyed by its journal seq (AcpBackend.pending). */
interface AcpPermPending { kind: 'permission'; toolCall: JsonObject; options: JsonObject[]; request?: undefined; sent?: boolean }
interface AcpElicitPending { kind: 'elicitation'; request: JsonObject; toolCall?: undefined; options?: undefined; sent?: boolean }
type AcpPending = (AcpPermPending | AcpElicitPending) & { item?: AcpNoteItem };
/* What a request sent with a rid was, so its error can be reported (AcpBackend.rids). */
interface AcpReqCtx { t: 'prompt' | 'set_mode' | 'set_config_option' | 'revive' | 'authenticate' | 'kill' | 'end' | 'permission' | 'elicitation'; req?: number; pending?: AcpPending; epoch?: number | null; submissionId?: string; retry?: boolean }
const PERMISSION_EFFECT = {
  reject_once: 'Reject once', reject_always: 'Always reject',
  allow_once: 'Allow once', allow_always: 'Always allow',
} as const;
/* An agent card's live entry once mountNode and mountAcp have filled it. */
type AcpLive = LiveEntry & { el: HTMLElement; hdr: HTMLElement; body: HTMLElement; logEl: HTMLElement; ta: HTMLTextAreaElement };
interface AcpEditor { buf: EdwinBuffer; frame: EdwinFrame; root: HTMLElement }
export const ACP_COMPOSERS = new Map<string, AcpBackend>(), ACP_DRAFTS = new WeakMap<EdwinBuffer, AcpBackend>();
export const ACP_READERS = new WeakMap<EdwinBuffer, AcpBackend>();
let presentationSerial = 0;
const PROMPT_MAX = 8388608;   // bytes of UTF-8 in one prompt's blocks (F-A17)
const ACP_STATES = new Set<SessionState | undefined>(['idle', 'running', 'waiting_permission', 'waiting_input', 'done', 'error', 'exited', 'detached']);
export const ACP_BAD = new Set<SessionState | undefined>(['waiting_permission', 'waiting_input', 'error']);
const CHUNK_KIND: Record<string, AcpChunkItem['k']> = { user_message_chunk: 'user', agent_message_chunk: 'asst', agent_thought_chunk: 'thought' };
const PLAN_GLYPH: Record<string, string> = { pending: '○', in_progress: '◐', completed: '●' };
export const agentLabel = (name: string | undefined): string => (INFO?.agents || []).find(a => a.name === name)?.label || name || 'agent';
const urlHost = (u: JsonValue | undefined): string => { try { return new URL(u as string).host || 'the page'; } catch { return 'the page'; } };

/* What the state of the prompts needs of its card. */
interface PromptCard {
  target(): PromptTarget | undefined;
  schedule(): void;
  send(blocks: readonly JsonObject[], target: PromptTarget, submissionId: string, retry: boolean): void;   // throws when it cannot
  newId(): string;
}

// What became of each prompt: the one submitted from the composer, and the outbox with its queue.
// It decides; the card draws and sends.
class PromptState {
  submission?: PromptBody & { id: string; target?: PromptTarget };
  outbox: readonly PromptEntry[] = [];
  private queueNavigation?: number;
  private queueVisibility?: AbortController;
  private queueTurn = false;
  sending = false;
  private readonly card: PromptCard;
  constructor(card: PromptCard) { this.card = card; }
  get composerLocked() { return !!this.submission; }
  get idle() { return !this.sending && !this.outbox.some(p => p.state === 'pending'); }
  get unconfirmed() { return !this.sending && this.composerLocked; }
  replacePromptEntry(old: PromptEntry, next?: PromptEntry) {
    const i = this.outbox.indexOf(old);
    if (i < 0) return;
    this.outbox = this.outbox.toSpliced(i, 1, ...(next ? [next] : []));
    this.card.schedule();
  }
  nextQueuedPrompt() {
    const target = this.card.target();
    return this.outbox.find(p => p.state === 'queued' && samePromptTarget(p.target, target));
  }
  get promptQueueArmed() { return this.queueNavigation !== undefined; }
  pausePromptQueue() {
    if (!this.promptQueueArmed) return;
    this.queueNavigation = undefined; this.card.schedule();
    this.queueVisibility?.abort(); this.queueVisibility = undefined;
  }
  // Gives the signal that ends with the arming, when it begins one.
  arm(navigation: number): AbortSignal | undefined {
    this.queueNavigation = navigation; this.card.schedule();
    if (!this.queueVisibility) {
      this.queueVisibility = new AbortController();
      return this.queueVisibility.signal;
    }
  }
  // OPEN: the card can go on with a queue at all. READY: it can send now, and shows the journal to its head.
  advance(navigation: number, open: boolean, ready: boolean) {
    if (!this.promptQueueArmed) return;
    const next = this.nextQueuedPrompt();
    if (!open || this.queueNavigation !== navigation) {
      this.pausePromptQueue(); return;
    }
    if (!next) {
      if (!this.outbox.some(p => p.state === 'pending')) this.pausePromptQueue();
      return;
    }
    // An echo precedes dispatch; require the following terminal event and an idle
    // summary at the same journal head before submitting a different prompt.
    if (this.queueTurn || this.submission || !ready) return;
    try { this.card.send(promptBlocks(next.body), next.target, next.id, false); }
    catch (e) { this.pausePromptQueue(); throw e; }
    this.replacePromptEntry(next, { ...next, state: 'pending', reason: undefined });
  }
  interruptPromptQueue() {
    this.pausePromptQueue();
    const pending = this.outbox.find(p => p.state === 'pending');
    if (pending) this.replacePromptEntry(pending, { ...pending, state: 'uncertain' });
  }
  // SENT gives the composer over to the prompt that has just gone out.
  submit(body: PromptBody, target: PromptTarget, sent: () => void) {
    if (this.composerLocked) return;
    const id = this.card.newId();
    this.card.send(promptBlocks(body), target, id, false);
    sent();
    this.submission = { ...body, id, target };
    this.sending = true;
    this.card.schedule();
  }
  retry() {
    const submission = this.submission, target = submission?.target;
    if (!submission || !target || !this.unconfirmed) return;
    // The hub deduplicates this exact submission. If it already accepted it,
    // the retry won't produce another journal echo; keep the draft unconfirmed.
    this.card.send(promptBlocks(submission), target, submission.id, true);
  }
  // The hub answered the request that carried SUBMISSIONID with an error.
  failed(submissionId: string, epoch: number | null | undefined, retry: boolean, code: string, reason: string) {
    const refused = promptRefused(code);
    const entry = this.outbox.find(p => p.id === submissionId && p.state === 'pending' && p.target.epoch === epoch);
    if (entry) {
      // Only a definitive protocol refusal restores an editable queue entry.
      this.replacePromptEntry(entry, { ...entry, state: refused ? 'queued' : 'uncertain', reason });
      this.pausePromptQueue();
    }
    if (submissionId === this.submission?.id) {
      // Refusing a resend does not prove that the *first* request was refused.
      if (retry || !refused) { this.sending = false; this.pausePromptQueue(); }
      else this.draftEdited();
    }
  }
  // The journal holds a prompt. Gives the text of the held submission when it is that one.
  echoed(submissionId: string | undefined, live: boolean): string | undefined {
    const submission = this.submission;
    if (live) this.queueTurn = true;
    if (submissionId) {
      const entry = this.outbox.find(p => p.id === submissionId && samePromptTarget(p.target, this.card.target()) &&
        (p.state === 'pending' || p.state === 'uncertain'));
      if (entry) this.replacePromptEntry(entry);
    }
    if (submission && submissionId === submission.id &&
        (!submission.target || samePromptTarget(submission.target, this.card.target()))) { this.draftEdited(); return submission.text; }
  }
  turnOver() { this.queueTurn = false; }
  store(body: PromptBody, target: PromptTarget, state: 'draft' | 'queued') {
    this.outbox = [...this.outbox, promptEntry(body, target, state, this.card.newId())];
  }
  queueBegun(target: PromptTarget): boolean { return this.outbox.some(p => p.state !== 'draft' && samePromptTarget(p.target, target)); }
  clear() { this.outbox = []; this.draftEdited(); }
  // A draft for another session is not taken.
  restore(draft: AcpComposerDraft): boolean {
    if (!samePromptTarget(draft.target, this.card.target())) return false;
    if (draft.outbox?.length) {
      this.outbox = this.outbox.length ? [...this.outbox, ...draft.outbox.filter(next => !this.outbox.some(entry => next.id === entry.id))] : draft.outbox;
    }
    if (draft.submissionId) this.submission = { id: draft.submissionId, text: draft.text, source: draft.source, target: draft.target };
    return true;
  }
  // Everything held, to restore elsewhere, with BODY and DRAFTTARGET of the composer.
  draft(body: PromptBody, draftTarget?: PromptTarget): AcpComposerDraft {
    const submission = this.submission;
    const submissionId = submission?.text === body.text ? submission.id : undefined;
    const target = draftTarget ?? submission?.target ?? this.card.target();
    const outbox = this.outbox.map(p => p.state === 'pending' ? { ...p, state: 'uncertain' as const } : p);
    if (submission && !submissionId && target) outbox.push(
      promptEntry({ text: submission.text, source: submission.source }, submission.target ?? target, 'uncertain', submission.id));
    return { ...body, target, submissionId, outbox: outbox.length ? outbox : undefined };
  }
  // Takes ENTRY out to be edited; KEEP puts away what the composer holds.
  take(entry: PromptEntry, keep: () => void): boolean {
    if (this.composerLocked || !this.outbox.includes(entry) || !samePromptTarget(entry.target, this.card.target())) return false;
    this.pausePromptQueue(); keep(); this.replacePromptEntry(entry);
    return true;
  }
  // No answer is coming any more. That does not resolve a submission.
  unanswered() { this.sending = false; }
  draftEdited(retain = false) {
    const submission = this.submission, target = submission?.target ?? this.card.target();
    if (retain && submission && target) this.outbox = [...this.outbox,
      promptEntry({ text: submission.text, source: submission.source }, target, 'uncertain', submission.id)];
    this.submission = undefined; this.sending = false; this.card.schedule();
  }
}

export class AcpBackend implements CardBackend {
  declare n: AcpNode; declare L: AcpLive; declare spawn: boolean;
  declare seq: number; declare epoch: number | null; declare sum: SessionSummary | null; declare session: AcpSessionInfo;
  private replayFrom = 0;
  private replacingJournal = false;
  private readonly diffHistory = new AcpDiffHistory();
  declare tries: number; declare rid: number; declare rids: Map<number, AcpReqCtx>;
  declare items: AcpItem[]; declare changed: Set<AcpItem>; declare byMsg: Map<string, AcpChunkItem>; declare byTool: Map<string, AcpToolItem>;
  declare pending: Map<number, AcpPending>; declare waiting: Map<string, AcpNoteItem>; declare panels: Map<number, HTMLElement>;
  readonly unheld = new Map<number, AcpPending>();   // unanswerable since hello; retain metadata for the replayed outcome
  statusItem?: AcpStatusItem;
  private promptSource?: PromptSource;
  private draftTarget?: PromptTarget;
  #attestedSocket?: WebSocket;
  get incarnationActions() { return this.#attestedSocket?.readyState === WebSocket.OPEN && this.#attestedSocket === this.ws; }
  private retiredDraft?: AcpComposerDraft; // detached from the UI; belongs only to the old endpoint
  readonly prompts = new PromptState({ target: () => this.promptTarget(), schedule: () => this.schedule(),
    send: (blocks, target, id, retry) => this.sendPrompt(blocks, target, id, retry), newId: randomId });
  private outboxPaint?: readonly PromptEntry[];
  private outboxEpoch?: number;
  private outboxRoot?: HTMLElement;
  private promptPreview?: HTMLElement;
  declare seenSent: number;
  declare ws: WebSocket | null; declare timer: number | undefined; declare raf: number | undefined;
  declare waitHub: boolean; declare final: boolean; declare opened: boolean; declare helloSeen: boolean; declare replayed: boolean;
  declare gone?: boolean; declare missing?: boolean; declare failed?: string | null; declare restarting?: boolean; declare disposed?: boolean;
  declare ended?: number | null; declare cleared?: boolean;
  declare modeSeen?: string; declare modeWanted?: string | null; declare planKey?: string; declare stateKey?: string;
  editor: AcpEditor | null = null;
  transcript: AcpTranscript | null = null;
  transcriptTried = false;
  readonly commandTarget: string;
  private readonly viewer?: SessionRef;
  private readonly takeViewerDraft?: () => AcpComposerDraft | undefined;
  private readonly attachment?: BoardSessionAttachment | null;
  private sessionHost?: string;
  #answerRoute?: AcpAnswerRoute;
  #requestSources = new WeakMap<AcpPending, { route: AcpAnswerRoute; ts: number; process: number }>();
  #actionPointer?: AbortController;
  #ending = false;
  #exited = false;
  #authSeq?: number;
  #authSent = false;
  get agents(): boolean { return this.viewer !== undefined; }
  constructor(n: AcpNode, L: AcpLive, viewer?: SessionRef, takeViewerDraft?: () => AcpComposerDraft | undefined) {
    this.viewer = viewer; this.takeViewerDraft = takeViewerDraft;
    this.commandTarget = `agent-presentation:${++presentationSerial}`;
    this.attachment = restoredAttachment(n);
    this.n = n; this.L = L; this.spawn = !this.agents && this.attachment === undefined && !!n._spawn; delete n._spawn;
    this.seq = 0; this.epoch = viewer?.epoch ?? this.attachment?.epoch ?? null; this.sum = null; this.session = {}; this.tries = 0; this.rid = 0; this.rids = new Map();
    this.items = []; this.changed = new Set(); this.byMsg = new Map(); this.byTool = new Map(); this.pending = new Map(); this.waiting = new Map();
    this.panels = new Map(); this.seenSent = 0;
    this.L.el.dataset.acpPresentation = this.commandTarget;
    ACP_COMPOSERS.set(this.commandTarget, this); this.editorAvailability();
    this.mountTranscript();
    this.connect();
  }
  get dead() { return this.gone || this.missing || !this.sum?.alive; }
  get parked() { return this.L.viewerVisible?.() === false; }
  get presented(): boolean {
    const root = this.L.el;
    return !this.parked && !this.disposed && root.isConnected && !root.closest('[hidden],[inert]') &&
      root.checkVisibility({ visibilityProperty: true }) && (this.agents || VIEW === 'canvas');
  }
  get canDiscardDraft() { return this.presented && this.prompts.unconfirmed; }
  state(): SessionState | '' { return this.gone || this.missing ? 'exited' : ACP_STATES.has(this.sum?.state) ? this.sum!.state : ''; }
  stateText(): string { return this.restarting ? 'ending…' : this.gone ? 'ended' : this.missing ? 'no session' : (this.sum?.state || '…').replace(/_/g, ' '); }
  promptable(): boolean { return !this.disposed && !this.parked && !this.dead && !this.restarting && !this.#ending && !this.#exited &&
    !this.sum!.fault && this.sum!.acp?.activity === 'none' && this.prompts.idle && this.replayed && this.ws?.readyState === 1; }
  modeNow(): string { return this.modeSeen ?? (this.sum?.acp?.modeId || this.session.modes?.currentModeId || ''); }   // the agent's latest word wins
  mode(): string { return this.modeWanted ?? this.modeNow(); }
  private matchesViewer(s?: SessionSummary): boolean {
    return !this.viewer || s?.kind === 'acp' && s.sid === this.viewer.sid && s.createdAt === this.viewer.epoch && s.host === this.viewer.source;
  }
  private matchesAttachment(s: SessionSummary | undefined): boolean {
    const a = this.attachment;
    return a === undefined || a !== null && s?.kind === 'acp' && s.sid === this.n.id && s.createdAt === a.epoch && s.host === a.host;
  }
  private matchesEndpoint(s: SessionSummary): boolean {
    return this.matchesViewer(s) && this.matchesAttachment(s) && (this.sessionHost === undefined ||
      s.kind === 'acp' && s.sid === this.n.id && s.createdAt === this.epoch && s.host === this.sessionHost);
  }
  connect() {
    if (this.disposed) return;
    if (this.L.viewerVisible && !this.matchesViewer(SESS[this.n.id])) return this.goneElsewhere();
    if (this.attachment === null) {
      this.final = this.missing = true; this.schedule(); return;
    }
    clearTimeout(this.timer); WAKE.delete(this);
    this.waitHub = false; this.final = false; this.opened = false; this.helloSeen = false; this.replayed = false;   // per connection (F-A4)
    this.promptPreview?.remove(); this.promptPreview = undefined;
    this.outboxRoot?.remove(); this.outboxRoot = this.outboxPaint = undefined;
    const n = this.n, ws = this.ws = new WebSocket(hWs(null, '/acp'));
    ws.onopen = () => {
      if (this.disposed || ws !== this.ws || ws.readyState !== 1) return;
      if (this.L.viewerVisible && !this.matchesViewer(SESS[n.id])) return this.goneElsewhere();
      ws.send(JSON.stringify({ t: 'open', id: n.id, since: this.seq, ...(this.spawn ? { agent: n.agent, cwd: n.cwd } : this.epoch != null ? { epoch: this.epoch } : {}) }));
      this.opened = true;
    };
    ws.onmessage = ev => {
      if (!ev.isTrusted || ev.currentTarget !== ws || ws !== this.ws || !this.opened) return;
      let m: AcpServerMsg; try { m = JSON.parse(ev.data); } catch { return; }
      this.#onMessage(m, ws);
    };
    ws.onclose = ev => { if (ws === this.ws) this.onClose(ev); };
    this.schedule();
  }
  #onMessage(m: AcpServerMsg, ws: WebSocket) {
    if (this.disposed || this.gone) return;
    const summary = m.t === 'hello' || m.t === 'info';
    if (summary && (m.info?.sid !== this.n.id || m.info?.kind !== 'acp' || !Number.isSafeInteger(m.info.createdAt) ||
      typeof m.info.host !== 'string' || (this.helloSeen && (m.t === 'hello' || m.info.createdAt !== this.epoch || m.info.host !== this.sessionHost)))) {
      this.goneElsewhere(); return;
    }
    const listed = SESS[this.n.id];
    if (summary && (!this.matchesEndpoint(m.info) || this.attachment && m.t === 'hello' && m.status === 'new') ||
      (listed ? !this.matchesEndpoint(listed) : this.agents && (summary || this.L.viewerVisible))) {
      this.goneElsewhere(); return;
    }
    if (!this.helloSeen && m.t !== 'hello' && m.t !== 'error' && m.t !== 'gone') return;
    if (m.t === 'hello') {
      const info = m.info || {} as AcpInfo;
      if (m.status === 'new' && this.n.adopted) { delete this.n.adopted; dirty(); }
      this.helloSeen = true; this.tries = 0; this.spawn = false; this.missing = false; this.gone = false; this.failed = null;
      this.#attestedSocket = m.acpIncarnationActions === true ? ws : undefined;
      this.L.el.classList.remove('net-wait');
      if (m.reset) this.clear();   // F-A1: transcript, pending and cursor, before the replay
      this.replayed = false; this.replayFrom = m.from;
      if (!this.seq) this.replacingJournal = true; // fresh attach or reset, not a since-cursor catch-up
      if (info.createdAt !== this.epoch) this.seenSent = 0;
      this.prompts.turnOver();
      this.epoch = info.createdAt ?? null;   // F-A2: sent on reopen, permission and elicitation
      this.sessionHost = info.host;
      // Do not claim or display a detached draft before validating its endpoint.
      if (this.incarnationActions && !hasPrompt(this.promptBody()) && !this.editor && !this.prompts.outbox.length) {
        const adopted = this.attachment && takeAdoptedDraft(this.n.id, this.attachment);
        const draft = this.agents ? this.takeViewerDraft?.() : takeRestoredDraft(this.n) ?? adopted;
        if (draft) this.restoreComposer(draft);
      }
      const gap = m.from > this.seq + 1;
      if (gap) {
        this.processBoundary(); // missing records may include both an exit and a revive
        this.add({ k: 'note', text: '… earlier messages not shown (replay truncated)' });
      }
      const previous = this.#answerRoute, route = this.#answerRoute = { ws, epoch: info.createdAt, host: info.host };
      const sameJournal = !m.reset && !gap && previous?.epoch === route.epoch && previous.host === route.host;
      if (!sameJournal) this.#authSeq = undefined;
      this.#authSent = this.#ending = this.#exited = false;
      // Re-arm only a pinned journal event from this same host and incarnation.
      const held = new Map((info.acp?.pending ?? []).map(x => [Number(x.req), x] as const));
      for (const [req, p] of this.pending) {
        const source = this.#requestSources.get(p), pin = held.get(req);
        if (sameJournal && source && source.route === previous && source.process === this.processVersion &&
            pin?.kind === p.kind && pin.ts === source.ts) {
          p.sent = false; source.route = route;
        } else this.retireRequest(req);
      }
      this.setInfo(info);
    } else if (m.t === 'ev') {
      const ev = m.ev, isNew = ev && ev.seq > this.seq, route = this.#answerRoute;
      this.fold(ev);
      if (isNew && route?.ws === ws) {
        if (ev.e === 'permission' || ev.e === 'elicitation') {
          const p = this.pending.get(ev.seq);
          if (p?.kind === ev.e) this.#requestSources.set(p, { route, ts: ev.ts, process: this.processVersion });
        } else if (ev.e === 'exit' || ev.e === 'spawn' || ev.e === 'session' || ev.e === 'setup_error') {
          if (ev.e === 'exit' || ev.e === 'spawn') this.#exited = ev.e === 'exit';
          this.#authSeq = ev.e === 'setup_error' && ev.code === 'auth_required' ? ev.seq : undefined;
          this.#authSent = false;
        }
      }
    }
    else if (m.t === 'replayed') {
      this.seq = Math.max(this.seq, m.head || 0); this.replayed = true; this.unheld.clear(); this.syncStatus();
      this.prompts.unanswered(); this.schedule(); // replay ending without an echo does not resolve a submission
    }
    else if (m.t === 'info') this.setInfo(m.info || {} as AcpInfo);
    else if (m.t === 'error') this.onError(m);
    else if (m.t === 'gone') this.goneElsewhere(m.epoch);
  }
  onError(m: Extract<AcpServerMsg, { t: 'error' }>) {
    const ctx = m.rid != null ? this.rids.get(m.rid) : null, name = this.n.name, why = vtext(m.error) || vtext(m.code);
    if (ctx) this.rids.delete(m.rid!);
    if (!this.helloSeen && !ctx) {   // a failed open: the web closes 1000 and nothing reconnects (F-A4)
      if (this.attachment && (m.code === 'stale' || m.code === 'not_found')) return this.goneElsewhere();
      this.final = true;
      if (m.code === 'not_found' || this.spawn) this.missing = true;   // a spawning open that failed left no session either
      this.failed = m.code === 'not_found' ? null : why;
      return this.schedule();
    }
    if (ctx?.t === 'kill' && this.restarting) {
      if (m.code === 'not_found') return this.#renew();   // already forgotten: start the new session straight away
      this.restarting = false;
    }
    if (m.code === 'stale') toast(name + ': this request belongs to an ended session');
    else if (m.code === 'already_resolved') toast(name + ': already answered elsewhere');
    else if (ctx) toast(name + ': ' + why);
    else this.add({ k: 'note', cls: 'err', text: why });
    const p = ctx?.pending;
    if (p && ctx?.req != null && this.pending.get(ctx.req) === p) {
      if (m.code === 'stale' || m.code === 'already_resolved') this.retireRequest(ctx.req); else p.sent = false;
    }
    if (ctx?.t === 'authenticate') this.#authSent = false;
    if (ctx?.t === 'end') this.#ending = false;
    if (ctx?.t === 'prompt' && ctx.submissionId) this.prompts.failed(ctx.submissionId, ctx.epoch, !!ctx.retry, m.code, why);
    if (ctx?.t === 'set_mode') this.modeWanted = null;
    this.schedule();
  }
  onClose(ev: CloseEvent) {
    if (this.disposed) return;
    if (this.restarting && ev.code === 1000) return this.#renew();   // the kill-forget finished: a new session (F-A3)
    this.prompts.interruptPromptQueue();
    this.restarting = false; this.replayed = false;
    // §3.5.4: 1000/1008/1009 are final and keep the card's state; 1013 waits for the hub; the rest back off.
    if (this.final || this.gone || [1000, 1008, 1009].includes(ev.code)) {
      this.final = true; WAKE.delete(this); this.L.el.classList.remove('net-wait');
      if (ev.code === 1008 || ev.code === 1009) this.failed = 'connection closed: ' + (ev.code === 1009 ? 'message too big' : 'protocol error') + ' (' + ev.code + ')';
      else if (!this.missing && !this.gone && !this.failed) this.failed = 'connection closed';
      this.prompts.unanswered();
      return this.schedule();
    }
    this.L.el.classList.add('net-wait'); WAKE.add(this); this.schedule();
    if (ev.code === 1013) { this.waitHub = true; this.timer = setTimeout(() => this.wake(), 30000); return; }
    netKick();
    if (NET.state !== 'signed_out' && NET.state !== 'forbidden') this.timer = setTimeout(() => this.connect(), backoff(this.tries++));
  }
  wake() { if (!this.disposed && !this.final && this.ws?.readyState! > 1) { this.tries = 0; this.connect(); } }
  reconnect() { if (!this.parked && !this.disposed && this.ws?.readyState! > 1) { this.tries = 0; this.failed = null; this.connect(); } }
  // /rpc or /acp `gone`: the session was forgotten in another tab or by wb; never respawn on our own (ROB-19)
  goneElsewhere(epoch?: number | null) {
    if (!this.L.viewerVisible && epoch != null && ACP_FOLD_CHOICES.get(this.n.id)?.epoch === epoch) ACP_FOLD_CHOICES.delete(this.n.id);
    if (this.disposed || this.restarting || this.gone) return;
    if (epoch != null && (epoch === this.ended || (this.epoch != null && epoch !== this.epoch))) return;   // F-A3: our own restart's old epoch
    this.retireComposer();
    this.gone = true; this.final = true; clearTimeout(this.timer); WAKE.delete(this); this.L.el.classList.remove('net-wait');
    try { this.ws?.close(); } catch {}
    this.prompts.unanswered();
    this.schedule();
  }
  setInfo(info: AcpInfo) {
    const { session, ...sum } = info;
    if (session) this.session = session;
    this.sum = acpSummary(this.sum, sum); if (!this.L.viewerVisible) sessPut(this.sum); this.schedule();
  }
  refresh() {   // sessChanged: /rpc may carry a fresher summary of the same incarnation
    const s = SESS[this.n.id];
    if (s && !this.matchesEndpoint(s)) { this.goneElsewhere(); return; }
    if (s && s.createdAt === this.epoch && this.matchesViewer(s) && (this.attachment === undefined || this.helloSeen)) this.sum = latestSummary(this.sum, s);
    this.schedule();
    if (!this.L.viewerVisible) this.maybeSeen();
  }
  send(m: AcpClientMsg, ctx?: AcpReqCtx): boolean {
    if (m.t === 'permission' || m.t === 'elicitation' || m.t === 'authenticate' || m.t === 'prompt' || m.t === 'kill') return false;
    return this.#send(m, ctx);
  }
  #send(m: AcpClientMsg, ctx?: AcpReqCtx): boolean {
    const viewer = this.viewer;
    if (this.disposed || this.parked || viewer && (this.gone || !this.helloSeen || this.epoch !== viewer.epoch || !this.matchesViewer(SESS[this.n.id]))) return false;
    const s = SESS[this.n.id];
    if (this.attachment !== undefined && (this.gone || !this.helloSeen || s && !this.matchesAttachment(s))) return false;
    if (!this.opened || this.ws?.readyState !== 1 || !this.helloSeen) return false;
    if (ctx) { m.rid = ++this.rid; this.rids.set(m.rid, ctx); if (this.rids.size > 100) this.rids.delete(this.rids.keys().next().value!); }
    this.ws!.send(JSON.stringify(m)); return true;
  }
  private sendPrompt(blocks: readonly JsonObject[], target: PromptTarget, submissionId: string, retry: boolean) {
    if (this.disposed || this.parked) throw new Error(this.n.name + ': the session viewer is hidden');
    const listed = SESS[this.n.id];
    if (!samePromptTarget(target, this.promptTarget()) ||
        listed && (listed.kind !== 'acp' || listed.createdAt !== target.epoch || listed.host !== target.source))
      throw new Error(this.n.name + ': this prompt belongs to a different session');
    if (!this.promptable()) {
      const s = this.sum!;
      throw new Error(this.n.name + (this.dead ? ' is not running' : s.fault ? ' has a fault: ' + vtext(s.fault.message) : s.acp?.activity !== 'none' || this.prompts.sending ? ' is busy' : ' is not connected'));
    }
    if (!blocks.length || new TextEncoder().encode(JSON.stringify(blocks)).length > PROMPT_MAX)
      throw new Error(this.n.name + (blocks.length ? ': the prompt is over 8 MiB' : ': the prompt is empty'));
    const epoch = target.epoch;
    if (!this.#send({ t: 'prompt', blocks, epoch, submissionId },
      { t: 'prompt', epoch, submissionId, retry })) throw new Error(this.n.name + ' is not connected');
  }
  submit() {
    const body = this.promptBody(), target = this.draftTarget ?? this.promptTarget();
    if (!target || !this.presented || !hasPrompt(body) || this.editor) return;
    try { this.submitBody(body, target); } catch (e) { toast(e.message); }
  }
  private submitBody(body: PromptBody, target: PromptTarget, replaceComposer = false) {
    this.prompts.submit(body, target, () => {
      if (replaceComposer) {
        this.finishPrompt(false, false);
        if (this.L.ta.value !== body.text || this.promptSource) this.storeComposer(this.draftTarget ?? target, 'draft');
        this.promptSource = this.draftTarget = undefined;
        this.L.ta.value = body.text;
      }
      this.L.ta.readOnly = true;
    });
  }
  retrySubmission(event: MouseEvent) {
    if (!event.isTrusted || event.currentTarget !== $('.ag-retry', this.L.body) || !this.canDiscardDraft || !this.promptable()) return;
    try { this.prompts.retry(); } catch (e) { toast(e.message); }
  }
  discardSubmission() {
    if (!this.canDiscardDraft) return;
    this.promptSource = this.draftTarget = undefined;
    this.L.ta.value = '';
    this.prompts.draftEdited();
  }
  private promptTarget(): PromptTarget | undefined {
    if (this.gone) return;
    if (this.viewer) return this.viewer;
    const source = this.sessionHost ?? this.attachment?.host;
    if (source !== undefined && this.epoch != null) return { sid: this.n.id, source, epoch: this.epoch };
  }
  private promptBody(): PromptBody {
    return { text: this.editor?.buf.text ?? this.L.ta.value, source: this.promptSource };
  }
  hasPromptDraft() { return this.presented && !!(this.draftTarget ?? this.promptTarget()) && hasPrompt(this.promptBody()); }
  hasPromptEntries() { return this.incarnationActions && this.presented && this.prompts.outbox.length > 0; }
  composePrompt() {
    if (!this.presented) return;
    if (frPromptAvailable()) this.editPrompt();
    else this.L.ta.focus();
  }
  private storeComposer(target: PromptTarget, state: 'draft' | 'queued') {
    const body = this.promptBody();
    if (!hasPrompt(body)) return;
    this.finishPrompt(false, false);
    this.prompts.store(body, target, state);
    this.L.ta.value = ''; this.promptSource = this.draftTarget = undefined; this.prompts.draftEdited();
  }
  private retireComposer() {
    this.prompts.interruptPromptQueue();
    this.retiredDraft = this.composerDraft();
    this.finishPrompt(false, false);
    this.promptPreview?.remove(); this.promptPreview = undefined;
    this.outboxRoot?.remove(); this.outboxRoot = this.outboxPaint = undefined;
    this.L.ta.value = ''; this.promptSource = this.draftTarget = undefined; this.prompts.clear();
  }
  keepPrompt() {
    const target = this.draftTarget ?? this.promptTarget();
    if (!this.incarnationActions || !target || !this.hasPromptDraft() || this.prompts.composerLocked) return;
    this.storeComposer(target, 'draft'); this.L.ta.focus();
  }
  recallPrompt(blocks: readonly JsonValue[]) {
    if (!this.incarnationActions) return;
    const target = this.promptTarget(), source = recallPromptSource(blocks);
    if (!this.presented || !target || !source || this.prompts.composerLocked) return;
    this.storeComposer(this.draftTarget ?? target, 'draft');
    this.restoreComposer({ text: source.text, source, target });
    this.schedule(); this.L.ta.focus();
  }
  previewPrompt(entry?: PromptEntry) {
    const target = entry?.target ?? this.draftTarget ?? this.promptTarget(), body = entry?.body ?? this.promptBody();
    if (!this.presented || !target || !hasPrompt(body) || entry && (!this.incarnationActions || !this.prompts.outbox.includes(entry))) return;
    this.promptPreview?.remove();
    this.promptPreview = showPromptPreview($('.ag-transcript', this.L.body)!, body, target, () => {
      this.promptPreview = undefined;
      if (this.outboxRoot) $('.ag-editor-head button', this.outboxRoot)?.focus();
      else if (this.editor) this.editor.frame.focus();
      else this.L.ta.focus();
    });
  }
  openPrompts() {
    if (!this.hasPromptEntries()) return;
    if (!this.outboxRoot) {
      const root = this.outboxRoot = el('div', 'ag-editor ag-prompt-outbox');
      root.setAttribute('role', 'region'); root.setAttribute('aria-label', 'Local agent prompts');
      const close = promptButton('Close drafts', () => {
        root.remove(); this.outboxRoot = undefined; this.outboxPaint = undefined;
        $('.ag-prompt-open', this.L.body)?.focus();
      });
      const resume = promptButton('Resume queue', () => { void runCommand('wb-agent-prompt-resume-queue', this.commandTarget); }, 'ag-prompt-resume');
      const pause = promptButton('Pause queue', () => { void runCommand('wb-agent-prompt-pause-queue', this.commandTarget); }, 'ag-prompt-pause');
      const head = el('div', 'ag-editor-head'); head.append(el('span', '', 'Local drafts and queue'), resume, pause, close);
      root.append(head, el('div', 'ag-log')); $('.ag-transcript', this.L.body)!.append(root);
    }
    this.paintPromptControls();
    $('.ag-editor-head button:not([hidden])', this.outboxRoot)?.focus();
  }
  private paintPromptControls() {
    const body = this.L.body, hasDraft = this.hasPromptDraft();
    $('.ag-incarnation-notice', body)!.hidden = this.incarnationActions;
    $('.ag-prompt-actions', body)!.hidden = !hasDraft && !this.prompts.outbox.length;
    $('.ag-prompt-preview-button', body)!.hidden = !hasDraft;
    $('.ag-prompt-keep', body)!.hidden = !this.incarnationActions || !hasDraft || this.prompts.composerLocked;
    const canQueue = this.canQueuePrompt();
    $<HTMLButtonElement>('.ag-prompt-queue', body)!.disabled = !canQueue;
    const editQueue = this.editor && $<HTMLButtonElement>('.ag-edit-queue', this.editor.root);
    if (editQueue) editQueue.disabled = !canQueue;
    $('.ag-prompt-open', body)!.hidden = !this.hasPromptEntries();
    const root = this.outboxRoot;
    if (!root) return;
    root.hidden = !this.incarnationActions;
    if (root.hidden) return;
    $('.ag-prompt-resume', root)!.hidden = !this.canResumePrompts() || this.prompts.promptQueueArmed;
    $('.ag-prompt-pause', root)!.hidden = !this.prompts.promptQueueArmed;
    const target = this.promptTarget();
    if (this.outboxPaint === this.prompts.outbox && this.outboxEpoch === target?.epoch) return;
    this.outboxPaint = this.prompts.outbox; this.outboxEpoch = target?.epoch;
    const rows = this.prompts.outbox.map(entry => {
      const row = el('div', 'ag-prompt-entry'), actions = el('div', 'ag-row');
      const state = entry.state === 'pending' ? 'Awaiting confirmation' : entry.state === 'uncertain' ? 'Possibly sent · will not resend'
        : entry.state === 'queued' ? 'Queued' : 'Draft';
      const destination = el('div'); destination.append(isolatedText(promptTargetLabel(entry.target)));
      row.append(el('b', '', state), destination, el('div', 'ag-msg', entry.body.text.slice(0, 100) || '(resource prompt)'));
      if (entry.reason) row.append(el('div', '', entry.reason));
      if (samePromptTarget(target, entry.target) && (entry.state === 'draft' || entry.state === 'queued'))
        actions.append(promptButton('Open draft', () => {
          if (!this.hasPromptEntries() || this.outboxRoot !== root ||
              !this.prompts.take(entry, () => this.storeComposer(this.draftTarget ?? entry.target, 'draft'))) return;
          this.restoreComposer({ ...entry.body, target: entry.target });
          root.remove(); this.outboxRoot = undefined; this.outboxPaint = undefined;
          this.schedule(); this.L.ta.focus();
        }));
      actions.append(promptButton('Preview draft', () => this.previewPrompt(entry)));
      if (entry.state !== 'pending') actions.append(promptButton('Remove draft', () => {
        if (this.presented) this.prompts.replacePromptEntry(entry);
      }));
      row.append(actions); return row;
    });
    $('.ag-log', root)!.replaceChildren(...(rows.length ? rows : [el('p', '', 'No retained drafts or queued prompts.')]));
  }
  canResumePrompts() { return this.incarnationActions && this.presented && !this.dead && !this.restarting && !this.sum?.fault && this.replayed && !!this.prompts.nextQueuedPrompt(); }
  canQueuePrompt() {
    return this.incarnationActions && this.hasPromptDraft() && !this.prompts.submission && !this.dead && !this.restarting && !this.#ending && !this.#exited && !this.sum?.fault &&
      samePromptTarget(this.draftTarget ?? this.promptTarget(), this.promptTarget());
  }
  queuePrompt() {
    const target = this.promptTarget();
    if (!target || !this.canQueuePrompt()) return;
    const arm = !this.prompts.queueBegun(target);
    this.storeComposer(target, 'queued');
    if (arm && this.canResumePrompts()) this.resumePromptQueue();
    this.L.ta.focus();
  }
  resumePromptQueue() {
    if (!this.canResumePrompts()) return;
    const signal = this.prompts.arm(viewNavigation);
    if (signal) document.addEventListener('visibilitychange', () => { if (document.hidden) this.pausePromptQueue(); }, { signal });
  }
  pausePromptQueue() { this.prompts.pausePromptQueue(); }
  private advancePromptQueue() {
    if (!this.prompts.promptQueueArmed) return;
    const open = this.incarnationActions && !document.hidden && this.presented && !this.dead && !this.restarting && !this.sum?.fault;
    try { this.prompts.advance(viewNavigation, open, open && this.promptable() && this.seq === this.sum?.acp?.headSeq); }
    catch (e) { toast(e.message); }
  }
  editorAvailability() {
    const b = $('.ag-edit', this.L.body) as HTMLButtonElement | null; if (!b) return;
    b.hidden = !frPromptAvailable();
    b.disabled = this.parked || !!this.disposed || this.L.ta.disabled || this.prompts.composerLocked || !!this.editor;
  }
  mountTranscript(explicit = false) {
    if (this.transcript || this.disposed || this.parked || !viewCommands.ready) return;
    if (!explicit && (!this.agents || this.transcriptTried || !frPromptAvailable())) return;
    this.transcriptTried = true;
    if (this.editor || !explicit && (this.L.el.contains(document.activeElement) ||
        [...this.pending.values()].some(p => p.kind === 'elicitation' && p.request.mode !== 'url'))) return;
    const Ed = FR.Ed!, L = FR.L!, host = el('div', 'ag-reader');
    let buf: EdwinBuffer | null = null, frame: EdwinFrame | null = null;
    let reader: AcpTranscript;
    try {
      buf = L.call('get-buffer-create', [L.call('generate-new-buffer-name', [' *agent-transcript ' + this.n.id + '*'])]) as EdwinBuffer;
      buf.mode = 'wb-agent-transcript-mode';
      Object.defineProperty(buf, 'readOnly', { value: true, writable: false });
      host.setAttribute('role', 'region'); host.setAttribute('aria-label', 'Agent transcript');
      frame = Ed.makeFrame(host, { buffer: buf, kind: 'card', fontSize: FR_FONT });
      $('.ed-input', host)!.setAttribute('aria-label', 'Agent transcript keyboard input');
      reader = new AcpTranscript(this.n.id, buf, frame, this.agents && !this.L.viewerVisible, ACP_READERS);
    } catch (e) {
      this.destroyTranscript(buf, frame ?? Ed.E.frames.find(f => f.root === host) ?? null);
      console.warn('agent transcript: Edwin frame not loaded', e);
      return;
    }
    this.transcript = reader;
    ACP_READERS.set(buf, this);
    $('.ag-read', this.L.body)!.hidden = true;
    this.L.logEl.replaceWith(acpReaderActions(reader), host);
    this.L.logEl.replaceChildren();
    for (const it of this.items) delete it.el;
    this.changed = new Set(this.items);
    this.schedule();
  }
  destroyTranscript(buf: EdwinBuffer | null, frame: EdwinFrame | null) {
    $('.ag-reader-actions', this.L.body)?.remove();
    try { frame?.destroy(); } catch (e) { console.warn('agent transcript: could not destroy frame', e); }
    if (buf) {
      ACP_READERS.delete(buf);
      try { if (FR.Ed!.E.buffers.includes(buf)) FR.L!.call('kill-buffer', [buf]); } catch (e) { console.warn('agent transcript: could not kill buffer', e); }
    }
  }
  fallbackTranscript(reader: AcpTranscript) {
    this.transcript = null;
    this.destroyTranscript(reader.buf, reader.frame);
    reader.frame.root.replaceWith(this.L.logEl);
    $('.ag-read', this.L.body)!.hidden = false;
    this.changed = new Set(this.items);
  }
  editPrompt() {
    if (!this.presented) return;
    if (this.editor) { this.editor.frame.focus(); return; }
    if (!frPromptAvailable() || this.L.ta.disabled || this.prompts.composerLocked) return;
    const Ed = FR.Ed!, L = FR.L!, root = el('div', 'ag-editor'), head = el('div', 'ag-editor-head'), host = el('div', 'ag-editor-host');
    this.promptPreview?.remove(); this.promptPreview = undefined;
    const finish = (name: 'wb-agent-prompt-send' | 'wb-agent-prompt-back') => {
      const editor = this.editor;
      if (!this.parked && editor?.root === root) Ed.withFrame(editor.frame, () => runCommand(name));
    };
    const send = promptButton('Send', () => finish('wb-agent-prompt-send')), back = promptButton('Back', () => finish('wb-agent-prompt-back'));
    head.append(el('span', '', 'Prompt · local, unsaved'),
      promptButton('Preview prompt', () => { if (this.editor?.root === root) void runCommand('wb-agent-prompt-preview', this.commandTarget); }),
      promptButton('Queue prompt', () => { if (this.editor?.root === root) void runCommand('wb-agent-prompt-queue', this.commandTarget); }, 'ag-edit-queue'), send, back);
    root.append(head, host);
    let buf: EdwinBuffer | null = null, frame: EdwinFrame | null = null;
    try {
      buf = L.call('get-buffer-create', [L.call('generate-new-buffer-name', [' *agent-prompt*'])]) as EdwinBuffer;
      buf.mode = 'wb-agent-prompt-mode'; buf.text = this.L.ta.value; buf.pt = buf.text.length; buf.modified = false;
      $('.ag-transcript', this.L.body)!.append(root);
      frame = Ed.makeFrame(host, { buffer: buf, kind: 'card', fontSize: FR_FONT });
      this.editor = { buf, frame, root }; ACP_DRAFTS.set(buf, this);
      frame.focus(); Ed.withFrame(frame, () => L.call('evil-insert-state'));
      this.L.ta.readOnly = true; this.editorAvailability(); this.schedule();
    } catch (e) {
      this.editor = null;
      const version = buf?.ver;
      try { frame?.destroy(); } finally {
        try { if (buf) { ACP_DRAFTS.delete(buf); frRetireDraftBuffer(buf, version!); } }
        finally { root.remove(); }
      }
      toast('Prompt editor: ' + (e?.message || e));
    }
  }
  finishPrompt(send: boolean, focus = true) {
    const ed = this.editor; if (!ed || (send || focus) && !this.presented) return;
    // Send/Back defers destruction until Edwin has finished its command.
    // Hand the keyboard back only if the closing editor still owns it.
    const returnFocus = focus && ed.root.contains(document.activeElement);
    this.editor = null; ACP_DRAFTS.delete(ed.buf);
    const text = ed.buf.text, version = ed.buf.ver;
    if (text !== this.L.ta.value) this.prompts.draftEdited(true);
    this.L.ta.value = text; this.L.ta.readOnly = this.prompts.composerLocked;
    try { ed.frame.destroy(); } finally {
      try { frRetireDraftBuffer(ed.buf, version); } finally { ed.root.remove(); this.editorAvailability(); }
    }
    if (!this.disposed) { if (send) this.submit(); if (returnFocus) this.L.ta.focus(); this.schedule(); }
  }
  private restoreComposer(draft: AcpComposerDraft) {
    if (!this.prompts.restore(draft)) return;
    this.L.ta.value = draft.text;
    this.promptSource = draft.source; this.draftTarget = draft.target;
  }
  composerDraft(): AcpComposerDraft {
    if (this.retiredDraft) return this.retiredDraft;
    return this.prompts.draft(this.promptBody(), this.draftTarget);
  }
  input(d: string) {   // duck typing: a trailing \r prompts (or throws); anything else drafts into the composer
    if (this.disposed || this.parked || this.prompts.composerLocked) return;
    if (!d.endsWith('\r')) { this.prompts.draftEdited(true); this.L.ta.value += d; return; }
    const target = this.promptTarget();
    if (!target) throw new Error(this.n.name + ' is not connected');
    this.submitBody({ text: d.slice(0, -1) }, target, true);
  }
  private echoed(text: string) {
    const editor = this.editor;
    if ((editor?.buf.text ?? this.L.ta.value) !== text) return;
    this.promptSource = this.draftTarget = undefined;
    this.L.ta.value = '';
    if (editor) { editor.buf.text = ''; editor.frame.setPoint(0); }
  }
  cancel(fromReader = false) {
    if (fromReader && !this.incarnationActions) return;
    const epoch = this.endEpoch();
    if (epoch !== undefined && this.sum?.acp?.activity === 'turn') this.send({ t: 'cancel', epoch: this.incarnationActions ? epoch : undefined });
  }
  setMode(modeId: string) {
    const epoch = this.endEpoch();
    if (epoch !== undefined && this.send({ t: 'set_mode', modeId, epoch: this.incarnationActions ? epoch : undefined }, { t: 'set_mode' })) this.modeWanted = modeId;
    else toast(this.n.name + ': not connected');
    this.schedule();
  }
  revive(fromReader = false) {
    if (fromReader && !this.incarnationActions) return;
    const epoch = this.connectedEpoch();
    if (!this.sum?.acp?.revivable || this.sum.alive || epoch === undefined) return;
    if (!this.send({ t: 'revive', epoch: this.incarnationActions ? epoch : undefined }, { t: 'revive' })) toast(this.n.name + ': not connected');
  }
  #currentAnswerRoute(): AcpAnswerRoute | undefined {
    const route = this.#answerRoute, s = SESS[this.n.id];
    if (route && route.ws === this.ws && route.epoch === this.epoch && this.replayed && this.opened &&
        this.connectedEpoch() === route.epoch && this.sum?.alive && !this.sum.fault && !this.#exited && !this.#ending &&
        (!s || s.kind === 'acp' && s.host === route.host && s.alive && !s.fault)) return route;
  }
  #requestRoute(req: number, p: AcpPending, panel: HTMLElement): AcpAnswerRoute | undefined {
    const route = this.#currentAnswerRoute();
    const source = this.#requestSources.get(p);
    if (route && !p.sent && this.pending.get(req) === p && this.panels.get(req) === panel &&
        source?.route === route && source.process === this.processVersion) return route;
  }
  #answer(m: Extract<AcpClientMsg, { t: 'permission' | 'elicitation' }>, req: number, p: AcpPending) {
    if (!this.#send(m, { t: m.t, req, pending: p })) return false;
    p.sent = true; this.schedule(); return true;
  }
  #holdActionLayout(e: PointerEvent) {
    this.#actionPointer?.abort();
    const hold = this.#actionPointer = new AbortController();
    const release = (end: Event) => {
      if (end instanceof PointerEvent && end.pointerId !== e.pointerId) return;
      hold.abort(); this.#actionPointer = undefined; this.schedule();
    };
    const options = { capture: true, signal: hold.signal };
    document.addEventListener('pointerup', release, options);
    document.addEventListener('pointercancel', release, options);
    document.addEventListener('pointerover', end => { if (!end.buttons) release(end); }, options);
    window.addEventListener('blur', release, options);
  }
  matchesReaderJournal(epoch: number | null, host: string | undefined) {
    return !this.cleared && this.epoch === epoch && this.sessionHost === host;
  }
  removalAttachment(): BoardSessionAttachment | null {
    if (this.attachment !== undefined) return this.attachment;
    return this.epoch != null && typeof this.sessionHost === 'string' ? { epoch: this.epoch, host: this.sessionHost } : null;
  }
  private processSerial = 0;
  private journalProcess?: string;
  private processBoundary(journalProcess?: string) {
    this.processSerial++; // invalidate live authority, even when a reset replays the same spawn
    this.journalProcess = journalProcess;
    this.byMsg.clear(); this.byTool.clear();
  }
  get processVersion(): number { return this.processSerial; }
  private connectedEpoch(): number | undefined {
    const s = SESS[this.n.id], ep = this.epoch;
    if (ep != null && !this.disposed && !this.gone && !this.missing && !this.parked && !this.restarting &&
      this.helloSeen && this.ws?.readyState === 1 && (!s || s.kind === 'acp' && s.createdAt === ep && s.host === this.sessionHost &&
        this.matchesAttachment(s)) && this.matchesViewer(s)) return ep;
  }
  endEpoch(): number | undefined { return this.sum?.alive && !this.#exited && !this.#ending ? this.connectedEpoch() : undefined; }
  // Start new session: forget this one, wait for the close 1000, then spawn.
  restart() {
    if (this.agents || this.attachment !== undefined || this.restarting || this.disposed) return;
    if (this.gone || this.missing) return this.#renew();
    this.#confirmKill(true);
  }
  end(current?: () => boolean, over = false): boolean { return this.#confirmKill(false, current, over); }
  #confirmKill(forget: boolean, current?: () => boolean, over = false): boolean {
    const mounted = () => this.L.backend === this && (this.agents
      ? this.L.viewerVisible ? !this.parked : VIEW === 'agents' && live.$agents === this.L
      : VIEW === 'canvas' && live[this.n.id] === this.L && S.nodes[this.n.id] === this.n) && (!current || current());
    const targetEpoch = () => forget ? this.connectedEpoch() : this.endEpoch();
    const epoch = targetEpoch(), process = this.processVersion, navigation = viewNavigation, alive = !!this.sum?.alive, ws = this.ws;
    if (epoch === undefined || !this.replayed || this.#ending || !mounted()) {
      toast(forget ? this.n.name + ': not connected; reconnect first' : 'No live session.'); return false;
    }
    return nativeConfirm(forget ? {
      title: 'Start a new session?', confirm: 'Start new session',
      message: this.n.name + (alive ? ' · this ends the current process and starts a new session.' : ' · this replaces the previous session and transcript.'),
    } : over ? { title: 'End this session?', confirm: 'End session',
      message: this.n.name + ' · its turn is over. This ends its program; the conversation is kept' + (this.sum?.acp?.revivable ? ' and can be revived.' : '.'),
    } : { title: 'Kill session?', confirm: 'Kill session', message: this.n.name + ' · this ends the running process.' }, () => {
      if (!mounted() || navigation !== viewNavigation || this.ws !== ws || epoch !== targetEpoch() ||
          this.processVersion !== process || !!this.sum?.alive !== alive || !this.replayed || this.#ending)
        return toast(forget ? 'The session changed. Request a new session again.' : 'The session changed. Request termination again.');
      if (!this.#send({ t: 'kill', forget, idle: over, epoch }, { t: forget ? 'kill' : 'end' })) return;
      if (forget) { this.restarting = true; this.ended = epoch; } else this.#ending = true;
      this.prompts.interruptPromptQueue(); this.schedule();
    });
  }
  #renew() {
    const old = this.ws; this.ws = null; try { old?.close(); } catch {}
    this.retireComposer();
    this.retiredDraft = undefined; this.epoch = null; this.sessionHost = undefined;
    this.restarting = false; this.missing = false; this.gone = false; this.failed = null; this.sum = null; this.session = {};
    this.clear(); this.spawn = true; this.tries = 0; this.connect();
  }
  // Closing a card or session viewer only detaches its socket.
  dispose() {
    this.disposed = true;
    this.#actionPointer?.abort();
    this.promptPreview?.remove(); this.outboxRoot?.remove();
    this.pausePromptQueue();
    try { this.ws?.close(); } catch {}
    ACP_COMPOSERS.delete(this.commandTarget); clearTimeout(this.timer); WAKE.delete(this); cancelAnimationFrame(this.raf!);
    try { this.finishPrompt(false, false); } finally {
      const reader = this.transcript;
      if (reader) { this.transcript = null; this.destroyTranscript(reader.buf, reader.frame); reader.frame.root.remove(); }
    }
  }
  reveal() {
    if (this.disposed || this.parked) return;
    const listed = SESS[this.n.id];
    if (listed ? !this.matchesEndpoint(listed) : this.agents) return this.goneElsewhere();
    this.mountTranscript(); this.schedule();
  }
  private unreadResult() {
    const s = this.sum, a = s?.acp;
    if (a && (s.state === 'done' || s.state === 'error') && a.headSeq > a.seenSeq && a.headSeq > this.seenSent) return a.headSeq;
  }
  scheduleSeen() {
    if (this.L.viewerVisible && this.unreadResult() !== undefined) this.schedule(true);
  }
  private resultVisible() {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item.k === 'sep' || item.k === 'status') continue;
      if (this.transcript) return this.transcript.showsResult(item);
      if (!item.el) return false;
      const log = this.L.logEl, bottom = item.el.getBoundingClientRect().bottom, box = log.getBoundingClientRect();
      return bottom > box.top && bottom <= box.bottom;
    }
    return false;
  }
  maybeSeen() {   // seen only when the user can see the result (§3.4.6)
    const head = this.unreadResult();
    if (head === undefined || document.visibilityState !== 'visible' || !document.hasFocus()) return;
    if (this.L.viewerVisible) {
      if (this.parked || this.editor || !this.L.el.contains(document.activeElement) ||
          !this.replayed || this.seq < head || this.changed.size || this.transcript?.painting || !this.resultVisible()) return;
    } else if (this.agents
      ? VIEW !== 'agents' || live.$agents !== this.L || this.L.el.hidden || !this.L.el.getClientRects().length
      : VIEW !== 'canvas' || activeId !== this.n.id) return;
    if (this.send({ t: 'seen', seq: head })) this.seenSent = head;
  }
  text(max = 40): string {   // the transcript's last lines as plain text: read_node, snapshots, the navigator
    const out: string[] = [];
    for (let i = this.items.length - 1; i >= 0 && out.length < max; i--) {
      const it = this.items[i], t = it.k === 'user' ? '› ' + it.text : it.k === 'asst' ? it.text : it.k === 'note' ? '· ' + it.text
        : it.k === 'tool' ? '⚙ ' + (vtext(it.kind) || 'tool') + ' ' + vtext(it.title) + ' [' + vtext(it.status) + ']' : '';
      if (t) out.unshift(...t.split('\n').slice(-(max - out.length)));
    }
    return out.join('\n');
  }
  clear() {   // the panels go at once: no button of the old incarnation survives until the next frame
    this.processBoundary();
    this.diffHistory.clear();
    this.items = []; this.changed.clear(); this.pending.clear(); this.waiting.clear();
    this.unheld.clear(); this.statusItem = undefined;
    for (const P of this.panels.values()) P.remove();
    this.panels.clear();
    this.seq = 0; this.cleared = true; this.#authSeq = undefined; this.modeSeen = undefined;
  }
  add<T extends AcpItemSeed>(seed: T, seq = this.seq): T & { seq: number } {
    const it = Object.assign(seed, { seq, journalProcess: this.journalProcess }); this.items.push(it); this.changed.add(it); return it;
  }
  holdRequest(req: number, p: AcpPending, title: string) {
    this.pending.set(req, p);
    if (this.agents) p.item = this.add({ k: 'note', cls: 'held', request: p.kind === 'permission' ? 'Permission' : 'Elicitation', text: 'waiting' + (title ? ' — ' + title : '') }, req);
  }
  retireRequest(req: number) {
    const p = this.pending.get(req);
    this.pending.delete(req);
    if (p?.item) { this.unheld.set(req, p); p.item.text = 'no longer pending'; delete p.item.cls; this.changed.add(p.item); }
  }
  resolveRequest(req: number, label: 'Permission' | 'Elicitation', p: AcpPending | undefined, outcome: string): AcpNoteItem {
    this.pending.delete(req); this.unheld.delete(req);
    if (!p?.item) return this.add({ k: 'note', text: outcome, request: this.agents ? label : undefined }, req);
    p.item.text = outcome; delete p.item.cls; this.changed.add(p.item); return p.item;
  }
  fold(ev: JournalEvent | undefined) {
    if (!ev || !(ev.seq > this.seq)) return;   // the cursor: an event never applies twice
    // The hub stamps a coalesced text run with its last event's seq and timestamp; hello.from
    // is the first covered seq of the retained suffix, even when pinned requests precede it.
    const from = this.replayed ? ev.seq : Math.min(ev.seq, Math.max(this.seq + 1, this.replayFrom));
    this.seq = ev.seq;
    try { this.apply(ev, from); } catch (e) { console.warn('acp: event ' + ev.seq + ' not shown', e); }
    const update = ev.e === 'update' && ev.update?.sessionUpdate;
    this.schedule(typeof update === 'string' && (Object.hasOwn(CHUNK_KIND, update) || update === 'tool_call' || update === 'tool_call_update'));
  }
  apply(ev: JournalEvent, from: number) {
    switch (ev.e) {
      case 'prompt': {
        this.byMsg.clear();
        const blocks = Array.isArray(ev.prompt) ? ev.prompt : [], text = blocks.map(blockText).join('');
        this.add({ k: 'user', text, closed: true, promptBlocks: blocks, journalKey: this.agents
          ? 'prompt:' + ev.seq + ':' + ev.ts + ':' + (blocks.length === 1 ? acpJournalBlock(blocks[0]) : JSON.stringify(blocks)) : undefined });
        const confirmed = this.prompts.echoed(ev.submissionId, this.replayed);
        if (confirmed !== undefined) this.echoed(confirmed);
        break;
      }
      case 'update': this.update(ev.update || {}, from, ev.ts, ev.sessionId); break;
      case 'turn_end': this.prompts.turnOver(); this.add(ev.stopReason === 'end_turn' ? { k: 'sep' } : { k: 'note', text: 'stopped: ' + vtext(ev.stopReason) }); break;
      case 'turn_error': this.prompts.turnOver(); this.add({ k: 'note', cls: 'err', text: 'turn failed: ' + vtext(ev.message) }); break;
      case 'setup_error':
        this.add({ k: 'note', cls: 'err', text: (ev.code === 'revive_failed' ? 'could not revive: ' : 'setup failed: ') + vtext(ev.message) });
        break;
      case 'permission': {
        const toolCall = ev.toolCall && typeof ev.toolCall === 'object' ? ev.toolCall : {};
        if (toolCall.toolCallId != null) this.tool(toolCall, ev.ts);
        this.holdRequest(ev.seq, { kind: 'permission', toolCall, options: Array.isArray(ev.options) ? ev.options : [] }, acpRequestText(toolCall.title));
        break;
      }
      case 'permission_resolved': {
        const req = Number(ev.req), p = this.pending.get(req) ?? this.unheld.get(req), o = ev.outcome as JsonObject | null;
        const opt = p?.options?.find(x => x?.optionId === o?.optionId), by = ev.by && ev.by !== 'user' ? ' (by ' + acpRequestText(ev.by) + ')' : '';
        const verb = opt?.kind === 'allow_once' || opt?.kind === 'allow_always' ? 'allowed'
          : opt?.kind === 'reject_once' || opt?.kind === 'reject_always' ? 'rejected' : 'answered';
        this.resolveRequest(req, 'Permission', p, o?.outcome === 'selected' ? verb + ': ' + acpRequestText(opt?.name || o.optionId) + by : 'permission cancelled' + by);
        break;
      }
      case 'elicitation': {
        const request = ev.request && typeof ev.request === 'object' ? ev.request : {};
        this.holdRequest(ev.seq, { kind: 'elicitation', request }, acpRequestText(request.message)); break;
      }
      case 'elicitation_resolved': {
        const req = Number(ev.req), p = this.pending.get(req) ?? this.unheld.get(req), q = p?.request, r = ev.response as JsonObject | null;
        const by = ev.by && ev.by !== 'user' ? ' (by ' + acpRequestText(ev.by) + ')' : '';
        if (q?.mode === 'url' && r?.action === 'accept') {
          const host = urlHost(q.url), it = this.resolveRequest(req, 'Elicitation', p, 'waiting for ' + host + '…');
          it.host = host; this.waiting.set(vtext(q.elicitationId), it);
        } else {
          const action = r?.action === 'decline' ? 'declined' : r?.action === 'cancel' ? 'cancelled' : 'answered';
          this.resolveRequest(req, 'Elicitation', p, 'question ' + action + by);
        }
        break;
      }
      case 'elicitation_complete': {
        const id = vtext(ev.elicitationId), it = this.waiting.get(id);
        if (it) { this.waiting.delete(id); it.text = it.host + ': completed'; this.changed.add(it); } else this.add({ k: 'note', text: 'completed' });
        break;
      }
      case 'spawn':
        this.processBoundary(`spawn:${ev.seq}:${ev.ts}:${ev.pid}`);
        this.add({ k: 'note', text: ev.via === 'revive' ? 'agent restarted to revive the session' : 'agent started' }); break;
      case 'session': {
        const mode = (ev.modes as JsonObject | null)?.currentModeId;
        this.session.configOptions = ev.configOptions;
        this.modeSeen = typeof mode === 'string' ? mode : undefined;
        this.syncStatus();
        this.add({ k: 'note', text: ev.via === 'load' ? 'resumed via load' : ev.via === 'resume' ? 'resumed' : ev.via === 'fork' ? 'forked: it knows the conversation up to the chosen point, which is not repeated here' : 'session ready' }); break;
      }
      case 'authenticate': this.add({ k: 'note', text: 'authenticating…' }); break;
      case 'mode':
        this.modeSeen = vtext(ev.modeId);
        if (this.agents) this.syncStatus();
        else this.add({ k: 'note', text: 'mode: ' + vtext((this.session.modes?.availableModes || []).find(x => x?.id === ev.modeId)?.name || ev.modeId) });
        break;
      case 'config': this.session.configOptions = ev.configOptions; this.syncStatus(); break;
      case 'notice': this.add({ k: 'note', cls: ev.level === 'error' ? 'err' : ev.level === 'warn' ? 'warn' : '', text: vtext(ev.text) }); break;
      case 'exit':
        this.processBoundary(`exit:${ev.seq}:${ev.ts}`);
        this.add({ k: 'note', text: 'agent exited' + (ev.reason ? ' (' + vtext(ev.reason) + ')' : '') }); break;
    }
  }
  update(u: JsonObject, from: number, ts: number, sessionId?: string) {
    const tag = u.sessionUpdate, k = typeof tag === 'string' && Object.hasOwn(CHUNK_KIND, tag) ? CHUNK_KIND[tag] : undefined;
    if (k) {   // a chunk joins the open item of its kind and messageId, else the last item when neither has one
      const mid = u.messageId == null ? null : vtext(u.messageId), key = k + '\n' + mid, last = this.items[this.items.length - 1];
      let it = mid != null ? this.byMsg.get(key) : last?.k === k && last.mid == null && !last.closed ? last : null;
      const text = blockText(u.content);
      if (!it) {
        it = this.add({ k, text: '', mid });
        if (this.agents) {
          it.journalKey = k + ':' + from + (mid == null ? '' : ':msg:' + mid);
          if (k === 'thought') it.first = { through: this.seq, ts, sessionId, text: acpJournalBlock(u.content) };
        }
        if (mid != null) this.byMsg.set(key, it);
      } else if (it.first && it.first.sessionId === sessionId && it.first.text[0] !== 'j'
          && from === (it.first.joined ?? it.first).through + 1 && acpTextBlock(u.content)) {
        // Only adjacent text chunks can be one hub replay event. A messageId can also
        // join chunks across intervening records on screen; those are not a replay run.
        const run = it.first.joined ??= { through: this.seq, ts, text: it.first.text };
        run.through = this.seq; run.ts = ts; run.text += text;
      }
      if (!acpTextBlock(u.content)) {
        const bounds = it.nonText ??= [], at = it.text.length;
        if (bounds.at(-1) === at) bounds[bounds.length - 1] += text.length;
        else bounds.push(at, at + text.length);
      }
      it.text += text; this.changed.add(it);
      return;
    }
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.tool(u, ts);
    else if (u.sessionUpdate === 'plan') { this.session.plan = { entries: Array.isArray(u.entries) ? u.entries : [] }; this.syncStatus(); }
    else if (u.sessionUpdate === 'current_mode_update') { this.modeSeen = vtext(u.currentModeId); this.syncStatus(); }
    else if (u.sessionUpdate === 'config_option_update') { this.session.configOptions = u.configOptions; this.syncStatus(); }
  }
  tool(u: JsonObject, ts: number) {   // ACP replaces content; review retains the actual diff revisions separately.
    const id = u.toolCallId;
    if (typeof id !== 'string' || !id) return;
    let it = this.byTool.get(id);
    if (!it) {
      it = this.add({ k: 'tool', id, ts, epoch: this.epoch, process: this.processVersion, status: 'pending' });
      this.byTool.set(id, it);
    }
    const prevContent = it.content, prevLocations = it.locations;
    for (const f of ['title', 'kind', 'status'] as const) if (u[f] != null) it[f] = u[f];
    for (const f of ['content', 'locations', 'rawInput', 'rawOutput'] as const) if (u[f] != null && it[f] !== u[f]) {
      it[f] = u[f]; it.bodyVersion = (it.bodyVersion ?? 0) + 1;
    }
    this.diffHistory.record(it, this.seq, prevContent, prevLocations);
    this.changed.add(it);
  }
  private controlsDirty = true;
  schedule(textOnly = false) {
    if (!textOnly) this.controlsDirty = true;
    if (!this.raf && !this.disposed && !this.parked) this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }
  render() {
    const L = this.L, log = L.logEl; if (this.disposed || this.parked || !log) return;
    const reader = this.transcript;
    if (reader) {
      if (reader.frame.buffer !== reader.buf || !FR.Ed!.E.buffers.includes(reader.buf)) this.fallbackTranscript(reader);
      else try {
        reader.render(this.changed, !!this.cleared, this.epoch, !!this.replayed, this.sessionHost);
        this.cleared = false;
        if (this.changed.size || reader.painting) this.schedule(true);
        else if (this.replacingJournal && this.replayed) { reader.finishReplay(); this.replacingJournal = false; }
      } catch (e) {
        this.fallbackTranscript(reader);
        console.warn('agent transcript: Edwin paint failed', e);
      }
    }
    if (!this.transcript) {
      const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      if (this.cleared) { this.cleared = false; log.replaceChildren(); }
      for (const it of this.changed) { if (!it.el) log.append(it.el = acpItemEl(it)); acpFill(it); }
      this.changed.clear();
      if (stick) log.scrollTop = log.scrollHeight;
    }
    if (this.controlsDirty) {
      this.controlsDirty = false;
      this.renderPlan(); this.renderPending(); this.paint();
      if (live.$agents === L) meshRender();
    }
    if (L.viewerVisible) this.maybeSeen();
  }
  syncStatus() {
    if (!this.agents) return;   // canvas cards keep their existing DOM plan and mode picker
    const entries = acpPlanEntries(this.session);
    const active = entries.find(e => e?.status === 'in_progress')?.content;
    const plan = entries.length ? entries.filter(e => e?.status === 'completed').length + '/' + entries.length + ' completed' + (active ? ' · ' + vtext(active) : '') : '';
    const mode = this.modeNow(), fields = mode ? ['Mode=' + mode] : [];
    for (const o of Array.isArray(this.session.configOptions) ? this.session.configOptions : []) {
      if (!o || typeof o !== 'object' || Array.isArray(o) || o.currentValue == null || !(o.name || o.id)) continue;
      fields.push(vtext(o.name || o.id) + '=' + vtext(o.currentValue));
    }
    const settings = fields.join(' · ');
    if (this.statusItem) {
      if (this.statusItem.plan === plan && this.statusItem.settings === settings) return;
      this.statusItem.plan = plan; this.statusItem.settings = settings; this.changed.add(this.statusItem);
    } else if (plan || settings) this.statusItem = this.add({ k: 'status', plan, settings });
  }
  renderPlan() {
    const box = $('.ag-plan', this.L.body)!;
    if (this.transcript && this.agents) { box.hidden = true; this.planKey = undefined; return; }
    const es = acpPlanEntries(this.session), key = JSON.stringify(es);
    if (key === this.planKey) return; this.planKey = key;
    box.hidden = !es.length;
    let d = box.firstChild as HTMLDetailsElement | null; if (!d) { d = el('details'); d.open = true; box.append(d); }
    const st = (e: JsonObject | null) => Object.hasOwn(PLAN_GLYPH, vtext(e?.status)) ? vtext(e?.status) : 'pending';
    d.replaceChildren(el('summary', '', 'Plan ' + es.filter(e => e?.status === 'completed').length + '/' + es.length), ...es.map(e => el('div', 'pe ' + st(e), PLAN_GLYPH[st(e)] + ' ' + vtext(e?.content))));
  }
  renderPending() {
    const box = $('.ag-pend', this.L.body)!, sp = this.stateSpec(), key = sp ? sp.key : '';
    const state = $('.ag-state', box)!;
    if (key !== this.stateKey && !this.#actionPointer) {
      this.stateKey = key; acpStatePanel(state, sp, this, m => this.#authButton(m, state, key));
    }
    for (const [req, panel] of this.panels) if (!this.pending.has(req)) { panel.remove(); this.panels.delete(req); }
    for (const [req, p] of this.pending) {
      let panel = this.panels.get(req);
      if (!panel) {
        // Do not move an old button between pointerdown and its native click.
        if (this.#actionPointer) continue;
        panel = p.kind === 'permission' ? this.permPanel(req, p) : this.elicitPanel(req, p);
        this.panels.set(req, panel); box.append(panel);
      }
      panel.classList.toggle('sent', !!p.sent);
      acpActionsAvailable(panel, !!this.#requestRoute(req, p, panel));
    }
    acpActionsAvailable(state, !!this.#currentAnswerRoute() && !this.#authSent && !!sp?.auth);
  }
  private inspectHeading() {
    if (!this.presented || $('dialog:modal')) return;
    let first: HTMLElement | null = null;
    for (const [req, panel] of this.panels) {
      const p = this.pending.get(req);
      if (!p || p.sent || !this.#requestSources.has(p)) continue;
      const heading = $('[data-request-heading]', panel);
      if (heading && panel.contains(document.activeElement)) return heading;
      first ??= heading;
    }
    return first ?? $('.ag-state:not([hidden]) [data-request-heading]', this.L.body);
  }
  get canFocusRequest(): boolean { return !!this.inspectHeading(); }
  focusRequest() { this.inspectHeading()?.focus(); }
  #authButton(m: JsonObject, panel: HTMLElement, stateKey: string): HTMLButtonElement {
    const id = m.id as string;
    return nativeAcpAction('Log in: ' + acpRequestText(m.name || id), 'go', panel, () => {
      const sp = this.stateSpec();
      if (this.presented && !this.#authSent && sp?.auth && sp.key === stateKey) return this.#currentAnswerRoute();
    }, ({ epoch }) => {
      if (this.#send({ t: 'authenticate', methodId: id, epoch: this.incarnationActions ? epoch : undefined }, { t: 'authenticate' })) {
        this.#authSent = true; this.schedule();
      }
    }, e => this.#holdActionLayout(e));
  }
  stateSpec(): AcpStateSpec | null {
    const s = this.sum, a = s?.acp, renew: AcpStateAct = ['Start new session', 'wb-agent-restart', 'go'];
    const restart = this.agents || this.attachment !== undefined ? {} : { hint: 'Start new session runs ' + agentLabel(this.n.agent) + ' in ' + (vtext(this.n.cwd) || '(no folder)') + '.', acts: [renew] };
    if (this.restarting || this.#ending && s?.alive && !this.#exited) return { key: 'ending', text: 'Ending the session…' };
    if (this.gone) return { key: 'gone', text: 'This session was ended elsewhere.', ...restart };
    if (this.missing) return { key: 'missing ' + this.failed, text: this.failed ? 'Could not open the session: ' + this.failed : this.attachment === null ? 'No confirmed session to reattach.' : this.agents ? 'No session found.' : 'No session for this card.', ...restart };
    if (this.failed) return { key: 'failed ' + this.failed, text: this.failed[0].toUpperCase() + this.failed.slice(1) + '.', acts: [['Reconnect', 'wb-agent-reconnect', 'go']] };
    if (!s) return null;
    if (s.fault) {
      const ended = !s.alive && !a?.revivable;   // F-A16, e.g. a quarantined load_failed session
      return { key: 'fault ' + ended + ' ' + s.fault.message, text: 'Fault: ' + vtext(s.fault.message), ...(ended ? restart : {}) };
    }
    if (!s.alive && !a?.revivable) return { key: 'ended', text: 'The session ended and cannot be revived.', ...restart };   // F-A16
    if (this.#authSeq !== undefined && s.alive && a?.activity === 'none') return {
      key: 'auth ' + this.#authSeq + ' ' + JSON.stringify(this.session.authMethods), auth: true,
      text: agentLabel(this.n.agent) + ' needs a login.', acts: restart.acts,
    };
    return null;
  }
  permPanel(req: number, p: AcpPermPending): HTMLElement {
    const tc = p.toolCall, d = requestPanel('ag-perm', req);
    const h = requestHeading('Permission', acpRequestText(tc.title) || 'tool call');
    if (tc.kind != null) h.append(el('span', 'kind', acpRequestText(tc.kind)));
    d.append(h);
    const { title, kind: type, locations, rawInput, content, rawOutput, ...extra } = tc;
    if (locations != null) d.append(requestBlock('Locations', locations));
    if (rawInput != null) d.append(requestBlock('Input', rawInput));
    for (const [i, c] of (Array.isArray(content) ? content : content == null ? [] : [content]).entries()) {
      if (c && typeof c === 'object' && !Array.isArray(c) && c.type === 'diff') {
        const { type, path, oldText, newText, ...meta } = c;
        const diff = el('div', 'ag-diff');
        diff.append(el('div', 'dp', 'Diff ' + (i + 1) + ': ' + acpRequestText(path)),
          requestBlock('Before', oldText ?? null), requestBlock('After', newText ?? null));
        if (Object.keys(meta).length) diff.append(requestBlock('Diff details', meta));
        d.append(diff);
      } else d.append(requestBlock('Content ' + (i + 1), c));
    }
    if (rawOutput != null) d.append(requestBlock('Output', rawOutput));
    if (Object.keys(extra).length) d.append(requestBlock('Tool call details', extra));
    const row = el('div', 'acts'), ids = new Map<string, number>();
    for (const o of p.options) if (typeof o?.optionId === 'string') ids.set(o.optionId, (ids.get(o.optionId) ?? 0) + 1);
    const button = (label: string, cls: string, optionId?: string) =>
      nativeAcpAction(label, cls, d, () => this.presented ? this.#requestRoute(req, p, d) : undefined, ({ epoch }) =>
        this.#answer({ t: 'permission', req, epoch, outcome: optionId === undefined
          ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } }, req, p), e => this.#holdActionLayout(e));
    for (const o of p.options) {
      const kind = o?.kind, optionId = o?.optionId;
      const effect = typeof kind === 'string' && Object.hasOwn(PERMISSION_EFFECT, kind) ? PERMISSION_EFFECT[kind as keyof typeof PERMISSION_EFFECT] : undefined;
      const name = acpRequestText(o?.name || optionId), id = acpRequestText(optionId);
      const always = kind === 'allow_always' || kind === 'reject_always';
      const label = (effect || 'Unknown option type: ' + acpRequestText(kind)) + (name && name !== effect ? ' · Agent label: ' + name : '') +
        (always ? ' · remembered by ' + acpRequestText(agentLabel(this.n.agent)) : '');
      const valid = effect !== undefined && typeof optionId === 'string' && ids.get(optionId) === 1;
      const b = button(label, valid && (kind === 'allow_once' || kind === 'allow_always') ? 'go' : '', typeof optionId === 'string' ? optionId : undefined);
      b.dataset.kind = acpRequestText(kind);
      if (always) b.title = 'This asks the agent to remember the rule for future sessions on this server.';
      b.append(el('small', 'ag-option-id', 'Option ID: ' + (id || '(empty)') + (!valid ? ' · unavailable' : '')));
      if (!valid) acpActionValid(b, false);
      row.append(b);
    }
    row.append(button('Cancel request', ''));
    d.append(row); return d;
  }
  elicitPanel(req: number, p: AcpElicitPending): HTMLElement {
    const q = p.request, url = q.mode === 'url', d = requestPanel(url ? 'ag-url' : 'ag-form', req);
    const row = el('div', 'acts');
    const send = (epoch: number, response: JsonObject) => this.#answer({ t: 'elicitation', req, epoch, response }, req, p);
    const btn = (label: string, cls: string, approved: ({ epoch }: AcpAnswerRoute) => void) =>
      nativeAcpAction(label, cls, d, () => this.presented ? this.#requestRoute(req, p, d) : undefined, approved, e => this.#holdActionLayout(e));
    const decline = btn('Decline', '', ({ epoch }) => send(epoch, { action: 'decline' }));
    const cancel = btn('Cancel', '', ({ epoch }) => send(epoch, { action: 'cancel' }));
    d.append(requestHeading(url ? 'Open a URL' : 'Agent question'), el('div', 'msg', acpRequestText(q.message, true)));
    if (url) {   // F-A19: display the exact destination and its origin; never load it without native activation.
      const code = el('code', 'u'), raw = typeof q.url === 'string' ? q.url : '', u = acpHttpsUrl(raw);
      const open = btn(u ? 'Open ' + u.host : 'Open', 'go open', ({ epoch }) => {
        if (u && send(epoch, { action: 'accept' })) window.open(u.href, '_blank', 'noopener,noreferrer');
      });
      if (u) {
        code.append('https://', el('b', '', u.host), u.pathname + u.search + u.hash);
        if (raw !== u.href) d.append(el('div', 'hint', 'Requested URL: ' + acpRequestText(raw)));
        d.append(el('div', 'org', 'Origin: ' + u.origin));
        open.title = 'Opens this address in a new tab and sends acceptance to the agent';
      } else {
        code.textContent = acpRequestText(q.url);
        acpActionValid(open, false);
        d.append(el('div', 'warn', 'Only unambiguous HTTPS URLs without embedded credentials can be opened here.'));
      }
      d.append(code, row); row.append(open, decline, cancel); return d;
    }
    if ((q.mode === 'form' || q.mode == null) && q.requestedSchema && typeof q.requestedSchema === 'object' && !Array.isArray(q.requestedSchema)) {
      const f = elicitForm(q.requestedSchema), err = el('div', 'err');
      const accept = btn('Accept', 'go', ({ epoch }) => { const r = check(); if (r.ok) send(epoch, { action: 'accept', content: r.content }); });
      const check = () => { const r = f.check(); acpActionValid(accept, r.ok); err.textContent = r.ok ? '' : r.err; return r; };
      f.el.addEventListener('input', check); f.el.addEventListener('change', check);
      const schema = el('details');
      schema.append(el('summary', '', 'View requested fields and constraints'), requestBlock('Requested schema', q.requestedSchema));
      d.append(schema);
      d.append(f.el, err); row.append(accept); check();
    } else d.append(el('div', 'warn', 'This kind of question cannot be answered here (' + acpRequestText(q.mode ?? 'no form schema') + ').'));
    row.append(decline, cancel); d.append(row); return d;
  }
  paint() {
    this.advancePromptQueue();
    const L = this.L, s = this.sum, a = s?.acp, ta = L.ta, go = $('.ag-row .go', L.body) as HTMLButtonElement, sel = $('.ag-mode', L.body) as HTMLSelectElement;   // .ag-row: the state panel has a .go too
    const off = this.restarting || this.gone || this.missing || !s || !s.alive || a?.activity === 'setup';
    ta.disabled = off && this.attachment === undefined; ta.readOnly = this.prompts.composerLocked || !!this.editor; this.editorAvailability();
    ta.placeholder = (this.agents || this.attachment !== undefined) && (this.gone || this.missing || s && !s.alive) ? 'Session unavailable' : this.restarting ? 'Ending the session…' : this.gone || this.missing ? 'No session: Start new session, or ⑂ for a new card'
      : !s ? 'Connecting…' : !s.alive ? (a?.revivable ? 'Detached: ↻ revive to continue' : 'Ended: Start new session, or ⑂ for a new card')
      : a?.activity === 'setup' ? 'Starting…' : 'Message ' + agentLabel(this.n.agent) + ' (Enter sends, Shift+Enter is a new line)';
    const available = !off && this.promptable();
    go.disabled = !available || this.prompts.composerLocked || !!this.editor;
    go.textContent = this.prompts.sending ? 'Sending…' : 'Send';
    $('.ag-submission', L.body)!.hidden = !this.prompts.unconfirmed;
    ($('.ag-retry', L.body) as HTMLButtonElement).disabled = !available;
    this.paintPromptControls();
    $('.ag-row .stop', L.body)!.hidden = !(s?.alive && a?.activity === 'turn');
    const modes = acpModes(this.session);
    sel.hidden = modes.length < 2;
    const mk = JSON.stringify(modes.map(m => [m.id, m.name]));
    if (sel.dataset.key !== mk) { sel.dataset.key = mk; sel.replaceChildren(...modes.map(m => { const o = el('option', '', vtext(m.name || m.id)); o.value = vtext(m.id); o.title = vtext(m.description); return o; })); }
    if (this.modeWanted != null && this.modeWanted === this.modeNow()) this.modeWanted = null;
    if (sel.value !== this.mode()) sel.value = this.mode();
    if (L.revive) L.revive.hidden = !(s && !s.alive && a?.revivable && !this.gone && !this.missing && !this.restarting);
    const st = this.state(), badge = $('.badge', L.hdr)!;
    $('.dot', L.hdr)!.className = 'dot' + (st ? ' st-' + st : '');
    // Checked against the DOM: sessChanged writes the badge too, from a /rpc summary that may be older than this one.
    if (live[this.n.id] === L) { if (badge.textContent !== badgeOf(this.n)) updateTitle(this.n); }
    else badge.textContent = this.stateText();
    badge.className = 'badge' + (st ? ' st-' + st : '');
  }
}
function acpPlanEntries(session: AcpSessionInfo): (JsonObject | null)[] {
  const entries = (session.plan as JsonObject | null)?.entries;
  return Array.isArray(entries) ? entries as (JsonObject | null)[] : [];
}

function acpTarget(target?: string): AcpBackend | undefined {
  const focused = document.activeElement?.closest<HTMLElement>('[data-acp-presentation]')?.dataset.acpPresentation;
  const id = target ?? focused ?? (VIEW === 'agents' ? live.$agents?.el?.dataset.acpPresentation : VIEW === 'canvas' ? activeId : undefined);
  const b = id ? ACP_COMPOSERS.get(id) ?? live[id]?.backend : undefined;
  return b instanceof AcpBackend && b.presented ? b : undefined;
}

function acpModes(session: AcpSessionInfo) {
  const modes = session.modes?.availableModes;
  return Array.isArray(modes) ? modes.filter(m => m && m.id != null) : [];
}

export function registerAcpCommands() {
  const arg = { optional: 'string' } as const;
  const register = (name: `wb-agent-${string}`, title: string, act: (b: AcpBackend) => void, when = (_b: AcpBackend) => true) =>
    viewCommands.register(name, title, (id?: string) => {
      const b = acpTarget(id);
      if (b) act(b);
    }, arg, () => { const b = acpTarget(); return !!b && when(b); });
  viewCommands.register('wb-agent-new', 'New agent card…', () => {
    if (VIEW !== 'canvas') setView('canvas');
    newAgentCard();
  }, undefined, () => !!INFO?.agents?.length);
  register('wb-agent-restart', 'Agent: start a new session in the active card (ends the current one)', b => b.restart(), b => !b.agents);
  register('wb-agent-revive', 'Revive the agent session', b => b.revive(), b => !!b.sum?.acp?.revivable && !b.sum.alive);
  register('wb-agent-reader-revive', 'Revive the session shown in the reader', b => b.revive(true), b => b.incarnationActions && !!b.sum?.acp?.revivable && !b.sum.alive);
  register('wb-agent-reconnect', 'Reconnect the agent viewer', b => b.reconnect(), b => !!b.failed);
  register('wb-agent-send', 'Send the agent prompt', b => b.submit(), b => b.promptable());
  register('wb-agent-read-transcript', 'Read the session journal in Edwin', b => {
    if (b.editor) return;
    b.mountTranscript(true);
    if (b.transcript) b.transcript.frame.focus();
    else toast('The transcript reader is unavailable.');
  }, b => !b.editor);
  viewCommands.bind('agent-composer', 'C-c t', 'wb-agent-read-transcript');
  register('wb-agent-edit-prompt', 'Edit the agent prompt in Edwin', b => {
    if (frPromptAvailable()) b.editPrompt();
    else passKey(); // with no draft editor available, keep the textarea’s native key
  }, frPromptAvailable);
  register('wb-agent-prompt-compose', 'Compose a local agent prompt', b => b.composePrompt());
  register('wb-agent-prompt-keep', 'Keep a local prompt draft without sending', b => b.keepPrompt(), b => b.hasPromptDraft());
  register('wb-agent-prompt-open', 'Open the agent prompt drafts and queue', b => b.openPrompts(), b => b.hasPromptEntries());
  register('wb-agent-prompt-preview', 'Preview the exact agent prompt blocks and destination', b => b.previewPrompt(), b => b.hasPromptDraft());
  register('wb-agent-prompt-queue', 'Queue this prompt for the active agent', b => b.queuePrompt(), b => b.canQueuePrompt());
  register('wb-agent-prompt-resume-queue', 'Resume the queued prompts for this agent', b => b.resumePromptQueue(), b => b.canResumePrompts());
  register('wb-agent-prompt-pause-queue', 'Pause the agent prompt queue', b => b.pausePromptQueue(), b => b.prompts.promptQueueArmed);
  for (const [key, name] of [
    ['a', 'wb-agent-prompt-compose'], ['k', 'wb-agent-prompt-keep'], ['l', 'wb-agent-prompt-open'],
    ['v', 'wb-agent-prompt-preview'], ['q', 'wb-agent-prompt-queue'],
    ['s', 'wb-agent-prompt-resume-queue'], ['p', 'wb-agent-prompt-pause-queue'],
  ] as const) {
    viewCommands.bind('agent-composer', `C-c q ${key}`, name);
    viewCommands.bind('agent-transcript-mode', `C-c q ${key}`, name);
  }
  viewCommands.bind('agent-prompt-mode', 'C-c C-p', 'wb-agent-prompt-preview');
  register('wb-agent-stop', 'Stop the agent’s current turn', b => b.cancel(), b => b.sum?.acp?.activity === 'turn');
  register('wb-agent-reader-stop', 'Stop the turn shown in the reader', b => b.cancel(true), b => b.incarnationActions && b.sum?.acp?.activity === 'turn');
  register('wb-agent-discard-draft', 'Discard the unconfirmed agent draft', b => b.discardSubmission(), b => b.canDiscardDraft);
  // Only Shift makes Enter a newline. Keep the existing modified-send aliases in Edwin too.
  for (const prefix of ['', 'C-', 'M-', 'C-M-']) {
    viewCommands.bind('agent-composer', `${prefix}RET`, 'wb-agent-send');
    viewCommands.bind('agent-composer', `${prefix}<super-ret>`, 'wb-agent-send');
  }
  viewCommands.bind('agent-composer', 'C-c C-e', 'wb-agent-edit-prompt');

  register('wb-agent-set-mode', 'Review the offered agent modes…', b => reviewAgentSetting(b, true), b => b.incarnationActions && acpModes(b.session).length > 1);
  register('wb-agent-config', 'Review the offered agent configuration…', b => reviewAgentSetting(b, false), b => b.incarnationActions && !!b.session.configOptions);
  for (const [key, name] of [
    ['C-c m', 'wb-agent-set-mode'], ['C-c o', 'wb-agent-config'], ['C-c k', 'wb-agent-reader-stop'], ['C-c v', 'wb-agent-reader-revive'],
  ] as const) viewCommands.bind('agent-transcript-mode', key, name);

  viewCommands.register('wb-agent-reveal-output', 'Reveal the selected agent output', (id?: string) => {
    const button = id === undefined ? document.activeElement : document.getElementById(id);
    if (!(button instanceof HTMLButtonElement)) return;
    const content = disclosures.get(button);
    if (typeof content === 'string') button.replaceWith(el('pre', '', content));
    else if (content) { content.classList.remove('clip'); button.remove(); }
  }, arg, () => document.activeElement instanceof HTMLButtonElement && disclosures.has(document.activeElement));
  registerAcpEditorCommands();
}

export function newAgentCard() {
  const ag = INFO?.agents || [];
  if (!ag.length) return toast('No agents are configured on this server.');
  const go = (a: { name: string; label: string }) => askName('Folder for the agent', defaultCwd(), (cwd: string) => {
    if (!cwd.startsWith('/')) return toast('The folder must be an absolute path.');
    newAt('acp', { agent: a.name, cwd, w: 560, h: 520 });
  });
  if (ag.length === 1) return go(ag[0]);
  openPicker('Agent', ag.map(a => ({ k: 'agent', l: a.label || a.name, s: a.name, run: () => go(a) })));
}
export function acpButton() { const b = $('#add-acp') as HTMLButtonElement | null; if (b) b.disabled = !(INFO?.agents || []).length; }
function defaultCwd(): string {
  const a = (activeId && S.nodes[activeId]) as BoardNode | null | undefined;
  if (a && a.kind === 'term') { const c = a._cwdLive || SESS[a.id]?.cwd; if (c) return c; }
  if (a?.kind === 'acp' && a.cwd) return a.cwd;
  return INFO?.home || '';
}
// An alive session with no card on this board (a "load theirs" conflict, or a tab that missed a card): a card with the
// same id attaches to it and never spawns (N25).
export function adoptOrphan(s: SessionSummary) {
  if (String(s.sid).startsWith('ed-')) return toast('That session belongs to the editing server (edwind); it has no card.');   // R9.22
  if (S.nodes[s.sid]) return jumpNode(S.nodes[s.sid]);
  const acp = s.kind === 'acp', c = viewCenterWorld(), w = 560, h = acp ? 520 : 320;
  const base = acp ? { kind: 'acp' as const, agent: s.acp?.agent || '', cwd: s.cwd || '', sessionAttachment: { host: s.host, epoch: s.createdAt } }
    : { kind: 'term' as const, backend: 'pty' as const, env: {}, ...(s.cwd ? { cwd: s.cwd } : {}) };
  const n = addNode({ id: s.sid, name: (acp ? 'agent' : 'shell') + (nodeList().length + 1), ...base, ...freeSpot(c.x - w / 2, c.y - h / 2, w, h), w, h, adopted: true, _spawn: false });
  jumpNode(n);
}
export function mountAcp(n: AcpNode, L: LiveEntry, viewer?: SessionRef, takeViewerDraft?: () => AcpComposerDraft | undefined) {
  L.body!.innerHTML = '<div class="ag-plan" hidden></div><div class="ag-transcript"><div class="ag-log" aria-live="polite"></div></div><div class="ag-pend"><div class="ag-state" hidden></div></div>'
    + '<form class="ag-in"><textarea rows="2"></textarea>'
    + '<small class="ag-incarnation-notice" role="status">Draft recovery, prompt queues and reader controls for stop, settings and revive are disabled: this hub connection has not confirmed it can guard the selected session.</small>'
    + '<div class="ag-submission" hidden><span role="status">Previous submission is unconfirmed.</span>'
    + '<div class="ag-row"><button type="button" class="ag-retry">Send again — Earlier prompt may already have been delivered</button><button type="button" class="ag-discard">Discard draft</button></div></div>'
    + '<div class="ag-row"><select class="ag-mode" title="Agent mode" hidden></select>'
    + '<button type="button" class="ag-read" title="Read the session journal in Edwin">Read</button><button type="button" class="ag-edit" title="Edit prompt in Edwin" hidden>Edwin</button><button type="button" class="stop" hidden>Stop</button><button type="submit" class="go" disabled>Send</button></div></form>';
  L.logEl = $('.ag-log', L.body)!; L.ta = $('textarea', L.body) as HTMLTextAreaElement;
  const promptActions = el('div', 'ag-row ag-prompt-actions');
  promptActions.hidden = true;
  for (const [label, command, cls] of [
    ['Queue prompt', 'wb-agent-prompt-queue', 'ag-prompt-queue'],
    ['Preview prompt', 'wb-agent-prompt-preview', 'ag-prompt-preview-button'],
    ['Keep draft', 'wb-agent-prompt-keep', 'ag-prompt-keep'],
    ['Drafts and queue', 'wb-agent-prompt-open', 'ag-prompt-open'],
  ]) promptActions.append(promptButton(label, () => { void runCommand(command, b.commandTarget); }, cls));
  L.ta.after(promptActions);
  const b = L.backend = new AcpBackend(n, L as AcpLive, viewer, takeViewerDraft);
  if (L.viewerVisible) {
    const check = () => b.scheduleSeen();
    L.el!.addEventListener('focusin', check);
    L.logEl.addEventListener('scroll', check, { passive: true });
    L.ro = new ResizeObserver(check);
    L.ro.observe($('.ag-transcript', L.body)!);
  }
  // Retry must be explicit and reuse the exact held submission.
  $('.ag-retry', L.body)!.onclick = e => b.retrySubmission(e);
  $('.ag-discard', L.body)!.onclick = () => runCommand('wb-agent-discard-draft', b.commandTarget);
  $('.ag-in', L.body)!.addEventListener('submit', e => { e.preventDefault(); runCommand('wb-agent-send', b.commandTarget); });
  L.ta.addEventListener('input', () => { if (!b.parked && !L.ta!.readOnly) b.prompts.draftEdited(true); });
  $('.ag-edit', L.body)!.onclick = () => runCommand('wb-agent-edit-prompt', b.commandTarget);
  $('.ag-row .stop', L.body)!.onclick = () => runCommand('wb-agent-stop', b.commandTarget);
  $('.ag-read', L.body)!.onclick = () => runCommand('wb-agent-read-transcript', b.commandTarget);
  ($('.ag-mode', L.body) as HTMLSelectElement).onchange = e => {
    const select = e.target as HTMLSelectElement, proposed = select.value;
    select.value = b.mode();
    reviewAgentSetting(b, true, proposed);
  };
}
