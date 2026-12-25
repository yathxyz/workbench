import { type AcpComposerDraft, type PromptBody, promptBlocks, type PromptEntry, promptEntry, promptRefused, type PromptTarget, samePromptTarget } from './agent-prompts';

/* What the state of the prompts needs of its card. */
interface PromptCard {
  target(): PromptTarget | undefined;
  schedule(): void;
  send(blocks: readonly JsonObject[], target: PromptTarget, submissionId: string, retry: boolean): void;   // throws when it cannot
  newId(): string;
}

// What became of each prompt: the one submitted from the composer, and the outbox with its queue.
// It decides; the card draws and sends.
export class PromptState {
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
  // Takes ENTRY out to be edited, unless it was sent; KEEP puts away what the composer holds.
  take(entry: PromptEntry, keep: () => void): boolean {
    if (entry.state !== 'draft' && entry.state !== 'queued') return false;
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
