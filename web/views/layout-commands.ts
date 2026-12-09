import { el } from '../core/dom';
import { viewCommands } from '../shell/view-commands';
import { toast } from '../shell/chrome';
import { cmd } from '../shell/palette';
import type { ViewContext } from './registry';
import { VIEW } from './switch';

const defaults = new Map<string, `wb-layout-${string}`>();

// A frame map, not a buffer mode: the same replica may have a canvas or ACP frame
// whose C-x keys must keep their ordinary Edwin meaning.
export function installLayoutKeys(L: EdwinLisp, Ed: EdwinApi) {
  const map = new Ed.Keymap('wb-editor-layout-map');
  L.set(map.name!, map);
  for (const [key, name] of defaults) L.call('define-key', [map, key, L.intern(name)]);
  const previous = Ed.hooks.stateMaps;
  Ed.hooks.stateMaps = buffer => {
    const maps = previous?.(buffer) ?? [];
    return VIEW === 'editor-layout' && Ed.E.frame?.root?.closest('.layout-text') && Ed.E.frame.buffer === buffer ? [map, ...maps] : maps;
  };
}

export function layoutCommand(ctx: ViewContext, id: string, label: string, action: (...args: number[]) => void | Promise<void>, key?: string, numberPrompt?: string) {
  const name = `wb-layout-${id}` as const;
  const execute = (...args: number[]) => {
    if (VIEW !== 'editor-layout') throw new Error('Open Editor layout first');
    return action(...args);
  };
  ctx.commands.register(name, label, execute, numberPrompt);
  if (key) defaults.set(key, name);
  const run = async (value?: number) => {
    // Same command body for native controls on deployments that do not serve Edwin.
    if (!viewCommands.ready && (!numberPrompt || value !== undefined)) await execute(...(value === undefined ? [] : [value]));
    else await ctx.commands.run(name, value);
  };
  cmd('Editor layout: ' + label, () => run(), key, () => VIEW === 'editor-layout' && (!numberPrompt || viewCommands.ready));
  return (value?: number) => { void run(value).catch(e => toast(e.message || String(e))); };
}

export function commandButton(label: string, run: () => void) {
  const button = el('button', 'tb', label); button.type = 'button'; button.onclick = () => run(); return button;
}
export interface SizeControl { wrapper: HTMLLabelElement; input: HTMLInputElement }

export function sizeControl(label: string, min: number, max: number, run: (value: number) => void): SizeControl {
  const wrapper = el('label', null, label + ' '), input = el('input');
  input.type = 'range'; input.min = String(min); input.max = String(max); input.setAttribute('aria-label', label);
  input.oninput = () => run(input.valueAsNumber);
  wrapper.append(input); return { wrapper, input };
}
