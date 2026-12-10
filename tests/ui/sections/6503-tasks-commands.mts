import { dpage } from '../daemon.mts';
import { check, section, until } from '../shared.mts';

await section('Brain task commands, capture focus and the mesh grip', async () => {
  const p = await dpage(true, { isolated: true });
  p.setDefaultTimeout(5000);
  const tasks = [
    { id: 'first', title: 'Weekly review', props: { state: 'todo' }, number: '20260101T100000', revision: 1, tags: [] },
    { id: 'second', title: 'Later task', props: { state: 'next' }, number: '20260101T100001', revision: 1, tags: [] },
  ];
  const writes: { title?: string; state?: string }[] = [];
  let lists = 0;
  const open = (id: string) => p.evaluate(id => window.__canvas.openView(id), id);
  const selected = () => p.locator('#tk-brain .tk-card.on').getAttribute('data-task-id');
  const quick = p.locator('#tk-brain-quick'), filter = p.locator('#tk-brain-filter'), editor = p.locator('#tk-brain-editor'), detail = p.locator('#tk-brain-detail');
  const press = (key: string) => p.keyboard.press(key);
  try {
    await p.route('**/api/brain/**', async r => {
      const path = new URL(r.request().url()).pathname;
      if (path.endsWith('/changes')) return r.fulfill({ status: 204 });
      if (path.endsWith('/agenda')) return r.fulfill({ json: { overdue: [], next: tasks, dated: {} } });
      if (r.request().method() === 'GET') { lists++; return r.fulfill({ json: { tasks } }); }
      const fields = r.request().postDataJSON(); writes.push(fields);
      if (r.request().method() === 'PATCH') {
        const task = tasks.find(t => path.endsWith('/' + t.id))!;
        task.props.state = fields.state ?? task.props.state; task.revision++;
        return r.fulfill({ json: task });
      }
      const task = { id: 'quick', title: fields.title, props: { state: 'todo' }, number: '20260101T100002', revision: 1, tags: [] };
      tasks.push(task); return r.fulfill({ json: task });
    });
    await open('tasks');
    const first = p.locator('#tk-brain [data-task-id="first"]');
    await first.waitFor();
    for (const [key, id] of [['j', 'first'], ['ArrowDown', 'second'], ['k', 'first'], ['j', 'second'], ['ArrowUp', 'first']]) {
      await press(key); check(`Tasks ${key} moves the selected row to ${id}`, await selected() === id);
    }
    await press('Enter'); await detail.waitFor();
    check('Enter opens details for the selected task', await detail.getByRole('heading', { name: tasks[0].title }).isVisible());
    await press('Escape'); await detail.waitFor({ state: 'hidden' });
    await press('e'); await editor.waitFor();
    check('e edits the selected task', await editor.getByLabel('Title').inputValue() === tasks[0].title);
    await press('Escape'); await editor.waitFor({ state: 'hidden' });
    const move = async (key: string, target: string) => {
      await press(key); await p.locator(`#tk-brain [data-col="${target}"] [data-task-id="first"]`).waitFor();
    };
    await move('t', 'NEXT'); await move('Shift+T', 'TODO');
    check('t and T change the authoritative stored state', writes.map(fields => fields.state).join() === 'next,todo');
    await press('a'); await p.locator('#tk-brain [data-col="next"] [data-task-id="first"]').waitFor();
    await press('/'); await filter.waitFor();
    check('Slash opens the filter form inside the selected arrangement', await filter.getByLabel('Search').isVisible());
    await press('Escape'); await filter.waitFor({ state: 'hidden' });
    await press('a'); await p.locator('#tk-brain [data-col="TODO"] [data-task-id="first"]').waitFor();
    const beforeRefresh = lists; await press('r');
    check('r requests a fresh authoritative task list', !!await until(() => lists > beforeRefresh, 1500, 25));
    await press('Shift+N'); await editor.waitFor();
    check('N opens a blank full capture form', await editor.getByLabel('Title').inputValue() === '');
    await press('Escape'); await editor.waitFor({ state: 'hidden' });
    await press('n'); await quick.pressSequentially('draft jt');
    check('n focuses quick capture and board letters do not change task state while typing', await quick.inputValue() === 'draft jt' && await quick.evaluate(e => e === document.activeElement) && writes.length === 2);
    await press('Escape');
    check('Quick capture Escape releases focus without submitting or clearing text', await quick.evaluate(e => e !== document.activeElement) && await quick.inputValue() === 'draft jt' && writes.length === 2);
    await quick.press('Enter'); await p.locator('#tk-brain [data-task-id="quick"]').waitFor();
    check('Native form Enter runs capture once and shows the saved task', writes.length === 3 && writes[2].title === 'draft jt' && await quick.inputValue() === '');
    await p.evaluate(() => window.L.call('define-key', [window.L.get('wb-tasks-map'), 'z n', window.L.intern('wb-tasks-quick')]));
    await p.locator('#v-tasks').focus(); await press('z'); await press('n');
    check('A native multi-key Tasks rebinding runs the same capture command', await quick.evaluate(e => e === document.activeElement));
    // Keep preference writes local to this fixture; the normal mesh still renders.
    await p.route('**/api/board', r => r.request().method() === 'GET' ? r.continue() : r.fulfill({ status: 204 }));
    if (await p.locator('#side-close').isVisible()) await p.locator('#side-close').click();
    await open('agents');
    const grip = p.locator('#mesh-grip'); await grip.waitFor();
    const width = () => p.locator('.mesh-side').evaluate(e => e.getBoundingClientRect().width);
    const before = await width(); await grip.press('ArrowRight'); const right = await width();
    await grip.press('ArrowLeft');
    check('Mesh grip arrow commands resize the focused separator by sixteen pixels', right === before + 16 && await width() === before);
  } finally { await p.close(); }
});
