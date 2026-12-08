// node:zlib for the browser shell. The module was an identity stub (gzipSync(x) returned x, gunzipSync of a real .gz returned the compressed bytes), so every script that
// wrote or read a gzip/zlib/deflate stream corrupted its data without an error. This one reads any deflate stream (stored, fixed and dynamic Huffman: puff.c's algorithm) and
// writes valid streams with stored blocks (no size reduction: the web's CompressionStream is asynchronous and these calls are synchronous). Checked against node:zlib
// in tests/shiro-zlib.test.ts: our output is inflated by Node and Node's output by us. Brotli and zstd are not implemented and throw when called.

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

type Huff = { count: Uint16Array; symbol: Uint16Array };
function huff(lengths: ArrayLike<number>, n: number): Huff {
  const count = new Uint16Array(16), symbol = new Uint16Array(n), offs = new Uint16Array(16);
  for (let i = 0; i < n; i++) count[lengths[i]]++;
  for (let l = 1; l < 15; l++) offs[l + 1] = offs[l] + count[l];
  for (let i = 0; i < n; i++) if (lengths[i]) symbol[offs[lengths[i]]++] = i;
  return { count, symbol };
}
let FIXED: [Huff, Huff] | null = null;
const fixedTables = (): [Huff, Huff] => FIXED ??= (() => {
  const l = new Uint8Array(288); l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
  return [huff(l, 288), huff(new Uint8Array(30).fill(5), 30)] as [Huff, Huff];
})();

export class ZlibError extends Error { code: string; errno: number; constructor(msg: string, code = 'Z_DATA_ERROR', errno = -3) { super(msg); this.code = code; this.errno = errno; } }

const MAX_INFLATED = 256 * 1024 * 1024;

/** Inflate a raw deflate stream; `end` is the index after the last byte it used. */
/** `limit` is what the caller still has room for (a gzip file of many members shares one bound). */
export function inflateRaw(src: Uint8Array, limit = MAX_INFLATED): { data: Uint8Array; end: number } {
  let pos = 0, bitbuf = 0, bitcnt = 0, out = new Uint8Array(Math.min(limit, Math.max(1024, src.length * 4))), o = 0;
  // Past MAX_INFLATED a stream is a bomb (KB to GB), not data: the other inflaters of the repo stop at the same 256 MB (inflate.ts, shiro/utils/streams.ts).
  const need = (n: number) => { if (o + n > limit) throw new ZlibError('inflated data is larger than the 256 MB limit', 'ERR_BUFFER_TOO_LARGE', -5); if (o + n > out.length) { const b = new Uint8Array(Math.min(Math.max(out.length * 2, o + n), limit)); b.set(out.subarray(0, o)); out = b; } };
  const bits = (n: number): number => {
    let v = bitbuf;
    while (bitcnt < n) { if (pos >= src.length) throw new ZlibError('unexpected end of file', 'Z_BUF_ERROR', -5); v |= src[pos++] << bitcnt; bitcnt += 8; }
    bitbuf = v >> n; bitcnt -= n; return v & ((1 << n) - 1);
  };
  const decode = (h: Huff): number => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len <= 15; len++) {
      code |= bits(1); const count = h.count[len];
      if (code - count < first) return h.symbol[index + (code - first)];
      index += count; first += count; first <<= 1; code <<= 1;
    }
    throw new ZlibError('invalid code');
  };
  const codes = (lc: Huff, dc: Huff) => {
    for (;;) {
      const sym = decode(lc);
      if (sym < 256) { need(1); out[o++] = sym; }
      else if (sym === 256) return;
      else {
        const s = sym - 257; if (s >= 29) throw new ZlibError('invalid literal/length code');
        const len = LBASE[s] + bits(LEXT[s]);
        const d = decode(dc); if (d >= 30) throw new ZlibError('invalid distance code');
        const dist = DBASE[d] + bits(DEXT[d]);
        if (dist > o) throw new ZlibError('invalid distance too far back');
        need(len); for (let i = 0; i < len; i++, o++) out[o] = out[o - dist];
      }
    }
  };
  let last = 0;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      bitbuf = 0; bitcnt = 0;
      if (pos + 4 > src.length) throw new ZlibError('unexpected end of file', 'Z_BUF_ERROR', -5);
      const len = src[pos] | (src[pos + 1] << 8), nlen = src[pos + 2] | (src[pos + 3] << 8); pos += 4;
      if (len !== (~nlen & 0xffff)) throw new ZlibError('invalid stored block lengths');
      if (pos + len > src.length) throw new ZlibError('unexpected end of file', 'Z_BUF_ERROR', -5);
      need(len); out.set(src.subarray(pos, pos + len), o); o += len; pos += len;
    } else if (type === 1) { const [l, d] = fixedTables(); codes(l, d); }
    else if (type === 2) {
      const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
      if (nlen > 286 || ndist > 30) throw new ZlibError('too many length or distance symbols');
      const lengths = new Uint8Array(320);
      for (let i = 0; i < ncode; i++) lengths[ORDER[i]] = bits(3);
      const lencode = huff(lengths.subarray(0, 19), 19);
      lengths.fill(0);
      let i = 0;
      while (i < nlen + ndist) {
        const sym = decode(lencode);
        if (sym < 16) lengths[i++] = sym;
        else {
          let rep: number, val = 0;
          if (sym === 16) { if (i === 0) throw new ZlibError('invalid bit length repeat'); val = lengths[i - 1]; rep = 3 + bits(2); }
          else if (sym === 17) rep = 3 + bits(3); else rep = 11 + bits(7);
          if (i + rep > nlen + ndist) throw new ZlibError('invalid bit length repeat');
          while (rep--) lengths[i++] = val;
        }
      }
      codes(huff(lengths.subarray(0, nlen), nlen), huff(lengths.subarray(nlen, nlen + ndist), ndist));
    } else throw new ZlibError('invalid block type');
  } while (!last);
  return { data: out.slice(0, o), end: pos };
}

