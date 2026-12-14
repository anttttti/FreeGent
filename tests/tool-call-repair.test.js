// Tests for tool-call-repair.ts — deterministic repair of malformed tool calls,
// shared by the main loop and both worker branches. Headline coverage: the alias
// normalization that reconciles pre-dispatch repair with executeToolAsync's dispatch
// aliasing ({"bash": "…"} calls flagged empty by the old repair but executed fine by
// dispatch — and fence/token strips silently skipped on aliased code).
import { describe, it, expect } from 'vitest';
import {
    _repairJsonArgs, _repairToolCallArgs, _repairToolNames, _repairExecCodeArgs,
    _repairArgEnvelope, _repairLongcatPseudoCalls, _repairBracketPseudoCalls, _repairInlinePseudoCalls, _repairPathArg, repairAllToolCalls, repairToolCallIds,
} from '../tool-call-repair.ts';

describe('_repairJsonArgs — fences, Python-style dicts, raw control characters (each by parsing, never a regex over the text)', () => {
    it('strips a ```json fence around valid JSON', () => {
        expect(_repairJsonArgs('```json\n{"a":1}\n```')).toBe('{"a":1}');
    });
    it("a Python dict keeps the escapes Python does not know: '\\d+' is backslash-d, not d (Codex review of e49098b)", () => {
        expect(JSON.parse(_repairJsonArgs("{'pattern': '\\d+\\.txt', 'is_regex': True}")).pattern).toBe('\\d+\\.txt');
        expect(JSON.parse(_repairJsonArgs("{'a': 'x\\\\y\\ttab'}")).a).toBe('x\\y\ttab');
    });
    it('reads a Python-style dict, and a quote or text inside a string stays data (AG002)', () => {
        expect(_repairJsonArgs("{'a': 1}")).toBe('{"a":1}');
        expect(JSON.parse(_repairJsonArgs(`{'code': 'print("hi")', 'language': 'python', 'ok': True, 'x': None, 'n': [1, 2.5]}`))).toEqual({ code: 'print("hi")', language: 'python', ok: true, x: null, n: [1, 2.5] });
        expect(JSON.parse(_repairJsonArgs(`{'content': 'it\\'s a "test" with True and None and \\n inside'}`)).content).toBe('it\'s a "test" with True and None and \n inside');
        expect(JSON.parse(_repairJsonArgs("```json\n{'a': 1}\n```")) ).toEqual({ a: 1 });   // fence then dict: the fence strip leaves a dict, which is read too
    });
    it('escapes a raw newline or tab inside a JSON string, and leaves other text as it is', () => {
        expect(JSON.parse(_repairJsonArgs('{"code": "line1\nline2\tend", "k": "v"}'))).toEqual({ code: 'line1\nline2\tend', k: 'v' });
    });
    it('returns null for what is not an object after all: truncated text, a list, prose', () => {
        expect(_repairJsonArgs("{'a': ")).toBeNull();
        expect(_repairJsonArgs("['a', 'b']")).toBeNull();
        expect(_repairJsonArgs('not json at all')).toBeNull();
        expect(_repairJsonArgs('{"a": 1')).toBeNull();
    });
});

