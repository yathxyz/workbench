// keep.mjs HARNESS HOME TARGET: copies the transcripts of a run to TARGET, in the harness's own folders.
// A record stays byte for byte as it was written, but system prompts and tool lists stored in one are cut short.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';

const [harness, home, target] = process.argv.slice(2);
const { from, kept } = {
  claude: { from: '.claude/projects', kept: /\.(jsonl|meta\.json)$/ },
  omp: { from: '.omp/agent/sessions', kept: /\.jsonl$/ },
  codex: { from: '.codex/sessions', kept: /\.jsonl$/ },
}[harness];

const long = (text) => (text.length > 80 ? `${text.slice(0, 60)} (cut)` : text);
const prompt = (value) =>
  typeof value === 'string' ? long(value)
  : Array.isArray(value) ? value.map(prompt)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, prompt(inner)]))
  : value;
// A list of names stays; of a tool that is described its name and the start of the description do.
const tool = (value) =>
  value && typeof value === 'object'
    ? Object.fromEntries(['type', 'name', 'description'].filter((key) => typeof value[key] === 'string').map((key) => [key, long(value[key])]))
    : value;
const prompts = new Set(['systemPrompt', 'system', 'base_instructions', 'developer_instructions']);
const lists = new Set(['tools', 'dynamic_tools']);
// Codex also stores its system prompt as messages of the developer. The short ones among those are news, such as an interruption.
const developer = (value) =>
  value?.role === 'developer' && Array.isArray(value.content)
    ? { ...value, content: value.content.map((block) => (block.text?.length > 1000 ? { ...block, text: long(block.text) } : block)) }
    : value;

function shortened(line) {
  let cut = false;
  const row = JSON.parse(line, (key, value) => {
    const short = prompts.has(key) ? prompt(value) : lists.has(key) && Array.isArray(value) ? value.map(tool) : developer(value);
    if (short === value || JSON.stringify(short) === JSON.stringify(value)) return value;
    cut = true;
    return short;
  });
  return cut ? JSON.stringify(row) : line;
}

rmSync(target, { recursive: true, force: true });
const root = join(home, from);
for (const name of readdirSync(root, { recursive: true }).filter((name) => kept.test(name)).sort()) {
  const text = readFileSync(join(root, name), 'utf8');
  const out = name.endsWith('.jsonl') ? text.split('\n').map((line) => line && shortened(line)).join('\n') : text;
  // Nothing of the machine it was made on may be in it: its user, its name, a mail address.
  const told = [userInfo().username, hostname()].find((word) => out.includes(word)) ?? /[\w.+-]+@[\w-]+\.\w+/.exec(out)?.[0];
  if (told) throw new Error(`${name} has ${told}`);
  const path = join(target, name.replace(/^/, `${from.split('/').at(-1)}/`));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, out);
  console.log(`${path}: ${text.length} -> ${out.length}`);
}
