import { INFO } from '../board/rpc';
import { jumpNode } from '../canvas/nodes';
import { pdfFromPath } from '../cards/pdf';
import { el } from '../core/dom';
import { nodeList } from '../core/state';
import { appPath } from '../core/urls';
import { openView } from './switch';
import { VIEW } from './visit';

// A Navigator file target selects a row; it doesn't open the document.
export function fileView(origin = VIEW): 'editor' | 'editor-layout' {
  return origin === 'editor' ? 'editor' : 'editor-layout';
}

export function followFile(path: string, line?: number, origin = VIEW): Promise<boolean> {
  if (/\.pdf$/i.test(path)) return Promise.resolve(followPdf(path));
  const target: JsonObject = { kind: 'file', path };
  if (line !== undefined && Number.isSafeInteger(line) && line > 0) target.line = line;
  return openView(fileView(origin), target).then(() => true, () => false);
}

function followPdf(path: string): boolean {
  if (!/^(?:\/|~\/)/.test(path) && INFO?.notes) path = INFO.notes.replace(/\/$/, '') + '/' + path;
  const existing = nodeList().find(n => n.kind === 'pdf' && n.path === path);
  if (existing) { jumpNode(existing); return true; }
  // The host serves PDFs as downloads. The board's PDF reader is a card, so
  // offer that separately rather than silently placing one when browsing.
  const dialog = el('dialog', 'tk-dialog');
  dialog.setAttribute('aria-label', 'Open PDF');
  const download = el('a', 'tb', 'Download PDF');
  download.href = appPath('/api/raw?path=' + encodeURIComponent(path));
  const add = el('button', 'tb', 'Add PDF to canvas');
  const cancel = el('button', 'tb', 'Cancel'); cancel.autofocus = true;
  add.onclick = () => { dialog.close(); pdfFromPath(path); };
  cancel.onclick = () => dialog.close();
  download.onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.append(el('h3', '', 'Open PDF'), el('p', '', path), download, ' ', add, ' ', cancel);
  document.body.append(dialog); dialog.showModal();
  return false;
}
