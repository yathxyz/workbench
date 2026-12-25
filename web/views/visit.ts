// Which view is showing, and since when.
export let VIEW: ViewName = 'canvas';
export function setShownView(id: ViewName): void { VIEW = id; }
// Both switching presentations and retargeting within one supersede deferred focus.
export let viewNavigation = 0;
export function countViewNavigation(): number { return ++viewNavigation; }
// A visit starts when the owner asks, not when its asynchronous lookup finishes.
// Only allocate a controller for work that needs to observe the next visit.
let visit: AbortController | undefined;
export const currentVisit = () => (visit ??= new AbortController()).signal;
export function endVisit() { const previous = visit; visit = undefined; previous?.abort(); }
export function beginVisit() { endVisit(); return currentVisit(); }
export const advanceViewNavigation = () => { endVisit(); return countViewNavigation(); };
// User focus choices can supersede a deferred focus without changing views or targets.
export let viewFocusIntent = 0;
export const advanceViewFocusIntent = () => ++viewFocusIntent;
