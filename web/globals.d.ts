// What the page's scripts find on window besides the DOM: the vendored bundle (tools/vendor-entry.js, global V),
// and the debug surface the browser suites drive.
// Types only: nothing here reaches the browser.

type Vendor = typeof import('../tools/vendor-entry.js');

interface Window {
  V: Vendor;
  wb?: { use(name: string): Promise<unknown> }; // the artifact runtime: web/bridge.ts, defined in artifact frames only, never on the board page
  __canvas: Record<string, any>; // any: the suites' debug surface; each entry is typed where app.ts defines it
  __perf?: Record<string, any>; // any: the perf suite's counters, read only by tests/perf.mts
}

/* The page clears timers it may never have set: lib.dom's clearTimeout takes undefined but not null, which the browser accepts too. */
declare function clearTimeout(id: number | null | undefined): void;
declare function clearInterval(id: number | null | undefined): void;
