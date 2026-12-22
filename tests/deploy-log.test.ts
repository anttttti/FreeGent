import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
// @ts-ignore: plain .mjs
import { deployTags, areaOf, render } from '../scripts/deploy-log.mjs';

describe('deploy log', () => {
    let dir = '';
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    const commit = (msg: string) => { writeFileSync(join(dir, 'f'), msg); git('add', 'f'); git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg); };
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'fg-deploylog-'));
        git('init', '-q'); commit('Models: A joins the list'); git('-c', 'tag.gpgSign=false', 'tag', 'v1.0.9');
        commit('Failover: a chat says when the model is back'); commit('Models: B leaves'); commit('plain subject'); git('-c', 'tag.gpgSign=false', 'tag', 'v1.0.10'); git('-c', 'tag.gpgSign=false', 'tag', 'v1.0');   // v1.0 is not a deploy tag
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    it('lists only deployment tags, in version order (v1.0.10 after v1.0.9)', () => {
        expect(deployTags('v1.0.10\nv1.0\nv1.0.9\nv0.54\nlatest')).toEqual(['v1.0.9', 'v1.0.10']);
    });
    it('groups the subjects since the previous tag by area, Other last', () => {
        const out = execFileSync('node', [join(__dirname, '../scripts/deploy-log.mjs'), '--repo', dir], { encoding: 'utf8' });
        const sec = out.split('## v1.0.9')[0];
        expect(sec).toContain('## v1.0.10');
        expect(sec).toContain('**Failover**');
        expect(sec.indexOf('**Failover**')).toBeLessThan(sec.indexOf('**Models**'));
        expect(sec).toContain('- B leaves');
        expect(sec).not.toContain('A joins the list');   // that commit belongs to v1.0.9
        expect(sec.indexOf('**Models**')).toBeLessThan(sec.indexOf('**Other**'));
        expect(out).toContain('## v1.0.9');
    });
    const run = (...a: string[]) => execFileSync('node', [join(__dirname, '../scripts/deploy-log.mjs'), '--repo', dir, ...a], { encoding: 'utf8' });
    it('--last and --since limit the deploys, --all lists every one', () => {
        expect(run('--last', '1')).not.toContain('## v1.0.9');
        expect(run('--since', 'v1.0.9')).not.toContain('## v1.0.9');
        expect(run('--all')).toContain('## v1.0.9');
    });
    it('areaOf: a prefix needs a capital and a colon-space; a sentence with a colon later is Other', () => {
        expect(areaOf('Git: merge keeps the mode')).toEqual(['Git', 'merge keeps the mode']);
        expect(areaOf('fix the thing: really')).toEqual(['Other', 'fix the thing: really']);
        expect(render([{ tag: 'v1.0.1', date: '2026-01-01', subjects: [] }])).toContain('_no commits_');
    });
});
