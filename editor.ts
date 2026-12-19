// editor.js — FreeGent: lazy-loaded CodeMirror 6 editor for file tabs
// Loaded dynamically, not at page startup: the chunks are fetched in the background once the page is idle, so the first file tab
// does not wait (opening a file before that still loads them on demand).

import { getPrivacyLevel } from './privacy.js';

let _cmPromise: Promise<{ basicSetup: any; EditorView: any; EditorState: any; langJS: any; langPY: any; langHTML: any; langCSS: any; langMD: any; langJSON: any }> | null = null;

// Load CodeMirror 6 and language packs once, cache the promise.
// The editor libraries are part of the build (npm packages, split into chunks Vite loads on demand), not scripts fetched from a CDN: a CDN or an upstream release
// cannot put code of its own into the page, which holds the API keys and the chats (security review 2026-12-05 H-4). Each is named in full, so the bundler finds it.
const _MODULES: Record<string, () => Promise<any>> = {
    'codemirror': () => import('codemirror'),
    '@codemirror/language': () => import('@codemirror/language'),
    '@codemirror/lang-javascript': () => import('@codemirror/lang-javascript'),
    '@codemirror/lang-python': () => import('@codemirror/lang-python'),
    '@codemirror/lang-html': () => import('@codemirror/lang-html'),
    '@codemirror/lang-css': () => import('@codemirror/lang-css'),
    '@codemirror/lang-markdown': () => import('@codemirror/lang-markdown'),
    '@codemirror/lang-json': () => import('@codemirror/lang-json'),
    '@codemirror/lang-yaml': () => import('@codemirror/lang-yaml'),
    '@codemirror/lang-sql': () => import('@codemirror/lang-sql'),
    '@codemirror/lang-xml': () => import('@codemirror/lang-xml'),
    '@codemirror/lang-cpp': () => import('@codemirror/lang-cpp'),
    '@codemirror/lang-java': () => import('@codemirror/lang-java'),
    '@codemirror/lang-go': () => import('@codemirror/lang-go'),
    '@codemirror/lang-rust': () => import('@codemirror/lang-rust'),
    '@codemirror/legacy-modes/mode/shell': () => import('@codemirror/legacy-modes/mode/shell'),
};
const _bundled = (name: string): Promise<any> => { const load = _MODULES[name]; return load ? load() : Promise.reject(new Error(`no editor module ${name}`)); };

function _loadCM() {
    if (_cmPromise) return _cmPromise;
    _cmPromise = (async () => {
        const [setup, js, py, htm, cssMod, md, json] = await Promise.all([
            _bundled('codemirror'), _bundled('@codemirror/lang-javascript'), _bundled('@codemirror/lang-python'), _bundled('@codemirror/lang-html'),
            _bundled('@codemirror/lang-css'), _bundled('@codemirror/lang-markdown'), _bundled('@codemirror/lang-json'),
        ]);
        // `codemirror` exports EditorView but not EditorState, so the class is taken from a view's own state.
        const _probe = new setup.EditorView();
        const EditorState = _probe.state.constructor;
        _probe.destroy();
        return {
            basicSetup: setup.basicSetup,
            EditorView:  setup.EditorView,
            EditorState,
            langJS:   js.javascript,
            langPY:   py.python,
            langHTML: htm.html,
            langCSS:  cssMod.css,
            langMD:   md.markdown,
            langJSON: json.json,
        };
    })().catch(err => { _cmPromise = null; throw err; }); // reset on failure so next open retries
    return _cmPromise;
}

function _pickLanguage(filename: any, mods: any) {
    const dot = filename.lastIndexOf('.');
    const ext = (dot >= 0 ? filename.slice(dot + 1) : '').toLowerCase();   // a file called `md` has no extension (F-R22-5)
    if (['js','mjs','cjs'].includes(ext))       return mods.langJS();
    if (ext === 'tsx')                          return mods.langJS({ typescript: true, jsx: true });
    if (ext === 'ts')                           return mods.langJS({ typescript: true });
    if (['jsx'].includes(ext))                   return mods.langJS({ jsx: true });
    if (ext === 'py')                            return mods.langPY();
    if (['html','htm'].includes(ext))            return mods.langHTML();
    if (ext === 'css')                           return mods.langCSS();
    if (ext === 'md')                            return mods.langMD();
    if (ext === 'json')                          return mods.langJSON();
    return null;
}

