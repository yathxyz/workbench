import type { Page, Route } from 'playwright-core';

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
  /* Brain out of reach: reads and writes answer brain-unavailable; writesDown, writes only. */
  down = false; writesDown = false;
  /* The cursor each read of reviews started after. */
  afters: string[] = [];
  /* Answers the next POST with this instead of storing it. */
  refuse: Reply[] = [];
  /* Stores the next POST, waits for this promise and then drops the connection, so its answer is lost. While it waits
     the request is in flight, and the page sends nothing else. */
  loseAnswer: Promise<void> | undefined;
  /* Called before cards are answered: a section can hold the view while it loads. */
  beforeCards: () => Promise<void> = async () => {};
  next = 1;
  constructor(cards: FakeCard[] = [], decks: FakeDeck[] = []) { this.cards = cards; this.decks = decks; }

  /* Seeds a review as if another device had sent it; cursors follow the order of seeding. */
  seed(r: Omit<ReviewLine, 'id'> & { id?: string }) { const id = r.id ?? crypto.randomUUID(); this.reviews.push({ ...r, id, cursor: String(this.next++) }); }

  async install(p: Page) {
    const at = (name: string) => (u: URL) => u.pathname.endsWith('/api/' + name);
    const answer = (r: Route, a: Reply) => r.fulfill({ status: a.status, json: a.body });
    await p.route(at('cards'), async r => {
      this.reads.cards++; await this.beforeCards();
      return answer(r, this.down ? UNAVAILABLE : { status: 200, body: { cards: this.cards, truncated: false } });
    });
    await p.route(at('decks'), r => {
      this.reads.decks++;
      return answer(r, this.down ? UNAVAILABLE : { status: 200, body: { decks: this.decks.map(d => ({ ...d, kind: 'note', tags: ['deck'], cards: this.cards.filter(c => c.decks?.includes(d.id)).length })) } });
    });
    await p.route(at('reviews'), async r => {
      if (r.request().method() !== 'POST') {
        this.reads.reviews++;
        if (this.down) return answer(r, UNAVAILABLE);
        const q = new URL(r.request().url()).searchParams, after = Number(q.get('after') ?? 0), limit = Number(q.get('limit') ?? 100);
        this.afters.push(q.get('after') ?? '0');
        const page = this.reviews.filter(x => Number(x.cursor) > after).slice(0, limit);
        return answer(r, { status: 200, body: { reviews: page, cursor: page.at(-1)?.cursor ?? String(after) } });
      }
      const sent: ReviewLine[] = r.request().postDataJSON().reviews;
      this.posts.push(sent);
      if (this.down || this.writesDown) return answer(r, UNAVAILABLE);
      const refused = this.refuse.shift();
      if (refused) return answer(r, refused);
      const stored = sent.map(x => {
        const had = this.reviews.find(y => y.id === x.id);
        if (had) return { ...had, existing: true };
        const s = { ...x, cursor: String(this.next++) };
        this.reviews.push(s);
        return s;
      });
      const lose = this.loseAnswer;
      if (lose) { this.loseAnswer = undefined; await lose; return r.abort('connectionreset'); }
      return answer(r, { status: 200, body: { reviews: stored } });
    });
  }
}
