#!/usr/bin/env node
// What each deploy changed, from the git history: one section per deployment tag (vMAJOR.MINOR.N, made by deploy.sh), the commit subjects since the previous
// tag grouped by their "Area:" prefix. Nothing is stored, so nothing goes stale; CHANGELOG.md keeps the hand-written release notes.
//   node scripts/deploy-log.mjs [--last N | --since vX.Y.N | --all] [--repo DIR]      (default: the last 10 deploys, newest first)
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const repo = arg('--repo', process.cwd());
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', maxBuffer: 64 << 20 }).trimEnd();
const ver = t => t.slice(1).split('.').map(Number);
const cmp = (a, b) => { const x = ver(a), y = ver(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };

export function deployTags(listing) { return listing.split('\n').filter(t => /^v\d+\.\d+\.\d+$/.test(t)).sort(cmp); }
// "Failover: a chat stops…" -> ['Failover', 'a chat stops…']; a subject without a short capitalised "Area:" prefix goes under Other.
export function areaOf(subject) {
  const m = /^([A-Z][\w /+.-]{1,23}): (.+)$/.exec(subject);
  return m ? [m[1], m[2]] : ['Other', subject];
}
export function render(sections) {
  return sections.map(({ tag, date, subjects }) => {
    const groups = new Map();
    for (const s of subjects) { const [a, rest] = areaOf(s); groups.set(a, [...(groups.get(a) ?? []), rest]); }
    const body = [...groups].sort((x, y) => (x[0] === 'Other') - (y[0] === 'Other') || x[0].localeCompare(y[0]))
      .map(([a, items]) => `**${a}**\n${items.map(i => `- ${i}`).join('\n')}`).join('\n\n');
    return `## ${tag} (${date})\n\n${body || '_no commits_'}`;
  }).join('\n\n');
}
export function sections(tags, { last = 10, since = null, all = false } = {}) {
  let list = tags.map((tag, i) => ({ tag, prev: tags[i - 1] ?? null }));
  if (since) list = list.filter(({ tag }) => cmp(tag, since) > 0);
  else if (!all) list = list.slice(-last);
  return list.reverse().map(({ tag, prev }) => ({
    tag, date: git('log', '-1', '--format=%ad', '--date=short', tag),
    subjects: git('log', '--no-merges', '--format=%s', prev ? `${prev}..${tag}` : tag).split('\n').filter(Boolean),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const tags = deployTags(git('tag', '--list', 'v[0-9]*'));
  if (!tags.length) { console.error('no deployment tags (vMAJOR.MINOR.N) in this repository'); process.exit(1); }
  console.log(render(sections(tags, { last: Number(arg('--last', 10)), since: arg('--since', null), all: process.argv.includes('--all') })));
}
