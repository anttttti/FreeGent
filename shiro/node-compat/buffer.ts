/**
 * FakeBuffer: Node.js Buffer shim built on Uint8Array.
 *
 * Supports utf8, base64, base64url, hex, latin1/binary/ascii encodings.
 * Must be a constructor with prototype for safe-buffer compatibility.
 *
 * This module is self-contained — no dependencies on NodeEnv or closure variables.
 */

// utf16le, ucs2 and their dashed spellings are advertised by isEncoding, so they must really be two bytes per code unit (day exploration D012: they wrote UTF-8).
const isUtf16 = (e?: string) => /^(utf-?16le|ucs-?2)$/i.test(e ?? '');
const utf16Bytes = (s: string) => { const b = new Uint8Array(s.length * 2); for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); b[2 * i] = c & 255; b[2 * i + 1] = c >> 8; } return b; };

// Node's numeric accessors (read/write of 8, 16, 32 and 64 bit integers, floats, doubles and 1–6 byte integers, both byte orders), from one table over a DataView with Node's
// ERR_OUT_OF_RANGE for a bad offset. Only a few were written by hand (the writers of little-endian integers, `writeUInt32LE`, were missing: 41 of Node's 52).
function installNumericAccessors(proto: any): void {
  const range = (b: any, off: any, size: number) => {
    if (typeof off !== 'number' || !Number.isInteger(off) || off < 0 || off + size > b.length) {
      const e: any = new RangeError(`The value of "offset" is out of range. It must be an integer >= 0 and <= ${b.length - size}. Received ${off}`);
      e.code = 'ERR_OUT_OF_RANGE'; throw e;
    }
  };
  const view = (b: any) => new DataView(b.buffer, b.byteOffset, b.length);
  const kinds: Array<[string, number, string]> = [['UInt8', 1, 'Uint8'], ['Int8', 1, 'Int8'], ['UInt16', 2, 'Uint16'], ['Int16', 2, 'Int16'], ['UInt32', 4, 'Uint32'], ['Int32', 4, 'Int32'],
    ['Float', 4, 'Float32'], ['Double', 8, 'Float64'], ['BigUInt64', 8, 'BigUint64'], ['BigInt64', 8, 'BigInt64']];
  for (const [name, size, dv] of kinds) for (const end of size === 1 ? [''] : ['LE', 'BE']) {
    const le = end === 'LE', r = `read${name}${end}`, w = `write${name}${end}`;
    proto[r] = function (this: any, off = 0) { range(this, off, size); return (view(this) as any)[`get${dv}`](off, le); };
    proto[w] = function (this: any, v: any, off = 0) { range(this, off, size); (view(this) as any)[`set${dv}`](off, v, le); return off + size; };
    if (name.includes('UInt')) { proto[r.replace('UInt', 'Uint')] = proto[r]; proto[w.replace('UInt', 'Uint')] = proto[w]; }
  }
  for (const [name, signed] of [['UInt', false], ['Int', true]] as const) for (const end of ['LE', 'BE']) {
    const le = end === 'LE';
    const rd = function (this: any, off: number, n: number) {
      range(this, off, n); if (!(n >= 1 && n <= 6)) throw new RangeError('The value of "byteLength" is out of range. It must be >= 1 and <= 6.');
      let v = 0; for (let i = 0; i < n; i++) v = v * 256 + this[le ? off + n - 1 - i : off + i];
      return signed && v >= 2 ** (8 * n - 1) ? v - 2 ** (8 * n) : v;
    };
    const wr = function (this: any, v: number, off: number, n: number) {
      range(this, off, n); if (!(n >= 1 && n <= 6)) throw new RangeError('The value of "byteLength" is out of range. It must be >= 1 and <= 6.');
      let x = v < 0 ? v + 2 ** (8 * n) : v;
      for (let i = 0; i < n; i++) { this[le ? off + i : off + n - 1 - i] = x % 256; x = Math.floor(x / 256); }
      return off + n;
    };
    proto[`read${name}${end}`] = rd; proto[`write${name}${end}`] = wr;
    if (!signed) { proto[`readUint${end}`] = rd; proto[`writeUint${end}`] = wr; }
  }
}

