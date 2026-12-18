// "No model can be used" said every model was paused when a model was also missing its key or ruled out by the Privacy level.
import { describe, it, expect, beforeEach } from 'vitest';
import { whyNoActiveModel } from '../config.ts';

describe('whyNoActiveModel', () => {
    beforeEach(() => localStorage.clear());
    it('names a missing key, not a pause', () => {
        localStorage.setItem('fg_main_models', JSON.stringify(['kilo|nvidia/nemotron-3.5-super-vl:free']));
        expect(whyNoActiveModel()).toMatch(/1 without a key for their provider/);
        expect(whyNoActiveModel()).not.toMatch(/paused/);
    });
    it('names a pause', () => {
        localStorage.setItem('fg_main_models', JSON.stringify(['kilo|nvidia/nemotron-3.5-super-vl:free']));
        localStorage.setItem('fg_kilo_key', 'sk-kilo-test');
        localStorage.setItem('fg_paused_main', JSON.stringify(['kilo|nvidia/nemotron-3.5-super-vl:free']));
        expect(whyNoActiveModel()).toMatch(/^No model can be used: 1 paused\./);
    });
    it('names the Privacy level', () => {
        localStorage.setItem('fg_main_models', JSON.stringify(['kilo|nvidia/nemotron-3.5-super-vl:free']));
        localStorage.setItem('fg_kilo_key', 'sk-kilo-test');
        localStorage.setItem('fg_privacy_level', 'local');
        expect(whyNoActiveModel()).toMatch(/1 ruled out by the Privacy level/);
    });
});
