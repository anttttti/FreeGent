// pyodide-pinned.ts — Pyodide's core files, fetched and checked against PYODIDE_PINS (pyodide-version.ts) before anything runs them. Used by the sandbox worker (pyodide-worker.ts) and by the
// shell's `python` command (shiro/commands/python.ts): a CDN that served other bytes is refused instead of run beside the agent's code (ZE27a).
import { PYODIDE_CDN, PYODIDE_VERSION, PYODIDE_PINS, PYODIDE_MJS_PIN } from './pyodide-version';
import { sha256 } from '../shiro/commands/checksums';

export interface PinnedFile { bytes: Uint8Array; type: string }
const _TYPES: Record<string, string> = { js: 'text/javascript', mjs: 'text/javascript', wasm: 'application/wasm', json: 'application/json', zip: 'application/zip' };
const _hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map(x => x.toString(16).padStart(2, '0')).join('');
// A sandboxed frame has an opaque origin, where crypto.subtle may be missing (shiro/wasi-packages.ts falls back the same way).
export const sha256Hex = async (buf: ArrayBuffer): Promise<string> => _hex(typeof crypto !== 'undefined' && crypto.subtle?.digest ? await crypto.subtle.digest('SHA-256', buf) : sha256(new Uint8Array(buf)));

/** url → verified bytes, for the files the loader runs or instantiates (`withMjs`: also the ES-module loader the shell uses). Throws when one does not match its pin. */
export async function fetchPinnedFiles(fetchFn: typeof fetch, withMjs = false): Promise<Map<string, PinnedFile>> {
    if (PYODIDE_PINS.version !== PYODIDE_VERSION) throw new Error(`no integrity pins for Pyodide ${PYODIDE_VERSION}: update PYODIDE_PINS`);
    const want: Record<string, string> = { ...PYODIDE_PINS.files, ...(withMjs ? { 'pyodide.mjs': PYODIDE_MJS_PIN } : {}) };
    const out = new Map<string, PinnedFile>();
    await Promise.all(Object.entries(want).map(async ([name, pin]) => {
        const r = await fetchFn(PYODIDE_CDN + name);
        if (!r.ok) throw new Error(`Pyodide file ${name}: HTTP ${r.status}`);
        const buf = await r.arrayBuffer();
        if (await sha256Hex(buf) !== pin) throw new Error(`Pyodide file ${name} does not match its pinned hash: not run`);
        out.set(PYODIDE_CDN + name, { bytes: new Uint8Array(buf), type: _TYPES[name.split('.').pop()!] ?? 'application/octet-stream' });
    }));
    return out;
}

/** A fetch that answers the pinned URLs from the verified bytes and passes everything else on. */
export function serveVerified(files: Map<string, PinnedFile>, outer: typeof fetch): typeof fetch {
    return (async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
        const f = files.get(url);
        return f ? new Response(f.bytes as BlobPart, { status: 200, headers: { 'Content-Type': f.type } }) : outer(input, init);
    }) as typeof fetch;
}

/** Blob URLs of the verified scripts, by their CDN URL. */
export function scriptBlobUrls(files: Map<string, PinnedFile>): Map<string, string> {
    const blobs = new Map<string, string>();
    for (const [url, f] of files) if (f.type === 'text/javascript') blobs.set(url, URL.createObjectURL(new Blob([f.bytes as BlobPart], { type: f.type })));
    return blobs;
}

/** pyodide.mjs imports `pyodide.asm.js` with a bare dynamic import(), which takes no hash: its single loadScript line is made to ask `globalThis.__fgPyodideUrl` first, which returns
 *  the verified blob URL. The text is the pinned one, so the replacement either matches exactly once or the loader is refused. */
export function patchLoaderModule(src: string): string {
    const from = 'o(async e=>await import(e),"loadScript")';
    if (src.split(from).length !== 2) throw new Error('the Pyodide module loader is not the pinned one: not run');
    return src.replace(from, 'o(async e=>await import(globalThis.__fgPyodideUrl(e)),"loadScript")');
}
