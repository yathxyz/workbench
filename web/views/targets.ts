// The public address vocabulary. Values describe data, never actions or live objects.
const fields: Record<string, readonly string[]> = {
  file: ['path', 'line?'], page: ['id', 'pos?'], buffer: ['id'], scratch: ['id'],
  brain: ['id'], session: ['sid', 'source?', 'epoch?'], observed: ['id'], 'agent-row': ['id'],
  node: ['id'], deck: ['id'], artifact: ['id'], address: ['addr', 'select?'],
};

export function targetKind(target: JsonObject): string {
  if (!target || typeof target !== 'object' ||
      (Object.getPrototypeOf(target) !== null && Object.getPrototypeOf(target) !== Object.prototype) ||
      !Object.hasOwn(target, 'kind') || typeof target.kind !== 'string' || !Object.hasOwn(fields, target.kind)) {
    throw new Error('Expected a view target with a known kind');
  }
  const schema = fields[target.kind];
  for (const key of Object.keys(target)) {
    if (key === 'kind') continue;
    if (key.endsWith('?') || (!schema.includes(key) && !schema.includes(key + '?'))) throw new Error(`Unexpected ${target.kind} field: ${key}`);
    const value = target[key];
    const valid = key === 'epoch' || key === 'pos' || key === 'line' ? typeof value === 'number' && Number.isSafeInteger(value) && value >= (key === 'line' ? 1 : 0)
      : typeof value === 'string' && value.length > 0 && value.length <= 8192 && !value.includes('\0');
    if (!valid) throw new Error(`Invalid ${target.kind} field: ${key}`);
  }
  for (const key of schema) if (!key.endsWith('?') && !Object.hasOwn(target, key)) throw new Error(`Missing ${target.kind} field: ${key}`);
  return target.kind;
}
