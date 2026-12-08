// pyodide-worker.ts — runs Python in a Web Worker via Pyodide (the run itself: pyodide-run.ts).
// Bundled into one classic script by dev-api.ts buildExecSandbox().
import './polyfills';
import { runInPyodide } from './pyodide-run';
import { PYODIDE_CDN, PYODIDE_VERSION, PYODIDE_PINS } from './pyodide-version';
import { installWorkerFetch, handleNetReply } from './exec-sandbox/worker-fetch';
import { sha256 } from './shiro/commands/checksums';

let pyodide: any = null;

// The core files come through a check against pyodide-version.ts PYODIDE_PINS before anything runs (ZE27a). importScripts takes no hash, so each is fetched here, compared, and handed to
// the loader as a blob URL (the scripts) or as the answer to its own fetch (wasm, stdlib, lock file). Anything else Pyodide loads goes out as before.
const _nativeFetch = self.fetch.bind(self);
const _verified = new Map<string, { bytes: Uint8Array; type: string }>();
const _TYPES: Record<string, string> = { js: 'text/javascript', wasm: 'application/wasm', json: 'application/json', zip: 'application/zip' };
const _hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map(x => x.toString(16).padStart(2, '0')).join('');
// A sandboxed frame has an opaque origin, where crypto.subtle may be missing (shiro/wasi-packages.ts falls back the same way).
const _sha256 = async (buf: ArrayBuffer): Promise<string> => _hex(typeof crypto !== 'undefined' && crypto.subtle?.digest ? await crypto.subtle.digest('SHA-256', buf) : sha256(new Uint8Array(buf)));
async function _fetchPinned(name: string): Promise<void> {
    if (PYODIDE_PINS.version !== PYODIDE_VERSION) throw new Error(`no integrity pins for Pyodide ${PYODIDE_VERSION}: update PYODIDE_PINS`);
    const r = await _nativeFetch(PYODIDE_CDN + name);
    if (!r.ok) throw new Error(`Pyodide file ${name}: HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    if (await _sha256(buf) !== PYODIDE_PINS.files[name]) throw new Error(`Pyodide file ${name} does not match its pinned hash: not run`);
    _verified.set(PYODIDE_CDN + name, { bytes: new Uint8Array(buf), type: _TYPES[name.split('.').pop()!] ?? 'application/octet-stream' });
}
async function _loadPinnedLoader(): Promise<void> {
    await Promise.all(Object.keys(PYODIDE_PINS.files).map(_fetchPinned));
    const blobs = new Map<string, string>();
    for (const [url, f] of _verified) if (f.type === 'text/javascript') blobs.set(url, URL.createObjectURL(new Blob([f.bytes as BlobPart], { type: f.type })));
    const realImport = self.importScripts.bind(self);
    (self as any).importScripts = (...urls: string[]) => realImport(...urls.map(u => blobs.get(String(u)) ?? u));
    importScripts(PYODIDE_CDN + 'pyodide.js');
}
// Installed after installWorkerFetch below, so it is the outermost fetch: the pinned files never leave the worker twice.
const _serveVerified = () => {
    const outer = self.fetch.bind(self);
    self.fetch = (async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
        const f = _verified.get(url);
        return f ? new Response(f.bytes as BlobPart, { status: 200, headers: { 'Content-Type': f.type } }) : outer(input, init);
    }) as typeof fetch;
};

// Network: fetch (used by pyodide.http.pyfetch and micropip) goes out directly; a plain GET the
// browser refuses is retried through the page (exec-sandbox/worker-fetch.ts).
installWorkerFetch();
_serveVerified();

async function init() {
    try {
        await _loadPinnedLoader();
        pyodide = await loadPyodide({
            indexURL: PYODIDE_CDN
        });
        await pyodide.loadPackage("micropip");

        // In-memory /workspace: the page sends the workspace files with every run and it is
        // emptied after the run (the workspace is the only lasting copy). The worker runs in the
        // exec sandbox's opaque origin, where IndexedDB (IDBFS) is not available.
        pyodide.FS.mkdirTree('/workspace');

        self.postMessage({ type: 'ready' });
    } catch (e) {
        self.postMessage({ type: 'error', message: e.message });
    }
}

let _runChain: Promise<void> = Promise.resolve();

self.onmessage = async ({ data }) => {
    if (handleNetReply(data)) return;
    if (data.type === 'install_packages') {
        const { id, packages } = data;
        try {
            await pyodide.runPythonAsync(`
                import micropip
                await micropip.install(${JSON.stringify(packages)})
            `);
            self.postMessage({ type: 'result', id, stdout: '', stderr: '', exit_code: 0, changedFiles: {} });
        } catch (e) {
            self.postMessage({ type: 'result', id, stdout: '', stderr: e.message, exit_code: 1, changedFiles: {} });
        }
        return;
    }

    if (data.type !== 'run') return;
    const { id, code, files, filepath } = data;

    // One run at a time: they share /workspace, which each run fills and then empties, and a
    // run awaiting (pyfetch, micropip) would otherwise see another run's files come and go.
    const prevRun = _runChain;
    let releaseRun!: () => void;
    _runChain = new Promise<void>(r => { releaseRun = r; });
    await prevRun;
    try {
        self.postMessage({ type: 'result', id, ...(await runInPyodide(pyodide, { code, files, filepath })) });
    } catch (e: any) {
        // A throw of the runner itself (not of the program, which it reports) would have left the host waiting for this id.
        self.postMessage({ type: 'result', id, stdout: '', stderr: `Python runner failed: ${e?.message ?? e}`, exit_code: 1, changedFiles: {} });
    } finally {
        releaseRun();
    }
};

init();
