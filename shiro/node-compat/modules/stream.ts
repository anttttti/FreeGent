// A working subset of Node's streams (the module was a set of stubs: `push` dropped its chunk, `pipe` returned its target, `Readable.from(...).on('data')`
// never fired, `pipeline` called back without running). Readable (flowing and paused, push/read/_read, async iteration, pipe), Writable (_write, _final,
// drain, finish), Duplex, Transform (_transform, _flush), PassThrough, Readable.from, pipeline, finished and the promise forms, with Node's event order.
// Checked against node:stream in tests/shiro-stream.test.ts. `toBuf` makes the Buffer of a string chunk (the shell's Buffer when it is passed in).
export function createStreamModule(toBuf?: (s: string, enc?: string) => Uint8Array): any {
  const streamModule: any = {};
  const tick = (fn: () => void) => queueMicrotask(fn);
  const bufOf = (c: any, enc?: string): any => typeof c !== 'string' ? c : toBuf ? toBuf(c, enc) : new TextEncoder().encode(c);

  const Stream = function(this: any) { this._events = {}; this.destroyed = false; } as any;
  Stream.prototype.pipe = function(dest: any, opts?: any) {
    const src = this;
    const ondata = (chunk: any) => { if (dest.write(chunk) === false && src.pause) { src.pause(); dest.once('drain', () => src.resume()); } };
    src.on('data', ondata);
    if (opts?.end !== false) src.once('end', () => dest.end());
    dest.emit('pipe', src);
    dest.once('close', () => src.off('data', ondata));
    return dest;
  };
  Stream.prototype.on = function(event: string, cb: Function) { (this._events[event] ??= []).push(cb); this._onListener?.(event); return this; };
  Stream.prototype.once = function(event: string, cb: Function) { const w: any = (...a: any[]) => { this.off(event, w); cb(...a); }; w.listener = cb; return this.on(event, w); };
  Stream.prototype.emit = function(event: string, ...args: any[]) {
    const ls = this._events[event] || [];
    if (event === 'error' && !ls.length) throw args[0] instanceof Error ? args[0] : new Error('Unhandled error. (' + String(args[0]) + ')');
    [...ls].forEach((fn: Function) => fn.apply(this, args));
    return ls.length > 0;
  };
  Stream.prototype.off = function(event: string, cb: Function) { this._events[event] = (this._events[event] || []).filter((f: any) => f !== cb && f.listener !== cb); return this; };
  Stream.prototype.removeListener = function(event: string, cb: Function) { return this.off(event, cb); };
  Stream.prototype.addListener = function(event: string, cb: Function) { return this.on(event, cb); };
  Stream.prototype.removeAllListeners = function(event?: string) { if (event) delete this._events[event]; else this._events = {}; return this; };
  Stream.prototype.listeners = function(event: string) { return (this._events[event] || []).map((f: any) => f.listener || f); };
  Stream.prototype.listenerCount = function(event: string) { return (this._events[event] || []).length; };
  Stream.prototype.setMaxListeners = function() { return this; };
  Stream.prototype.prependListener = function(event: string, cb: Function) { (this._events[event] ??= []).unshift(cb); return this; };
  Stream.prototype.eventNames = function() { return Object.keys(this._events).filter(k => this._events[k].length); };
  streamModule.Stream = Stream;

  // ── Readable ──
  const Readable = function(this: any, opts: any = {}) {
    Stream.call(this);
    this.readable = true;
    this._readableState = { flowing: null, ended: false, endEmitted: false, objectMode: !!(opts.objectMode || opts.readableObjectMode), buf: [] as any[], reading: false, scheduled: false, decoder: null as any, mode: 'flow' };
    if (opts.encoding) this.setEncoding(opts.encoding);
    if (typeof opts.read === 'function') this._read = opts.read;
    if (typeof opts.destroy === 'function') this._destroy = opts.destroy;
  } as any;
  Readable.prototype = Object.create(Stream.prototype);
  Readable.prototype.constructor = Readable;
  Readable.prototype._read = function() {};
  Readable.prototype._onListener = function(event: string) {
    const st = this._readableState; if (!st) return;
    if (event === 'data' && st.flowing !== false) this.resume();
    else if (event === 'readable') { st.mode = 'paused'; st.flowing = false; this._schedule(); }
  };
  Readable.prototype._schedule = function() {
    const st = this._readableState; if (st.scheduled) return; st.scheduled = true;
    tick(() => { st.scheduled = false; this._flow(); });
  };
  Readable.prototype._flow = function() {
    const st = this._readableState;
    if (this.destroyed) return;
    if (st.mode === 'paused') {
      if (st.buf.length || st.ended) this.emit('readable');
      if (!st.buf.length && !st.ended && !st.reading) this._pull();
      if (st.ended && !st.buf.length) this._finishRead();
      return;
    }
    while (st.flowing && st.buf.length) this.emit('data', st.buf.shift());
    if (st.flowing && !st.ended && !st.reading) this._pull();
    if (st.ended && !st.buf.length) this._finishRead();
  };
  Readable.prototype._pull = function() {
    const st = this._readableState; st.reading = true;
    try { this._read(16384); } catch (e) { this.destroy(e); }
  };
  Readable.prototype._finishRead = function() {
    const st = this._readableState; if (st.endEmitted) return;
    if (st.mode === 'paused' && st.buf.length) return;
    st.endEmitted = true; this.readable = false;
    tick(() => { this.emit('end'); if (this.autoDestroy !== false && !this._writableState) this.destroy(); });
  };
  Readable.prototype.push = function(chunk: any, enc?: string) {
    const st = this._readableState; st.reading = false;
    if (chunk === null) { st.ended = true; this._schedule(); return false; }
    if (!st.objectMode && typeof chunk === 'string' && !st.decoder) chunk = bufOf(chunk, enc);
    else if (st.decoder && typeof chunk !== 'string') chunk = st.decoder.decode(chunk, { stream: true });
    st.buf.push(chunk); this._schedule();
    return st.buf.length < (st.objectMode ? 16 : 16384);
  };
  Readable.prototype.read = function() {
    const st = this._readableState;
    // read() with no size returns all that is buffered: one Buffer (or string) for a byte/text stream, one object for an object stream.
    let c: any = null;
    if (st.buf.length) {
      if (st.objectMode || st.buf.length === 1) c = st.buf.shift();
      else if (typeof st.buf[0] === 'string') c = st.buf.splice(0).join('');
      else { const parts: Uint8Array[] = st.buf.splice(0); const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; } c = bufOf(all as any); }
    }
    if (c === null) { if (!st.ended && !st.reading) this._pull(); if (st.ended) this._finishRead(); } else if (st.mode === 'paused') this._schedule();
    return c;
  };
  Readable.prototype.setEncoding = function(enc: string) { this._readableState.decoder = new TextDecoder(enc === 'utf8' || enc === 'utf-8' ? 'utf-8' : enc); return this; };
  Readable.prototype.pause = function() { this._readableState.flowing = false; return this; };
  Readable.prototype.resume = function() { const st = this._readableState; st.flowing = true; st.mode = 'flow'; this._schedule(); return this; };
  Readable.prototype.isPaused = function() { return this._readableState.flowing === false; };
  Readable.prototype.unshift = function(chunk: any) { this._readableState.buf.unshift(chunk); this._schedule(); };
  Readable.prototype.wrap = function(_s: any) { return this; };
  Readable.prototype.unpipe = function() { return this; };
  Readable.prototype.destroy = function(err?: any) {
    if (this.destroyed) return this; this.destroyed = true; this.readable = false;
    tick(() => { const done = (e?: any) => { if (e) this.emit('error', e); this.emit('close'); }; if (this._destroy) this._destroy(err ?? null, done); else done(err); });
    return this;
  };
  Readable.prototype[Symbol.asyncIterator] = function() {
    const self = this; const queue: any[] = []; let done = false, error: any = null, wake: (() => void) | null = null;
    const poke = () => { const w = wake; wake = null; w?.(); };
    self.on('data', (c: any) => { queue.push(c); poke(); }); self.on('end', () => { done = true; poke(); }); self.on('error', (e: any) => { error = e; poke(); });
    self.on('close', () => { done = true; poke(); });
    return {
      async next() { for (;;) { if (queue.length) return { value: queue.shift(), done: false }; if (error) throw error; if (done) return { value: undefined, done: true }; await new Promise<void>(r => { wake = r; }); } },
      async return() { self.destroy(); return { value: undefined, done: true }; },
      [Symbol.asyncIterator]() { return this; },
    };
  };
  Readable.from = (iterable: any, opts?: any) => {
    if (typeof iterable === 'string' || ArrayBuffer.isView(iterable)) iterable = [iterable];
    const it = iterable[Symbol.asyncIterator] ? iterable[Symbol.asyncIterator]() : iterable[Symbol.iterator]();
    const r: any = new Readable({ objectMode: true, highWaterMark: 1, ...opts });
    let busy = false;
    r._read = () => {
      if (busy) return; busy = true;
      (async () => {
        try { for (;;) { const { value, done } = await it.next(); if (done) { r.push(null); break; } if (!r.push(await value)) break; } }
        catch (e) { r.destroy(e); }
        finally { busy = false; }
      })();
    };
    return r;
  };
  streamModule.Readable = Readable;

  // ── Writable ──
  const Writable = function(this: any, opts: any = {}) {
    Stream.call(this);
    this.writable = true;
    this._writableState = { ended: false, finished: false, writing: false, queue: [] as any[], objectMode: !!(opts.objectMode || opts.writableObjectMode), needDrain: false, decodeStrings: opts.decodeStrings !== false, hwm: opts.highWaterMark ?? ((opts.objectMode || opts.writableObjectMode) ? 16 : 16384), len: 0 };
    if (typeof opts.write === 'function') this._write = opts.write;
    if (typeof opts.final === 'function') this._final = opts.final;
    if (typeof opts.destroy === 'function') this._destroy = opts.destroy;
  } as any;
  Writable.prototype = Object.create(Stream.prototype);
  Writable.prototype.constructor = Writable;
  Writable.prototype._write = function(_c: any, _e: string, cb: Function) { cb(); };
  Writable.prototype._pump = function() {
    const st = this._writableState;
    if (st.writing || this.destroyed) return;
    const item = st.queue.shift();
    if (!item) {
      if (st.needDrain) { st.needDrain = false; this.emit('drain'); }
      if (st.ended && !st.finished) this._finish();
      return;
    }
    st.writing = true;
    let called = false;
    this._write(item.chunk, item.enc, (err?: any) => {
      if (called) return; called = true; st.writing = false; st.len -= 1;
      tick(() => { item.cb?.(err ?? null); if (err) this.destroy(err); else this._pump(); });
    });
  };
  Writable.prototype._finish = function() {
    const st = this._writableState; st.finished = true;
    const fin = (err?: any) => { if (err) return this.destroy(err); tick(() => { this.writable = false; this.emit('finish'); if (this.autoDestroy !== false && !this._readableState) this.destroy(); }); };
    if (this._final) this._final(fin); else fin();
  };
  Writable.prototype.write = function(chunk: any, enc?: any, cb?: any) {
    const st = this._writableState; if (typeof enc === 'function') { cb = enc; enc = undefined; }
    if (st.ended) { const e = Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' }); tick(() => { cb?.(e); this.emit('error', e); }); return false; }
    if (!st.objectMode && typeof chunk === 'string' && st.decodeStrings) { chunk = bufOf(chunk, enc); enc = 'buffer'; }
    st.queue.push({ chunk, enc: enc ?? (typeof chunk === 'string' ? 'utf8' : 'buffer'), cb }); st.len += 1;
    const ok = st.len < st.hwm; if (!ok) st.needDrain = true;
    if (!st.writing && st.queue.length === 1) this._pump(); else tick(() => this._pump());   // Node runs the first _write inside write()
    return ok;
  };
  Writable.prototype.end = function(chunk?: any, enc?: any, cb?: any) {
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined; } else if (typeof enc === 'function') { cb = enc; enc = undefined; }
    const st = this._writableState;
    if (chunk !== undefined && chunk !== null) this.write(chunk, enc);
    if (cb) this.once('finish', cb);
    if (!st.ended) { st.ended = true; tick(() => this._pump()); }
    return this;
  };
  Writable.prototype.destroy = function(err?: any) {
    if (this.destroyed) return this; this.destroyed = true; this.writable = false;
    tick(() => { const done = (e?: any) => { if (e) this.emit('error', e); this.emit('close'); }; if (this._destroy) this._destroy(err ?? null, done); else done(err); });
    return this;
  };
  Writable.prototype.cork = function() {};
  Writable.prototype.uncork = function() {};
  Writable.prototype.setDefaultEncoding = function() { return this; };
  streamModule.Writable = Writable;

  // ── Duplex / Transform / PassThrough ──
  const Duplex = function(this: any, opts: any = {}) { Readable.call(this, opts); Writable.call(this, opts); this.readable = true; } as any;
  Duplex.prototype = Object.create(Readable.prototype);
  for (const k of Object.getOwnPropertyNames(Writable.prototype)) if (k !== 'constructor' && k !== 'destroy') Duplex.prototype[k] = Writable.prototype[k];
  Duplex.prototype.constructor = Duplex;
  Duplex.prototype.destroy = function(err?: any) {
    if (this.destroyed) return this; this.destroyed = true; this.readable = false; this.writable = false;
    tick(() => { if (err) this.emit('error', err); this.emit('close'); });
    return this;
  };
  streamModule.Duplex = Duplex;

  const Transform = function(this: any, opts: any = {}) {
    Duplex.call(this, opts);
    if (typeof opts.transform === 'function') this._transform = opts.transform;
    if (typeof opts.flush === 'function') this._flush = opts.flush;
  } as any;
  Transform.prototype = Object.create(Duplex.prototype);
  Transform.prototype.constructor = Transform;
  Transform.prototype._transform = function(_c: any, _e: string, cb: Function) { cb(); };
  Transform.prototype._write = function(chunk: any, enc: string, cb: Function) {
    this._transform(chunk, enc, (err?: any, data?: any) => { if (err) return cb(err); if (data !== undefined && data !== null) this.push(data); cb(); });
  };
  Transform.prototype._final = function(cb: Function) {
    // 'end' is emitted for a flowing reader before 'finish' (Node's order), so finish waits for the ticks that deliver it.
    const end = (err?: any, data?: any) => { if (err) return cb(err); if (data !== undefined && data !== null) this.push(data); this.push(null); tick(() => tick(() => tick(() => cb()))); };
    if (this._flush) this._flush(end); else end();
  };
  streamModule.Transform = Transform;

  const PassThrough = function(this: any, opts?: any) { Transform.call(this, opts); } as any;
  PassThrough.prototype = Object.create(Transform.prototype);
  PassThrough.prototype.constructor = PassThrough;
  PassThrough.prototype._transform = function(c: any, _e: string, cb: Function) { cb(null, c); };
  streamModule.PassThrough = PassThrough;

  // ── finished / pipeline ──
  const finished = (stream: any, opts: any, cb?: Function) => {
    const callback: any = typeof opts === 'function' ? opts : cb; let done = false;
    const fin = (e?: any) => { if (done) return; done = true; cleanup(); callback?.(e ?? null); };
    const readOnly = !stream._writableState, writeOnly = !stream._readableState;
    let rEnded = false, wFinished = false;
    const onFinish = () => { wFinished = true; if (writeOnly || rEnded || !stream._readableState || stream._readableState.endEmitted) fin(); };
    const onEnd2 = () => { rEnded = true; if (readOnly || wFinished || stream._writableState?.finished) fin(); };
    const onErr = (e: any) => fin(e), onClose = () => { if (!done) fin(((readOnly || stream._readableState?.endEmitted) && (writeOnly || stream._writableState?.finished)) ? undefined : Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })); };
    const cleanup = () => { stream.off('end', onEnd2); stream.off('finish', onFinish); stream.off('error', onErr); stream.off('close', onClose); };
    if (!writeOnly) stream.on('end', onEnd2); if (!readOnly) stream.on('finish', onFinish);
    stream.on('error', onErr); stream.on('close', onClose);
    return cleanup;
  };
  streamModule.finished = finished;
  const pipeline = (...args: any[]) => {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    if (args.length === 1 && Array.isArray(args[0])) args = args[0];
    let streams = args.map((s: any, i: number) => (i === 0 && !s?.on && (s?.[Symbol.asyncIterator] || s?.[Symbol.iterator])) ? Readable.from(s) : s);
    let called = false;
    const done = (err?: any) => { if (called) return; called = true; if (err) streams.forEach((s: any) => s.destroy?.()); cb?.(err ?? null); };
    streams.forEach((s: any) => s.on('error', done));
    for (let i = 0; i < streams.length - 1; i++) streams[i].pipe(streams[i + 1]);
    const last = streams[streams.length - 1];
    finished(last, (e: any) => done(e));
    return last;
  };
  streamModule.pipeline = pipeline;
  streamModule.promises = {
    pipeline: (...streams: any[]) => new Promise<void>((res, rej) => pipeline(...streams, (e: any) => e ? rej(e) : res())),
    finished: (s: any, o?: any) => new Promise<void>((res, rej) => finished(s, o && typeof o === 'object' ? o : undefined, (e: any) => e ? rej(e) : res())),
  };
  // The exact bytes of every chunk (a view's own range, not its whole backing buffer; a string as UTF-8), joined once: text and json decode the whole,
  // so a character split across chunks and a leading BOM are handled as one stream (Z013).
  const toBytes = (c: any): Uint8Array => typeof c === 'string' ? new TextEncoder().encode(c)
    : ArrayBuffer.isView(c) ? new Uint8Array(c.buffer, c.byteOffset, c.byteLength)
    : c instanceof ArrayBuffer ? new Uint8Array(c) : Uint8Array.from(c);
  const collect = async (stream: any): Promise<Uint8Array> => {
    const parts: Uint8Array[] = [];
    for await (const chunk of stream) parts.push(toBytes(chunk));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) { out.set(p, offset); offset += p.length; }
    return out;
  };
  streamModule.consumers = {
    arrayBuffer: async (stream: any) => (await collect(stream)).buffer,
    blob: async (stream: any) => {
      const chunks: any[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      return new Blob(chunks);
    },
    buffer: collect,
    json: async (stream: any) => JSON.parse(new TextDecoder().decode(await collect(stream))),
    text: async (stream: any) => new TextDecoder().decode(await collect(stream)),
  };
  // Make the module itself a constructor (for `const Stream = require('stream')`)
  streamModule.default = Stream;
  // Node.js stream module is itself a constructor with a prototype
  streamModule.prototype = Stream.prototype;
  streamModule.isErrored = (s: any) => !!s?.destroyed;
  streamModule.isDisturbed = (s: any) => !!s?._readableState?.reading;
  streamModule.isReadable = (s: any) => s instanceof Readable;
  streamModule.isWritable = (s: any) => s instanceof Writable;

  return streamModule;
}
