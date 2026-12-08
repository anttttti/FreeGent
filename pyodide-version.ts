// One Pyodide release for the sandbox worker and the Python runner page. 0.27.x cannot start in a browser whose
// locale is Arabic (ar, ar-SA): "Fatal Python error: init_fs_encoding" and no Python at all; 0.28 does.
export const PYODIDE_VERSION = '0.28.3';
export const PYODIDE_CDN = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

// sha256 of the files the loader runs or instantiates, for PYODIDE_VERSION (jsDelivr, full build). The sandbox worker fetches each, checks it against this table, and only then
// evaluates or instantiates it (pyodide-worker.ts): a CDN that served other bytes would otherwise run its code beside the agent's. Packages are checked by Pyodide against the lock file's own
// hashes, and the lock file is pinned here. Update the table together with PYODIDE_VERSION: `curl -s <url> | sha256sum` for each name.
export const PYODIDE_PINS: { version: string; files: Record<string, string> } = {
    version: '0.28.3',
    files: {
        'pyodide.js':        '24a458425dcb4ea9836eb5ce26701d18cb769374e2b79247602ba605bf093278',
        'pyodide.asm.js':    'b22e5831eade9ff10e6fe2c811c68688cd91f10154377b4f80debcf5bafa1e56',
        'pyodide.asm.wasm':  '5effb6a1a6cc4a1a85bec4622701aa797c031e1de923cbbaf2ad47abdc4ab325',
        'python_stdlib.zip': '71fee17f88a6260ec8c9c7c063533ee59c021fdc88a1ce76247378d3c4a35f4c',
        'pyodide-lock.json': 'f6e6f42f451f42affbbcddb00e8c9a3278dcbf399f57aab9f3f568839a7ff4a6',
    },
};
/** The ES-module build of the loader, which the shell's `python` command imports (the worker uses pyodide.js). */
export const PYODIDE_MJS_PIN = '635a6da3218fe4e5668da595acfe8b5ce77453d597d602f19a423dd250653441';
/** The Subresource Integrity value of pyodide.js, from its pin: the runner page's <script> carries it, so the fallback page does not run an unchecked loader either. (Its asm and wasm files are
 *  fetched by the loader itself and are checked only in the sandbox worker.) */
export const PYODIDE_JS_INTEGRITY = 'sha256-' + btoa(String.fromCharCode(...PYODIDE_PINS.files['pyodide.js'].match(/../g)!.map(h => parseInt(h, 16))));
