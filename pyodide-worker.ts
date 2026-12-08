// pyodide-worker.ts — runs Python in a Web Worker via Pyodide (the run itself: pyodide-run.ts).
// Bundled into one classic script by dev-api.ts buildExecSandbox().
import './polyfills';
import { runInPyodide } from './pyodide-run';
import { PYODIDE_CDN } from './pyodide-version';
import { fetchPinnedFiles, serveVerified, scriptBlobUrls, type PinnedFile } from './pyodide-pinned';
import { installWorkerFetch, handleNetReply } from './exec-sandbox/worker-fetch';

let pyodide: any = null;

// The core files come through a check against pyodide-version.ts PYODIDE_PINS before anything runs (ZE27a; pyodide-pinned.ts). importScripts takes no hash, so each is fetched there, compared, and handed
// to the loader as a blob URL (the scripts) or as the answer to its own fetch (wasm, stdlib, lock file). Anything else Pyodide loads goes out as before.
const _nativeFetch = self.fetch.bind(self);
const _verified = new Map<string, PinnedFile>();   // filled by _loadPinnedLoader; _serveVerified holds this same map
async function _loadPinnedLoader(): Promise<void> {
    for (const [url, f] of await fetchPinnedFiles(_nativeFetch)) _verified.set(url, f);
    const blobs = scriptBlobUrls(_verified);
    const realImport = self.importScripts.bind(self);
    (self as any).importScripts = (...urls: string[]) => realImport(...urls.map(u => blobs.get(String(u)) ?? u));
    importScripts(PYODIDE_CDN + 'pyodide.js');
}
// Installed after installWorkerFetch below, so it is the outermost fetch: the pinned files never leave the worker twice.
const _serveVerified = () => { self.fetch = serveVerified(_verified, self.fetch.bind(self)); };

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
