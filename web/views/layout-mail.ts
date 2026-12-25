import { clip, renderMailLinks } from '../cards/mail-links';
import { mountPreparedMail, type MailFrame, type PreparedMail } from '../cards/mail';
import { el, isolatedText, visibleControls } from '../core/dom';
import { VIEW } from './switch';

/** A message's headers as Edwin sends them: hostile one-line strings, shown as text only. */
export interface MailInfo { readonly subject: string; readonly from: string; readonly date: string; readonly messageId: string }
export const MAIL_INFO_TEXT = 1024;   // code units of each value; Edwin cuts a longer one to it
const INFO_SHOWN = 300, LABEL_SHOWN = 60;

export const mailLabel = (info: MailInfo): string => 'Mail: ' + (visibleControls(clip(info.subject, LABEL_SHOWN)) || '(no subject)');

// One HTML part in an Editor layout tab. It lives in memory only: never in the board, the
// artifact store or device state, and a reload closes it.
export class LayoutMail {
  readonly element = el('div', 'layout-content layout-mail');
  readonly info: MailInfo;
  private mail?: PreparedMail;
  private pane?: MailFrame;
  private life = new AbortController();
  private shown = false;

  constructor(mail: PreparedMail, info: MailInfo) {
    this.mail = mail; this.info = info;
  }
  private mount(mail: PreparedMail) {
    const { subject, from, date, messageId } = this.info;
    const head = el('header', 'mail-head'), fields = el('dl', 'mail-info');
    const label = el('p', 'mail-label', 'HTML from this message');
    // Beside the fields, which scroll when they do not fit.
    if (from.length >= MAIL_INFO_TEXT) label.append(el('strong', null, 'The sender is very long: its end may be missing.'));
    head.append(label, fields);
    for (const [name, value] of [['From', from], ['Subject', subject], ['Date', date], ['Message ID', messageId]]) {
      if (!value) continue;
      // The sender is shown whole: the real address stands behind the name, at the end.
      const dd = el('dd'); dd.append(isolatedText(name === 'From' ? value : clip(value, INFO_SHOWN)));
      fields.append(el('dt', null, name), dd);
    }
    const body = el('div', 'mail-body'), holder = el('div', 'mail-holder'), links = el('aside', 'mail-links');
    const heading = el('h4'), list = el('ol');
    links.setAttribute('aria-label', 'Links in this message');
    links.append(heading, list); body.append(holder, links);
    this.element.replaceChildren(head, body);
    // Keep the frame, not the targets' elements: the rows hold strings only.
    const { targets, focus, close } = mountPreparedMail(holder, mail);
    this.pane = { focus, close };
    renderMailLinks(heading, list, targets, {
      source: () => ({ kind: 'Message', name: subject, id: messageId }),
      permitted: () => this.shown && VIEW === 'editor-layout' && this.element.isConnected && !this.element.closest('[hidden], [inert]'),
      life: () => this.life.signal,
    });
  }
  show() {
    this.shown = true;
    if (this.life.signal.aborted) this.life = new AbortController();
    if (this.mail) { const mail = this.mail; this.mail = undefined; this.mount(mail); }
  }
  hide() { this.shown = false; this.life.abort(); }
  focus() { this.pane?.focus(); }
  close() {
    this.hide(); this.mail = undefined;
    this.pane?.close(); this.pane = undefined;
    this.element.replaceChildren();
  }
}