/** A raw deflate stream made of stored blocks. */
export function deflateRaw(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.length / 65535)), out = new Uint8Array(data.length + blocks * 5);
  let o = 0;
  for (let b = 0; b < blocks; b++) {
    const chunk = data.subarray(b * 65535, (b + 1) * 65535), n = chunk.length;
    out[o++] = b === blocks - 1 ? 1 : 0;
    out[o++] = n & 255; out[o++] = n >> 8; out[o++] = ~n & 255; out[o++] = (~n >> 8) & 255;
    out.set(chunk, o); o += n;
  }
  return out;
}

let CRC: Uint32Array | null = null;
export function crc32(data: Uint8Array, start = 0): number {
  if (!CRC) { CRC = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; } }
  let c = ~start >>> 0; for (let i = 0; i < data.length; i++) c = CRC[(c ^ data[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}
function adler32(data: Uint8Array): number { let a = 1, b = 0; for (let i = 0; i < data.length; i++) { a = (a + data[i]) % 65521; b = (b + a) % 65521; } return ((b << 16) | a) >>> 0; }
const le32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const be32 = (n: number) => le32(n).reverse();
const concat = (...p: ArrayLike<number>[]): Uint8Array => { const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of p) { out.set(x as any, o); o += x.length; } return out; };

export function gzipBytes(data: Uint8Array): Uint8Array { return concat([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3], deflateRaw(data), le32(crc32(data)), le32(data.length >>> 0)); }
export function gunzipBytes(src: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = []; let p = 0, total = 0;
  do {
    if (src.length - p < 10 || src[p] !== 0x1f || src[p + 1] !== 0x8b) throw new ZlibError('incorrect header check');
    if (src[p + 2] !== 8) throw new ZlibError('unknown compression method');
    const flg = src[p + 3]; p += 10;
    if (flg & 4) p += 2 + (src[p] | (src[p + 1] << 8));
    if (flg & 8) { while (src[p++] !== 0 && p < src.length); }
    if (flg & 16) { while (src[p++] !== 0 && p < src.length); }
    if (flg & 2) p += 2;
    const { data, end } = inflateRaw(src.subarray(p), MAX_INFLATED - total); p += end; total += data.length;
    if (src.length - p < 8) throw new ZlibError('unexpected end of file', 'Z_BUF_ERROR', -5);
    const crc = (src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24)) >>> 0;
    if (crc !== crc32(data)) throw new ZlibError('incorrect data check');
    p += 8; parts.push(data);
  } while (p < src.length && src[p] === 0x1f);
  return parts.length === 1 ? parts[0] : concat(...parts);
}
export function deflateBytes(data: Uint8Array): Uint8Array { return concat([0x78, 0x01], deflateRaw(data), be32(adler32(data))); }
export function inflateBytes(src: Uint8Array): Uint8Array {
  if (src.length < 2 || (src[0] & 0x0f) !== 8 || ((src[0] << 8) | src[1]) % 31 !== 0) throw new ZlibError('incorrect header check');
  if (src[1] & 0x20) throw new ZlibError('Missing dictionary', 'Z_NEED_DICT', 2);
  const { data, end } = inflateRaw(src.subarray(2));
  if (src.length - 2 - end < 4) throw new ZlibError('unexpected end of file', 'Z_BUF_ERROR', -5);
  const p = 2 + end; const want = ((src[p] << 24) | (src[p + 1] << 16) | (src[p + 2] << 8) | src[p + 3]) >>> 0;
  if (want !== adler32(data)) throw new ZlibError('incorrect data check');
  return data;
}

