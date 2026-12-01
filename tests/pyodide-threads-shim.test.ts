// Pyodide cannot start threads, so threading, ThreadPoolExecutor and multiprocessing.Pool programs failed on their first line. The shim (pyodide-threads-shim.ts) runs the work inline.
// Here its Python is run on a host CPython with the install forced; in the browser it only installs when a thread really cannot start.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { THREADS_SHIM_PY } from '../pyodide-threads-shim';

const hasPy = spawnSync('python3', ['--version']).status === 0;
const run = (body: string) => spawnSync('python3', ['-I', '-c', THREADS_SHIM_PY.replace('_fg_install_inline_threads()\ndel _fg_install_inline_threads', '_fg_install_inline_threads(True)') + '\n' + body], { encoding: 'utf8' });

describe.skipIf(!hasPy)('inline threads (Pyodide has none)', () => {
    it('Thread runs its target inside start() and join() returns', () => {
        const r = run('import threading\nout=[]\nt=threading.Thread(target=lambda x: out.append(x*2), args=(21,))\nt.start(); t.join()\nprint(out, t.is_alive())');
        expect(r.stdout).toBe('[42] False\n');
    });
    it('a Thread subclass overriding run works; an exception is reported on stderr, not raised', () => {
        const r = run('import threading\nclass W(threading.Thread):\n    def run(self): print("ran", self.name)\nW(name="w1").start()\nthreading.Thread(target=lambda: 1/0).start()\nprint("after")');
        expect(r.stdout).toBe('ran w1\nafter\n'); expect(r.stderr).toContain('ZeroDivisionError');
    });
    it('ThreadPoolExecutor: map, submit, as_completed, exceptions in a future, context manager', () => {
        const r = run('import concurrent.futures as cf\nwith cf.ThreadPoolExecutor(4) as ex:\n    print(list(ex.map(lambda x: x*x, range(5))))\n    fs=[ex.submit(pow,2,n) for n in range(4)]\n    print(sorted(f.result() for f in cf.as_completed(fs)))\n    bad=ex.submit(lambda: 1/0)\n    try: bad.result()\n    except ZeroDivisionError: print("raised")\n');
        expect(r.stderr).toBe(''); expect(r.stdout).toBe('[0, 1, 4, 9, 16]\n[1, 2, 4, 8]\nraised\n');
    });
    it('multiprocessing.Pool and ThreadPool map, starmap, apply_async', () => {
        const r = run('import multiprocessing as mp\nfrom multiprocessing.pool import ThreadPool\nwith mp.Pool(2) as p:\n    print(p.map(abs,[-1,-2]), p.starmap(pow,[(2,3)]), p.apply_async(max,([1,5,2],)).get())\nprint(ThreadPool(3).map(str,[1,2]))');
        expect(r.stderr).toBe(''); expect(r.stdout).toBe('[1, 2] [8] 5\n[\'1\', \'2\']\n');
    });
});
