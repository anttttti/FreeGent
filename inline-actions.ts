// inline-actions.ts — event handlers written as data attributes instead of onclick="…" attributes.
//
// An inline handler is code in markup: it needs every function it names to be a global and keeps a Content-Security-Policy from dropping 'unsafe-inline'. A page or a template
// now writes `data-onclick="switchSettingsTab('voice');populateVoiceTab()"`: the same short text, read here by a small parser (no eval, no new Function), and run by one
// delegated listener per event type. The text is a list of calls separated by `;`. A call is `name(args)` or `name?.(args)`; an argument is a quoted string, a number, true, false, null,
// `this` (the element that has the attribute), `this.value`, `this.checked`, `event`, or a bare name (a function name, for the generic actions below). `name` is an action of this file or a global function.
// Anything else is refused when it is read, and said once on the console.

import { getPrivacyLevel } from './privacy.js';

export type ActionArg = string | number | boolean | null | Event | Element;
interface Call { name: string; optional: boolean; args: Array<{ kind: 'lit'; v: string | number | boolean | null } | { kind: 'this' } | { kind: 'value' } | { kind: 'checked' } | { kind: 'event' } | { kind: 'ident'; v: string }> }

function splitTop(text: string, sep: string): string[] {
    const out: string[] = []; let cur = '', quote = '', depth = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote) { cur += c; if (c === '\\') { cur += text[++i] ?? ''; } else if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") { quote = c; cur += c; continue; }
        if (c === '(') depth++; else if (c === ')') depth--;
        if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
        cur += c;
    }
    out.push(cur);
    return out.map(s => s.trim()).filter(s => s !== '');
}

function parseArg(src: string): Call['args'][number] {
    if (src === 'this') return { kind: 'this' };
    if (src === 'this.value') return { kind: 'value' };
    if (src === 'this.checked') return { kind: 'checked' };
    if (src === 'event') return { kind: 'event' };
    if (src === 'true') return { kind: 'lit', v: true };
    if (src === 'false') return { kind: 'lit', v: false };
    if (src === 'null') return { kind: 'lit', v: null };
    if (/^-?\d+(?:\.\d+)?$/.test(src)) return { kind: 'lit', v: Number(src) };
    if (/^"(?:[^"\\]|\\.)*"$/.test(src)) return { kind: 'lit', v: JSON.parse(src) };
    if (/^'(?:[^'\\]|\\.)*'$/.test(src)) return { kind: 'lit', v: src.slice(1, -1).replace(/\\(.)/g, '$1') };
    if (/^[A-Za-z_$][\w$]*$/.test(src)) return { kind: 'ident', v: src };
    throw new Error(`argument not allowed: ${src}`);
}

const _parsed = new Map<string, Call[] | null>();
export function parseActions(text: string): Call[] {
    const calls: Call[] = [];
    for (const stmt of splitTop(text, ';')) {
        const m = /^([A-Za-z_$][\w$]*)(\?\.)?\(([\s\S]*)\)$/.exec(stmt);
        if (!m) throw new Error(`not a call: ${stmt}`);
        calls.push({ name: m[1], optional: !!m[2], args: splitTop(m[3], ',').map(parseArg) });
    }
    return calls;
}

