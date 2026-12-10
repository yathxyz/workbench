import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

type Keys = [string, string][];
const bindings = (keys: string, command: string): Keys => keys.split(' ').map(key => [key, command]);
const directions = (keys: string, command: string): Keys => keys.split(' ').map((key, i) => [key, command + ['left', 'down', 'up', 'right'][i]]);
const digits = (command: string, first = 0): Keys => Array.from({ length: 10 - first }, (_, i) => [String(i + first), command + (i + first)]);
const browserKeys: Record<string, string> = {
  RET: 'Enter', TAB: 'Tab', DEL: 'Backspace', ESC: 'Escape', SPC: 'Space', '<deletechar>': 'Delete',
  '<left>': 'ArrowLeft', '<down>': 'ArrowDown', '<up>': 'ArrowUp', '<right>': 'ArrowRight',
  '<super-k>': 'Meta+k', '<super-j>': 'Meta+j', '<super-shift-p>': 'Meta+Shift+p', '<super-z>': 'Meta+z',
};
function physical(key: string) {
  let mods = '';
  while (/^[CMS]-.+/.test(key)) {
    mods += ({ C: 'Control+', M: 'Alt+', S: 'Shift+' } as const)[key[0] as 'C' | 'M' | 'S']; key = key.slice(2);
  }
  return mods + (browserKeys[key] ?? key);
}

