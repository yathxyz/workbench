// The local flake check supplies a fresh HOME, a private build sandbox and an overall deadline.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { on, once } from 'node:events';
import { readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Page } from 'playwright-core';

const [launcher, state] = process.argv.slice(2);
const args = ['--state-dir', state, '--port', '0'];
for (const address of ['192.0.2.1', '0.0.0.0']) {
  const refused = spawnSync(launcher, [...args, '--listen-address', address], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(refused.error);
  assert.ok(refused.status !== null && refused.status > 0, `launcher must refuse ${address}`);
  assert.match(refused.stderr, /loopback|--listen-address/i);
  assert.equal(refused.stdout, '', 'must not announce a listening URL');
}

async function exercise(page: Page, url: string) {
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => console.error(error));
  await page.goto(url);
  await page.locator('body[data-view="canvas"] #toggle-new').click();
  await page.getByRole('button', { name: 'Shell', exact: true }).click();
  const card = page.locator('.node.k-term.active'), choice = page.locator('#pal-list .pi.sel:visible');
  await card.or(choice).first().waitFor();
  if (await choice.isVisible()) await choice.click(); // When there is a shell picker, use its default.
  const rows = card.locator('.xterm-rows');
  await rows.filter({ hasText: /\S/ }).waitFor(); // The shell has printed its first prompt.
  await card.locator('.xterm-helper-textarea').focus();
  const filename = 'local-check.txt';
  await page.keyboard.type(`printf local-note > "$HOME/${filename}" && echo local-pty-$((6*7))`);
  await page.keyboard.press('Enter');
  await rows.filter({ hasText: 'local-pty-42' }).waitFor(); // Cannot match the echoed command.

  for (const [id, title] of [['ranger', 'Navigator'], ['graph', 'Graph'], ['outline', 'Outline'], ['editor-layout', 'Editor layout']]) {
    await page.locator('#view-name').click();
    await page.locator(`#pal-list [data-command="wb-view-${id}"]`).click();
    await page.getByRole('region', { name: title, exact: true }).waitFor();
  }
  const layout = page.getByRole('region', { name: 'Editor layout' });
  const files = layout.getByRole('navigation', { name: 'Files' });
  await files.getByRole('button', { name: 'Places', exact: true }).click();
  await files.getByRole('button', { name: '~ files', exact: true }).click();
  await files.getByRole('button', { name: filename, exact: true }).click();
  const frame = layout.getByRole('tabpanel').locator('.edwin-frame');
  const line = frame.locator('.ln'), expected = 'local-note-edited';
  await line.filter({ hasText: 'local-note' }).waitFor();

  // Watch the directory, not the inode: Edwin saves by rename. Subscribe before typing so a
  // fast save can't race the waiter, and reload only once the real edit has reached disk.
  const home = process.env.HOME!, watcher = watch(home), changes = on(watcher, 'change');
  try {
    await frame.locator('textarea').focus();
    await page.keyboard.press('Shift+A'); // Evil: append to the line.
    await page.keyboard.type('-edited');
    await page.keyboard.press('Escape');
    await line.filter({ hasText: expected }).waitFor();
    // Edwin autosaves notes, not an ordinary file in the user's home.
    await page.keyboard.press('Control+x');
    await page.keyboard.press('Control+s');
    for await (const [, name] of changes) {
      if (name === filename && readFileSync(join(home, filename), 'utf8').includes(expected)) break;
    }
  } finally { watcher.close(); }

  await page.reload();
  await layout.getByRole('tab', { name: new RegExp(`${filename.replace('.', '\\.')}$`), selected: true }).waitFor();
  await line.filter({ hasText: expected }).waitFor();
}

const { chromium } = await import(process.env.WB_PLAYWRIGHT!) as typeof import('playwright-core');
const child = spawn(launcher, args, { stdio: ['ignore', 'pipe', 'inherit'] });
const done = once(child, 'close');
try {
  const [url] = await Promise.race([
    once(createInterface({ input: child.stdout }), 'line'),
    done.then(([code, signal]) => { throw Error(`launcher exited before announcing a URL (${signal ?? code})`); }),
  ]);
  assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/);
  const browser = await chromium.launch();
  try {
    // Leave room for the live terminal in the initial fit of the seeded canvas (not its far-zoom snapshot).
    const page = await browser.newPage({ viewport: { width: 2560, height: 1080 }, reducedMotion: 'reduce' });
    await exercise(page, url);
  } finally { await browser.close(); }
} finally { child.kill('SIGTERM'); await done; }
