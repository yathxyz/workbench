import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import type { Browser, Frame, FrameLocator, Locator, Page } from 'playwright-core';

// Types only: the globals the checks set in the page, and the artifact runtime's `wb` inside artifact frames.
declare global { interface Window { __got: number; __cm: boolean[]; __rcCam: Cam; __pastes: number; __xss?: number; __n56: Element | null; __n62menus: number; __n32?: number; __xss31?: number } }
declare global { const wb: { use(name: string): Promise<any> }; }   // any: each capability's namespace has its own shape (web/bridge.ts)

export const ROOT = process.argv[2] || process.env.WB_WEB_ROOT, HARNESS = process.env.WB_HARNESS!;
export const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ui-'));

// A per-run destination that cannot resolve in public DNS. Fulfill web-card
// navigations inside Playwright, including those from another tab adopting the card.
export const webFixtureHost = `${path.basename(TMP).toLowerCase()}.invalid`;
export const serveWebFixture = (p: Page, url: string) => p.context().route(url, route =>
  route.fulfill({ contentType: 'text/html', body: '<title>Web card fixture</title>' }));

// The shell owns the outer .art-frame; only its nested .art-content runs the artifact.
export function artifactContent(outer: Locator): FrameLocator {
  return outer.contentFrame().frameLocator('iframe.art-content');
}
export async function artifactFrame(outer: Locator): Promise<Frame> {
  return (await (await artifactContent(outer).owner().elementHandle()).contentFrame())!;
}

/* What one file of the suite did: the checks it ran and how often, the printed failures, and the earlier files whose `state` it read. */
export class FileRun {
  checks = new Map<string, number>(); failed: string[] = []; needs = new Set<string>();
  readonly name: string;
  constructor(name: string) { this.name = name; }
}
export const runs: FileRun[] = [], outside = new FileRun('outside the sections');
let current: FileRun | undefined;

// Values passed from earlier checks, in run order.
class UiState {
  browser!: Browser;
  A!: Page;
  T!: Page;
  tid!: string | null;
  pid0: number | undefined;
  AP: Page = null!;
  AID: string = null!;
  STUB = false;
  STUCK = false;
  RECONNECT = false;
}
// A file that reads what an earlier one set cannot be repeated alone, so each read is noted.
const setBy = new Map<PropertyKey, string>();
export const state = new Proxy(new UiState(), {
  get(values, key) {
    const from = setBy.get(key);
    if (from && from !== current?.name) current?.needs.add(from);
    return Reflect.get(values, key);
  },
  set(values, key, value) {
    if (current) setBy.set(key, current.name);
    return Reflect.set(values, key, value);
  },
});
/* For a section that needs something earlier sections left which is not in `state`. */
export const needsEarlier = (what: string): void => { current?.needs.add(what); };

export const skips: string[] = [];
/* A failure that has no passing form, such as a throw. Where there is one, use `check`: a repeat must then run it. */
export const fail = (name: string, info: unknown = '', run = current ?? outside): void => { const text = format('FAIL ' + name, info); console.log(text); run.failed.push(text); };
export const check = (name: string, ok: unknown, info: unknown = ''): void => { current?.checks.set(name, (current.checks.get(name) ?? 0) + 1); if (ok) console.log('ok   ' + name); else fail(name, info); };
export const skip = (name: string, why: string): void => { console.log('skip ' + name + ': ' + why); skips.push(name); };
export const sleep = (ms: number): Promise<void> => new Promise<void>(r => setTimeout(r, ms));
/* What `f` gives once it is true, or its last answer after `ms` on a quiet machine. A check may run beside other
   work that makes the page several times slower, and no check waits for something that is not to come, so the
   real limit is four times that: it only ends a hang. */
export const until = async <T,>(f: () => T | PromiseLike<T>, ms = 10000, step = 100): Promise<T | undefined> => { const end = Date.now() + 4 * ms; for (;;) { let v: T | undefined; try { v = await f(); } catch {} if (v || Date.now() > end) return v; await sleep(step); } };

export const errors: string[] = [];
export const watchErrors = (p: import('playwright-core').Page): void => {
  p.on('crash', () => errors.push('a page crashed: ' + p.url()));
  p.on('pageerror', e => errors.push(String(e.stack || e)));
  p.on('console', m => { if (m.type() === 'error') { const loc = m.location(); errors.push(`console: ${m.text()}\n    at ${loc.url || p.url()}:${loc.lineNumber + 1}:${loc.columnNumber + 1}`); } });
};

// One failing step must not hide the checks after it (30 §10.1).
export async function section<T>(name: string, f: () => T) {
  const run = current ?? outside;   // which may be over when `f` throws, if nobody waited for it
  try { return await f(); }
  catch (e) { threw(name, e, run); }
}
const threw = (name: string, e: unknown, run?: FileRun) => fail(name + ' (threw)', e instanceof Error ? e.stack : String(e), run);

export function sectionFiles(directory: URL): URL[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const sections = new Set(entries.filter(e => e.isFile() && /^\d{4}-.+\.mts$/.test(e.name)).map(e => e.name));
  for (const entry of entries) {
    const { name } = entry;
    if (sections.has(name) || /~$|^\.#|^\..*\.swp$/.test(name)) continue;
    if (entry.isFile() && name === 'fixtures.mts') continue;
    if (entry.isDirectory() && sections.has(name + '.mts')) continue; // steps beside their section module
    fail(`unexpected section entry: ${name}`);
  }
  const names = [...sections].sort();
  for (let i = 1; i < names.length; i++) {
    const prefix = names[i].slice(0, 4);
    if (names[i - 1].startsWith(prefix)) fail(`duplicate section prefix ${prefix}: ${names[i - 1]}, ${names[i]}`);
  }
  return names.map(name => new URL(encodeURIComponent(name), directory));
}

export async function loadSection(file: URL) {
  const name = path.basename(fileURLToPath(file)), outer = current;
  current ??= new FileRun(name);
  try { return await import(file.href); }
  catch (e) {
    // A file that does not load is no failure of its checks, and a repeat cannot help it.
    if (e instanceof SyntaxError || e?.code === 'ERR_MODULE_NOT_FOUND') current = undefined;
    threw(name, e);
  } finally {
    if (current && !outer) runs.push(current);
    current = outer;
  }
}

export function shot(page: Page, name: string) {
  return page.screenshot({ path: path.join(process.env.WB_UI_SHOTS || TMP, name + '.png') });
}
