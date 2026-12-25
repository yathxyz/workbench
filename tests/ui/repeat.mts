// The end of a run. A whole run repeats each failed section alone, once, by the command that runs chosen sections: a new
// browser against a new server. Passing alone is a hint that the machine was busy and no proof of it, so such a section
// does not fail the check but is named, with its first failure, at the very end.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import readline from 'node:readline';
import { ROOT, TMP, outside, runs, skips, type FileRun } from './shared.mts';

const MOST = 10;   // more failures than this have a common cause, which repeats would only hide

/* Why the repeat does not clear the section; '' when it does. */
async function repeat(run: FileRun, arg: string): Promise<string> {
  console.log(`\nRepeating ${run.name} alone`);
  const child = spawn(process.execPath, [process.argv[1], ROOT!, arg], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, WB_UI_SHOTS: path.join(process.env.WB_UI_SHOTS || TMP, 'repeat') },
  });
  const done = once(child, 'close'), ok = new Map<string, number>();
  for await (const line of readline.createInterface({ input: child.stdout })) {
    console.log('  | ' + line);
    if (line.startsWith('ok   ')) ok.set(line.slice(5), (ok.get(line.slice(5)) ?? 0) + 1);
  }
  if ((await done)[0] !== 0) return 'failed again when repeated alone';
  const missed = [...run.checks].filter(([name, times]) => (ok.get(name) ?? 0) < times).map(([name]) => name);
  return missed.length ? `cannot be judged alone, where it passed without these checks: ${missed.join('; ')}` : '';
}

const short = (run: FileRun) => run.name.match(/^\d{4}(?=-)/)?.[0] ?? run.name;
function list(run: FileRun, why = '') {
  console.log(`  ${run.name}${why && ': ' + why}`);
  for (const text of run.failed) console.log((text.length > 800 ? text.slice(0, 800) + ' … (whole above)' : text).replace(/^/gm, '      '));
}

/* Prints the three lists and gives the exit status. `argFor` names a file on the command line; without it nothing is repeated. */
export async function finish(argFor?: (name: string) => string): Promise<number> {
  const failed = runs.filter(run => run.failed.length), blocking: [FileRun, string][] = [], cleared: FileRun[] = [];
  const no = !argFor ? 'this run repeats nothing' : outside.failed.length ? 'something failed outside the sections'
    : skips.length ? 'checks were skipped' : failed.length > MOST ? `more than ${MOST} failed` : '';
  for (const run of failed) {
    const why = no ? 'not repeated, ' + no : run.needs.size ? 'cannot run alone, it needs ' + [...run.needs].join(', ')
      : await repeat(run, argFor!(run.name));
    if (why) blocking.push([run, why]); else cleared.push(run);
  }
  const passed = runs.filter(run => !run.failed.length);
  console.log(`\n=== Passed: ${passed.length}\n  ${passed.map(short).join(' ')}`);
  console.log(`\n=== Failed twice, or failed and not repeated (this fails the check): ${blocking.length}`);
  for (const [run, why] of blocking) list(run, why);
  if (outside.failed.length) list(outside);
  if (skips.length) console.log(`  skipped: ${skips.join('; ')}`);
  console.log(`\n=== FAILED ONCE, passed when repeated alone (this does not fail the check, but has to be looked at): ${cleared.length}`);
  for (const run of cleared) list(run);
  const bad = [...blocking.map(([run]) => short(run)), ...outside.failed.length ? [outside.name] : [], ...skips.length ? ['skipped checks'] : []];
  const names = cleared.map(short).join(', ');
  console.log(`\nRESULT: ${bad.length ? `FAILED: ${bad.join(', ')}${names && `; passed only when repeated: ${names}`}` : names ? `passed, BUT ONLY WHEN REPEATED: ${names}` : 'passed'}`);
  return bad.length ? 1 : 0;
}
