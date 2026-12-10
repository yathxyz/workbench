import { dpage } from '../daemon.mts';
import { check, section } from '../shared.mts';

await section('Shipped Edwin keymaps', async () => {
  const p = await dpage(true, { isolated: true });
  try {
    const result = await p.evaluate(() => {
      const { Ed, L } = window;
      // Only the names are part of the test inventory. Walk the installed maps themselves,
      // including unnamed nested prefixes (ranger registers, layout key sequences, etc.).
      const populated = [
        'global', 'canvas', 'graph', 'agents', 'ranger', 'review', 'tasks', 'editor-layout',
        'leader', 'leader-m', 'leader-M', 'leader-d', 'leader-da', 'leader-v', 'extended', 'views',
        'palette', 'dialog', 'hints', 'overview', 'ring', 'arrange', 'pdf', 'term',
        'ranger-filter', 'review-typein', 'tasks-quick', 'graph-search', 'mesh-grip',
        'agent-composer', 'agents-composer', 'agent-prompt-mode', 'agent-transcript-mode',
        'card-title', 'shape-label',
      ];
      const overridable = ['board', 'workspace', 'tab', 'text', 'outline', 'editor'];
      const reserved = new Set([
        'C-w', 'C-t', 'C-n', 'C-S-w', 'C-S-t', 'C-S-n', 'C-TAB', 'C-S-TAB',
        'C-<prior>', 'C-<next>', 'C-q', 'C-l', 'C-r',
        '<super-w>', '<super-t>', '<super-n>', '<super-q>', '<super-l>', '<super-r>',
        '<super-shift-w>', '<super-shift-t>', '<super-shift-n>',
        'C-SPC', 'C-M-SPC', '<f1>',
      ]);
      const missing: string[] = [], collisions: string[] = [], invalid: string[] = [];
      function visit(root: EdwinKeymap, map: EdwinKeymap, ancestors: Set<EdwinKeymap>, path: string) {
        if (ancestors.has(map)) { invalid.push(`${root.name}: cyclic prefix ${path}`); return; }
        ancestors.add(map);
        for (const [k, direct] of map.map) {
          const seq = path ? path + ' ' + k : k;
          const binding = L.call('lookup-key', [root, seq]);
          const here = `${root.name} ${seq}`;
          if (reserved.has(k)) collisions.push(here);
          if (Ed.kbd(k) !== k) invalid.push(`${here}: noncanonical key`);
          if (binding instanceof Ed.Keymap) visit(root, binding, ancestors, seq);
          else if (binding !== direct || L.call('commandp', [binding]) !== true) invalid.push(here);
        }
        ancestors.delete(map);
      }
      for (const suffix of [...populated, ...overridable]) {
        const name = `wb-${suffix}-map`, map = L.get(name);
        if (!(map instanceof Ed.Keymap) || (populated.includes(suffix) && !map.map.size)) missing.push(name);
      }
      for (const name of (L as EdwinLisp & { variableNames(): string[] }).variableNames()) if (/^wb-.+-map$/.test(name)) {
        const map = L.get(name);
        if (map instanceof Ed.Keymap) { L.resetOps(); visit(map, map, new Set(), ''); }
      }
      const global = L.get('wb-global-map'), leader = L.get('wb-leader-map');
      const workspaceDigits = global instanceof Ed.Keymap ? Array.from({ length: 10 }, (_, n) => n).filter(n => {
        const binding = L.call('lookup-key', [global, `M-${n}`]);
        return binding instanceof L.Sym && /^wb-(?:workspace|ws)-/.test(binding.name);
      }) : [];
      return { missing, collisions, invalid, workspaceDigits,
        leave: leader instanceof Ed.Keymap && L.call('lookup-key', [leader, 'ESC']) === L.intern('wb-leave') };
    });
    check('Every host, view, text, and editor namespace offers its actual Edwin map', !result.missing.length, result.missing);
    check('Each shipped sequence resolves to a live interactive command, and no prefix is cyclic', !result.invalid.length, result.invalid);
    check('Shipped commands do not collide with browser accelerators or any leader gesture', !result.collisions.length, result.collisions);
    check('The leader retains a universal Escape; view shortcuts are not old workspace digits', result.leave && !result.workspaceDigits.length, result);
  } finally { await p.close(); }
});
