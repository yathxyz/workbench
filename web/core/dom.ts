export const V = window.V;
export const HDR = 30, GRID = 200, LOD_Z = 0.45;
export const MONO = '"JetBrainsMono Nerd Font Mono", "JetBrains Mono", ui-monospace, monospace';

// ------------------------------------------------------------------ utilities
export const $ = <E extends Element = HTMLElement>(s: string, r: ParentNode = document): E | null => r.querySelector<E>(s);
export const $$ = <E extends Element = HTMLElement>(s: string, r: ParentNode = document): E[] => [...r.querySelectorAll<E>(s)];
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string | null, text?: string | number | null): HTMLElementTagNameMap[K] { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text as string; return e; }   // text only: markup goes through innerHTML at the few static sites
// Keep control codes and directional overrides visible in host security UI.
export const visibleControls = (text: string): string => text.replace(/[\\\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/g,
  ch => ch === '\\' ? '\\\\' : '\\u' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
export function isolatedText(text: string, dir = 'auto'): HTMLElement {
  const field = el('bdi', null, visibleControls(text)); field.dir = dir; return field;
}
// Clipboard events are separate from keydown. A host prompt owns them even when its
// focused control is a button; don't read, write or mutate a background selection.
export function clipboardHeld(owner?: HTMLElement): boolean {
  if ($('dialog:modal') || $$('.overlay:not([hidden])').some(box => box !== owner)) return true;
  for (const panel of document.querySelectorAll<HTMLElement>('.ag-perm')) {
    if (!panel.closest('[inert]') && panel.checkVisibility({ visibilityProperty: true })) return true;
  }
  return false;
}
export function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs?: Record<string, string | number>): SVGElementTagNameMap[K] { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in attrs || {}) e.setAttribute(k, attrs![k] as string); return e; }
export const uid: (p: string) => string = p => p + Math.random().toString(36).slice(2, 9);
// Process/operation IDs need entropy, not the secure-context-only randomUUID API.
export const randomId = (): string => crypto.getRandomValues(new Uint8Array(16)).toHex();
export const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
export const hhmm: (t: number) => string = t => new Date(t).toTimeString().slice(0, 5);
export const cssVar: (n: string) => string = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
export const store = {
  get(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string): void { try { localStorage.setItem(k, v); } catch {} },
};
const motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
export let reduceMotion = motionQuery.matches;
// Motion tokens (R5), the same three as style.css: fades and hovers, panels and small moves, the camera and layout.
export const MOTION = { fast: 120, mid: 200, slow: 320 };

export function registerDom(): void {
  motionQuery.addEventListener?.('change', e => { reduceMotion = e.matches; });
}
