import { describe, it, expect } from 'vitest';
import { urlCarriesCredential } from '../profile-keys.js';

describe('urlCarriesCredential', () => {
    it('sees user info and credential parameters, with or without a scheme', () => {
        expect(urlCarriesCredential('https://u:p@host.example/v1')).toBe(true);
        expect(urlCarriesCredential('https://host.example/v1?api_key=abc')).toBe(true);
        expect(urlCarriesCredential('u:p@host.example/v1')).toBe(true);
        expect(urlCarriesCredential('host.example/v1?api_key=abc')).toBe(true);
    });
    it('leaves ordinary values alone', () => {
        expect(urlCarriesCredential('https://host.example/v1')).toBe(false);
        expect(urlCarriesCredential('host.example/v1')).toBe(false);
        expect(urlCarriesCredential('a@b.example')).toBe(false);   // an e-mail address is no credential URL
        expect(urlCarriesCredential('true')).toBe(false);
        expect(urlCarriesCredential(42)).toBe(false);
    });
});
