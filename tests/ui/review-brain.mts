import type { Page, Route } from 'playwright-core';
import { ORIGIN, newDaemonContext, newDaemonPage } from './daemon.mts';
import { watchErrors } from './shared.mts';

// Brain's flashcards, decks and reviews as wb-web forwards them from edwind (/api/cards, /api/decks,
// /api/reviews), answered in the page: no Brain and no edwind command is reached. Reviews keep the order they
// came in, with Brain's cursors, and a review sent again with its id is answered `existing`.
export interface FakeCard { id: string; title: string; props: Record<string, string | number>; tags?: string[]; decks?: string[] }
export interface FakeDeck { id: string; title: string }
type Stored = ReviewLine & { cursor: string };
type Reply = { status: number; body: Record<string, unknown> };

export const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const basic = (n: number, front: string, back: string, more: Partial<FakeCard> & { props?: FakeCard['props'] } = {}): FakeCard =>
  ({ id: uuid(n), title: front, tags: [], decks: [], ...more, props: { front, back, ...more.props } });
const UNAVAILABLE: Reply = { status: 503, body: { error: 'brain cannot be reached: connect ECONNREFUSED', condition: 'brain-unavailable' } };

export class ReviewBrain {
  cards: FakeCard[]; decks: FakeDeck[]; reviews: Stored[] = [];
  /* Every POST body's reviews, answered or not, and how many reads of each route. */
  posts: ReviewLine[][] = []; reads = { cards: 0, decks: 0, reviews: 0 };
  /* Brain out of reach: reads and writes answer brain-unavailable; writesDown, writes only; decksDown and
     reviewsDown, that read only; downAfter, reads of reviews after that cursor or a later one. */
  down = false; writesDown = false; decksDown = false; reviewsDown = false; downAfter = Infinity;
  /* Answers the next POST with a 200 HTML page (a sign-in page after a redirect), storing nothing. */
  htmlOnce = false;
  /* Answers every read of reviews with this cursor instead of the page's last. */
  stallCursor: string | undefined;
  /* The cursor each read of reviews started after. */
  afters: string[] = [];
  /* Answers the next POST with this instead of storing it. */
  refuse: Reply[] = [];
  /* Stores the next POST, waits for this promise and then drops the connection, so its answer is lost. While it waits
     the request is in flight, and the page sends nothing else. */
  loseAnswer: Promise<void> | undefined;
  /* The next POST is stored, and answered only once this promise ends. */
  holdAnswer: Promise<void> | undefined;
  /* The next read of reviews is answered with what is there now, but only once this promise ends. */
  holdReviews: Promise<void> | undefined;
  /* Called before cards are answered: a section can hold the view while it loads. */
  beforeCards: () => Promise<void> = async () => {};
  next = 1;
  constructor(cards: FakeCard[] = [], decks: FakeDeck[] = []) { this.cards = cards; this.decks = decks; }

  /* Seeds a review as if another device had sent it; cursors follow the order of seeding. */
  seed(r: Omit<ReviewLine, 'id'> & { id?: string }) {
    const id = r.id ?? crypto.randomUUID(), cursor = r.cursor ?? String(this.next);
    this.next = Math.max(this.next, Number(cursor)) + 1;
    this.reviews.push({ ...r, id, cursor });
  }

  async install(p: Page) {
    const at = (name: string) => (u: URL) => u.pathname.endsWith('/api/' + name);
    const answer = (r: Route, a: Reply) => r.fulfill({ status: a.status, json: a.body });
    await p.route(at('cards'), async r => {
      this.reads.cards++; await this.beforeCards();
      return answer(r, this.down ? UNAVAILABLE : { status: 200, body: { cards: this.cards, truncated: false } });
    });
    await p.route(at('decks'), r => {
      this.reads.decks++;
      return answer(r, this.down || this.decksDown ? UNAVAILABLE : { status: 200, body: { decks: this.decks.map(d => ({ ...d, kind: 'note', tags: ['deck'], cards: this.cards.filter(c => c.decks?.includes(d.id)).length })) } });
    });
    await p.route(at('reviews'), async r => {
      if (r.request().method() !== 'POST') {
        this.reads.reviews++;
        const q = new URL(r.request().url()).searchParams, after = Number(q.get('after') ?? 0), limit = Number(q.get('limit') ?? 100);
        if (this.down || this.reviewsDown || after >= this.downAfter) return answer(r, UNAVAILABLE);
        this.afters.push(q.get('after') ?? '0');
        const page = this.reviews.filter(x => Number(x.cursor) > after).slice(0, limit);
        const hold = this.holdReviews, cursor = this.stallCursor ?? page.at(-1)?.cursor ?? String(after);
        if (hold) { this.holdReviews = undefined; await hold; }
        return answer(r, { status: 200, body: { reviews: page, cursor } });
      }
      const sent: ReviewLine[] = r.request().postDataJSON().reviews;
      this.posts.push(sent);
      if (this.down || this.writesDown) return answer(r, UNAVAILABLE);
      if (this.htmlOnce) { this.htmlOnce = false; return r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Sign in</title>' }); }
      const refused = this.refuse.shift();
      if (refused) return answer(r, refused);
      const stored = sent.map(x => {
        const had = this.reviews.find(y => y.id === x.id);
        if (had) return { ...had, existing: true };
        const s = { ...x, cursor: String(this.next++) };
        this.reviews.push(s);
        return s;
      });
      const held = this.holdAnswer;
      if (held) { this.holdAnswer = undefined; await held; }
      const lose = this.loseAnswer;
      if (lose) { this.loseAnswer = undefined; await lose; return r.abort('connectionreset'); }
      return answer(r, { status: 200, body: { reviews: stored } });
    });
  }
}

// The review view in a page of its own, and the ways a section drives it.
export async function reviewPage(before?: (p: Page) => Promise<unknown>, timezoneId?: string): Promise<Page> {
  const p = await newDaemonPage({ isolated: true, timezoneId });
  await before?.(p);
  await p.goto(ORIGIN + '/');
  await p.waitForFunction(() => window.__canvas?.BOOTED);
  return p;
}
/* Two tabs of one browser of their own: they share storage. */
export async function twoTabs(): Promise<[Page, Page, () => Promise<void>]> {
  const ctx = await newDaemonContext();
  const tab = async () => {
    const p = await ctx.newPage();
    watchErrors(p);
    await p.goto(ORIGIN + '/');
    await p.waitForFunction(() => window.__canvas?.BOOTED);
    return p;
  };
  return [await tab(), await tab(), () => ctx.close()];
}
export const open = (p: Page, target?: Record<string, string>) => p.evaluate(target => window.__canvas.openView('review', target), target);
export const text = (p: Page, selector: string) => p.locator(selector).innerText();
export const pickDeck = (p: Page, title: string) => p.evaluate(id => window.__canvas.openView('review', { kind: 'deck', id }), title);
export const reveal = async (p: Page) => { await p.locator('#v-review').focus(); await p.keyboard.press('Space'); await p.locator('#rv-grades').waitFor(); };
export const grade = async (p: Page, front: string, key = '3') => {
  await p.locator('#rv-face').getByText(front, { exact: true }).waitFor();
  await reveal(p); await p.keyboard.press(key);
};
export const logOf = (p: Page, card: string) => p.evaluate(card => window.__canvas.RV.log.filter((r: ReviewLine) => r.card === card), card);