// The few things the old handlers did inline that are not a call of a global function.
const ACTIONS: Record<string, (el: Element, ev: Event, ...a: any[]) => unknown> = {
    /** Enter in this field (not Shift+Enter, not while an IME is composing) runs the named function. */
    onEnter: (_el, ev, fn: string, allowShift?: boolean) => { const k = ev as KeyboardEvent; if (k.key === 'Enter' && (allowShift || !k.shiftKey) && !k.isComposing && k.keyCode !== 229) { k.preventDefault(); (globalThis as any)[fn]?.(); } },
    /** Enter or Space on a focusable non-button activates it like a click. */
    activateOnKey: (el, ev) => { const k = ev as KeyboardEvent; if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); (el as HTMLElement).click(); } },
    /** A click on the backdrop itself (not on what is inside it) runs the named function. */
    onBackdrop: (el, ev, fn: string) => { if (ev.target === el) (globalThis as any)[fn]?.(); },
    hideEl: (_el, _ev, id: string) => { const e = document.getElementById(id); if (e) e.style.display = 'none'; },
    clickEl: (_el, _ev, id: string) => (document.getElementById(id) as HTMLElement | null)?.click(),
    removeEl: (_el, _ev, id: string) => document.getElementById(id)?.remove(),
    setTextOf: (_el, _ev, id: string, text: unknown) => { const e = document.getElementById(id); if (e) e.textContent = String(text ?? ''); },
    setValueOf: (_el, _ev, id: string, v: unknown) => { const e = document.getElementById(id) as HTMLInputElement | null; if (e) e.value = String(v ?? ''); },
    setStored: (el, _ev, key: string, v: unknown) => { try { localStorage.setItem(key, String(v ?? '').trim()); } catch { /* storage blocked */ } void el; },
    preventDefault: (_el, ev) => ev.preventDefault(),
    /** A held remote image (chat-render.ts _remoteImageChips): the click is the user's choice to send that request. Not at Local privacy, whatever the markup says. */
    loadRemoteImage: (el) => {
        const url = el.getAttribute('data-remote-src') ?? '';
        let ok = false; try { ok = /^https?:$/.test(new URL(url).protocol) && getPrivacyLevel() !== 'local'; } catch { /* not a URL */ }
        if (!ok) return;
        const img = document.createElement('img');
        img.referrerPolicy = 'no-referrer';   // the address is the one thing the host is told; not the page it is shown on
        img.alt = el.getAttribute('data-alt') ?? '';
        img.src = url;
        el.replaceWith(img);
    },
    closeInputModelPicker: () => document.getElementById('input-model-picker')?.classList.remove('picker-open'),
};
export const _actionNames = (): string[] => Object.keys(ACTIONS);

function resolve(call: Call, el: Element, ev: Event): void {
    const args = call.args.map(a => a.kind === 'lit' ? a.v : a.kind === 'this' ? el : a.kind === 'value' ? (el as HTMLInputElement).value : a.kind === 'checked' ? (el as HTMLInputElement).checked : a.kind === 'event' ? ev : a.v);
    const own = Object.hasOwn(ACTIONS, call.name) ? ACTIONS[call.name] : null;
    if (own) { own(el, ev, ...args); return; }
    const fn = (globalThis as any)[call.name];
    if (typeof fn === 'function') { fn.apply(globalThis, args); return; }
    if (!call.optional) console.warn(`[inline-actions] ${call.name} is not a function`);
}

export function runActions(text: string, el: Element, ev: Event): void {
    let calls = _parsed.get(text);
    if (calls === undefined) {
        try { calls = parseActions(text); } catch (e: any) { console.warn(`[inline-actions] refused "${text.slice(0, 80)}": ${e?.message}`); calls = null; }
        if (_parsed.size >= 2000) _parsed.clear();   // action texts built from data (a name in a rail row) would otherwise stay for the whole session
        _parsed.set(text, calls);
    }
    if (!calls) return;
    for (const c of calls) { try { resolve(c, el, ev); } catch (e) { console.error('[inline-actions]', e); } }
}

const EVENTS = ['click', 'change', 'input', 'keydown', 'mousedown', 'dragstart', 'dragover', 'dragleave', 'dragend', 'drop', 'touchstart', 'touchmove', 'touchend', 'touchcancel',
    'mouseenter', 'mouseleave', 'focus', 'blur'] as const;
// These do not bubble: heard in the capture phase, for the element that is their target.
const NO_BUBBLE = new Set<string>(['mouseenter', 'mouseleave', 'focus', 'blur']);
let _installed = false;
// On <body>, not on the document: a handler that stops the event (a menu's own click, so the click-outside listener on the document or the window does not close it at once) must still
// stop those, as an onclick attribute on the element did.
export function installInlineActions(root: HTMLElement = document.body): void {
    if (_installed) return;
    _installed = true;
    for (const type of EVENTS) {
        const attr = `data-on${type}`;
        root.addEventListener(type, ev => {
            if (NO_BUBBLE.has(type)) { const el = ev.target instanceof Element ? ev.target : null; const t = el?.getAttribute(attr); if (t && el) runActions(t, el, ev); return; }
            // As an onclick attribute would: from the element up, each element that has the attribute, until a handler stops the event.
            for (let el = ev.target instanceof Element ? ev.target : null; el; el = el.parentElement) {
                const t = el.getAttribute(attr);
                if (t) runActions(t, el, ev);
                if (ev.cancelBubble) break;
            }
        }, NO_BUBBLE.has(type) ? true : type.startsWith('touch') ? { passive: false } : false);   // browsers make touch listeners on <body> passive unless told otherwise, and the reorder handle calls preventDefault
    }
}
if (typeof document !== 'undefined' && document.body) installInlineActions();
