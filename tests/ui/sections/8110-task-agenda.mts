import { newDaemonPage, ORIGIN } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

const from = '2024-02-28', leap = '2024-02-29', march = '2024-03-01', end = '2024-03-02';
const historical = { kind: 'agenda', arrangement: 'week', from, days: 4 };
const create = (id: string, title: string, state: string, dates: { due?: string; scheduled?: string } = {}) => ({
  id, title, number: `20240229-${id}`, revision: 1, props: { state, ...dates }, body: '', tags: [],
});

await section('Task agenda arrangements, movement, and device position', async () => {
  const p = await newDaemonPage({ isolated: true });
  p.setDefaultTimeout(8000);
  const old = create('01', 'Older deadline', 'todo', { due: '2024-02-27' });
  const split = create('02', 'Two occurrences', 'waiting', { due: from, scheduled: march });
  const hold = create('03', 'Awaiting permission', 'hold');
  const someday = create('04', 'Someday work', 'someday');
  const next = create('05', 'Undated next action', 'next');
  const closed = create('06', 'Done work', 'done');
  const tasks = [old, split, hold, someday, next, closed];
  const board = { v: 5, boardId: 'same-agenda-board-id', nodes: {}, edges: [], strokes: [], shapes: [], views: {}, side: false, cam: { x: 0, y: 0, z: 1 } };
  let scope = 'agenda-one', slow = false, askedForOpen = false;
  const gate = Promise.withResolvers<void>();
  const staleFrom = '2023-12-30';
  const arrangement = (name: string) => p.getByRole('group', { name: 'Task arrangement' }).getByRole('button', { name, exact: true });
  const group = (name: string) => p.locator(`#tk-brain [data-col="${name}"]`);
  const days = p.locator('.tk-agenda-day time');
  const day = (date: string) => p.locator(`.tk-agenda-day button[data-date="${date}"]`);
  const selected = p.locator('#tk-brain .tk-card.on');
  const row = (text: string) => p.locator('#tk-brain').getByText(text, { exact: true });
  const title = p.locator('#tk-agenda-title');
  const press = (key: string) => p.keyboard.press(key);
  const open = (view: string, target?: Record<string, string | number>) =>
    p.evaluate(([view, target]) => window.__canvas.openView(view, target), [view, target] as const);
  const ready = () => p.waitForFunction(() => window.__canvas?.BOOTED);
  const dayIs = (date: string) => day(date).getAttribute('aria-pressed').then(value => value === 'true');
  try {
    await p.route('**/api/board', r => {
      const headers = { etag: '"agenda"', 'x-workbench-board-scope': scope };
      return r.request().method() === 'GET' ? r.fulfill({ json: board, headers }) : r.fulfill({ status: 204, headers });
    });
    await p.route('**/api/brain/**', async r => {
      const url = new URL(r.request().url()), start = url.searchParams.get('from');
      if (url.pathname.endsWith('/changes')) return r.fulfill({ status: 204 });
      if (url.pathname.endsWith('/tasks')) {
        const state = url.searchParams.get('state');
        askedForOpen ||= state === 'open';
        return r.fulfill({ json: { tasks: tasks.filter(task => state === 'all' || (state === 'open' ? task !== closed : task.props.state === state)) } });
      }
      if (start === staleFrom) {
        const delay = slow; slow = false;
        if (delay) await gate.promise;
        const occurrence = create('07', delay ? 'Superseded reply' : 'Current reply', 'todo', { due: staleFrom });
        return r.fulfill({ json: { overdue: [], dated: { [staleFrom]: [{ ...occurrence, why: 'due' }] }, next: [] } });
      }
      return r.fulfill({ json: start === from ? {
        overdue: [old], dated: { [from]: [{ ...split, why: 'due' }], [march]: [{ ...split, why: 'scheduled' }] }, next: [next],
      } : { overdue: [old], dated: {}, next: [next] } });
    });
    await p.goto(ORIGIN); await ready();
    await open('tasks', historical);
    check('A JS agenda target spans actual UTC dates including leap day and empty days',
      await title.textContent() === 'Agenda for 4 days from 2024-02-28'
      && await group('today').getByRole('heading', { name: /Start day/ }).isVisible()
      && (await days.allTextContents()).join() === [from, leap, march, end].join()
      && await p.locator('.tk-agenda-empty').count() === 2);
    check('The date occurrences keep Brain’s due and scheduled reasons, and overdue tasks explain why',
      await group('overdue').getByText('Overdue: due', { exact: true }).isVisible()
      && await group('today').getByText('Due', { exact: true }).isVisible()
      && await group('coming').getByText('Scheduled', { exact: true }).isVisible());

    await press('ArrowRight');
    check('Next day can land on an empty date without selecting another day’s task', await dayIs(leap) && await selected.count() === 0);
    await press('j');
    check('Task motion from an empty day continues in date order', await dayIs(march) && await selected.locator('.tk-t').textContent() === split.title);
    await press('ArrowLeft');
    check('Previous day can return to the empty leap day', await dayIs(leap) && await selected.count() === 0);
    await p.evaluate(() => window.L.evalText(`
      (define-key wb-tasks-map "x" 'wb-tasks-next-day)
      (define-key wb-tasks-map "y" 'wb-tasks-previous)
      (define-key wb-tasks-map "<right>" #f)
      (define-key wb-tasks-map "k" #f)`));
    await press('ArrowRight');
    check('Removing the default day key leaves no hidden day handler', await dayIs(leap));
    await press('x'); await press('x');
    check('The rebound day command works across empty days', await dayIs(end));
    await press('k');
    check('Removing the default task key leaves no hidden task handler', await dayIs(end) && await selected.count() === 0);
    await press('y');
    check('The rebound previous-task command skips empty days backward', await dayIs(march) && await selected.locator('.tk-t').textContent() === split.title);

    split.title = 'Renamed after selection';
    await p.reload(); await ready();
    await selected.waitFor();
    check('Reload reopens the same span and exact occurrence with fresh task text, without taking focus',
      await arrangement('Agenda').getAttribute('aria-pressed') === 'true'
      && await dayIs(march) && await selected.locator('.tk-t').textContent() === split.title
      && await selected.getByText('Scheduled', { exact: true }).isVisible()
      && await p.evaluate(() => !document.activeElement?.closest('.tk-card,.tk-agenda-day')));
    scope = 'agenda-two';
    await p.reload(); await ready(); await open('tasks'); await group('DONE').waitFor();
    check('A second board scope on the same origin starts with Columns and no inherited agenda selection',
      await arrangement('Columns').getAttribute('aria-pressed') === 'true' && !(await title.isVisible()) && await selected.count() === 0);
    scope = 'agenda-one';
    await p.reload(); await ready(); await selected.waitFor();
    check('Returning to the first board scope restores its agenda and selected occurrence',
      await dayIs(march) && await selected.getByText('Scheduled', { exact: true }).isVisible());

    await p.getByRole('button', { name: 'Return to today' }).click();
    await group('today').getByRole('heading', { name: /^Today/ }).waitFor();
    check('Return to today restores the rolling UTC start while retaining the span',
      (await title.textContent())?.startsWith('Agenda for 4 days from ')
      && await day(await p.evaluate(() => new Date().toISOString().slice(0, 10))).getAttribute('aria-current') === 'date');
    await press('a'); await group('DONE').waitFor();
    await press('a'); await group('overdue').waitFor();
    await press('o'); await group('HOLD').waitFor();
    check('The open-tasks key keeps distinct individual states instead of folding into Columns', askedForOpen
      && await arrangement('Open tasks').getAttribute('aria-pressed') === 'true'
      && await group('TODO').getByText(old.title).isVisible() && await group('SOMEDAY').getByText(someday.title).isVisible()
      && await group('WAITING').getByText(split.title).isVisible() && await group('HOLD').getByText(hold.title).isVisible()
      && await row(closed.title).count() === 0);
    await arrangement('Columns').click(); await group('DONE').waitFor();
    await arrangement('Open tasks').click(); await group('HOLD').waitFor();
    check('The explicit Open tasks button selects the same arrangement', await arrangement('Open tasks').getAttribute('aria-pressed') === 'true');

    await open('editor', { kind: 'scratch', id: 'agenda-frame' });
    const scheme = await p.evaluate(() => {
      const { Ed, L } = window;
      const frame = Ed.E.frames.find(frame => frame.root.closest('#ed-host'))!;
      return Ed.withFrame(frame, () => {
        L.resetOps();
        return L.evalText(`(wb-open-view "tasks" '((kind . "agenda") (arrangement . "week") (from . "2024-02-28") (days . 4)))`);
      });
    });
    await day(leap).waitFor();
    check('Frame-local Scheme opens the same dated agenda', scheme === true && (await days.allTextContents()).join() === [from, leap, march, end].join());

    slow = true;
    const started = p.waitForRequest(r => new URL(r.url()).searchParams.get('from') === staleFrom);
    const stale = open('tasks', { ...historical, from: staleFrom });
    await started;
    await open('canvas');
    await open('tasks', { ...historical, from: staleFrom });
    await row('Current reply').waitFor();
    await day(staleFrom).focus();
    gate.resolve(); await stale;
    check('An older read cannot paint over the same agenda after it is hidden and shown, or steal focus',
      await row('Current reply').isVisible() && await row('Superseded reply').count() === 0
      && !!await until(() => day(staleFrom).evaluate(button => button === document.activeElement)));

    await p.setViewportSize({ width: 540, height: 600 });
    await open('tasks', { ...historical, days: 31 });
    const last = day('2024-03-29');
    await last.click();
    await p.locator('.tk-agenda-day button[data-date="2024-03-29"][aria-pressed="true"]').waitFor();
    await p.reload(); await ready(); await last.waitFor();
    const restored = await p.evaluate(() => {
      // A feed refresh replaces the buttons. Measure the live one and its scrollport in the same frame.
      const button = document.querySelector<HTMLButtonElement>('.tk-agenda-day button[data-date="2024-03-29"]')!;
      const box = button.getBoundingClientRect(), pane = document.querySelector('#v-tasks')!.getBoundingClientRect();
      return { selected: button.getAttribute('aria-pressed'), top: box.top, bottom: box.bottom, paneTop: pane.top,
        paneBottom: pane.bottom, focused: button === document.activeElement, scroll: document.querySelector('#v-tasks')!.scrollTop };
    });
    check('Restoring an empty day below the fold reveals it without moving keyboard focus', restored.selected === 'true' &&
      Math.round(restored.top) >= restored.paneTop && Math.round(restored.bottom) <= restored.paneBottom && !restored.focused, restored);
  } finally { gate.resolve(); await p.close(); }
});
