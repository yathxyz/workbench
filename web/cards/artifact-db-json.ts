// An artifact can store a small document collection, not fill the 32 MiB board or db PUT.
const DOC_BYTES = 64 << 10;
const STORE_BYTES = 256 << 10;
const STORE_RECORDS = 256;
const PATH_BYTES = 512;
const DOC_VALUES = 4096;
const DOC_DEPTH = 32; // leaves room for the surrounding board under serde_json's recursion limit

type DbRecord = Record<string, unknown>;
const reserved = (k: string) => k === '__proto__' || k === 'constructor' || k === 'prototype';

export function dbDocument(value: unknown): value is DbRecord {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Size of a quoted string in JSON UTF-8, without allocating an escaped string or byte buffer.
// Reject lone surrogates: JSON.stringify escapes them, but serde_json will not accept them.
function stringBytes(value: string, limit: number): number {
  let bytes = value.length + 2;
  if (bytes > limit) return -1;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 34 || c === 92) bytes++;
    else if (c < 32) bytes += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 1 : 5;
    else if (c < 0x80) continue;
    else if (c < 0x800) bytes++;
    else if (c < 0xd800 || c > 0xdfff) bytes += 2;
    else {
      if (c >= 0xdc00) return -1;
      const low = value.charCodeAt(++i);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return -1;
      bytes += 2;
    }
    if (bytes > limit) return -1;
  }
  return bytes;
}

export function dbWritePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > PATH_BYTES || stringBytes(value, PATH_BYTES + 2) < 0) return null;
  const path = value.replace(/^\/+|\/+$/g, '');
  const parts = path.split('/');
  return parts.length % 2 || parts.some(p => !p || reserved(p)) ? null : path;
}

// Count the complete JSON value, optionally overlaying a shallow patch on the root record.
// This measures a merge before allocating it, and charges repeated references each time they serialize.
export function dbJsonSize(value: unknown, patch?: DbRecord, limit = DOC_BYTES): number {
  let left = limit, values = DOC_VALUES;
  const ancestors = new Set<object>();
  const spend = (n: number) => n >= 0 && (left -= n) >= 0;

  function fields(record: DbRecord, depth: number, comma: boolean, omit?: DbRecord): boolean | null {
    for (const k in record) {
      if (!Object.hasOwn(record, k) || (omit && Object.hasOwn(omit, k))) continue;
      if (reserved(k) || !spend(comma ? 2 : 1) || !spend(stringBytes(k, left)) || !walk(record[k], depth)) return null;
      comma = true;
    }
    return comma;
  }

  function walk(v: unknown, depth: number, overlay?: DbRecord): boolean {
    if (depth > DOC_DEPTH || values-- <= 0 || left <= 0) return false;
    if (v === null) return spend(4);
    if (typeof v === 'string') return spend(stringBytes(v, left));
    if (typeof v === 'boolean') return spend(v ? 4 : 5);
    if (typeof v === 'number') return Number.isFinite(v) && spend(String(v).length);
    const array = Array.isArray(v);
    if ((!array && !dbDocument(v)) || ancestors.has(v) || !spend(2)) return false;
    ancestors.add(v);
    if (array) {
      if (v.length > values || (v.length && 2 * v.length - 1 > left) || !spend(Math.max(0, v.length - 1))) return false;
      let i = 0;
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        if (k !== String(i) || !walk(v[i++], depth + 1)) return false;
      }
      if (i !== v.length) return false; // sparse arrays and extra properties do not round-trip as JSON
    } else {
      const comma = fields(v, depth + 1, false, overlay);
      if (comma === null || (overlay && fields(overlay, depth + 1, comma) === null)) return false;
    }
    ancestors.delete(v);
    return true;
  }

  return walk(value, 0, patch) ? limit - left : -1;
}

// Host-side writes replace whole values. Cache measurements of previously checked records, not the
// aggregate: the path key, wrappers, delimiters and record count all belong to the current store.
const measured = new WeakMap<object, number>();
export function dbFits(docs: DbRecord, path: string, size: number): boolean {
  let left = STORE_BYTES - '{"docs":{}}'.length - stringBytes(path, PATH_BYTES + 2) - 1 - size;
  let count = 1;
  for (const p in docs) {
    if (!Object.hasOwn(docs, p) || p === path) continue;
    if (++count > STORE_RECORDS) return false;
    const key = stringBytes(p, left - 2);
    if (key < 0) return false;
    left -= key + 2;
    const value = docs[p];
    const obj = value !== null && typeof value === 'object' ? value : null;
    const bytes = (obj ? measured.get(obj) : undefined) ?? dbJsonSize(value, undefined, left);
    if (bytes < 0 || bytes > left) return false;
    if (obj) measured.set(obj, bytes);
    left -= bytes;
  }
  return true;
}
