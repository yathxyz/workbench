import { list, part, stateOf, word, type Mark, type Row } from './brain';

// The pages, films and builds that agents made, and how each stands: the first of the states
// that holds (F-A69). What an agent notes is in the field `artifact`, and what it replaces in
// `supersedes`; `seen` and `answered` are the owner's.
export interface Made {
  id: string; base: number; title: string; about: string; type: string; state: string; question: string; why: string; remark: string;
  replaces: string[]; project: string; version: string; changed_at: string; news: '' | 'new' | 'changed';
  url: string; host: string; path: string;
}
/** The fields that this reads. */
export const MADE_FIELDS = 'artifact,supersedes,seen,answered', ISSUE_FIELDS = 'names,state,resolved';

const moment = (at: unknown) => Date.parse(word(at)) || 0;
/** Whether it changed after AT, by somebody else than the owner in Workbench. */
export const since = (r: Row, at: unknown, { by }: Mark) => moment(r.changed_at) > moment(at) && !by.includes(r.changed_by ?? '');
/** Whether it was made after AT. */
export const madeSince = (r: Row, at: unknown) => moment(r.made_at) > moment(at);

/* The newest live one that stands in the place of each, through those that are gone. */
function successors(rows: Row[]): Map<string, Row> {
  const newer = new Map<string, Row[]>(), out = new Map<string, Row>();
  for (const r of [...rows].sort((a, b) => moment(b.made_at) - moment(a.made_at)))
    for (const id of list(r.body.supersedes)) newer.set(id, [...newer.get(id) ?? [], r]);
  for (const id of newer.keys()) {
    const seen = new Set<string>(), ahead = [...newer.get(id)!];
    let last: Row | undefined;
    for (let r = ahead.shift(); r; r = ahead.shift()) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const after = newer.get(r.id) ?? [];
      // Of a live one only what replaced it counts further.
      if (r.gone) ahead.unshift(...after); else { last = r; ahead.splice(0, ahead.length, ...after); }
    }
    if (last && !seen.has(id)) out.set(id, last);
  }
  return out;
}

const shortPaths = (paths: string[]) => paths.slice(0, 3).map(p => p.split('/').at(-1)).join(', ') + (paths.length > 3 ? ', …' : '');
/* What was found to have moved on: what makes it out of date, and a remark on what does not. */
function findings(told: JsonObject): { stale: string; remark: string } {
  const moved = part(told.moved), source = part(told.source), version = part(moved.version), commit = part(moved.commit), stale: string[] = [];
  if (version.id) stale.push(`it is at version ${word(version.id)} now, and this record tells of version ${word(told.version)}`);
  if (commit.id && !source.whole) stale.push(`commits to ${shortPaths(list(source.paths))} since ${word(commit.at)}`);
  return { stale: stale.join('; '), remark: commit.id && source.whole ? `its source has changed since ${word(commit.at)}` : '' };
}
const both = (...parts: string[]) => parts.filter(Boolean).join('; ');

function stands(r: Row, told: JsonObject, project: string, next?: Row): Pick<Made, 'state' | 'question' | 'why' | 'remark'> {
  const judged = part(told.judged), answered = part(r.body.answered), why = word(judged.why), question = word(judged.question), { stale, remark } = findings(told);
  const is = (state: string, why = '', beside = both(stale, remark), question = '') => ({ state, why, remark: beside, question });
  let state = word(judged.state), how = word(judged.answer);
  if (state === 'waits' && answered.question === question) { state = 'current'; how = word(answered.answer); }
  const settled = how && question && `${how}: ${question}`;
  if (next) return is('replaced', 'replaced by ' + (next.title || 'one without a title'));
  if (state === 'parked') return is('parked', why);
  if (project === 'hold' || project === 'cancelled') return is('parked', project === 'hold' ? 'its project is on hold' : 'its project was cancelled');
  if (state === 'waits') return is('waits', why, undefined, question);
  if (state === 'outdated') return is('outdated', why);
  if (stale) return is('outdated', stale, both(remark, settled));
  return state === 'current' ? is('current', settled || why) : is(state || 'unjudged', state && why);
}

export function madeOf(rows: Row[], issues: Row[], mark: Mark | null): Made[] {
  const next = successors(rows), titles = new Map(rows.map(r => [r.id, r.title])), projects = new Map<string, string>();
  for (const issue of issues) for (const name of list(issue.body.names)) if (name.startsWith('project:')) projects.set(name.slice(8), stateOf(issue));
  return rows.filter(r => !r.gone).map(r => {
    const told = part(r.body.artifact), place = part(told.location), project = word(told.project), at = stands(r, told, projects.get(project) ?? '', next.get(r.id));
    // The successor tells of what it replaces; what nobody judged is in the whole list only.
    const seen = [mark?.until, r.body.seen].reduce((a, b) => moment(a) > moment(b) ? a : b), news = mark && !['replaced', 'unjudged'].includes(at.state) && since(r, seen, mark);
    return {
      id: r.id, base: r.base, title: r.title, about: word(told.about), type: word(told.type), project, version: word(told.version), changed_at: r.changed_at ?? '', ...at,
      news: news ? madeSince(r, seen) ? 'new' : 'changed' : '', replaces: list(r.body.supersedes).map(id => titles.get(id) ?? '').filter(Boolean),
      url: word(place.url) || (r.place === 'address' ? r.at ?? '' : ''), host: word(place.host), path: word(place.path),
    };
  });
}
