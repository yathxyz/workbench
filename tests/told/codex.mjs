// Tells the story to Codex, through its app server, as the programs that a person uses do.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { serve, url } from './mock.mjs';
import { garden, pause, project, records, until } from './stage.mjs';
import { prompts, readme, said, summary, task, thought } from './words.mjs';

const home = '/home/me/.codex';
const js = (input) => ({ call: 'exec', input });
const run = (cmd) => js(`const r = await tools.exec_command(${JSON.stringify({ cmd })});\ntext(r);\n`);
const patch = (lines) => js(`const r = await tools.apply_patch(${JSON.stringify(['*** Begin Patch', ...lines, '*** End Patch'].join('\n'))});\ntext(r);\n`);
const edit = (from, to) => patch(['*** Update File: greet.sh', '@@', `-echo "${from}"`, `+echo "${to}"`]);

await serve({
  steps: {
    greeting: [
      [{ thought }, { text: said.look }, run('cat greet.sh')],
      [run('rg -n Hello')],
      [edit('Hello', 'Good dya')],
      [run('./test.sh')],
      [edit('Good dya', 'Good day')],
      [run('./test.sh')],
      [{ text: said.polite }],
    ],
    readme: [
      [{ call: 'spawn_agent', space: 'collaboration', input: { task_name: 'readme', message: task } }],
      [{ text: said.started }, { call: 'wait_agent', space: 'collaboration', input: {} }],
      [{ text: said.helped }],
    ],
    helper: [[run('cat greet.sh')], [patch(['*** Add File: README.md', `+${readme.trim()}`])], [{ text: said.written }]],
    wait: [[{ text: said.wait }, run('sleep 60')]],
    done: [[{ text: said.done }]],
  },
  special(talk) {
    if (/CONTEXT CHECKPOINT COMPACTION/.test(talk.at(-1).text)) return [{ text: summary }];
  },
});

garden();
mkdirSync(home);
const settings = {
  model: 'gpt-6.3-astra', model_provider: 'mock', check_for_update_on_startup: false, 'analytics.enabled': false,
  'model_providers.mock.name': 'mock', 'model_providers.mock.base_url': `${url}/v1`, 'model_providers.mock.wire_api': 'responses',
  'model_providers.mock.request_max_retries': 0, 'model_providers.mock.stream_max_retries': 0, 'model_providers.mock.supports_websockets': false,
};
const server = spawn(process.env.PROGRAM, ['app-server', ...Object.entries(settings).flatMap(([name, value]) => ['-c', `${name}=${JSON.stringify(value)}`])], {
  cwd: project, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, CODEX_HOME: home },
});
const waiting = new Map();
const done = [];
createInterface({ input: server.stdout }).on('line', (line) => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === 'turn/completed') done.push(params);
  if (method || !waiting.has(id)) return;
  const { resolve, reject } = waiting.get(id);
  if (error) reject(new Error(JSON.stringify(error)));
  else resolve(result);
});
const send = (message) => server.stdin.write(`${JSON.stringify(message)}\n`);
let ids = 0;
const ask = (method, params) =>
  new Promise((resolve, reject) => {
    waiting.set(++ids, { resolve, reject });
    send({ id: ids, method, params });
  });

await ask('initialize', { clientInfo: { name: 'told', version: '1' }, capabilities: { experimentalApi: true } });
send({ method: 'initialized' });
const { thread } = await ask('thread/start', { cwd: project, approvalPolicy: 'never', sandbox: 'danger-full-access' });
const ends = (what, turns) => until(what, () => done.filter((each) => each.threadId === thread.id).length === turns);
const say = (text) => ask('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] });

await say(prompts.greeting);
await ends('the first turn', 1);
await pause(1000);
await say(prompts.readme);
await ends('the helper', 2);
await pause(1000);
await ask('thread/compact/start', { threadId: thread.id });
await ends('the compaction', 3);
await pause(1000);
const { turn } = await say(prompts.wait);
await pause(5000);
await ask('turn/interrupt', { threadId: thread.id, turnId: turn.id });
await ends('the interruption', 4);
await pause(1000);
await say(prompts.done);
await ends('the last turn', 5);
await pause(1000);
server.stdin.end();
await new Promise((ended) => server.on('exit', ended));
process.exit(0);