describe('_repairToolCallArgs — OAI tool_calls arguments', () => {
    const tc = (name, args) => ({ function: { name, arguments: args } });
    it('repairs fence-wrapped args in place and reports irreparable ones', () => {
        const calls = [tc('read_file', '```json\n{"path":"a.txt"}\n```'), tc('write_file', 'not json at all')];
        const bad = _repairToolCallArgs(calls);
        expect(calls[0].function.arguments).toBe('{"path":"a.txt"}');
        expect(bad).toEqual(['write_file']);
    });
    it('treats a fenced non-object root like a plain one: {} and flagged (day exploration D005)', () => {
        const calls = ['[1]', 'null', '"x"', '7'].map(a => tc('read_file', '```json\n' + a + '\n```'));
        expect(_repairToolCallArgs(calls)).toEqual(['read_file', 'read_file', 'read_file', 'read_file']);
        expect(calls.every(c => c.function.arguments === '{}')).toBe(true);
    });
    it('leaves a JSON object untouched and makes empty arguments {}, unflagged', () => {
        const calls = [tc('read_file', '{"path":"a"}'), tc('list_files', ''), tc('run_tests', '  ')];
        expect(_repairToolCallArgs(calls)).toEqual([]);
        expect(calls.map(c => c.function.arguments)).toEqual(['{"path":"a"}', '{}', '{}']);
    });
    it('keeps only JSON objects in the history (Nous: "function.arguments must be a JSON object encoded as a string")', () => {
        const calls = [tc('read_file', JSON.stringify('{"path":"a"}')), tc('write_file', '[1,2]'), tc('list_files', 'null'), tc('run_tests', '"x"')];
        expect(_repairToolCallArgs(calls)).toEqual(['write_file', 'list_files', 'run_tests']);
        expect(calls.map(c => c.function.arguments)).toEqual(['{"path":"a"}', '{}', '{}', '{}']);
    });
});

describe('_repairToolNames — embedded-name extraction', () => {
    const NAMES = ['execute_code', 'search_workspace', 'read_file'];
    it('extracts a known name from streaming/XML garbage (v0.10 log signatures)', () => {
        const calls = [
            { name: '<tool_call>\n<function=execute_code', args: {} },
            { name: 'search_workspace\n<tool_call>\n<parameter="pattern"', args: {} },
        ];
        _repairToolNames(calls, NAMES);
        expect(calls[0].name).toBe('execute_code');
        expect(calls[1].name).toBe('search_workspace');
    });
    it('leaves exact names and unrecoverable garbage unchanged', () => {
        const calls = [{ name: 'read_file', args: {} }, { name: 'totally_unknown', args: {} }];
        _repairToolNames(calls, NAMES);
        expect(calls[0].name).toBe('read_file');
        expect(calls[1].name).toBe('totally_unknown');
    });
    it('does not cut a known name out of a longer unknown one, and prefers the longest whole name', () => {
        const calls = [{ name: 'undo_read_file', args: {} }, { name: '<function=read_file_range', args: {} }, { name: 'x.read_file', args: {} }];
        _repairToolNames(calls, [...NAMES, 'read_file_range']);
        expect(calls.map(c => c.name)).toEqual(['undo_read_file', 'read_file_range', 'read_file']);
    });
});

