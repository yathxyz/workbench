import { toast } from './chrome';
import { label, leaderMap } from './host-keys';
import { activeKeymaps, keyInterior } from './keyboard';
import { leaderKeyName } from './actions';

// Native Edwin uses the selected frame's mode/minibuffer maps and *Help* buffer.
// A board pane has neither; read from the same maps as its capture adapter and
// report into host chrome. Describing a binding never invokes it.
function hostBinding(seq: string): unknown {
  const { Ed } = window, [first, ...rest] = seq.split(' ');
  if (first === leaderKeyName()) {
    const map = leaderMap();
    if (map) return rest.length ? Ed.lookupWith([map], rest.join(' ')) : Ed.PREFIX;
  }
  return Ed.lookupWith(activeKeymaps(first), seq);
}

let reading: { keys: string[]; resolve(value: string): void; cancel(): void } | undefined;
function hostSequence(): Promise<string> {
  reading?.cancel();
  const life = new AbortController();
  toast('Describe key: press a key or prefix.');
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const clear = () => { life.abort(); reading = undefined; };
  const cancel = () => { clear(); reject(new Error('Describe key cancelled')); };
  reading = { keys: [], resolve(value) { clear(); resolve(value); }, cancel };
  for (const event of ['pointerdown', 'focusin', 'blur', 'pagehide']) window.addEventListener(event, cancel, { capture: true, signal: life.signal });
  return promise;
}

/** Called by the board's sole DOM key adapter, after browser and modal exclusions. */
export function readDescriptionKey(k: string): boolean {
  if (!reading) return false;
  const owner = keyInterior();
  if (owner === 'term' || owner === 'edwin' || owner === 'frame') { reading.cancel(); return false; }
  reading.keys.push(k);
  const seq = reading.keys.join(' ');
  if (hostBinding(seq) === window.Ed.PREFIX) toast('Describe key: ' + label(seq) + ' …');
  else reading.resolve(seq);
  return true;
}

export function installKeyHelp(L: EdwinLisp, Ed: EdwinApi): void {
  for (const name of ['describe-key', 'describe-key-briefly']) {
    const native = L.get(name), prompt = 'Describe key: ';
    L.CMD(name, async () => {
      const owner = keyInterior();
      if (owner === 'edwin') return [await Ed.readKeySeq(prompt)];
      if (owner === 'term' || owner === 'frame' || document.querySelector('dialog:modal')) return L.signal('user-error', 'Leave the viewer to describe a board key');
      return [await hostSequence()];
    }, 'KEY', L.fnOrNull(native)?.doc || prompt, args => {
      if (keyInterior() === 'edwin') return L.apply(native, args);
      if (args.length !== 1 || typeof args[0] !== 'string') return L.signal('user-error', name + ' needs a key sequence');
      const seq = Ed.kbd(args[0]), binding = hostBinding(seq), proc = L.fnOrNull(binding);
      const text = binding === Ed.PREFIX ? 'prefix' : proc?.interactive === undefined ? 'unbound' : L.cmdName(binding);
      toast(`${label(seq)}: ${text}${proc?.doc && name === 'describe-key' ? ' — ' + proc.doc : ''}`, 6000);
      return false;
    });
  }
}
