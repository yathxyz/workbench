// What may be sent to an agent, and what becomes of it: web/cards/agent-prompt-state.ts alone, without a page or a hub.
// Run: node --test tests/prompt-state.test.mts
import './page-modules.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// By a computed name: tsc takes the page's modules for CommonJS here.
const { PromptState } = await import(new URL('../web/cards/agent-prompt-state.ts', import.meta.url).href);
type State = any; // any: a PromptState, for the same reason
interface Target { sid: string; source: string; epoch: number }
interface Block { type: string; text?: string; uri?: string }
interface Sent { blocks: Block[]; target: Target; id: string; retry: boolean }

const HERE: Target = { sid: 'agent', source: 'host', epoch: 1 }, VIEW = 7;
const said = (text: string): Block[] => [{ type: 'text', text }];

/* A card that sends what the state gives it, and refuses as AcpBackend does while a prompt is on its way. */
function card(here = HERE) {
  const sent: Sent[] = [];
  let made = 0;
  const c = {
    sent, connected: true, target: here,
    state: undefined as State,
    // As the card does each time it paints.
    paint(view = VIEW, open = true) { c.state.advance(view, open, c.connected && c.state.idle); },
    submit(text: string, sent = () => {}) { c.state.submit({ text }, c.target, sent); },
    queue(...texts: string[]) { for (const text of texts) c.state.store({ text }, c.target, 'queued'); c.state.arm(VIEW); },
    // The journal shows the prompt, its turn runs and ends.
    echo(id: string) { return c.state.echoed(id, true); },
    // The connection closes, a new one replays the journal to its end.
    reconnect() { c.state.interruptPromptQueue(); c.state.turnOver(); c.state.unanswered(); },
    outbox() { return c.state.outbox.map((p: { body: { text: string }; state: string }) => `${p.body.text}: ${p.state}`); },
    texts() { return sent.map(s => s.blocks[0].text); },
  };
  c.state = new PromptState({
    target: () => c.target,
    schedule() {},
    send(blocks: Block[], target: Target, id: string, retry: boolean) {
      if (!c.connected) throw new Error('not connected');
      sent.push({ blocks, target, id, retry });
    },
    newId: () => `id-${here.epoch}-${++made}`,
  });
  return c;
}

test('a submitted prompt goes out once and is held until the journal shows it', () => {
  const c = card();
  c.submit('one');
  c.submit('one');
  c.paint();
  assert.deepEqual(c.sent, [{ blocks: said('one'), target: HERE, id: 'id-1-1', retry: false }]);
  assert.equal(c.state.idle, false);
  assert.equal(c.echo('another tab'), undefined);
  assert.ok(c.state.composerLocked, 'another prompt in the journal does not confirm it');
  assert.equal(c.echo('id-1-1'), 'one');
  assert.ok(!c.state.composerLocked && c.state.idle);
});

test('a prompt that could not be sent is not held, and does not take over the composer', () => {
  const c = card();
  let taken = 0;
  c.connected = false;
  assert.throws(() => c.submit('one', () => taken++), /not connected/);
  assert.equal(taken, 0);
  assert.ok(!c.state.composerLocked && c.state.idle);
  c.connected = true;
  c.submit('one', () => taken++);
  c.submit('two', () => taken++);
  assert.equal(taken, 1, 'only what went out does');
});

test('a submission without an answer is never sent again by itself, and its retry has the same id', () => {
  const c = card();
  c.submit('one');
  c.reconnect();
  c.queue('queued');
  c.paint();
  c.submit('one');
  assert.deepEqual(c.texts(), ['one']);
  assert.ok(c.state.unconfirmed);
  c.state.retry();
  assert.deepEqual(c.sent[1], { blocks: said('one'), target: HERE, id: c.sent[0].id, retry: true });
  assert.equal(c.echo(c.sent[0].id), 'one');
  c.state.retry();
  assert.equal(c.sent.length, 2, 'once confirmed there is nothing to retry');
});

test('a retry changes neither the blocks nor the target', () => {
  const c = card();
  const blocks = [...said('look at this'), { type: 'resource_link', uri: 'file:///notes' }, ...said('and answer')];
  const text = 'look at this\n\nand answer';
  c.state.submit({ text, source: { text, blocks } }, HERE, () => {});
  c.reconnect();
  c.target = { ...HERE, epoch: 2 };
  c.state.retry();
  assert.deepEqual(c.sent, [false, true].map(retry => ({ blocks, target: HERE, id: 'id-1-1', retry })));
});

