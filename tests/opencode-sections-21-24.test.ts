// Open items from the opencode review (2026-10-22): §23 a busy local server's 503 in compaction, §24 the read counter survives pruning.
import { describe, it, expect } from 'vitest';
import { pruneSessionHistory } from '../history.ts';
import { Session } from '../session.ts';
import { _seenReadFiles, setSeenReadFiles } from '../state.ts';

const BIG = 'x'.repeat(900);

describe('opencode §24: pruning a duplicate read leaves the per-file read counter a number', () => {
    it('a covered read is stubbed, its range key is marked, the counter key is not', () => {
        setSeenReadFiles(new Map());
        const sess = new Session({ id: 's24', chatId: 'c' });
        sess.append('user/message', { role: 'user', content: 'task' }, { surfaceOp: 'append' });
        const call = (id: string, args: any) => {
            sess.append('assistant/message', { turn: 0, step: 0, message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify(args) } }] } }, { surfaceOp: 'append' });
            sess.append('tool/result', { turn: 0, step: 0, callId: id, name: 'read_file', content: BIG }, { surfaceOp: 'append' });
        };
        call('a', { path: 'src/a.py', start_line: 10, end_line: 20 });
        call('b', { path: 'src/a.py' });                       // a whole-file read covers the earlier range
        const seen = (await_import() as Map<string, any>);
        seen.set('src/a.py::__count__', 3);
        seen.set('src/a.py:10-20', 'full');
        const saved = pruneSessionHistory(sess);
        expect(saved).toBeGreaterThan(0);                      // something was pruned
        expect(seen.get('src/a.py::__count__')).toBe(3);       // and the counter that caps whole-file reads is intact
        expect(seen.get('src/a.py:10-20')).toBe('pruned');
    });
});
function await_import(): Map<string, any> { return _seenReadFiles; }

describe('opencode §22: media routing only picks a provider that can receive the media', () => {
    it('a model whose catalog entry lists video for a provider without video parts is not chosen for a video attachment', async () => {
        const { AV_CAPABLE_PROVIDERS } = await import('../config.ts');
        const getMediaCapableSpec = (window as any).getMediaCapableSpec;
        expect(AV_CAPABLE_PROVIDERS.has('nous')).toBe(false);
        localStorage.setItem('fg_custom_models', JSON.stringify([{ provider: 'nous', model: 'own-video', label: 'own', media: ['text', 'video'] }]));
        localStorage.setItem('fg_main_models', JSON.stringify(['nous|own-video']));
        localStorage.setItem('fg_nous_key', 'own-key');
        const spec = getMediaCapableSpec(['video']);
        expect(spec).not.toBe('nous|own-video');
        localStorage.removeItem('fg_custom_models'); localStorage.removeItem('fg_main_models'); localStorage.removeItem('fg_nous_key');
    });
});

describe('hermes C19: the judge verdict and the stateful pattern', async () => {
    const { judgeDecision, validateOutput } = await import('../step-validator.ts');
    it('a reply that starts with a hyphenated word is not a verdict', () => {
        expect(judgeDecision('yes-man')).toBeNull();
        expect(judgeDecision('YES-man says hi')).toBeNull();
        expect(judgeDecision('YES')).toBe('yes');
        expect(judgeDecision('- NO')).toBe('no');
        expect(judgeDecision('**YES**')).toBe('yes');
        expect(judgeDecision('nope')).toBeNull();
    });
    it('a /g pattern gives the same answer every time it is tested', async () => {
        const re = /needle/g;
        const checks = [{ name: 'c', re_fail: re, max: 5 }];
        const a = await validateOutput('a needle here', checks);
        const b = await validateOutput('a needle here', checks);
        expect(!!b).toBe(!!a);
    });
});

// codex R245: at Local privacy a saved cloud image override was chosen and routed, then refused by the fetch guard when sent.
describe('a media override the privacy level rules out is not chosen', () => {
    it('Local privacy skips a cloud image override', async () => {
        const getMediaCapableSpec = (window as any).getMediaCapableSpec;
        const all = (window as any).getAllModels();
        const cloud = all.find((m: any) => m.provider === 'openrouter' && (m.media || []).includes('image'));
        expect(cloud).toBeTruthy();
        const spec = `${cloud.provider}|${cloud.model}`;
        localStorage.setItem('fg_image_model', spec);
        localStorage.setItem('fg_openrouter_key', 'own-key');   // an override with no key is skipped too
        localStorage.setItem('fg_privacy_level', 'routed');
        expect(getMediaCapableSpec(['image'])).toBe(spec);
        localStorage.setItem('fg_privacy_level', 'local');
        expect(getMediaCapableSpec(['image'])).not.toBe(spec);
        localStorage.removeItem('fg_image_model'); localStorage.removeItem('fg_privacy_level'); localStorage.removeItem('fg_openrouter_key');
    });
    it('with no model of the main list covering the media and no override, a keyed catalog model is chosen before a keyless one (codex A14)', () => {
        const getMediaCapableSpec = (window as any).getMediaCapableSpec;
        const all = (window as any).getAllModels();
        const covering = all.filter((m: any) => (m.media || []).includes('image'));
        const first = covering[0], keyed = covering.find((m: any) => m.provider !== first.provider);
        expect(keyed).toBeTruthy();
        localStorage.setItem('fg_custom_models', JSON.stringify([{ provider: 'nous', model: 'own-text', label: 'own', media: ['text'] }]));
        localStorage.setItem('fg_main_models', JSON.stringify(['nous|own-text']));
        localStorage.setItem('fg_nous_key', 'own-key');
        localStorage.setItem('fg_privacy_level', 'routed');
        localStorage.setItem(`fg_${keyed.provider}_key`, 'own-key');
        const spec = getMediaCapableSpec(['image']);
        expect(spec).not.toBeNull();
        expect(spec.startsWith(`${first.provider}|`)).toBe(false);            // the first catalog model has no key
        expect(spec.startsWith(`${keyed.provider}|`)).toBe(true);
        for (const k of ['fg_custom_models', 'fg_main_models', 'fg_nous_key', 'fg_privacy_level', `fg_${keyed.provider}_key`]) localStorage.removeItem(k);
    });
    it('an override with no key gives way to a keyed model that covers the media', () => {
        const getMediaCapableSpec = (window as any).getMediaCapableSpec;
        const cloud = (window as any).getAllModels().find((m: any) => m.provider === 'openrouter' && (m.media || []).includes('image'));
        localStorage.setItem('fg_image_model', `${cloud.provider}|${cloud.model}`);   // no OpenRouter key
        localStorage.setItem('fg_custom_models', JSON.stringify([{ provider: 'nous', model: 'own-img', label: 'own', media: ['text', 'image'] }]));
        localStorage.setItem('fg_main_models', JSON.stringify(['nous|own-img']));
        localStorage.setItem('fg_nous_key', 'own-key');
        localStorage.setItem('fg_privacy_level', 'routed');
        expect(getMediaCapableSpec(['image'])).toBe('nous|own-img');
        for (const k of ['fg_image_model', 'fg_custom_models', 'fg_main_models', 'fg_nous_key', 'fg_privacy_level']) localStorage.removeItem(k);
    });
});