export function createFakeBuffer(): any {
  function FakeBuffer(arg?: any, encodingOrOffset?: any, _length?: any): any {
    if (typeof arg === 'number') {
      return FakeBuffer.alloc(arg);
    }
    return FakeBuffer.from(arg, encodingOrOffset);
  }
  FakeBuffer.prototype = Object.create(Uint8Array.prototype);
  FakeBuffer.prototype.constructor = FakeBuffer;
  FakeBuffer.prototype.toString = function(encoding?: string, start?: number, end?: number) {
    const slice = (start !== undefined || end !== undefined)
      ? this.subarray(start ?? 0, end ?? this.length)
      : this;
    if (encoding === 'base64' || encoding === 'base64url') {
      let str = '';
      for (let i = 0; i < slice.length; i++) str += String.fromCharCode(slice[i]);
      const b64 = btoa(str);
      if (encoding === 'base64url') return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return b64;
    }
    if (encoding === 'hex') {
      return Array.from(slice as Uint8Array).map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    if (encoding === 'latin1' || encoding === 'binary') {
      let str = '';
      for (let i = 0; i < slice.length; i++) str += String.fromCharCode(slice[i]);
      return str;
    }
    if (isUtf16(encoding)) { let str = ''; for (let i = 0; i + 1 < slice.length; i += 2) str += String.fromCharCode(slice[i] | (slice[i + 1] << 8)); return str; }
    return new TextDecoder().decode(slice);
  };
  // write(string[, offset[, length]][, encoding]): the encoding may stand in the second or third place; the codec is FakeBuffer.from's, and a
  // bounded write keeps whole characters (UTF-8 sequences, UTF-16 units) and returns the bytes it wrote (day exploration D020).
  FakeBuffer.prototype.write = function(str: string, offset?: any, length?: any, encoding?: string) {
    if (typeof offset === 'string') { encoding = offset; offset = undefined; length = undefined; }
    else if (typeof length === 'string') { encoding = length; length = undefined; }
    const bytes = FakeBuffer.from(str, encoding);
    const off = offset ?? 0;
    let len = Math.min(length ?? bytes.length, bytes.length, this.length - off);
    if (len < bytes.length) {
      if (isUtf16(encoding)) len &= ~1;
      else if (!/^(hex|base64|base64url|latin1|binary|ascii)$/.test(encoding ?? '')) while (len > 0 && (bytes[len] & 0xc0) === 0x80) len--;
    }
    for (let i = 0; i < len; i++) this[off + i] = bytes[i];
    return len;
  };
  FakeBuffer.prototype.copy = function(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number) {
    const tStart = Math.max(0, targetStart ?? 0);
    const sStart = Math.max(0, sourceStart ?? 0);
    const sEnd = Math.min(sourceEnd ?? this.length, this.length);
    const n = Math.max(0, Math.min(sEnd - sStart, target.length - tStart));
    // One set() from a view: it moves the bytes as if through a temporary, so overlapping ranges of one buffer copy correctly (a forward loop smeared them).
    if (n) target.set(this.subarray(sStart, sStart + n), tStart);
    return n;
  };
  FakeBuffer.prototype.trim = function() { return this.toString().trim(); };
  FakeBuffer.prototype.trimEnd = function() { return this.toString().trimEnd(); };
  FakeBuffer.prototype.trimStart = function() { return this.toString().trimStart(); };
  FakeBuffer.prototype.split = function(sep: any, limit?: number) { return this.toString().split(sep, limit); };
  FakeBuffer.prototype.replace = function(search: any, replacement: any) { return this.toString().replace(search, replacement); };
  FakeBuffer.prototype.startsWith = function(s: string) { return this.toString().startsWith(s); };
  FakeBuffer.prototype.endsWith = function(s: string) { return this.toString().endsWith(s); };
  // indexOf / lastIndexOf / includes with a string or Buffer search the bytes, as Node does (a string argument gave -1 from Uint8Array's indexOf, and includes() searched a UTF-8 decoding).
  const needle = (v: any, enc?: string): Uint8Array | null => typeof v === 'string' ? Uint8Array.from(FakeBuffer.from(v, enc)) : v instanceof Uint8Array ? v : typeof v === 'number' ? Uint8Array.of(v & 255) : null;
  const find = (self: any, v: any, from: any, enc: any, last: boolean): number => {
    if (typeof from === 'string') { enc = from; from = undefined; }
    const n = needle(v, enc); if (!n) throw Object.assign(new TypeError('The "value" argument must be one of type number or string or an instance of Buffer or Uint8Array.'), { code: 'ERR_INVALID_ARG_TYPE' });
    const len = self.length; let start = from === undefined || from === null || Number.isNaN(+from) ? (last ? len : 0) : Math.trunc(+from);
    if (start < 0) start = Math.max(len + start, last ? -1 : 0);
    if (n.length === 0) return Math.min(start, len);
    for (let i = last ? Math.min(start, len - n.length) : start; last ? i >= 0 : i <= len - n.length; last ? i-- : i++) {
      let j = 0; while (j < n.length && self[i + j] === n[j]) j++;
      if (j === n.length) return i;
    }
    return -1;
  };
  FakeBuffer.prototype.indexOf = function(v: any, from?: any, enc?: any) { return find(this, v, from, enc, false); };
  FakeBuffer.prototype.lastIndexOf = function(v: any, from?: any, enc?: any) { return find(this, v, from, enc, true); };
  FakeBuffer.prototype.includes = function(v: any, from?: any, enc?: any) { return find(this, v, from, enc, false) !== -1; };
  // console.log(buf) and util.inspect(buf) print `<Buffer 68 69>`, not the class name and a decimal array.
  FakeBuffer.prototype[Symbol.for('nodejs.util.inspect.custom')] = function() {
    const n = Math.min(this.length, 50);
    let hex = ''; for (let i = 0; i < n; i++) hex += ' ' + this[i].toString(16).padStart(2, '0');
    return `<Buffer ${hex.slice(1)}${this.length > 50 ? ` ... ${this.length - 50} more byte${this.length - 50 > 1 ? 's' : ''}` : ''}>`;
  };
  FakeBuffer.prototype.equals = function(other: Uint8Array) {
    if (this.length !== other.length) return false;
    for (let i = 0; i < this.length; i++) if (this[i] !== other[i]) return false;
    return true;
  };
  FakeBuffer.prototype.compare = function(other: Uint8Array) {
    const len = Math.min(this.length, other.length);
    for (let i = 0; i < len; i++) {
      if (this[i] < other[i]) return -1;
      if (this[i] > other[i]) return 1;
    }
    return this.length < other.length ? -1 : this.length > other.length ? 1 : 0;
  };
  installNumericAccessors(FakeBuffer.prototype);
  FakeBuffer.prototype.slice = function(start?: number, end?: number) {
    const sliced = this.subarray(start, end);
    Object.setPrototypeOf(sliced, FakeBuffer.prototype);
    return sliced;
  };
  FakeBuffer.prototype.toJSON = function() {
    return { type: 'Buffer', data: Array.from(this) };
  };
  FakeBuffer.from = (input: any, encoding?: string): any => {
    let bytes: Uint8Array;
    if (typeof input === 'string') {
      if (encoding === 'base64' || encoding === 'base64url') {
        const binary = atob(encoding === 'base64url' ? input.replace(/-/g, '+').replace(/_/g, '/') : input);
        bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      } else if (encoding === 'hex') {
        const hex = input.replace(/[^0-9a-fA-F]/g, '');
        bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
      } else if (encoding === 'latin1' || encoding === 'binary' || encoding === 'ascii') {
        bytes = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++) bytes[i] = input.charCodeAt(i) & 0xff;
      } else if (isUtf16(encoding)) {
        bytes = utf16Bytes(input);
      } else {
        bytes = new TextEncoder().encode(input);
      }
    } else if (ArrayBuffer.isView(input)) {
      // A DataView or an 8-bit array, from any realm (instanceof fails across realms): a copy of its bytes. A wider typed array is copied element by element
      // as Node does (Buffer.from(new Uint16Array([1, 300])) is 01 2c), not as its backing memory (Z007).
      const wide = !(input instanceof DataView) && (input as any).BYTES_PER_ELEMENT > 1;
      bytes = wide ? new Uint8Array(input as any) : new Uint8Array(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength));
    } else if (input instanceof ArrayBuffer || Object.prototype.toString.call(input) === '[object ArrayBuffer]') {
      bytes = new Uint8Array(input.slice(0));
    } else if (Array.isArray(input)) {
      bytes = new Uint8Array(input);
    } else {
      bytes = new Uint8Array(0);
    }
    Object.setPrototypeOf(bytes, FakeBuffer.prototype);
    return bytes;
  };
  FakeBuffer.alloc = (size: number, fill?: any, encoding?: string) => {
    const bytes = new Uint8Array(size);
    // A string or Buffer fill repeats its bytes (Buffer.alloc(3, 'ab') is 61 62 61); it was zeros.
    if (typeof fill === 'number') bytes.fill(fill & 255);
    else if (typeof fill === 'string' || ArrayBuffer.isView(fill)) {
      const pat: ArrayLike<number> = typeof fill === 'string' ? Uint8Array.from(FakeBuffer.from(fill, encoding)) : new Uint8Array(fill.buffer, fill.byteOffset, fill.byteLength);
      if (pat.length) for (let i = 0; i < size; i++) bytes[i] = pat[i % pat.length];
    }
    Object.setPrototypeOf(bytes, FakeBuffer.prototype);
    return bytes;
  };
  FakeBuffer.allocUnsafe = (size: number) => FakeBuffer.alloc(size);
  FakeBuffer.allocUnsafeSlow = (size: number) => FakeBuffer.alloc(size);
  FakeBuffer.compare = (a: Uint8Array, b: Uint8Array) => {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      if (a[i] < b[i]) return -1;
      if (a[i] > b[i]) return 1;
    }
    return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
  };
  FakeBuffer.isBuffer = (obj: any) => obj instanceof Uint8Array;
  FakeBuffer.isEncoding = (enc: string) => ['utf8', 'utf-8', 'ascii', 'base64', 'base64url', 'hex', 'binary', 'latin1', 'ucs2', 'ucs-2', 'utf16le', 'utf-16le'].includes(enc?.toLowerCase());
  FakeBuffer.byteLength = (str: string, encoding?: string) => FakeBuffer.from(str, encoding).length;
  FakeBuffer.concat = (list: Uint8Array[], totalLength?: number) => {
    if (!list.length) return FakeBuffer.alloc(0);   // as Node, whatever totalLength says
    const total = totalLength ?? list.reduce((n: number, b: Uint8Array) => n + b.length, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const buf of list) { if (offset >= total) break; result.set(buf.length > total - offset ? buf.subarray(0, total - offset) : buf, offset); offset += buf.length; }
    Object.setPrototypeOf(result, FakeBuffer.prototype);
    return result;
  };
  return FakeBuffer;
}
