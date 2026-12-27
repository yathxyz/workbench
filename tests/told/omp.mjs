// Tells the story to omp, in a terminal.
import { mkdirSync, writeFileSync } from 'node:fs';
import { serve, url } from './mock.mjs';
import { garden, pause, play, project, records, terminal, until } from './stage.mjs';
import { prompts, readme, said, summary, task, thought, title } from './words.mjs';

const agent = '/home/me/.omp/agent';
const edit = (from, to, i) => ({ call: 'edit', input: { i, input: `@@:open greet.sh\n@@:find\necho "${from}"\n@@:rep\necho "${to}"\n` } });
const check = { call: 'bash', input: { i: 'Run the test', command: './test.sh' } };

await serve({
  steps: {
    greeting: [
      [{ thought }, { text: said.look }, { call: 'read', input: { i: 'Read the greeting', path: 'greet.sh' } }],
      [{ call: 'grep', input: { i: 'Search for the old greeting', pattern: 'Hello' } }],
      [edit('Hello', 'Good dya', 'Make the greeting polite')],
      [check],
      [edit('Good dya', 'Good day', 'Correct the greeting')],
      [check],
      [{ text: said.polite }],
    ],
    readme: [
      [{ call: 'task', input: { i: 'Write the README', context: '# Goal\nA README for the garden project.', tasks: [{ name: 'Readme', task, solutionSpace: 'one line; words given' }] } }],
      [{ text: said.started }, { call: 'wait', input: { i: 'Wait for the helper' } }],
      [{ text: said.helped }],
    ],
    helper: [
      [{ call: 'read', input: { i: 'Read the greeting', path: 'greet.sh' } }],
      [{ call: 'write', input: { i: 'Write the README', path: 'README.md', content: readme } }],
      [{ text: said.written }],
    ],
    wait: [[{ text: said.wait }, { call: 'bash', input: { i: 'Wait a minute', command: 'sleep 60' } }]],
    done: [[{ text: said.done }]],
  },
  special(talk, body) {
    const asked = talk.at(-1).text;
    if (/^<conversation>/.test(asked)) return [{ text: summary }];
    if (/^<title-request>/.test(asked)) return [{ text: `<title emoji="🌱" code="GREET">${title}</title>` }];
    if (/^<composer-prediction>/.test(asked)) return [{ text: 'NO_PREDICTION' }];
    const told = JSON.stringify(body.system);
    if (/how open-ended a coding subagent/.test(told)) return [{ text: 'low' }];
    if (/titles with a small card/.test(told)) return [{ text: '<title>🌱 GREET</title>' }];
    if (!body.tools?.length) return [{ text: `<title>${title}</title>` }];
  },
});

garden();
mkdirSync(agent, { recursive: true });
writeFileSync(`${agent}/models.yml`, `providers:\n  anthropic:\n    baseUrl: ${url}\n    apiKey: made-up\n`);
// omp keeps the last 20,000 tokens out of a compaction, more than this whole session has; with 6,500 it keeps the second prompt and what followed.
writeFileSync(`${agent}/config.yml`, 'setupVersion: 999\ncompaction:\n  keepRecentTokens: 6500\n');

const term = terminal(`${process.env.PROGRAM} --model anthropic/claude-opus-5-6 --approval-mode yolo`, { PI_CODING_AGENT_DIR: agent });
const saved = (what, test) => until(what, () => Object.entries(records(`${agent}/sessions`)).some(([name, rows]) => name.split('/').length < 3 && rows.some(test)));
const says = (text) => saved(text, (row) => row.message?.role === 'assistant' && row.message.content.some((block) => block.text === text));

await play(term.screen, async () => {
  await pause(8000);
  await term.type(prompts.greeting);
  await says(said.polite);
  await pause(2000);
  await term.type(prompts.readme);
  await says(said.helped);
  await pause(2000);
  await term.type('/compact');
  await saved('the summary', (row) => row.type === 'compaction');
  await pause(3000);
  await term.type(prompts.wait);
  await saved('the wait', (row) => row.customType === 'tool_execution_start' && row.data.args?.command === 'sleep 60');
  await pause(3000);
  term.key('Escape');
  await pause(3000);
  await term.type(prompts.done);
  await says(said.done);
  await pause(2000);
  await term.type('/exit');
  await pause(3000);
});
process.exit(0);
