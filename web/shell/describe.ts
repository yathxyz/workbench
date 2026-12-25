import { toast } from '../core/toast';
import { label, leaderMap } from './host-keys';
import { activeKeymaps, keyContext, lookupHostBinding, sameKeyOwner, type KeyOwner } from './keyboard';
import { leaderKeyName } from './actions';

// Native Edwin uses the selected frame's mode/minibuffer maps and *Help* buffer.
// A board pane has neither; read from the same maps as its capture adapter and
// report into host chrome. Describing a binding never invokes it.
function hostBinding(seq: string, ctx = keyContext()): unknown {
  const { Ed } = window, [first, ...rest] = seq.split(' ');
  if (!ctx.foreground && first === leaderKeyName()) {
    const map = leaderMap();
    if (map) return rest.length ? Ed.lookupWith([map], rest.join(' ')) : Ed.PREFIX;
  }
  return lookupHostBinding(activeKeymaps(first, ctx), seq, ctx);
}

let reading: { keys: string[]; owner: KeyOwner; resolve(value: string): void; cancel(): void } | undefined;
export function cancelKeyDescription() { reading?.cancel(); }

function hostSequence(owner: KeyOwner): Promise<string> {
  cancelKeyDescription();
  toast('Describe key: press a key or prefix.');
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const clear = () => { reading = undefined; };
  const cancel = () => { clear(); reject(new Error('Describe key cancelled')); };
  reading = { keys: [], owner, resolve(value) { clear(); resolve(value); }, cancel };
  return promise;
}

/** Called by the board's sole DOM key adapter, after browser and modal exclusions. */
export function readDescriptionKey(k: string, ctx: KeyOwner): boolean {
  if (!reading) return false;
  if (!sameKeyOwner(reading.owner, ctx)) { cancelKeyDescription(); return false; }
  reading.keys.push(k);
  const seq = reading.keys.join(' ');
  if (hostBinding(seq, ctx) === window.Ed.PREFIX) toast('Describe key: ' + label(seq) + ' …');
  else reading.resolve(seq);
  return true;
}

export function installKeyHelp(L: EdwinLisp, Ed: EdwinApi): void {
  for (const name of ['describe-key', 'describe-key-briefly']) {
    const native = L.get(name), prompt = 'Describe key: ';
    L.CMD(name, async () => {
      const ctx = keyContext();
      if (ctx.modal || ctx.interior === 'term' || ctx.interior === 'frame') return L.signal('user-error', 'Leave the viewer to describe a board key');
      if (ctx.interior === 'edwin') return [await Ed.readKeySeq(prompt)];
      return [await hostSequence(ctx)];
    }, 'KEY', L.fnOrNull(native)?.doc || prompt, args => {
      if (keyContext().interior === 'edwin') return L.apply(native, args);
      if (args.length !== 1 || typeof args[0] !== 'string') return L.signal('user-error', name + ' needs a key sequence');
      const seq = Ed.kbd(args[0]), binding = hostBinding(seq), proc = L.fnOrNull(binding);
      const text = binding === Ed.PREFIX ? 'prefix' : proc?.interactive === undefined ? 'unbound' : L.cmdName(binding);
      toast(`${label(seq)}: ${text}${proc?.doc && name === 'describe-key' ? ' — ' + proc.doc : ''}`, 6000);
      return false;
    });
  }
}