// Languages with no pack in the first download: each one is fetched when a file of that type is opened (the setup would otherwise grow by eight
// downloads, each a way for the editor to fail to load). A pack that fails to load leaves the file editable without colours.
type LazyLang = { pkg: string; fn: string } | { legacy: string; fn: string };
const _LAZY_BY_EXT: Record<string, LazyLang> = {
    yaml: { pkg: 'lang-yaml', fn: 'yaml' }, yml: { pkg: 'lang-yaml', fn: 'yaml' },
    sql: { pkg: 'lang-sql', fn: 'sql' },
    xml: { pkg: 'lang-xml', fn: 'xml' }, svg: { pkg: 'lang-xml', fn: 'xml' }, xsl: { pkg: 'lang-xml', fn: 'xml' }, xsd: { pkg: 'lang-xml', fn: 'xml' },
    c: { pkg: 'lang-cpp', fn: 'cpp' }, h: { pkg: 'lang-cpp', fn: 'cpp' }, cc: { pkg: 'lang-cpp', fn: 'cpp' }, cpp: { pkg: 'lang-cpp', fn: 'cpp' },
    cxx: { pkg: 'lang-cpp', fn: 'cpp' }, hxx: { pkg: 'lang-cpp', fn: 'cpp' }, hpp: { pkg: 'lang-cpp', fn: 'cpp' }, hh: { pkg: 'lang-cpp', fn: 'cpp' },
    java: { pkg: 'lang-java', fn: 'java' },
    go: { pkg: 'lang-go', fn: 'go' },
    rs: { pkg: 'lang-rust', fn: 'rust' },
    sh: { legacy: 'shell', fn: 'shell' }, bash: { legacy: 'shell', fn: 'shell' }, zsh: { legacy: 'shell', fn: 'shell' },
};
// An extension needs a dot (a file called `sql` has none), and an own entry (`notes.constructor` must not find Object.prototype's) (review of 2287122).
export const _lazyLanguageOf = (filename: string): LazyLang | null => {
    const base = filename.split('/').pop() || '';
    const i = base.lastIndexOf('.');
    const ext = i > 0 || (i === 0 && base.length > 1) ? base.slice(i + 1).toLowerCase() : '';
    return ext && Object.prototype.hasOwnProperty.call(_LAZY_BY_EXT, ext) ? _LAZY_BY_EXT[ext] : null;
};

const _lazyCache = new Map<string, Promise<any>>();
/** The language extension for a lazily loaded type, or null when its pack cannot be had. `importer` is the module loader (replaced in tests). */
export async function _loadLazyLanguage(spec: LazyLang, importer: (module: string) => Promise<any> = _bundled): Promise<any> {
    const key = 'pkg' in spec ? spec.pkg : spec.legacy;
    let p = _lazyCache.get(key);
    if (!p) {
        p = (async () => {
            if ('pkg' in spec) return (await importer(`@codemirror/${spec.pkg}`))[spec.fn]();
            // Legacy (stream) modes are wrapped by the language package that the editor itself uses.
            const [lang, mode] = await Promise.all([importer('@codemirror/language'), importer(`@codemirror/legacy-modes/mode/${spec.legacy}`)]);
            return lang.StreamLanguage.define(mode[spec.fn]);
        })();
        _lazyCache.set(key, p);
        p.catch(() => _lazyCache.delete(key));   // a failure is tried again next time
    }
    try { return await p; } catch { return null; }
}

// ── Public API ─────────────────────────────────────────────────────────────

