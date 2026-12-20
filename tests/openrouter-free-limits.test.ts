import { describe, it, expect } from 'vitest';
import { MODEL_CATALOG_DATA } from '../models/model-catalog.generated.ts';

describe('OpenRouter free models', () => {
    it('all carry the free-tier request limits, so FreeGent throttles them before OpenRouter answers 429 (commit review of 4b4b513)', () => {
        const rows = MODEL_CATALOG_DATA.filter(e => e.provider === 'openrouter' && e.model.endsWith(':free'));
        expect(rows.length).toBeGreaterThan(5);
        expect(rows.filter(e => e.rpm !== 20 || e.rpd !== 50).map(e => e.model)).toEqual([]);
    });
});
