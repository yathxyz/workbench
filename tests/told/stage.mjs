// What the drivers share: the project, a terminal for a program that a person would use, and waiting for its records.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { files } from './words.mjs';

export const project = '/home/me/garden';
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function garden() {
  mkdirSync(project);
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(project, name), text);
    chmodSync(join(project, name), 0o755);
  }
  const git = (...args) => execFileSync('git', ['-C', project, '-c', 'user.name=me', '-c', 'user.email=me', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'A greeting');
}

/** Waits until `ready` gives something. The limit only ends a hang. */
export async function until(what, ready, seconds = 90) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await pause(200)) {
    const found = ready();
    if (found) return found;
  }
  throw new Error(`waited in vain for: ${what}`);
}

/** Every record below a folder of transcripts, by file. */
export function records(folder) {
  let names = [];
  try {
    names = readdirSync(folder, { recursive: true }).filter((name) => name.endsWith('.jsonl'));
  } catch {} // not made yet
  return Object.fromEntries(names.map((name) => [name, readFileSync(join(folder, name), 'utf8').split('\n').filter(Boolean).flatMap(parsed)]));
}

// The last line may be half written.
function parsed(line) {
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
}

/** Whether a command with this text runs in the sandbox. */
export const runs = (command) =>
  readdirSync('/proc').some((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim() === command;
    } catch {
      return false; // it has just ended
    }
  });

/** Runs a program in a terminal of its own, as a person sees it. */
export function terminal(command, env) {
  const tmux = (...args) => execFileSync('tmux', ['-S', '/tmp/tmux', '-f', '/dev/null', ...args], { encoding: 'utf8' });
  const set = Object.entries(env).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  tmux('new-session', '-d', '-x', '140', '-y', '50', '-c', project, ...set, command);
  tmux('set-option', '-g', 'remain-on-exit', 'on');
  return {
    screen: () => tmux('capture-pane', '-p'),
    key: (name) => tmux('send-keys', name),
    async type(text) {
      tmux('send-keys', '-l', text);
      await pause(1000);
      tmux('send-keys', 'Enter');
    },
  };
}

/** Leaves the screen in the log when a driver fails. */
export async function play(screen, story) {
  try {
    await story();
  } catch (error) {
    writeFileSync('/log/screen.txt', screen());
    console.error(screen());
    throw error;
  }
}