// Where the editor library cannot load (an old browser, a blocked CDN) the file is still editable: a text box with the little of the EditorView
// interface the tabs use (state.doc, dispatch of a whole-text replacement, destroy), so saving, the dirty mark and external-change handling work as before.
export function _plainEditor(container: any, content: any, { onSave, onChange }: { onSave?: (c: string) => void; onChange?: (c: string) => void }) {
    const ta = document.createElement('textarea');
    ta.className = 'file-panel-textarea';
    ta.value = content;
    ta.spellcheck = false;
    ta.setAttribute('autocapitalize', 'off'); ta.setAttribute('autocomplete', 'off'); ta.setAttribute('autocorrect', 'off'); ta.setAttribute('wrap', 'off');
    ta.addEventListener('input', () => onChange?.(ta.value));
    let release = false;   // Escape, then Tab, moves on to the next control; Shift+Tab always does
    ta.addEventListener('blur', () => { release = false; });
    ta.addEventListener('keydown', e => {
        if (e.key === 'Escape') { release = true; return; }
        if (e.key === 'Tab' && release) { release = false; return; }
        if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) release = false;   // typing after Escape cancels it: the next Tab indents (R119-3)
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); onSave?.(ta.value); }
        else if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {   // a tab character, as in the editor, not a jump to the next control
            e.preventDefault();
            const a = ta.selectionStart, b = ta.selectionEnd;
            ta.setRangeText('\t', a, b, 'end'); onChange?.(ta.value);
        }
    });
    container.appendChild(ta);
    return {
        plain: true,
        state: { doc: { toString: () => ta.value, get length() { return ta.value.length; } } },
        dispatch(tr: { changes: { insert: string } }) { ta.value = tr.changes.insert; onChange?.(ta.value); },
        destroy() { ta.remove(); },
    };
}

// Returns the EditorView, or null if CM fails to load (falls back to plain <pre>).
// Options: onSave(content), onChange(content), readOnly (bool)
async function createEditor(container: any, filename: any, content: any, { onSave, onChange, readOnly = false }: { onSave?: (content: string) => void; onChange?: (content: string) => void; readOnly?: boolean } = {}) {
    let mods: Awaited<ReturnType<typeof _loadCM>>;
    try {
        mods = await _loadCM();
    } catch (err: any) {
        console.warn('[editor] CodeMirror failed to load, using a plain text box:', err.message);
        if (!readOnly) return _plainEditor(container, content, { onSave, onChange });
        const pre = document.createElement('pre');
        pre.className = 'file-panel-pre';
        pre.textContent = content;
        container.appendChild(pre);
        return null;
    }

    const { EditorView, EditorState, basicSetup } = mods;
    if (!EditorView) throw new Error('EditorView not loaded — check the editor bundle');
    let lang = _pickLanguage(filename, mods);
    if (!lang) { const spec = _lazyLanguageOf(filename); if (spec) lang = await _loadLazyLanguage(spec); }

    const extensions = [
        basicSetup,
        EditorView.lineWrapping,
        ...(lang ? [lang] : []),
        ...(readOnly ? [EditorState.readOnly.of(true)] : []),
    ];

    if (onSave) {
        extensions.push(EditorView.domEventHandlers({
            keydown(event: any, view: any) {
                if ((event.ctrlKey || event.metaKey) && event.key === 's') {
                    event.preventDefault();
                    onSave(view.state.doc.toString());
                    return true;
                }
            }
        }));
    }

    if (onChange) {
        extensions.push(EditorView.updateListener.of((update: any) => {
            if (update.docChanged) onChange(update.view.state.doc.toString());
        }));
    }

    const view = new EditorView({
        state: EditorState.create({ doc: content, extensions }),
        parent: container,
    });

    return view;
}

function setEditorContent(view: any, content: any) {
    if (!view) return;
    view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: content }
    });
}

// Warm the cache after the page has settled. Skipped on Data Saver and where the privacy level keeps third-party
// requests off (below Routed); the editor then loads on first use as before.
function _warmEditor(): void {
    try {
        if ((navigator as any).connection?.saveData) return;
        if (getPrivacyLevel() !== 'routed') return;
    } catch { /* storage blocked: warm anyway */ }
    _loadCM().catch(() => {});   // a failure resets the cache; the first real open retries
}
function _scheduleWarmEditor(): void {
    const idle = (window as any).requestIdleCallback as ((cb: () => void, o?: { timeout: number }) => void) | undefined;
    setTimeout(() => idle ? idle(_warmEditor, { timeout: 5000 }) : _warmEditor(), 1500);   // Safari has no requestIdleCallback
}
if (document.readyState === 'complete') _scheduleWarmEditor();
else window.addEventListener('load', _scheduleWarmEditor, { once: true });

Object.assign(window, { createEditor, setEditorContent });

