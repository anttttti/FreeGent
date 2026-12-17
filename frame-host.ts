// frame-host.ts — FreeGent: puts a document that runs scripts into a sandboxed iframe.
//
// Not srcdoc: a srcdoc document inherits this page's Content-Security-Policy, whose script-src has no 'unsafe-inline', so none of a preview's own
// scripts would run. The frame loads public/fg-frame.html and is sent its document when that asks for it. The key in the URL's fragment is the
// frame's own: a frame whose page has navigated to another site asks without it and is sent nothing. The host then navigates to a blob: URL of the
// document, so a reload of the frame reloads that.
// Frames with no scripts (sandbox="") have no use for this and keep srcdoc.

const docs = new WeakMap<HTMLIFrameElement, { key: string; doc: string }>();
let listening = false;

function onMessage(e: MessageEvent): void {
    if (e.data?.fg !== 'frame-ready') return;
    for (const f of Array.from(document.querySelectorAll('iframe'))) {
        if (f.contentWindow !== e.source) continue;
        const held = docs.get(f);
        if (held && held.key === e.data.key) f.contentWindow!.postMessage({ fgFrame: held.key, doc: held.doc }, '*');
        return;
    }
}

export function setFrameDoc(iframe: HTMLIFrameElement, doc: string): void {
    if (!listening) { listening = true; window.addEventListener('message', onMessage); }
    const key = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    docs.set(iframe, { key, doc });
    const url = new URL('fg-frame.html', document.baseURI);
    url.search = key;   // a new document, not a fragment navigation of the old one
    url.hash = key;
    iframe.src = url.href;
}

/** The document a frame was last given. */
export function frameDoc(iframe: Element | null): string {
    return (iframe && docs.get(iframe as HTMLIFrameElement)?.doc) || '';
}