await section('Static Workbench shortcuts dispatch their live Edwin commands', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    await p.waitForFunction(() => window.Ed && window.L.get('wb-canvas-map') instanceof window.Ed.Keymap);
    const viewKeys = ['canvas', 'ranger', 'graph', 'editor', 'outline', 'tasks', 'review', 'agents'];
    const global: Keys = [
      ...bindings('C-k <super-k>', 'palette-open'), ...bindings('C-S-p <super-shift-p> :', 'palette-commands'), ...bindings('C-` C-j <super-j>', 'dock-toggle'),
      ['C-M-[', 'pane-wider'], ['C-M-]', 'pane-narrower'], ['M-b', 'tree-toggle'], ['ESC', 'esc'], ['?', 'help'],
      ...viewKeys.map((view, i): [string, string] => [`M-${i + 1}`, `view-${view}`]),
      ...digits('desk-').map(([key, name]): [string, string] => [`Alt+Shift+Digit${key}`, name]),
    ];
    const nav = directions('h j k l', 'card-');
    const swap = directions('H J K L', 'card-swap').map(([key, cmd]): [string, string] => [key, cmd.slice(0, 9) + cmd[9].toUpperCase() + cmd.slice(10)]);
    const fold: Keys = [['TAB', 'fold-toggle'], ['S-TAB', 'fold-cycle']];
    const canvas: Keys = [...nav, ...swap, ...fold, ...directions('<left> <down> <up> <right>', 'pan-'),
      ['f', 'hints'], ['.', 'card-actions'], ['m', 'arrange'], ['RET', 'card-enter'], ['S-RET', 'card-tab'], ['-', 'zoom-out'], ...bindings('= +', 'zoom-in'),
      ['z', 'zoom-card'], ['!', 'fit'], ['M-<left>', 'camera-back'], ['M-<right>', 'camera-forward'], ['c', 'compact'], ['C', 'optimise-board'], ['#', 'tag'],
      ...bindings('DEL <deletechar>', 'selection-remove'), ...bindings('C-z <super-z>', 'undo-layout'), ['SPC', 'pan-hold'],
      ...['select', 'rect', 'diamond', 'ellipse', 'arrow', 'area', 'pen', 'text', 'erase'].map((tool, i): [string, string] => ['vrdoaspte'[i], 'tool-' + tool]),
    ];
    const graph: Keys = [...directions('h j k l', 'graph-'), ['RET', 'graph-open'], ['.', 'graph-actions'], ['f', 'hints']];
    const agents: Keys = [...bindings('j <down>', 'agents-next'), ...bindings('k <up>', 'agents-prev'), ['RET', 'agents-enter'], ['ESC', 'agents-back'], ['t', 'agents-source'], ['g', 'agents-group']];
    const leader: Keys = [...nav, ...swap, ...fold, ...digits('desk-'), ['`', 'desk-prev'], ['g', 'overview'], ['w', 'ring'], ['x', 'overlay'], ['!', 'attn-next'],
      ['u', 'up'], ['RET', 'card-enter'], ['f', 'card-tab'], ['q', 'tab-close'], ['n', 'tab-next'], ['p', 'tab-prev'], ['e', 'folder-free'], ['b', 'folder-pack'],
      ['t', 'folder-tile'], ['s', 'folder-stack'], ['E', 'folder-free*'], ['B', 'folder-pack*'], ['T', 'folder-tile*'], ['S', 'folder-stack*'], ['a', 'address'],
      ['o', 'optimise-board'], ['O', 'optimise-folder'], ['c', 'compact'], ['F', 'fullscreen'], ['z', 'fit'], ['#', 'tag'], [';', 'hints'], ['/', 'palette-open'], ['?', 'help'], ['ESC', 'leave'], ['C-g', 'cancel'],
    ];
    const leaderSub: [string, Keys][] = [
      ['m', [...digits('desk-send-'), ['x', 'overlay-send']]], ['M', digits('desk-follow-')], ['d a', digits('desk-also-', 1)],
      ['d', [['n', 'desk-new'], ['q', 'desk-query'], ['r', 'desk-rename'], ['p', 'desk-pin'], ['x', 'desk-off'], ['i', 'desk-which'], ['k', 'desk-delete'], ['b', 'desk-promote'], ['s', 'desk-sticky'], ['t', 'desk-layout'], ['o', 'desk-open'], ['u', 'desk-revert'], ['w', 'desk-keep']]],
      ['v', [['m', 'persp-manual'], ['p', 'persp-process'], ['f', 'persp-fs'], ['t', 'persp-tag'], ['j', 'persp-journal'], ['l', 'persp-link']]],
      ['V', viewKeys.map((view, i) => [String(i + 1), `view-${view}`])],
    ];
    const transients: [string, Keys, string][] = [
      ['overview', [...directions('<left> <down> <up> <right>', 'overview-'), ['RET', 'overview-go'], ['ESC', 'overview-close'], ['DEL', 'overview-back'], ...digits('overview-')], 'overview-close'],
      ['ring', [...bindings('w TAB <down> <right>', 'ring-next'), ...bindings('W S-TAB <up> <left>', 'ring-prev'), ...bindings('RET SPC', 'ring-go'), ['ESC', 'ring-close'], ...digits('ring-', 1)], 'ring-close'],
      ['hints', [['ESC', 'hints-cancel'], ['DEL', 'hints-back']], 'hints-cancel'],
      ['arrange', [...directions('h j k l', 'arrange-'), ['H', 'arrange-narrower'], ['J', 'arrange-taller'], ['K', 'arrange-shorter'], ['L', 'arrange-wider'], ...bindings('RET m', 'arrange-done'), ['ESC', 'arrange-cancel']], 'arrange-cancel'],
      ['help', [['ESC', 'overlay-close']], 'overlay-close'],
    ];
    const all = [global, canvas, graph, agents, leader, ...leaderSub.map(([, keys]) => keys), ...transients.map(([, keys]) => keys)].flat();
    const probe = await p.evaluateHandle(all => {
      const L = window.L, saved = new Map(), hits: string[] = [];
      for (const [, name] of all) {
        if (saved.has(name)) continue;
        saved.set(name, L.get('wb-' + name));
        L.CMD('wb-' + name, '', '', 'Test the active physical binding.', () => { hits.push(name); return false; });
      }
      return { hits, saved };
    }, all);
    const blur = () => p.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    const run = (name: string) => probe.evaluate(({ saved }, name) => window.L.apply(saved.get(name), []), name);
    const checkKeys = async (group: string, keys: Keys, prefix: string[] = []) => {
      for (const [key] of keys) {
        for (const prior of prefix) await p.keyboard.press(physical(prior));
        await p.keyboard.press(physical(key));
      }
      const actual = await probe.evaluate(({ hits }) => hits.splice(0));
      check(`${group} resolves all moved bindings to their current Scheme command`, keys.length === actual.length && keys.every(([, cmd], i) => cmd === actual[i]), { keys, actual });
    };
    await p.evaluate(() => window.__canvas.openView('canvas'));
    await blur();
    await checkKeys('Global', global);
    await checkKeys('Canvas', canvas);
    await checkKeys('Leader', leader, ['C-SPC']);
    for (const [prefix, keys] of leaderSub) await checkKeys('Leader ' + prefix, keys, ['C-SPC', ...prefix.split(' ')]);
    await p.evaluate(() => window.__canvas.openView('graph')); await blur();
    await checkKeys('Graph', graph);
    await p.evaluate(() => window.__canvas.openView('agents')); await blur();
    await checkKeys('Agents', agents);
    await p.evaluate(async () => {
      const C = window.__canvas;
      const node = Object.values<BoardNode>(C.S.nodes).find(n => n.kind === 'buffer' && !C.stashed(n))!;
      await C.openView('canvas', { kind: 'node', id: node.id });
    });
    await blur();
    for (const [open, keys, close] of transients) {
      await run(open); await checkKeys(open, keys); await run(close);
    }
  } finally { await p.close(); }
});
