// pyodide-threads-shim.ts — threads for Python programs that Pyodide cannot start.
//
// Pyodide has no OS threads: `threading.Thread(...).start()` raises "can't start new thread", and so does every ThreadPoolExecutor.submit and multiprocessing.Pool, which is how
// most "run these in parallel" programs a model writes fail on their first line. This shim, installed only when a thread really cannot be started, makes them run the work
// inline and in order, inside start()/submit()/map(): the same results, one after the other. A program that needs two threads talking to each other (a producer and a consumer
// on one queue) still cannot work; that one blocks, and the run's time limit ends it.
// The Python is a string so tests can run it on a host CPython with `force=True` (tests/pyodide-threads-shim.test.ts).

export const THREADS_SHIM_PY = String.raw`
def _fg_install_inline_threads(force=False):
    import threading, sys, traceback, time
    if not force:
        try:
            _t = threading.Thread(target=lambda: None); _t.start(); _t.join()
            return False
        except RuntimeError:
            pass
    import concurrent.futures as _cf
    import concurrent.futures.thread as _cft

    _orig_current = threading.current_thread
    _running = []   # the shim threads whose run() is on the stack, innermost last
    def _current_thread():
        return _running[-1] if _running else _orig_current()
    class Thread:
        _n = 0
        def __init__(self, group=None, target=None, name=None, args=(), kwargs=None, *, daemon=None):
            Thread._n += 1
            self._target, self._args, self._kwargs = target, args, kwargs or {}
            self.name = name or "Thread-%d" % Thread._n
            self.daemon = bool(daemon)
            self._started = False
            self.ident = None
            self.native_id = None
            self._alive = False
        def start(self):
            if self._started:
                raise RuntimeError("threads can only be started once")
            self._started = True
            self.ident = Thread._n
            self._alive = True
            _running.append(self)   # inside the work, current_thread() is this thread, as in the real one
            try:
                self.run()
            except SystemExit:
                pass   # as in CPython: sys.exit() in a thread ends that thread, quietly
            except BaseException:
                print("Exception in thread %s:" % self.name, file=sys.stderr)
                traceback.print_exc()
            finally:
                _running.pop()
                self._alive = False
        def run(self):
            if self._target is not None:
                self._target(*self._args, **self._kwargs)
        def join(self, timeout=None):
            if not self._started:
                raise RuntimeError("cannot join thread before it is started")
        def is_alive(self):
            return self._alive
        isAlive = is_alive
        def getName(self): return self.name
        def setName(self, n): self.name = n
        def isDaemon(self): return self.daemon
        def setDaemon(self, d): self.daemon = d

    class Timer(Thread):
        def __init__(self, interval, function, args=None, kwargs=None):
            Thread.__init__(self); self.interval, self.function = interval, function
            self.args, self.kwargs = args or [], kwargs or {}
            self.finished = threading.Event()
        def cancel(self): self.finished.set()
        def run(self):
            time.sleep(self.interval)
            if not self.finished.is_set():
                self.function(*self.args, **self.kwargs)
            self.finished.set()

    class ThreadPoolExecutor(_cf.Executor):
        def __init__(self, max_workers=None, thread_name_prefix="", initializer=None, initargs=()):
            self._shutdown = False
            self._init = (initializer, initargs)
            self._inited = False
        def submit(self, fn, /, *args, **kwargs):
            if self._shutdown:
                raise RuntimeError("cannot schedule new futures after shutdown")
            f = _cf.Future()
            try:
                if not self._inited:
                    self._inited = True
                    if self._init[0]: self._init[0](*self._init[1])
                f.set_result(fn(*args, **kwargs))
            except BaseException as e:
                f.set_exception(e)
            return f
        def shutdown(self, wait=True, *, cancel_futures=False):
            self._shutdown = True

    threading.Thread = Thread
    threading.Timer = Timer
    threading.current_thread = threading.currentThread = _current_thread
    _cf.ThreadPoolExecutor = ThreadPoolExecutor
    _cft.ThreadPoolExecutor = ThreadPoolExecutor
    _cf.ProcessPoolExecutor = ThreadPoolExecutor   # Pyodide has no processes either: the same inline run

    class _AsyncResult:
        def __init__(self, fn, args, kwds, callback=None, error_callback=None):
            try:
                self._v, self._e = fn(*args, **kwds), None
                if callback: callback(self._v)
            except BaseException as e:
                self._v, self._e = None, e
                if error_callback: error_callback(e)
        def get(self, timeout=None):
            if self._e is not None: raise self._e
            return self._v
        def wait(self, timeout=None): pass
        def ready(self): return True
        def successful(self): return self._e is None
    class Pool:
        def __init__(self, processes=None, initializer=None, initargs=(), *a, **k):
            if initializer: initializer(*initargs)
        def map(self, fn, it, chunksize=None): return [fn(x) for x in it]
        def starmap(self, fn, it, chunksize=None): return [fn(*x) for x in it]
        def imap(self, fn, it, chunksize=1): return (fn(x) for x in it)   # lazy, so a program that prints as results arrive prints as they are computed
        imap_unordered = imap
        def apply(self, fn, args=(), kwds={}): return fn(*args, **kwds)
        def apply_async(self, fn, args=(), kwds={}, callback=None, error_callback=None): return _AsyncResult(fn, args, kwds, callback, error_callback)
        def map_async(self, fn, it, chunksize=None, callback=None, error_callback=None): return _AsyncResult(lambda: [fn(x) for x in it], (), {}, callback, error_callback)
        def close(self): pass
        def terminate(self): pass
        def join(self): pass
        def __enter__(self): return self
        def __exit__(self, *a): pass
    import multiprocessing as _mp, multiprocessing.pool as _mpp
    _mp.Pool = Pool; _mp.pool.Pool = Pool; _mp.pool.ThreadPool = Pool
    try:
        import multiprocessing.dummy as _mpd
        _mpd.Pool = Pool
        _mpd.Process = Thread
    except Exception:
        pass
    return True

_fg_install_inline_threads()
del _fg_install_inline_threads
`;
