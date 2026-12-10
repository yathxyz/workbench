import { el } from '../core/dom';
import { runCommand, type CommandName } from '../shell/view-commands';
import type { ViewContext } from './registry';
import { VIEW } from './switch';

// A frame map, not a buffer mode: the same replica may have a canvas or ACP frame
// whose C-x keys must keep their ordinary Edwin meaning.
export function installLayoutKeys(Ed: EdwinApi) {
  const previous = Ed.hooks.stateMaps;
  Ed.hooks.stateMaps = buffer => {
    const maps = previous?.(buffer) ?? [];
    if (VIEW !== 'editor-layout' || !Ed.E.frame?.root?.closest('.layout-text') || Ed.E.frame.buffer !== buffer) return maps;
    const map = window.L.get('wb-editor-layout-map');
    return map instanceof Ed.Keymap ? [map, ...maps] : maps;
  };
}

export function layoutCommand(ctx: ViewContext, id: string, label: string, action: (...args: number[]) => void | Promise<void>, key?: string, numberPrompt?: string) {
  const name = `wb-layout-${id}` as const, doc = 'Editor layout: ' + label;
  if (numberPrompt === undefined) ctx.commands.register(name, doc, action, undefined, undefined, 'editor-layout');
  else ctx.commands.register(name, doc, action, numberPrompt, undefined, 'editor-layout');
  if (key) ctx.commands.bind('editor-layout', key, name);
  return name;
}

export function commandButton(label: string, command: CommandName) {
  const button = el('button', 'tb', label); button.type = 'button'; button.dataset.command = command;
  button.onclick = () => runCommand(command); return button;
}
export interface SizeControl { wrapper: HTMLLabelElement; input: HTMLInputElement }

export function sizeControl(label: string, min: number, max: number, command: CommandName): SizeControl {
  const wrapper = el('label', null, label + ' '), input = el('input');
  input.type = 'range'; input.min = String(min); input.max = String(max); input.setAttribute('aria-label', label);
  input.oninput = () => runCommand(command, input.valueAsNumber);
  wrapper.append(input); return { wrapper, input };
}