test('while the first answer is awaited there is no retry', () => {
  const c = card();
  c.submit('one');
  c.state.retry();
  assert.equal(c.sent.length, 1);
});

test('an error that does not prove a refusal leaves the submission held', () => {
  const c = card();
  c.submit('one');
  c.state.failed(c.sent[0].id, 1, false, 'receipt_unavailable', 'why');
  assert.ok(c.state.unconfirmed);
  c.submit('one');
  assert.equal(c.sent.length, 1);
});

// The state only: that the text stays in the composer is for the page, in tests/ui/sections/8210-agent-prompt-lifecycle.mts.
test('the state lets go of a refused submission (its text: section 8210)', () => {
  const c = card();
  c.submit('one');
  c.state.failed(c.sent[0].id, 1, false, 'busy', 'why');
  assert.ok(!c.state.composerLocked && c.state.idle);
  assert.deepEqual(c.outbox(), []);
});

test('a refused retry stays held: the first request may have arrived', () => {
  const c = card();
  c.submit('one');
  c.reconnect();
  c.state.retry();
  c.state.failed(c.sent[0].id, 1, true, 'busy', 'why');
  assert.ok(c.state.unconfirmed);
});

test('editing an unconfirmed submission keeps what was sent aside, and it is not sent again', () => {
  const c = card();
  c.submit('one');
  c.reconnect();
  c.state.draftEdited(true);
  assert.deepEqual(c.outbox(), ['one: uncertain']);
  c.state.arm(VIEW);
  c.paint();
  c.submit('one, edited');
  assert.deepEqual(c.texts(), ['one', 'one, edited']);
  assert.notEqual(c.sent[1].id, c.sent[0].id);
});

test('the queue keeps its order, one prompt a turn', () => {
  const c = card();
  c.queue('one', 'two', 'three');
  for (const n of [1, 2, 3]) {
    c.paint();
    c.paint();
    assert.equal(c.sent.length, n, 'the next one waits for the journal');
    c.echo(c.sent[n - 1].id);
    c.paint();
    assert.equal(c.sent.length, n, 'and for the end of the turn');
    c.state.turnOver();
  }
  c.paint();
  assert.deepEqual(c.texts(), ['one', 'two', 'three']);
  assert.deepEqual(c.outbox(), []);
  assert.ok(!c.state.promptQueueArmed, 'an empty queue disarms');
});

test('the queue goes on only when armed, in the view where it was armed, on an open card', () => {
  const c = card();
  c.queue('one');
  c.state.pausePromptQueue();
  c.paint();
  c.state.arm(VIEW);
  c.paint(VIEW + 1);
  assert.ok(!c.state.promptQueueArmed);
  c.state.arm(VIEW);
  c.paint(VIEW, false);
  assert.ok(!c.state.promptQueueArmed);
  assert.deepEqual(c.sent, []);
  assert.deepEqual(c.outbox(), ['one: queued']);
});

test('a queued prompt that was on its way when the connection closed is not sent again', () => {
  const c = card();
  c.queue('one', 'two');
  c.paint();
  c.reconnect();
  assert.deepEqual(c.outbox(), ['one: uncertain', 'two: queued']);
  c.paint();
  assert.equal(c.sent.length, 1, 'the queue waits to be resumed');
  assert.ok(c.state.queueBegun(HERE), 'and one more queued prompt does not resume it');
  c.state.arm(VIEW);
  c.paint();
  assert.deepEqual(c.texts(), ['one', 'two']);
  c.echo(c.sent[0].id);
  assert.deepEqual(c.outbox(), ['two: pending'], 'a late echo resolves it');
});

test('a queued prompt that could not be sent keeps its place, and the queue pauses', () => {
  const c = card();
  c.queue('one', 'two');
  assert.throws(() => {
    c.connected = false;
    c.state.advance(VIEW, true, true);
  }, /not connected/);
  assert.deepEqual(c.outbox(), ['one: queued', 'two: queued']);
  assert.ok(!c.state.promptQueueArmed);
});

