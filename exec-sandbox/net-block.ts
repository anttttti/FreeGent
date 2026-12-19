// exec-sandbox/net-block.ts — the other ways out of the frame. Code in the sandbox reaches the network through fetch, which sandboxFetch / worker-fetch send past the host's checks
// (credential values, the --fetch-allow list, server keys). XMLHttpRequest, WebSocket, EventSource and sendBeacon went around those checks, so they refuse here and say what to use.
// This is a narrowing of the usual paths, not a containment: the frame's CSP is what would enforce it (see the 2026-12-15 review notes), and a child frame or a script element still
// reach out. Pyodide and the WASM shell use fetch only.

const REFUSAL = 'network access from sandboxed code goes through fetch(): XMLHttpRequest, WebSocket, EventSource, RTCPeerConnection and sendBeacon are not available here';

export function blockOtherNetwork(scope: any = globalThis): void {
    const refuse = () => { throw new Error(REFUSAL); };
    // Not configurable and not writable: `delete` or an assignment by the code must not bring the native back (R-2026-12-17 S2). RTCPeerConnection is a data channel to any peer (S4).
    for (const name of ['XMLHttpRequest', 'WebSocket', 'EventSource', 'RTCPeerConnection', 'webkitRTCPeerConnection']) {
        if (scope[name] === undefined) continue;
        try { Object.defineProperty(scope, name, { value: function () { refuse(); }, configurable: false, writable: false }); } catch { /* a frozen scope: left as it is */ }
    }
    try { if (scope.navigator && typeof scope.navigator.sendBeacon === 'function') Object.defineProperty(scope.navigator, 'sendBeacon', { value: () => false, configurable: false, writable: false }); } catch { /* read-only */ }
}
