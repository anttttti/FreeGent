/**
 * Node.js 'crypto' module shim.
 * Extracted from node-cmd.ts case 'crypto'.
 */

import { sha512sync, sha384sync } from './sha512';

export interface CryptoDeps {
  sha256sync: (data: Uint8Array) => Uint8Array;
  sha1sync: (data: Uint8Array) => Uint8Array;
  md5sync: (data: Uint8Array) => Uint8Array;
  FakeBuffer: any;
}

// getRandomValues refuses more than 65536 bytes at once; Node's randomBytes and randomFillSync do not.
function fillRandom(bytes: Uint8Array, start = 0, end = bytes.length): void {
  for (let i = start; i < end; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(end, i + 65536)) as Uint8Array<ArrayBuffer>);
}

export function createCryptoModule(deps: CryptoDeps): any {
  const { sha256sync, sha1sync, md5sync, FakeBuffer } = deps;
  const _bytes = (v: any): Uint8Array => typeof v === 'string' ? new TextEncoder().encode(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
  const pbkdf2 = (password: any, salt: any, iterations: number, keylen: number, digest: string): any => {
    const a = String(digest).toLowerCase().replace(/^sha-/, 'sha');
    if (!['sha1', 'sha256', 'sha384', 'sha512'].includes(a)) throw Object.assign(new TypeError(`Invalid digest: ${digest}`), { code: 'ERR_CRYPTO_INVALID_DIGEST' });
    const H = (b: Uint8Array) => (a === 'sha256' ? sha256sync(b) : a === 'sha512' ? sha512sync(b) : a === 'sha384' ? sha384sync(b) : sha1sync(b)) as Uint8Array;
    const block = a === 'sha384' || a === 'sha512' ? 128 : 64;
    let k = _bytes(password); if (k.length > block) k = H(k);
    const ipad = new Uint8Array(block).fill(0x36), opad = new Uint8Array(block).fill(0x5c);
    for (let i = 0; i < k.length; i++) { ipad[i] ^= k[i]; opad[i] ^= k[i]; }
    const cat = (x: Uint8Array, y: Uint8Array) => { const o = new Uint8Array(x.length + y.length); o.set(x); o.set(y, x.length); return o; };
    const hmac = (m: Uint8Array) => H(cat(opad, H(cat(ipad, m))));
    const hlen = H(new Uint8Array(0)).length, out = new Uint8Array(keylen), s0 = _bytes(salt);
    for (let blk = 1, off = 0; off < keylen; blk++, off += hlen) {
      const idx = new Uint8Array(4); new DataView(idx.buffer).setUint32(0, blk);
      let u = hmac(cat(s0, idx)); const t = Uint8Array.from(u);
      for (let i = 1; i < iterations; i++) { u = hmac(u); for (let j = 0; j < t.length; j++) t[j] ^= u[j]; }
      out.set(t.subarray(0, Math.min(hlen, keylen - off)), off);
    }
    Object.setPrototypeOf(out, FakeBuffer.prototype);
    return out;
  };

  return {
    randomBytes: (n: number, cb?: Function) => {
      const bytes = new Uint8Array(n);
      fillRandom(bytes);
      Object.setPrototypeOf(bytes, FakeBuffer.prototype);
      if (cb) { setTimeout(() => cb(null, bytes), 0); return; }
      return bytes;
    },
    createHash: (algo: string) => {
      // Only what is implemented here (md5, sha1, sha256, sha384, sha512): any other name gets an error, not a made-up digest (day/night exploration N011, D019).
      if (!/^(md5|sha-?1|sha-?256|sha-?384|sha-?512)$/i.test(String(algo))) throw new Error(`Digest method not supported: ${algo}`);
      algo = algo.toLowerCase().replace(/^sha-/, 'sha');
      const chunks: Uint8Array[] = [];
      const hashObj: any = {
        update: (d: string | Uint8Array, encoding?: string) => {
          if (typeof d === 'string') {
            if (encoding === 'hex') {
              const hex = d.replace(/[^0-9a-fA-F]/g, '');
              const bytes = new Uint8Array(hex.length / 2);
              for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
              chunks.push(bytes);
            } else if (encoding === 'base64' || encoding === 'base64url') {
              chunks.push(Uint8Array.from(atob(d.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
            } else {
              chunks.push(new TextEncoder().encode(d));
            }
          } else {
            // A copy: the caller may refill the same buffer for its next read before digest() runs (N012). FakeBuffer.from copies any view
            // or ArrayBuffer; a Buffer's own slice() is a shared view, so `d.slice()` kept hashing the caller's later bytes (D019).
            chunks.push(FakeBuffer.from(d));
          }
          return hashObj;
        },
        digest: (enc?: string) => {
          const total = chunks.reduce((n, c) => n + c.length, 0);
          const all = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { all.set(c, off); off += c.length; }
          // Real SHA-256 (synchronous implementation for PKCE etc.)
          const result = (algo === 'sha256' || algo === 'sha-256') ? sha256sync(all)
            : algo === 'sha512' ? sha512sync(all) : algo === 'sha384' ? sha384sync(all)
            : algo === 'sha1' || algo === 'sha-1' ? sha1sync(all)
            : md5sync(all);
          if (enc === 'hex') return Array.from(result).map(b => b.toString(16).padStart(2, '0')).join('');
          if (enc === 'base64' || enc === 'base64url') { let s = ''; for (let i = 0; i < result.length; i++) s += String.fromCharCode(result[i]); const b64 = btoa(s); return enc === 'base64url' ? b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : b64; }
          Object.setPrototypeOf(result, FakeBuffer.prototype);
          return result;
        },
      };
      return hashObj;
    },
    createHmac: (algo: string, key: string | Uint8Array) => {
      // A real HMAC (RFC 2104), where the old shim hashed key||data, which no verifier accepts. sha256 and sha1 only, as createHash.
      const a = String(algo).toLowerCase().replace(/^sha-/, 'sha');
      if (!['sha1', 'sha256', 'sha384', 'sha512'].includes(a)) throw new Error(`Invalid digest: ${algo}`);
      const H = (b: Uint8Array) => (a === 'sha256' ? sha256sync(b) : a === 'sha512' ? sha512sync(b) : a === 'sha384' ? sha384sync(b) : sha1sync(b)) as Uint8Array;
      const block = a === 'sha384' || a === 'sha512' ? 128 : 64;   // HMAC's block size is the hash's: 128 bytes for the 64-bit ones
      let k: Uint8Array = typeof key === "string" ? new TextEncoder().encode(key) : Uint8Array.from(key);
      if (k.length > block) k = H(k);
      const ipad = new Uint8Array(block).fill(0x36), opad = new Uint8Array(block).fill(0x5c);
      for (let i = 0; i < k.length; i++) { ipad[i] ^= k[i]; opad[i] ^= k[i]; }
      const inner = createCryptoModule(deps).createHash(a);
      inner.update(ipad);
      const mac: any = { update: (d: any, enc?: string) => { inner.update(d, enc); return mac; } };
      mac.digest = (enc?: string) => {
        const outer = createCryptoModule(deps).createHash(a);
        outer.update(opad); outer.update(inner.digest());
        return outer.digest(enc);
      };
      return mac;
    },
    // PBKDF2 (RFC 8018) over the HMACs above, synchronous: pbkdf2Sync(password, salt, iterations, keylen, digest); the callback form answers on the next tick.
    pbkdf2Sync: (password: any, salt: any, iterations: number, keylen: number, digest: string) => pbkdf2(password, salt, iterations, keylen, digest),
    pbkdf2: (password: any, salt: any, iterations: number, keylen: number, digest: any, cb?: Function) => {
      const done = typeof digest === 'function' ? digest : cb; const dg = typeof digest === 'string' ? digest : 'sha1';
      setTimeout(() => { try { done?.(null, pbkdf2(password, salt, iterations, keylen, dg)); } catch (e) { done?.(e); } }, 0);
    },
    randomUUID: () => crypto.randomUUID(),
    // randomInt([min,] max[, cb]): uniform in [min, max), by rejection so there is no modulo bias.
    randomInt: (a: number, b?: any, c?: any) => {
      const cb = typeof b === 'function' ? b : c, min = typeof b === 'number' ? a : 0, max = typeof b === 'number' ? b : a;
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max <= min) throw Object.assign(new RangeError(`The value of "max" is out of range. It must be greater than the value of "min" (${min}). Received ${max}`), { code: 'ERR_OUT_OF_RANGE' });
      // As Node: a range up to 2**48 (a range above 2**32 made `limit` 0, so no draw was ever accepted and the call never returned, commit review of 0223ba6).
      const range = max - min;
      if (range >= 2 ** 48) throw Object.assign(new RangeError(`The value of "max - min" is out of range. It must be <= ${2 ** 48 - 1}. Received ${range}`), { code: 'ERR_OUT_OF_RANGE' });
      const span = range > 2 ** 32 ? 2 ** 48 : 2 ** 32, buf = new Uint32Array(2), limit = Math.floor(span / range) * range;
      let x; do { crypto.getRandomValues(buf); x = span === 2 ** 48 ? (buf[1] & 0xffff) * 2 ** 32 + buf[0] : buf[0]; } while (x >= limit);
      const v = min + (x % range);
      if (cb) { setTimeout(() => cb(null, v), 0); return; }
      return v;
    },
    randomFillSync: (buf: ArrayBufferView, offset = 0, size?: number) => {
      const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      size ??= u.length - offset;
      // As Node: a range outside the buffer is an error, not a silent no-op the caller takes for success (D019).
      if (!Number.isInteger(offset) || offset < 0 || offset > u.length) throw Object.assign(new RangeError(`The value of "offset" is out of range. Received ${offset}`), { code: 'ERR_OUT_OF_RANGE' });
      if (!Number.isInteger(size) || size < 0 || offset + size > u.length) throw Object.assign(new RangeError(`The value of "size" is out of range. Received ${size}`), { code: 'ERR_OUT_OF_RANGE' });
      fillRandom(u, offset, offset + size);
      return buf;
    },
    // Compares the bytes of any ArrayBuffer, view or Buffer, as node does; element-wise it called two DataViews or Float32Array([1.1])/([1.9]) equal (exploration O013).
    timingSafeEqual: (a: ArrayBufferLike | ArrayBufferView, b: ArrayBufferLike | ArrayBufferView) => {
      const bytes = (v: any, n: string) => {
        if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)) return new Uint8Array(v);
        if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        throw new TypeError(`The "${n}" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.`);
      };
      const x = bytes(a, 'buf1'), y = bytes(b, 'buf2');
      if (x.length !== y.length) throw new RangeError('Input buffers must have the same byte length');
      let result = 0;
      for (let i = 0; i < x.length; i++) result |= x[i] ^ y[i];
      return result === 0;
    },
    getHashes: () => ['md5', 'sha1', 'sha256', 'sha384', 'sha512'],   // exactly what createHash accepts (a package that picks sha512 from this list threw; review of 73d5912)
    getCiphers: () => ['aes-256-cbc', 'aes-128-cbc', 'aes-256-gcm'],
    createPrivateKey: (key: any) => ({ type: 'private', export: () => key }),
    createPublicKey: (key: any) => ({ type: 'public', export: () => key }),
    createSecretKey: (key: any) => ({ type: 'secret', export: () => key }),
    KeyObject: class KeyObject { type = 'secret'; constructor(type?: string) { if (type) this.type = type; } export() { return new Uint8Array(0); } },
    // Web Crypto API for jose and other crypto libraries
    webcrypto: crypto,
    subtle: crypto.subtle,
  };
}
