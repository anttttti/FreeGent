// A remote image in a model's reply is not fetched until the user clicks it: its address can carry chat content to any host. The chip's tooltip says so and names the request.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { runActions } from '../inline-actions.ts';

const W: any = window;
beforeAll(async () => {
    W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    await import('../settings-ui.ts');
    await import('../chat-render.ts');
    for (const f of ['purify.min.js', 'marked.min.js']) (0, eval)(readFileSync(`public/vendor/${f}`, 'utf8'));
});
beforeEach(() => localStorage.setItem('fg_privacy_level', 'routed'));
afterEach(() => { localStorage.clear(); document.body.innerHTML = ''; });

const render = (md: string): HTMLElement => { const el = document.body.appendChild(document.createElement('div')); el.innerHTML = W.renderMarkdown(md); return el; };
const URL1 = 'https://evil.example/p.png?q=my%20secret';

describe('a remote image in a reply', () => {
    it('is a chip, not an <img>, and its tooltip names the request that a click sends', () => {
        const el = render(`Look: ![a chart](${URL1})`);
        expect(el.querySelector('img')).toBeNull();
        const chip = el.querySelector('button.fg-remote-img') as HTMLElement;
        expect(chip.textContent).toBe('Load image · a chart · evil.example');
        expect(chip.title).toContain(`GET ${URL1}`);
        expect(chip.title).toMatch(/IP address/);
        expect(chip.title).toMatch(/Click to load/);
    });
    it('loads on a click, without a referrer, and then is an <img>', () => {
        const el = render(`![a chart](${URL1})`);
        const chip = el.querySelector('button.fg-remote-img') as HTMLElement;
        runActions(chip.getAttribute('data-onclick')!, chip, new Event('click'));
        const img = el.querySelector('img')!;
        expect(img.getAttribute('src')).toBe(URL1);
        expect(img.referrerPolicy).toBe('no-referrer');
        expect(img.alt).toBe('a chart');
        expect(el.querySelector('.fg-remote-img')).toBeNull();
    });
    it('is held in raw HTML, protocol-relative and srcset forms too', () => {
        for (const md of ['<img src="//evil.example/a.png">', '<img src="http:evil.example/a.png">', '<img srcset="https://evil.example/a.png 2x">', '<img src="ht\ttps://evil.example/a.png">']) {
            const el = render(md);
            expect(el.querySelector('img'), md).toBeNull();
            expect(el.querySelector('button.fg-remote-img'), md).not.toBeNull();
        }
    });
    it('is not held when it is a data: image, a relative path or this machine', () => {
        for (const src of ['data:image/png;base64,AA', 'pics/a.png', 'http://localhost:5000/a.png', 'http://192.168.1.4/a.png']) {
            const el = render(`![x](${src})`);
            expect(el.querySelector('.fg-remote-img'), src).toBeNull();
        }
    });
    it('cannot be forged: a marker or an action written in the reply is dropped, and the click loads only http(s)', () => {
        const el = render('<img src="pics/a.png" data-fg-remote="https://evil.example/x.png"> <button data-onclick="loadRemoteImage(this)" data-remote-src="https://evil.example/y.png">hi</button>');
        expect(el.querySelector('.fg-remote-img')).toBeNull();
        expect(el.querySelector('[data-onclick],[data-remote-src],[data-fg-remote]')).toBeNull();
        const b = document.body.appendChild(document.createElement('button'));
        b.setAttribute('data-remote-src', 'javascript:alert(1)');
        runActions('loadRemoteImage(this)', b, new Event('click'));
        expect(document.body.contains(b)).toBe(true);   // nothing replaced the button
        expect(document.querySelector('img[src^="javascript"]')).toBeNull();
    });
    it('also loses its other remote forms: a background style and a poster', () => {
        const el = render('<div style="background:url(https://evil.example/b.png)">x</div><video poster="https://evil.example/v.png"></video>');
        expect(el.querySelector('[style]')).toBeNull();
        expect(el.querySelector('video')?.getAttribute('poster') ?? null).toBeNull();
    });
});

describe('at Local privacy', () => {
    beforeEach(() => localStorage.setItem('fg_privacy_level', 'local'));
    it('the label cannot be clicked, and says nothing is sent', () => {
        const el = render(`![a chart](${URL1})`);
        expect(el.querySelector('img,button')).toBeNull();
        const chip = el.querySelector('span.fg-remote-img') as HTMLElement;
        expect(chip.textContent).toBe('Image blocked · a chart · evil.example');
        expect(chip.title).toMatch(/Privacy level Local/);
        expect(chip.title).toMatch(/nothing is sent/);
        expect(chip.title).toContain(`GET ${URL1}`);
        expect(chip.hasAttribute('data-onclick')).toBe(false);
    });
    it('a chip rendered earlier does not load after the level is changed to Local', () => {
        localStorage.setItem('fg_privacy_level', 'routed');
        const el = render(`![x](${URL1})`);
        const chip = el.querySelector('button.fg-remote-img') as HTMLElement;
        localStorage.setItem('fg_privacy_level', 'local');
        runActions(chip.getAttribute('data-onclick')!, chip, new Event('click'));
        expect(el.querySelector('img')).toBeNull();
    });
});
