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

export async function summarizeRequest(input: any, init: any = {}): Promise<RequestSummary> {
    const isReq = typeof Request === 'function' && input instanceof Request;
    const url = isReq ? input.url : String(input ?? '');   // fetch coerces anything else with String() too, so the check sees what is sent
    const method = String(init.method ?? (isReq ? input.method : 'GET')).toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? (isReq ? input.headers : undefined)).forEach((v, k) => { headers[k] = v; });
    const body = init.body != null ? await bodyText(init.body) : isReq && input.body ? await bodyText(await input.clone().blob()) : '';   // as a Blob: the size cap holds here too
    return { url, method, headers, body };
}
