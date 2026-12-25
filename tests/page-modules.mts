// Lets a test load modules of the page in Node: import this file, then the module by a computed name.
import { registerHooks } from 'node:module';

// The page's imports leave the extension out; the bundler finds the file.
registerHooks({ resolve: (name, context, next) => next(/^\.\.?\//.test(name) && !/\.m?ts$/.test(name) ? name + '.ts' : name, context) });
// What core/dom.ts asks of the browser as it loads.
Object.assign(globalThis, { window: {}, matchMedia: () => ({ matches: false }) });