export function createZlibModule(FakeBuffer: any, getStream: () => any): any {
  const bytes = (d: any): Uint8Array => typeof d === 'string' ? new TextEncoder().encode(d)
    : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : d instanceof ArrayBuffer ? new Uint8Array(d)
    : (() => { throw Object.assign(new TypeError('The "buffer" argument must be of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer.'), { code: 'ERR_INVALID_ARG_TYPE' }); })();
  const buf = (u: Uint8Array) => FakeBuffer.from(u);
  const notImpl = (name: string) => () => { throw Object.assign(new Error(`zlib.${name} is not implemented in the browser shell`), { code: 'ERR_NOT_IMPLEMENTED' }); };
  const unzipBytes = (b: Uint8Array) => b[0] === 0x1f && b[1] === 0x8b ? gunzipBytes(b) : inflateBytes(b);
  const fns: Record<string, (b: Uint8Array) => Uint8Array> = {
    gzip: gzipBytes, gunzip: gunzipBytes, deflate: deflateBytes, inflate: inflateBytes, deflateRaw, inflateRaw: (b) => inflateRaw(b).data, unzip: unzipBytes,
  };
  const mod: any = {
    crc32: (d: any, v = 0) => crc32(bytes(d), v),
    Z_DEFAULT_WINDOWBITS: 15, Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
    constants: {
      Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1, Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_DEFAULT_WINDOWBITS: 15,
      BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2,
    },
  };
  for (const [name, fn] of Object.entries(fns)) {
    const cap = name[0].toUpperCase() + name.slice(1);
    mod[name + 'Sync'] = (d: any) => buf(fn(bytes(d)));
    mod[name] = (d: any, optsOrCb?: any, cb?: any) => {
      const callback = typeof optsOrCb === 'function' ? optsOrCb : cb; let res: any, err: any = null;
      try { res = buf(fn(bytes(d))); } catch (e) { err = e; }
      setTimeout(() => callback?.(err, res), 0);
    };
    // A Transform that collects its input and answers on flush: a compressed stream cannot be cut at an arbitrary chunk boundary by a one-shot coder.
    mod['create' + cap] = (opts?: any) => {
      const chunks: Uint8Array[] = [];
      return new (getStream().Transform)({
        ...opts,
        transform(c: any, _e: string, cb: Function) { chunks.push(bytes(c)); cb(); },
        flush(cb: Function) { try { this.push(buf(fn(concat(...chunks)))); cb(); } catch (e) { cb(e); } },
      });
    };
  }
  for (const n of ['brotliCompress', 'brotliDecompress', 'brotliCompressSync', 'brotliDecompressSync', 'createBrotliCompress', 'createBrotliDecompress']) mod[n] = notImpl(n);
  return mod;
}
