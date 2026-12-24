// The lines of A and B in order, '=' in both, '-' only in A, '+' only in B: common beginning and end trimmed, a longest
// common subsequence over the middle when it is small enough.
export function lineOps(a: string[], b: string[]): ['=' | '-' | '+', string][] {
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0; while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const am = a.slice(p, a.length - s), bm = b.slice(p, b.length - s), m = am.length, n = bm.length;
  const ops: ['=' | '-' | '+', string][] = a.slice(0, p).map(x => ['=', x]);
  if (m * n <= 1e6) {
    const T = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) T[i][j] = am[i] === bm[j] ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
    let i = 0, j = 0;
    while (i < m && j < n) { if (am[i] === bm[j]) { ops.push(['=', am[i]]); i++; j++; } else if (T[i + 1][j] >= T[i][j + 1]) ops.push(['-', am[i++]]); else ops.push(['+', bm[j++]]); }
    while (i < m) ops.push(['-', am[i++]]);
    while (j < n) ops.push(['+', bm[j++]]);
  } else { for (const x of am) ops.push(['-', x]); for (const x of bm) ops.push(['+', x]); }
  for (const x of a.slice(a.length - s)) ops.push(['=', x]);
  return ops;
}