describe('_repairExecCodeArgs — alias + fence + language-token cleanup', () => {
    it('moves alias-keyed code to "code" and does NOT flag it empty', () => {
        const calls = [{ name: 'execute_code', args: { bash: 'ls -la' } }];
        expect(_repairExecCodeArgs(calls)).toBe(false);
        expect(calls[0].args.code).toBe('ls -la');
    });
    it('applies the fence strip to alias-recovered code too', () => {
        const calls = [{ name: 'execute_code', args: { command: '```python\nprint(1)\n```' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.code).toBe('print(1)');
        expect(calls[0].args.language).toBe('python');
    });
    it('strips a stray leading language token and recovers the language', () => {
        const calls = [{ name: 'execute_code', args: { code: 'bash\ntimeout 5 mysql -u root' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.code).toBe('timeout 5 mysql -u root');
        expect(calls[0].args.language).toBe('bash');
    });
    it('sql token: strips but never sets language=sql (not an interpreter)', () => {
        const calls = [{ name: 'execute_code', args: { code: 'sql\nSELECT 1;' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.code).toBe('SELECT 1;');
        expect(calls[0].args.language).toBeUndefined();
    });
    it('flags true empty code (no key carries any) and skips non-execute_code calls', () => {
        const calls = [
            { name: 'execute_code', args: { irrelevant: 1 } },
            { name: 'read_file', args: { path: 'a' } },
        ];
        expect(_repairExecCodeArgs(calls)).toBe(true);
        expect(calls[1].args).toEqual({ path: 'a' });
    });
    it('code wins over bash when both are given', () => {
        const calls = [{ name: 'execute_code', args: { code: 'echo a', bash: 'echo b' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.code).toBe('echo a');
    });
    it('longest-string fallback recovers code from an unseen alias key', () => {
        const calls = [{ name: 'execute_code', args: { description: 'x', unknown_key: 'ls -la /tmp' } }];
        expect(_repairExecCodeArgs(calls)).toBe(false);
        expect(calls[0].args.code).toBe('ls -la /tmp');
    });
    it('language canonicalization strips XML residue (="bash">)', () => {
        const calls = [{ name: 'execute_code', args: { code: 'echo 1', language: '="bash">' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.language).toBe('bash');
    });
    it('language canonicalization strips XML residue and applies _LANG_CANON (="python3">)', () => {
        const calls = [{ name: 'execute_code', args: { code: 'print(1)', language: '="python3">' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.language).toBe('python');
    });
    it('language canonicalization removes XML-contaminated unknown language', () => {
        const calls = [{ name: 'execute_code', args: { code: 'x', language: '="ruby">' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.language).toBeUndefined();
    });
    it('language canonicalization leaves clean unknown language unchanged', () => {
        const calls = [{ name: 'execute_code', args: { code: 'x', language: 'ruby' } }];
        _repairExecCodeArgs(calls);
        expect(calls[0].args.language).toBe('ruby');
    });
});

describe('_repairArgEnvelope — {arg_keys, arg_values} unwrap', () => {
    it('unwraps a double-serialized envelope into flat args', () => {
        const calls = [{ name: 'execute_code', args: { arg_keys: ['code', 'language'], arg_values: ['echo hi', 'bash'] } }];
        _repairArgEnvelope(calls);
        expect(calls[0].args).toEqual({ code: 'echo hi', language: 'bash' });
    });
    it('unwraps for non-execute_code tools too', () => {
        const calls = [{ name: 'read_file', args: { arg_keys: ['path'], arg_values: ['src/main.py'] } }];
        _repairArgEnvelope(calls);
        expect(calls[0].args).toEqual({ path: 'src/main.py' });
    });
    it('leaves normal args untouched', () => {
        const calls = [{ name: 'execute_code', args: { code: 'ls', language: 'bash' } }];
        _repairArgEnvelope(calls);
        expect(calls[0].args).toEqual({ code: 'ls', language: 'bash' });
    });
    it('write_file whose content is its own arguments gets the inner content (sim s5-broken-json)', () => {
        const wrapped = JSON.stringify({ path: 'config.json', content: { name: 'svc', ports: [80, 443], debug: true } }) + '\n';
        const calls = [{ name: 'write_file', args: { content: wrapped, path: 'config.json' } }];
        _repairArgEnvelope(calls);
        expect(JSON.parse(calls[0].args.content)).toEqual({ name: 'svc', ports: [80, 443], debug: true });
        const text = [{ name: 'write_file', args: { path: 'a.txt', content: JSON.stringify({ path: 'a.txt', content: 'hello' }) } }];
        _repairArgEnvelope(text);
        expect(text[0].args).toEqual({ path: 'a.txt', content: 'hello' });
    });
    it('a JSON file that only looks similar is written as given', () => {
        for (const content of [JSON.stringify({ path: 'other.json', content: 'x' }), JSON.stringify({ path: 'c.json', content: 'x', extra: 1 }), '{"path": "c.json"}', '{"path": broken'])
            for (const path of ['c.json']) {
                const calls = [{ name: 'write_file', args: { path, content } }];
                _repairArgEnvelope(calls);
                expect(calls[0].args.content).toBe(content);
            }
    });
    it('ignores mismatched arg_keys/arg_values lengths', () => {
        const orig = { arg_keys: ['a', 'b'], arg_values: ['x'] };
        const calls = [{ name: 'foo', args: { ...orig } }];
        _repairArgEnvelope(calls);
        expect(calls[0].args).toEqual(orig);
    });
});

const TOOL_NAMES = ['web_search', 'run_workers', 'fetch_url', 'read_file'];

describe('_repairBracketPseudoCalls — [[{…}]] / [{…}] text format', () => {
    it('parses double-bracket format [[{name, parameters}]]', () => {
        const text = '[[{"name": "web_search", "parameters": {"query": "Clank expansion 2026"}}]]';
        const r = _repairBracketPseudoCalls(text, TOOL_NAMES);
        expect(r).toHaveLength(1);
        expect(r[0].name).toBe('web_search');
        expect(r[0].args).toEqual({ query: 'Clank expansion 2026' });
    });
    it('parses malformed double-bracket with missing final ] (nemotron-3-ultra-free pattern)', () => {
        const text = '[[\n{"name": "run_workers", "parameters": {"agents": [{"id": "w1", "task": "search", "role": "researcher"}]}}\n]';
        const r = _repairBracketPseudoCalls(text, TOOL_NAMES);
        expect(r).toHaveLength(1);
        expect(r[0].name).toBe('run_workers');
        expect(r[0].args.agents).toHaveLength(1);
    });
    it('parses single-bracket format [{name, arguments}]', () => {
        const text = '[{"name": "fetch_url", "arguments": {"url": "https://example.com"}}]';
        const r = _repairBracketPseudoCalls(text, TOOL_NAMES);
        expect(r).toHaveLength(1);
        expect(r[0].name).toBe('fetch_url');
        expect(r[0].args).toEqual({ url: 'https://example.com' });
    });
    it('parses multiple calls in one array', () => {
        const text = '[[{"name": "web_search", "parameters": {"query": "foo"}}, {"name": "fetch_url", "parameters": {"url": "https://x.com"}}]]';
        const r = _repairBracketPseudoCalls(text, TOOL_NAMES);
        expect(r).toHaveLength(2);
        expect(r[0].name).toBe('web_search');
        expect(r[1].name).toBe('fetch_url');
    });
    it('accepts "args" and "input" as parameter-envelope keys', () => {
        const r1 = _repairBracketPseudoCalls('[{"name":"web_search","args":{"query":"q"}}]', TOOL_NAMES);
        expect(r1?.[0].args).toEqual({ query: 'q' });
        const r2 = _repairBracketPseudoCalls('[{"name":"web_search","input":{"query":"q"}}]', TOOL_NAMES);
        expect(r2?.[0].args).toEqual({ query: 'q' });
    });
    it('ignores objects whose name is not in the tool list', () => {
        const text = '[[{"name": "unknown_tool", "parameters": {}}]]';
        expect(_repairBracketPseudoCalls(text, TOOL_NAMES)).toBeNull();
    });
    it('returns null for plain text with no bracket wrapper', () => {
        expect(_repairBracketPseudoCalls('I need to search for something.', TOOL_NAMES)).toBeNull();
    });
    it('returns null for empty tool list', () => {
        const text = '[[{"name": "web_search", "parameters": {"query": "q"}}]]';
        expect(_repairBracketPseudoCalls(text, [])).toBeNull();
        expect(_repairBracketPseudoCalls(text, null)).toBeNull();
    });
    it('returns null for a plain JSON array (not a tool-call envelope)', () => {
        expect(_repairBracketPseudoCalls('["a", "b", "c"]', TOOL_NAMES)).toBeNull();
    });
});

// glm5.3-flash wrote its tool calls as text: `read_file("game.js")`, and ended a turn with
// {"tool":"read_file","path":"fg-tasks/ledger.md"} as the answer (2026-09-29).
describe('_repairInlinePseudoCalls — whole reply is a call-syntax or flat-JSON pseudo-call', () => {
    const NAMES = ['read_file', 'write_file', 'execute_code', 'list_files'];
    const ORDER = { read_file: ['path', 'start_line', 'end_line'], execute_code: ['language', 'code'] };
    const r = (t) => _repairInlinePseudoCalls(t, NAMES, ORDER);
    it('python-style call, positional and keyword args', () => {
        expect(r('read_file("game.js")')).toEqual([{ name: 'read_file', args: { path: 'game.js' } }]);
        expect(r("read_file('a.js', 10, end_line=20)")).toEqual([{ name: 'read_file', args: { path: 'a.js', start_line: 10, end_line: 20 } }]);
        expect(r('read_file(path="a, b.js")')).toEqual([{ name: 'read_file', args: { path: 'a, b.js' } }]);
        expect(r('list_files()')).toEqual([{ name: 'list_files', args: {} }]);
    });
    it('several call lines and a fence around the reply', () => {
        expect(r('```\nread_file("a.js")\nread_file("b.js")\n```')).toEqual([
            { name: 'read_file', args: { path: 'a.js' } }, { name: 'read_file', args: { path: 'b.js' } }]);
    });
    it('flat JSON and JSON with an args envelope', () => {
        expect(r('{"tool":"read_file","path":"fg-tasks/ledger.md"}')).toEqual([{ name: 'read_file', args: { path: 'fg-tasks/ledger.md' } }]);
        expect(r('{"name":"read_file","arguments":{"path":"x"}}')).toEqual([{ name: 'read_file', args: { path: 'x' } }]);
        expect(r('{"name":"read_file","arguments":"{\\"path\\":\\"x\\"}"}')).toEqual([{ name: 'read_file', args: { path: 'x' } }]);
    });
    it('mixed or unparseable replies are left alone', () => {
        expect(r('I will now read the file.\nread_file("game.js")')).toBeNull();
        expect(r('The bug is in read_file("x") handling.')).toBeNull();
        expect(r('read_file(game.js)')).toBeNull();
        expect(r('read_file("a", "b", "c", "d")')).toBeNull();
        expect(r('{"tool":"unknown_tool","path":"x"}')).toBeNull();
        expect(r('{"path":"x"}')).toBeNull();
    });
});

describe('_repairPathArg — other names for the path argument of file tools', () => {
    it('moves file_name / file_path / filename to path', () => {
        const calls = [
            { name: 'read_file', args: { file_name: 'game.js' } },
            { name: 'write_file', args: { file_path: 'a.js', content: 'x' } },
            { name: 'replace_in_file', args: { filename: 'b.js', old_string: 'a', new_string: 'b' } },
        ];
        _repairPathArg(calls);
        expect(calls.map(c => c.args.path)).toEqual(['game.js', 'a.js', 'b.js']);
        expect(calls[0].args).toEqual({ path: 'game.js' });
    });
    it('leaves an existing path, and non-file tools, alone', () => {
        const calls = [
            { name: 'read_file', args: { path: 'a.js', file_name: 'b.js' } },
            { name: 'generate_image', args: { prompt: 'cat', filename: 'cat.png' } },
        ];
        _repairPathArg(calls);
        expect(calls[0].args.path).toBe('a.js');
        expect(calls[1].args).toEqual({ prompt: 'cat', filename: 'cat.png' });
    });
    it('runs inside repairAllToolCalls', () => {
        const { norm } = repairAllToolCalls([{ function: { name: 'read_file', arguments: '{"file_name":"memory/log.md"}' } }]);
        expect(norm[0].args).toEqual({ path: 'memory/log.md' });
    });
    // The three shapes of user logs 2026-12-01 (22 read_file calls answered "File not found: <the whole string>").
    it('splits a line range written inside the path of read_file', () => {
        const calls = [
            { name: 'read_file', args: { path: 'src/sprite.js, start_line:240, end_line:360' } },
            { name: 'read_file', args: { path: 'src/data/levels.js, start_line=1180, end_line=1290' } },
            { name: 'read_file', args: { path: 'src/player.js" start_line="100" end_line="140' } },
            { name: 'read_file', args: { path: 'src/main.js, start_line=5' } },
            { name: 'read_file', args: { path: 'src/a.js, end_line=100' } },
        ];
        _repairPathArg(calls);
        expect(calls.map(c => c.args)).toEqual([
            { path: 'src/sprite.js', start_line: 240, end_line: 360 },
            { path: 'src/data/levels.js', start_line: 1180, end_line: 1290 },
            { path: 'src/player.js', start_line: 100, end_line: 140 },
            { path: 'src/main.js', start_line: 5 },
            { path: 'src/a.js', end_line: 100 },
        ]);
    });
    it('leaves a range the model sent properly, and other tools, alone', () => {
        const calls = [
            { name: 'read_file', args: { path: 'a.js, start_line=1', start_line: 7 } },
            { name: 'list_files', args: { path: 'src, start_line=1' } },
        ];
        _repairPathArg(calls);
        expect(calls[0].args).toEqual({ path: 'a.js, start_line=1', start_line: 7 });
        expect(calls[1].args.path).toBe('src, start_line=1');
    });
});

// meituan/longcat-2.5-preview:free answered with its native markup as plain text (2026-10-06).
describe('_repairLongcatPseudoCalls — <longcat_tool_call> markup in the reply text', () => {
    const NAMES = ['read_file', 'list_files', 'execute_code'];
    const r = (t) => _repairLongcatPseudoCalls(t, NAMES);
    it('parses several calls from one reply', () => {
        const t = '<longcat_tool_call>list_files\n<longcat_arg_key>path</longcat_arg_key>\n<longcat_arg_value>src</longcat_arg_value>\n</longcat_tool_call>\n'
            + '<longcat_tool_call>list_files\n<longcat_arg_key>path</longcat_arg_key>\n<longcat_arg_value>fg-tasks</longcat_arg_value>\n</longcat_tool_call>';
        expect(r(t)).toEqual([{ name: 'list_files', args: { path: 'src' } }, { name: 'list_files', args: { path: 'fg-tasks' } }]);
    });
    it('keeps strings as strings, converts numbers', () => {
        const t = '<longcat_tool_call>read_file<longcat_arg_key>path</longcat_arg_key><longcat_arg_value>a.js</longcat_arg_value>'
            + '<longcat_arg_key>start_line</longcat_arg_key><longcat_arg_value>10</longcat_arg_value></longcat_tool_call>';
        expect(r(t)).toEqual([{ name: 'read_file', args: { path: 'a.js', start_line: 10 } }]);
    });
    it('skips unknown tools and plain text', () => {
        expect(r('<longcat_tool_call>rm_rf<longcat_arg_key>p</longcat_arg_key><longcat_arg_value>/</longcat_arg_value></longcat_tool_call>')).toBeNull();
        expect(r('just text')).toBeNull();
    });
});

describe('hermes C13: a malformed entry does not discard the batch', () => {
    it('no .function, a null .function and a null entry each become an empty call and the others are untouched', () => {
        const good = { id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } };
        for (const bad of [{ id: 'b' }, { id: 'c', function: null }, null, { id: 'd', name: 'list_files' }]) {
            const raw = [good, bad];
            const r = window.repairAllToolCalls(raw);
            expect(r.norm.length).toBe(2);
            expect(r.norm[0]).toEqual({ name: 'read_file', args: { path: 'x' } });
            expect(typeof r.norm[1].name).toBe('string');
        }
    });
});

// Autopilot exploration 2026-10-27 (AE-10), arguments as vLLM's Gemma 4 parser delivered them: a string closed with a backtick
// instead of <|"|> made the next parameter's text an argument name, and the agent re-sent "path is required" calls 7 times.
describe('_repairGluedArgs — file-edit arguments split at a backtick or <|"|>', () => {
    const rebuild = (name, args) => repairAllToolCalls([{ function: { name, arguments: JSON.stringify(args) } }]);
    it('rebuilds replace_in_file when every piece is accounted for', () => {
        const r = rebuild('replace_in_file', { new_string: '  requestAnimationFrame(loop);\n`;old_string:', 'requestAnimationFrame(loop);\nrequestAnimationFrame(loop);\n<|"|>,path': 'src/main.js' });
        expect(r.norm[0].args).toEqual({ new_string: '  requestAnimationFrame(loop);\n', old_string: 'requestAnimationFrame(loop);\nrequestAnimationFrame(loop);\n', path: 'src/main.js' });
        expect(r.bad).toEqual([]);
        const w = rebuild('write_file', { content: 'export const a = 1;\n`,path:', 'x': 1 });
        expect(w.norm[0].args.path).toBeUndefined();
        const w2 = rebuild('replace_in_file', { new_string: 'b\n`,old_string:', 'a\n`,path': 'src/x.js', end_line: 4 });
        expect(w2.norm[0].args).toEqual({ new_string: 'b\n', old_string: 'a\n', path: 'src/x.js', end_line: 4 });
    });
    it('leaves a call the parser split further (spacing lost) as it was, reported as damaged', () => {
        const args = { new_string: "  ctx.fillText('S…`,old_string:", "// Draw score\n  ctx.fillText('Score": "' + Math.floor(state.score)", '10, 20);\n}\n`,path': 'src/render.js' };
        const r = rebuild('replace_in_file', args);
        expect(r.norm[0].args).toEqual(args);
        expect(r.bad).toEqual(['replace_in_file']);
    });
    it('a call with a missing value (the path itself swallowed) is not rebuilt', () => {
        const args = { end_line: 94, new_string: '  }\n}\n`,path:' };
        expect(rebuild('replace_in_file', args).norm[0].args).toEqual(args);
    });
    it('leaves well-formed calls and other tools alone', () => {
        const ok = { path: 'a.js', old_string: 'x`,y', new_string: 'z' };
        expect(rebuild('replace_in_file', ok).norm[0].args).toEqual(ok);
        const other = { code: 'echo `,path', language: 'bash' };
        expect(rebuild('execute_code', other).norm[0].args).toEqual(other);
    });
});

// codex R335: each call of a response has its own id before anything runs.
describe('repairToolCallIds', () => {
    it('gives a missing or repeated id a new one, and keeps the others', () => {
        const calls = [{ id: 'a' }, { id: 'a' }, { id: '' }, {}, { id: 'b' }];
        repairToolCallIds(calls);
        const ids = calls.map(c => c.id);
        expect(ids[0]).toBe('a');
        expect(ids[4]).toBe('b');
        expect(new Set(ids).size).toBe(5);
        expect(ids.every(i => typeof i === 'string' && i.length > 0)).toBe(true);
    });
});

describe('arguments that arrive as an object', () => {
    it('are the call\'s arguments, not "[object Object]"', () => {
        const raw = [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: { path: 'a.txt' } } }];
        const r = repairAllToolCalls(raw);
        expect(r.norm[0].args).toEqual({ path: 'a.txt' });
        expect(typeof raw[0].function.arguments).toBe('string');   // the history holds a JSON string
    });
});

describe('_repairPathArg on a long path', () => {
    it('is not scanned past 4 KB (a lazy pattern is quadratic on a long run of blanks), and a short range is still split', () => {
        const long = [{ name: 'read_file', args: { path: 'a' + ' '.repeat(60000) + 'x' } }];
        const t0 = Date.now();
        _repairPathArg(long);
        expect(Date.now() - t0).toBeLessThan(500);
        expect(long[0].args.path.length).toBe(60002);
        const short = [{ name: 'read_file', args: { path: 'src/a.js, start_line=3, end_line=9' } }];
        _repairPathArg(short);
        expect(short[0].args).toMatchObject({ path: 'src/a.js', start_line: 3, end_line: 9 });
    });
});
