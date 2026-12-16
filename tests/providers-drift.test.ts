import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { PROVIDER_KEYS, providerKeyMap, providerKeyHosts } from '../providers.js';
import { KEY_MAP, KEY_HOSTS } from '../dev-api.js';

const worker = readFileSync('cf-worker/worker.js', 'utf8');
const literal = (name: string) => { const i = worker.indexOf(`const ${name} =`); const end = worker.indexOf('\n]);', i) > 0 && worker.slice(i, i + 20).includes('Set(') ? worker.indexOf(']);', i) + 3 : worker.indexOf('\n};', i) + 3; return worker.slice(i + `const ${name} =`.length, end); };
// Hosts the Worker proxies without holding a key for them, and hosts it holds that the app has no server key for: said here, so a difference nobody meant fails.
const WORKER_ONLY_HOSTS = ['nous.hermes.ai', 'api.openai.com'];

describe('provider tables', () => {
    it('dev-api reads providers.ts', () => {
        expect(KEY_MAP).toEqual(providerKeyMap());
        expect(KEY_HOSTS).toEqual(providerKeyHosts());
    });
    it('every settings key and env name appears once', () => {
        const keys = PROVIDER_KEYS.map(p => p.settingsKey), envs = PROVIDER_KEYS.flatMap(p => p.env);
        expect(new Set(keys).size).toBe(keys.length);
        expect(new Set(envs).size).toBe(envs.length);
    });
    it('the Worker injects a key for exactly the hosts providers.ts names, with the secret it names', () => {
        const map = new Function(`return ${literal('PROVIDER_KEY_MAP')}`)() as Record<string, string>;
        const want: Record<string, string> = {};
        for (const p of PROVIDER_KEYS) for (const h of p.workerHosts ?? []) want[h] = p.workerSecret!;
        // Brave's key is injected as a header through SEARCH_HEADER_MAP, not PROVIDER_KEY_MAP.
        delete want['api.search.brave.com'];
        expect(map).toEqual(want);
    });
    it('the Worker allows every host it holds a key for', () => {
        const allowed = new Function(`return ${literal('ALLOWED_HOSTS')}`)() as Set<string>;
        for (const p of PROVIDER_KEYS) for (const h of p.workerHosts ?? []) expect(allowed.has(h), h).toBe(true);
        for (const h of WORKER_ONLY_HOSTS) expect(allowed.has(h), h).toBe(true);
    });
});
