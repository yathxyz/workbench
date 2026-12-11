import { frFinderBuffer, frPinBuffer } from '../pages/edwin';
import { fileView } from './file-links';
import type { ViewContext } from './registry';
import { currentVisit } from './switch';

// Only the freshly allocated request carries this visit, never its JSON spelling.
// A normal file visit (including one restored from device state) has no hit.
interface Selection { buffer: EdwinBuffer; id: string; version: number; pos?: number }
const pending = new WeakMap<object, Selection>();
export async function openCheckedFile(ctx: ViewContext, buffer: EdwinBuffer, version: number, pos?: number) {
  const target = { kind: 'file', path: buffer.id };
  pending.set(target, { buffer, id: buffer.id, version, pos });
  // Hiding the source can release the last frame before the receiver attaches.
  const release = frPinBuffer(buffer);
  try { await ctx.open(fileView(), target); }
  finally { pending.delete(target); release(); }
}

// Once delivered, the tab is ordinary editable text. Keep a parked search
// point only for that replica; once the user moves or edits, it's their point.
export interface SearchPoint { owner: WeakRef<EdwinBuffer>; pos: number; version: number }
export function stillAtSearchPoint(point: SearchPoint, frame: EdwinFrame) {
  return point.owner.deref() === frame.buffer && point.version === frame.buffer.ver && point.pos === frame.point();
}
export interface CheckedFile {
  buffer: EdwinBuffer;
  check(frame?: EdwinFrame): void;
  jump(frame: EdwinFrame): SearchPoint | undefined;
}
export function checkedFile(request: object): CheckedFile | undefined {
  const hit = pending.get(request);
  if (!hit) return;
  const life = currentVisit(), { buffer, id, version, pos } = hit;
  const check = (frame?: EdwinFrame) => {
    life.throwIfAborted();
    if (!buffer.shared || buffer.id !== id || !window.Ed.E.buffers.includes(buffer) || !frFinderBuffer(buffer) || frame && frame.buffer !== buffer)
      throw new Error('The selected file closed or changed identity. Choose again.');
    if (buffer.ver !== version) throw new Error('The file changed since the search. Search again.');
    if (buffer.meta.readOnly) throw new Error('edwind has the selected file read-only.');
  };
  return { buffer, check, jump(frame) {
    check(frame);
    if (pos !== undefined) { frame.setPoint(pos); return { owner: new WeakRef(buffer), pos, version }; }
  } };
}
