import { describe, it, expect } from 'vitest';
import { isStaticHost } from '../static-hosts.ts';

describe('isStaticHost', () => {
    it('accepts the product hosts and the static-hosting suffixes only', () => {
        for (const h of ['freegent.ai', 'www.freegent.ai', 'me.github.io', 'x.pages.dev']) expect(isStaticHost(h), h).toBe(true);
        for (const h of ['localhost', 'evil-freegent.ai.example', 'freegent.ai.evil.com', 'github.io.evil.com', '']) expect(isStaticHost(h), h).toBe(false);
    });
});