test('a refused queued prompt is queued again in its place, and the queue pauses', () => {
  const c = card();
  c.queue('one', 'two');
  c.paint();
  c.state.failed(c.sent[0].id, 1, false, 'busy', 'why');
  assert.deepEqual(c.outbox(), ['one: queued', 'two: queued']);
  assert.equal(c.state.outbox[0].reason, 'why');
  c.paint();
  assert.equal(c.sent.length, 1);
  c.state.arm(VIEW);
  c.paint();
  assert.deepEqual(c.sent[1], c.sent[0], 'the same prompt under the same id');
});

test('a queued prompt with an unclear error is not sent again', () => {
  const c = card();
  c.queue('one', 'two');
  c.paint();
  c.state.failed(c.sent[0].id, 1, false, 'receipt_unavailable', 'why');
  assert.deepEqual(c.outbox(), ['one: uncertain', 'two: queued']);
  c.state.arm(VIEW);
  c.paint();
  assert.deepEqual(c.texts(), ['one', 'two']);
});

test('a queued prompt taken out to be edited does not go out as it was', () => {
  const c = card();
  c.queue('one', 'two');
  const [one] = c.state.outbox;
  assert.ok(c.state.take(one, () => c.state.store({ text: 'typed' }, HERE, 'draft')));
  assert.deepEqual(c.outbox(), ['two: queued', 'typed: draft']);
  c.paint();
  assert.equal(c.sent.length, 0, 'the queue pauses');
  c.submit('one, edited');
  c.echo(c.sent[0].id);
  c.state.turnOver();
  c.state.arm(VIEW);
  c.paint();
  assert.deepEqual(c.texts(), ['one, edited', 'two']);
  assert.ok(c.state.take(c.state.outbox[1], () => {}), 'a draft can be taken as well');
  assert.deepEqual(c.outbox(), ['two: pending']);
});

test('a prompt is not taken out once it is on its way, nor over a held submission', () => {
  const c = card(), kept = () => assert.fail('the composer is left alone');
  c.queue('one', 'two');
  const [one, two] = c.state.outbox;
  c.paint();
  assert.equal(c.state.take(one, kept), false, 'as it was before it went out');
  assert.equal(c.state.outbox[0].state, 'pending');
  assert.equal(c.state.take(c.state.outbox[0], kept), false);
  assert.ok(c.state.promptQueueArmed, 'nor does the queue pause for it');
  c.state.interruptPromptQueue();
  assert.equal(c.state.outbox[0].state, 'uncertain');
  assert.equal(c.state.take(c.state.outbox[0], kept), false);
  c.submit('three');
  assert.equal(c.state.take(two, kept), false);
  assert.deepEqual(c.outbox(), ['one: uncertain', 'two: queued']);
});

test('what a card hands on is held by the next one, and only for the same session', () => {
  const c = card();
  c.queue('one', 'two');
  c.paint();
  c.state.interruptPromptQueue();
  c.submit('three');
  const draft = c.state.draft({ text: 'three' });
  assert.equal(draft.submissionId, c.sent[1].id);

  const later = card({ ...HERE, epoch: 2 });
  assert.equal(later.state.restore(draft), false);
  assert.ok(!later.state.composerLocked);
  assert.deepEqual(later.outbox(), []);

  const next = card();
  assert.ok(next.state.restore(draft));
  assert.deepEqual(next.outbox(), ['one: uncertain', 'two: queued']);
  next.paint();
  next.submit('three');
  assert.deepEqual(next.sent, [], 'nothing goes out by itself');
  next.state.retry();
  assert.deepEqual(next.sent, [{ blocks: said('three'), target: HERE, id: c.sent[1].id, retry: true }]);
});

test('a prompt handed on while on its way is uncertain, also when the composer was edited since', () => {
  const c = card();
  c.queue('one');
  c.paint();
  assert.equal(c.state.draft({ text: '' }).outbox[0].state, 'uncertain');
  const d = card();
  d.submit('two');
  const draft = d.state.draft({ text: 'two, edited' });
  assert.equal(draft.submissionId, undefined);
  assert.deepEqual(draft.outbox.map((p: { id: string; state: string }) => [p.id, p.state]), [[d.sent[0].id, 'uncertain']]);
});
