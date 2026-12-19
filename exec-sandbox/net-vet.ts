// exec-sandbox/net-vet.ts — what a request from sandboxed code says, as text for the page to check before the request leaves
// (exec-sandbox-host.ts _vetNet: server-key placeholders, --fetch-allow, a value read from a credential file). The frame and its workers
// send requests directly to any site that allows every origin, so the page cannot see them unless the sender describes them first.

export interface RequestSummary { url: string; method: string; headers: Record<string, string>; body: string }

const UNCHECKED = /^(?:data|blob):/i;   // no network
export const needsVetting = (url: string): boolean => !UNCHECKED.test(url);

// Decoding a body is a copy of it as text (two bytes a character), and the page makes another to check it: past this size it is refused like a stream, not copied.
const BODY_CHECK_MAX_BYTES = 16 * 1024 * 1024;
const _tooBig = () => new TypeError('this request body is over 16 MB and cannot be checked before it is sent');
async function bodyText(body: any): Promise<string> {
    if (body == null) return '';
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof ArrayBuffer) { if (body.byteLength > BODY_CHECK_MAX_BYTES) throw _tooBig(); return new TextDecoder().decode(body); }
    if (ArrayBuffer.isView(body)) { if (body.byteLength > BODY_CHECK_MAX_BYTES) throw _tooBig(); return new TextDecoder().decode(body); }
    if (typeof Blob === 'function' && body instanceof Blob) { if (body.size > BODY_CHECK_MAX_BYTES) throw _tooBig(); return await body.text(); }
    if (typeof FormData === 'function' && body instanceof FormData) {
        const parts: string[] = [];
        let size = 0;
        for (const [, v] of body.entries()) if ((size += typeof v === 'string' ? v.length : v.size) > BODY_CHECK_MAX_BYTES) throw _tooBig();
        for (const [k, v] of body.entries()) parts.push(k, typeof v === 'string' ? v : await v.text());
        return parts.join('\n');
    }
    // A stream cannot be read without consuming it: it is not sent.
    throw new TypeError('this request body cannot be checked before it is sent');
}

/** What fetch is given, read once: a string, or a Request. Anything else is coerced here, because the check and fetch would each coerce it
 *  and an object whose toString() answers differently each time could show the page one URL and send another (R95b-1). */
export function pinInput(input: any): any {
    return typeof input === 'string' || (typeof Request === 'function' && input instanceof Request) ? input : String(input ?? '');
}

// A Request body is read in pieces and refused past the cap while it is read: clone().blob() held the whole body before the size was looked at (R95b-5).
async function requestBodyText(req: Request): Promise<string> {
    const reader = req.clone().body!.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((size += value.byteLength) > BODY_CHECK_MAX_BYTES) { reader.cancel().catch(() => {}); throw _tooBig(); }
        chunks.push(value);
    }
    const dec = new TextDecoder();
    return chunks.map((c, i) => dec.decode(c, { stream: i < chunks.length - 1 })).join('');
}

export async function summarizeRequest(input: any, init: any = {}): Promise<RequestSummary> {
    const isReq = typeof Request === 'function' && input instanceof Request;
    const url = isReq ? input.url : String(input ?? '');   // fetch coerces anything else with String() too, so the check sees what is sent
    const method = String(init.method ?? (isReq ? input.method : 'GET')).toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? (isReq ? input.headers : undefined)).forEach((v, k) => { headers[k] = v; });
    const body = init.body != null ? await bodyText(init.body) : isReq && input.body ? await requestBodyText(input) : '';
    return { url, method, headers, body };
}
