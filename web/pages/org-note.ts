// Edwin 0.9 visits Org files as text. Read only the two structures Workbench
// navigates; editing, discovery and the daemon's index remain Edwin's concern.
export const isOrgFile = (b: EdwinBuffer) => b.shared && typeof b.meta.file === 'string' && /\.org$/i.test(b.meta.file);

type Rope = EdwinBuffer['rope'];
const bol = (r: Rope, p: number) => p > 0 ? r.lastIndexOf('\n', p - 1) + 1 : 0;
const eol = (r: Rope, p: number) => { const n = r.indexOf('\n', p); return n < 0 ? r.length : n; };

export function orgLinkAt(b: EdwinBuffer, point: number): string | undefined {
  const r = b.rope, start = bol(r, point), line = r.slice(start, eol(r, point)), col = point - start;
  for (const match of line.matchAll(/\[\[([^\]\n]+)\](?:\[[^\]\n]*\])?\]|<(https?:\/\/[^>\n]+)>|\b(https?:\/\/[^\s<>\]]+)/g)) {
    if (match.index > col) break;
    if (col < match.index + match[0].length) return match[1] ?? match[2] ?? match[3];
  }
}

// A property belongs to the drawer immediately below a heading (optionally
// after its planning line), or at the very beginning of the file. A sibling's
// drawer, or :ID: text elsewhere in the entry, is not an identifier at point.
function drawerId(r: Rope, start: number, heading: boolean): string | null {
  let end = eol(r, start), line = r.slice(start, end);
  if (heading && /^\s*(?:SCHEDULED|DEADLINE|CLOSED):/.test(line)) {
    start = end + 1; end = eol(r, start); line = r.slice(start, end);
  }
  if (!/^\s*:PROPERTIES:\s*$/i.test(line)) return null;
  while (end < r.length) {
    start = end + 1; end = eol(r, start); line = r.slice(start, end);
    if (/^\s*:END:\s*$/i.test(line) || /^\*+[ \t]/.test(line)) break;
    const id = /^\s*:ID:\s+(\S+)\s*$/i.exec(line);
    if (id) return id[1];
  }
  return null;
}

export function orgIdAt(b: EdwinBuffer, point: number): string | null {
  const r = b.rope;
  let level = Infinity;
  for (let start = bol(r, point);;) {
    if (r.slice(start, start + 1) === '*') {
      const end = eol(r, start), stars = /^(\*+)[ \t]/.exec(r.slice(start, end));
      if (stars && stars[1].length < level) {
        const id = drawerId(r, end + 1, true);
        if (id) return id;
        level = stars[1].length;
        if (level === 1) break;
      }
    }
    if (!start) break;
    start = start < 2 ? 0 : r.lastIndexOf('\n*', start - 2) + 1;
  }
  return drawerId(r, 0, false);
}
