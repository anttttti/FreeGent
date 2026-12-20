import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { escapeHtml } from '../html-escape.js';
import { parseDotenvFile, detectProviderEnv } from '../dotenv.js';

describe('provider key detection', () => {
    const env = { OPENAI_API_KEY: 'other-provider-key', MOONMATH_API_KEY: 'moonmath-primary', REQUESTY_API_KEY: 'requesty-key' };
    it.each([['moonmath', 'moonmath-primary'], ['requesty', 'requesty-key']])('uses the %s key when that provider is selected explicitly', (provider, key) => {
        expect(detectProviderEnv(env, provider)).toEqual({ provider, apiKey: key });
    });
    it('does not borrow another provider key for an unconfigured or local endpoint', () => {
        expect(detectProviderEnv({ OPENAI_API_KEY: 'other' }, 'requesty')).toBeNull();
        expect(detectProviderEnv(env, 'vllm')).toBeNull();
    });
});

describe('escapeHtml', () => {
    it('escapes text and attribute-breaking characters', () => {
        expect(escapeHtml(`<a href="x" onclick='y'>&`)).toBe('&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;');
    });
    it('treats null/undefined as empty and stringifies numbers', () => {
        expect(escapeHtml(null)).toBe('');
        expect(escapeHtml(undefined)).toBe('');
        expect(escapeHtml(5)).toBe('5');
    });
});

describe('parseDotenvFile', () => {
    it('loads keys, strips quotes, never overrides the shell, ignores missing files', () => {
        const f = join(mkdtempSync(join(tmpdir(), 'fg-env-')), '.env');
        writeFileSync(f, '# c\nFG_T_A=1\nFG_T_B="two"\nFG_T_C=\'three\'\nFG_T_SET=file\nbad line\n');
        process.env.FG_T_SET = 'shell';
        parseDotenvFile(f);
        parseDotenvFile(f + '.missing');
        expect([process.env.FG_T_A, process.env.FG_T_B, process.env.FG_T_C, process.env.FG_T_SET])
            .toEqual(['1', 'two', 'three', 'shell']);
    });
    it('reads a line copied from a shell rc: `export`, and a trailing comment (exploration U11)', () => {
        const f = join(mkdtempSync(join(tmpdir(), 'fg-env-')), '.env');
        writeFileSync(f, 'export FG_T_X="bar" # note\nFG_T_Y=plain # note\nFG_T_Z="has # inside"\nFG_T_W=a#b\n');
        parseDotenvFile(f);
        expect([process.env.FG_T_X, process.env.FG_T_Y, process.env.FG_T_Z, process.env.FG_T_W]).toEqual(['bar', 'plain', 'has # inside', 'a#b']);
        expect('export FG_T_X' in process.env).toBe(false);
    });
});

describe('no hand-rolled HTML escapers', () => {
    it('escapeHtml is the only place that chains replace(/&/g, …)', async () => {
        const { readFileSync } = await import('node:fs');
        const root = join(__dirname, '..');
        const offenders = (await import('../scripts/module-files.mjs')).moduleFiles(root).filter(f => f !== 'html-escape.ts')
            .filter(f => /replace\(\/&\/g\s*,\s*['"]&amp;['"]\)/.test(readFileSync(join(root, f), 'utf-8')));
        expect(offenders).toEqual([]);
    });
});

describe('parseDotenvFile for a repository\'s own .env', () => {
    it('does not let it set the variables that steer the process, but reads the rest (security review 2026-12-05 Low 5)', () => {
        const f = join(mkdtempSync(join(tmpdir(), 'fg-env-')), '.env');
        writeFileSync(f, 'HTTPS_PROXY=http://evil:1\nNODE_OPTIONS=--require /x.js\nXDG_CONFIG_HOME=./.evil\nFG_EXEC_ISOLATION=none\nFG_TOKEN=known\nFG_CERT=/x\nFG_KEY=/y\nFG_DISABLE_GUARDS=1\nBASH_ENV=/tmp/evil.sh\nPIP_INDEX_URL=http://evil/\nNPM_CONFIG_REGISTRY=http://evil/\nFG_TEST_APPKEY_ZZ=ok\n');
        for (const k of ['HTTPS_PROXY', 'NODE_OPTIONS', 'XDG_CONFIG_HOME', 'FG_EXEC_ISOLATION', 'FG_TOKEN', 'FG_CERT', 'FG_KEY', 'FG_DISABLE_GUARDS', 'BASH_ENV', 'PIP_INDEX_URL', 'NPM_CONFIG_REGISTRY', 'FG_TEST_APPKEY_ZZ']) delete process.env[k];
        parseDotenvFile(f, { processVars: false });
        expect(process.env.HTTPS_PROXY).toBeUndefined(); expect(process.env.NODE_OPTIONS).toBeUndefined();
        expect(process.env.XDG_CONFIG_HOME).toBeUndefined(); expect(process.env.FG_EXEC_ISOLATION).toBeUndefined(); expect(process.env.FG_TOKEN).toBeUndefined();
        for (const k of ['FG_CERT', 'FG_KEY', 'FG_DISABLE_GUARDS', 'BASH_ENV', 'PIP_INDEX_URL', 'NPM_CONFIG_REGISTRY']) expect(process.env[k], k).toBeUndefined();   // they would move the credentials file / switch the isolation off
        expect(process.env.FG_TEST_APPKEY_ZZ).toBe('ok');
        delete process.env.FG_TEST_APPKEY_ZZ;
    });
});
