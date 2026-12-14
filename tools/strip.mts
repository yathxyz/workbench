// Build the same classic scripts for a checkout and nix/web.nix.
//   WB_EDWIN_WEB_ROOT=EDWIN_WEB node tools/strip.mts --web WEB OUT
// The pinned esbuild CLI bundles app.ts to app.js. The other entry points stay independent:
// bridge.js is injected as text, and sw.js is a worker.
//
// For the unbundled scripts Node's stripper preserves every source line and column.
// It accepts erasable syntax only (the configs set
// erasableSyntaxOnly), so a construct that would need code generation fails here instead of changing the program.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function strip(src: string, file: string): string {
  try { return stripTypeScriptTypes(src, { mode: 'strip' }); } catch (e) { throw new Error(`${file}: ${e.message}`); }
}

const SKIP = (f: string) => f.endsWith('.d.ts') || /^tsconfig.*\.json$/.test(f);
const ESBUILD = fileURLToPath(new URL('./node_modules/esbuild/bin/esbuild', import.meta.url));

function bundleApp(webDir: string, dst: string): void {
  const args = ['app.ts', '--bundle', '--format=iife', '--platform=browser', '--target=esnext', '--sourcemap=linked', `--outfile=${path.resolve(dst)}`];
  // On Windows bin/esbuild is a Node launcher, not directly executable.
  if (process.platform === 'win32') execFileSync(process.execPath, [ESBUILD, ...args], { cwd: webDir, stdio: 'inherit' });
  else execFileSync(ESBUILD, args, { cwd: webDir, stdio: 'inherit' });

  // esbuild names sources relative to its output, which can be anywhere. Keep the
  // embedded source texts and their indices; give them stable, web-relative URLs.
  const mapPath = `${dst}.map`;
  const map = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as { sources: string[] };
  const base = pathToFileURL(mapPath);
  const root = pathToFileURL(fs.realpathSync(webDir)).pathname;
  map.sources = map.sources.map(src => path.posix.relative(root, new URL(src, base).pathname));
  fs.writeFileSync(mapPath, JSON.stringify(map) + '\n');
}

export function stripWeb(webDir: string, out: string): string[] {
  const written: string[] = [];
  fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(webDir)) {
    const src = path.join(webDir, f);
    if (SKIP(f) || !fs.statSync(src).isFile()) continue;
    if (f.endsWith('.ts')) {
      const dst = path.join(out, f.slice(0, -3) + '.js');
      if (f === 'app.ts') {
        bundleApp(webDir, dst);
        written.push(`${dst}.map`);
      } else fs.writeFileSync(dst, strip(fs.readFileSync(src, 'utf8'), src));
      written.push(dst);
    } else fs.copyFileSync(src, path.join(out, f));
  }
  return written;
}

function copyEdwin(webRoot: string, out: string): void {
  const dst = path.join(out, 'vendor', 'edwin');
  const { files, scm } = JSON.parse(fs.readFileSync(path.join(webRoot, 'manifest.json'), 'utf8')) as { files: string[]; scm: string[] };
  const assets = new Set(['manifest.json']);
  for (const file of [...files, ...scm]) {
    assets.add(file);
    // Edwin's versioned modules have their own licenses (notmuch is GPL, not MIT).
    const module = /^(modules\/[^/]+\/[^/]+)\//.exec(file);
    if (module) assets.add(`${module[1]}/LICENSE`);
  }
  for (const file of assets) {
    const target = path.join(dst, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(webRoot, file), target);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.removeAllListeners('warning'); // stripTypeScriptTypes is experimental in Node 24 and says so on every run
  const args = process.argv.slice(2);
  const edwin = process.env.WB_EDWIN_WEB_ROOT;
  if (args[0] === '--web' && args.length === 3 && edwin) {
    stripWeb(args[1], args[2]);
    copyEdwin(edwin, args[2]);
  } else {
    console.error('usage: WB_EDWIN_WEB_ROOT=EDWIN_WEB node tools/strip.mts --web WEB OUT');
    process.exitCode = 2;
  }
}
