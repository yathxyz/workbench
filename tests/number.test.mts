// The page and the server read a session's number alike: number/said.json is the table of both.
// Run: node --test tests/number.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// By a computed name: tsc takes the page's modules for CommonJS here.
const { readNumber } = await import(new URL('../web/core/number.ts', import.meta.url).href) as { readNumber(said: string): string | null };
const said: [string, string | null][] = JSON.parse(readFileSync(new URL('../crates/wb-web/src/number/said.json', import.meta.url), 'utf8'));

test('a number is read as written and as spoken, and nothing else is', () => {
  for (const [text, written] of said) assert.equal(readNumber(text), written, JSON.stringify(text));
});
