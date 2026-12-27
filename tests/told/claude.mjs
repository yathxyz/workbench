// Tells the story to Claude Code, in a terminal.
import { mkdirSync, writeFileSync } from 'node:fs';
import { serve, url } from './mock.mjs';
import { garden, pause, play, project, records, runs, terminal, until } from './stage.mjs';
import { prompts, readme, said, summary, task, thought, title } from './words.mjs';

const config = '/home/me/.claude';
const greet = `${project}/greet.sh`;
const edit = (from, to) => ({ call: 'Edit', input: { file_path: greet, old_string: from, new_string: to } });
const check = { call: 'Bash', input: { command: './test.sh', description: 'Run the test' } };

await serve({
  steps: {
    greeting: [
      [{ thought }, { text: said.look }, { call: 'Read', input: { file_path: greet } }],
      [{ call: 'Bash', input: { command: 'grep -n Hello *', description: 'Search for the old greeting' } }],
      [edit('Hello', 'Good dya')],
      [check],
      [edit('Good dya', 'Good day')],
      [check],
      [{ text: said.polite }],
    ],
    readme: [
      [{ call: 'Agent', input: { description: 'Write the README', prompt: task, subagent_type: 'general-purpose' } }],
      [{ text: said.started }],
      [{ text: said.helped }],
    ],
    helper: [
      [{ call: 'Read', input: { file_path: greet } }],
      [{ call: 'Write', input: { file_path: `${project}/README.md`, content: readme } }],
      [{ text: said.written }],
    ],
    wait: [[{ text: said.wait }, { call: 'Bash', input: { command: 'sleep 60', description: 'Wait a minute' } }]],
    done: [[{ text: said.done }]],
  },
  special(talk, body) {
    if (/create a detailed summary/.test(talk.at(-1).text)) return [{ text: `<summary>\n${summary}\n</summary>` }];
    if (!body.tools?.length) return [{ text: JSON.stringify({ title }) }];
  },
});

garden();
mkdirSync(config);
writeFileSync(`${config}/.claude.json`, JSON.stringify({
  hasCompletedOnboarding: true, theme: 'dark',
  projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
}));
writeFileSync(`${config}/settings.json`, JSON.stringify({ skipDangerousModePermissionPrompt: true, attribution: { commit: '', pr: '' } }));

const term = terminal(`${process.env.PROGRAM} --permission-mode bypassPermissions`, {
  CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: 'made-up', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
});
const saved = (what, test) => until(what, () => Object.entries(records(`${config}/projects`)).some(([name, rows]) => !name.includes('/subagents/') && rows.some(test)));
const says = (text) => saved(text, (row) => row.type === 'assistant' && row.message.content.some((block) => block.text === text));

await play(term.screen, async () => {
  await until('the program', () => /bypass permissions on/.test(term.screen()));
  await pause(1500);
  await term.type(prompts.greeting);
  await says(said.polite);
  await pause(2000);
  await term.type(prompts.readme);
  await says(said.helped);
  await pause(2000);
  await term.type('/compact');
  await saved('the summary', (row) => row.isCompactSummary);
  await pause(3000);
  await term.type(prompts.wait);
  await until('the wait', () => runs('sleep 60'));
  await pause(3000);
  term.key('Escape');
  await saved('the interruption', (row) => row.type === 'user' && JSON.stringify(row.message.content).includes('[Request interrupted by user'));
  await pause(2000);
  await term.type(prompts.done);
  await says(said.done);
  await pause(2000);
  await term.type('/exit');
  await pause(3000);
});
process.exit(0);
