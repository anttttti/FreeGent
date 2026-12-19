// opencode §14 and §15: a truncated read is not "already read in full", its continuation hint is true, and the main agent's result cap is its own.
import { describe, it, expect, beforeEach } from 'vitest';
import { truncateResultForHistory, resetSeenReadFiles } from '../history.ts';

beforeEach(() => { localStorage.clear(); resetSeenReadFiles?.(); });

describe('a cut read can be asked for again', () => {
    it('the same range read again after a truncation returns content, not "already read in full"', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100');
        const big = 'A'.repeat(500);
        const first = truncateResultForHistory('read_file', { path: 'big.js', content: big });
        expect(first.content).toMatch(/not shown/);
        const again = truncateResultForHistory('read_file', { path: 'big.js', content: big });
        expect(again.note).toBeUndefined();
        expect(again.content.length).toBeGreaterThan(100);
    });
    it('a read that showed everything is still answered "already read"', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100000');
        truncateResultForHistory('read_file', { path: 'a.js', content: 'small' });
        expect(truncateResultForHistory('read_file', { path: 'a.js', content: 'small' }).note).toMatch(/Already read/);
    });
    it('a cut inside the only line does not point at "lines 2–1"', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100');
        const r = truncateResultForHistory('read_file', { path: 'one-line.js', content: 'B'.repeat(500), end_line: 50 });
        expect(r.content).not.toMatch(/lines \d+–\d+/);
        expect(r.content).toMatch(/more characters of line 1 not shown/);
    });
    it('a cut between lines still names the lines left out', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100');
        const r = truncateResultForHistory('read_file', { path: 'multi.js', content: Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n') });
        expect(r.content).toMatch(/lines \d+–100 not shown — use start_line=\d+ to read more/);
    });
});

describe('the main agent\'s result cap', () => {
    const out = (opts: any) => truncateResultForHistory('execute_code', { stdout: 'X'.repeat(5000) }, opts);
    it('caps a main-agent result at its own setting, whatever the worker setting is', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100000'); localStorage.setItem('fg_director_max_tool_result', '1000');
        expect(out({ isDirector: true }).stdout.length).toBeLessThan(1200);
        expect(out({ isDirector: false }).stdout.length).toBe(5000);              // a worker keeps the worker setting
    });
    it('0 means no cap for the main agent', () => {
        localStorage.setItem('fg_agent_max_tool_result', '1000'); localStorage.setItem('fg_director_max_tool_result', '0');
        expect(out({ isDirector: true }).stdout.length).toBe(5000);
    });
});

describe('hermes C15: block extraction keeps the rest of the read result', () => {
    it('end_line (the read bookkeeping key) survives in every shape the extraction returns', () => {
        localStorage.setItem('fg_director_max_tool_result', '2000'); localStorage.setItem('fg_agent_max_tool_result', '100000');
        const py = Array.from({ length: 60 }, (_, i) => `def f${i}(x):\n    return x + ${i}  # ${'padding '.repeat(8)}\n`).join('\n');
        const flat = Array.from({ length: 400 }, (_, i) => `plain line ${i} ${'x'.repeat(20)}`).join('\n');
        for (const content of [py, flat, py.repeat(12)]) {
            const r = (window as any)._historyResult('read_file', { path: 'big.py', start_line: 1, end_line: 1400, content, note: 'n' }, false);
            expect(r.end_line, content.length + '').toBe(1400);
            expect(r.start_line).toBe(1);
        }
    });
});

describe('read bookkeeping keeps the workspace and the Local Folder apart (EV029)', () => {
    it('six reads of report.txt do not suppress the first read of local/report.txt', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100');   // clipped reads may be asked for again, so the count reaches six
        for (let i = 0; i < 6; i++) truncateResultForHistory('read_file', { path: 'report.txt', content: 'A'.repeat(500) });
        expect(truncateResultForHistory('read_file', { path: 'report.txt', content: 'A'.repeat(500) }).note).toMatch(/6 times/);
        const r = truncateResultForHistory('read_file', { path: 'local/report.txt', start_line: 5, end_line: 9, content: 'the folder copy' });
        expect(r.note).toBeUndefined();
        expect(r.content).toBe('the folder copy');
    });
});

describe('harness review of 2026-12-05, 1.7', () => {
    it('a result that fits is charged to the step budget once', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100000');
        const stepBudget = { remaining: 10000 };
        truncateResultForHistory('read_file', { path: 'a.js', content: 'x'.repeat(1000) }, { stepBudget });
        expect(10000 - stepBudget.remaining).toBeLessThan(1500);          // it was 2 000 and more: charged where measured, and again by the generic cap
        const b2 = { remaining: 10000 };
        truncateResultForHistory('execute_code', { stdout: 'y'.repeat(1000), stderr: 'z'.repeat(500) }, { stepBudget: b2 });
        expect(10000 - b2.remaining).toBeLessThan(1700);
    });
    it('a long command output keeps its end, where the traceback is', () => {
        localStorage.setItem('fg_agent_max_tool_result', '1000');
        const out = 'start ' + 'noise '.repeat(2000) + '\nTraceback: AssertionError at the end';
        const r = truncateResultForHistory('execute_code', { stdout: out, stderr: '', exit_code: 1 });
        expect(r.stdout).toContain('AssertionError at the end');
        expect(r.stdout.startsWith('start ')).toBe(true);
        expect(r.stdout).toMatch(/chars not shown/);
        expect(r.stdout.length).toBeLessThan(1200);
    });
});

describe('review of c55d7d4: stderr and error results', () => {
    it('a long stderr with an empty stdout keeps its end, where the exception is', () => {
        localStorage.setItem('fg_agent_max_tool_result', '1000');
        const err = 'Traceback start\n' + 'frame\n'.repeat(1500) + 'ValueError: the real cause';
        const r = truncateResultForHistory('execute_code', { stdout: '', stderr: err, exit_code: 1 });
        expect(r.stderr).toContain('ValueError: the real cause'); expect(r.stderr.startsWith('Traceback start')).toBe(true); expect(r.stderr.length).toBeLessThan(1200);
    });
    it('an error result with no text is not taken for a charged one (the generic cap charges it)', () => {
        localStorage.setItem('fg_agent_max_tool_result', '100000');
        const stepBudget = { remaining: 10000 };
        truncateResultForHistory('read_file', { path: 'a.js', error: 'x'.repeat(600) }, { stepBudget });
        expect(10000 - stepBudget.remaining).toBeGreaterThan(500);
    });
});

describe('search_workspace over the cap (R107-F1)', () => {
    it('keeps whole matches and counts them, even when a match holds the separator text', () => {
        localStorage.setItem('fg_agent_max_tool_result', '500');
        const matches = Array.from({ length: 10 }, (_, i) => `file${i}.ts:1: ` + 'x'.repeat(100) + (i === 0 ? '\n---\n' : ''));
        const r = truncateResultForHistory('search_workspace', { matches });
        expect(r.matches.length).toBeLessThan(10);
        for (const m of r.matches) expect(matches).toContain(m);   // none cut in half
        expect(r.note).toBe(`Truncated to ${r.matches.length} of 10 matches.`);
    });
});
