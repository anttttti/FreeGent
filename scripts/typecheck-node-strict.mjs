// Strict typecheck of the Node-only files (server, sandbox host, runner). The browser modules they import
// are not strict yet, so tsc's full output is filtered to the files listed here; any error in them fails.
// Add a file to STRICT when it is clean; do not add browser modules until they are.
import { spawnSync } from 'node:child_process';

// Files that must stay strict-clean (noImplicitAny, strictNullChecks …). Every root module that compiled clean at the 2026-12-15 review is here; add a file when it is cleaned, never remove one.
const STRICT = [
    'checkpoint-delta',
    'fetch-pipeline', 'file-tree', 'frame-host', 'job', 'workspace-file-list',
    'tools',
    'workspace',
    'settings-ui',
    'config',
    'tabs',
    'chat-render',
    'skills',
    'model-caps',
    'workers',
    'qa',
    'llm-loops', 'retry',
    'chat-state',
    'agent-core',
    'voice',
    'profiles', 'session-store',
    'diff-utils',
    'init',
    'abort', 'address-class', 'ast', 'bench-policy', 'bootstrap-jsdom', 'browser-tools', 'build-info', 'chat-attachments',
    'chat-history', 'chat-lease', 'check-window', 'cloud-sync', 'completion-gates', 'convo-log', 'deep-research', 'detectors',
    'dev-api', 'dev-log', 'dotenv', 'edit-assist', 'editor', 'endpoint-detect', 'exec-limits', 'exec-output',
    'exec-sandbox-host', 'fetch-allow', 'fetch-blacklist', 'fg-run', 'finish-summary', 'frontmatter', 'git-controller', 'git-merge',
    'git-pages', 'git-project', 'git-remote', 'git-sync', 'git-transport', 'git-ui', 'goal', 'guest-quota',
    'headless-runner', 'help', 'history', 'history-util', 'html-escape', 'html-inject', 'idb-session-adapter', 'inflate',
    'inline-actions', 'input-edit', 'key-vault', 'key-vault-ui', 'ladder-info', 'lease', 'llm-shared', 'local-sync',
    'log-layout', 'loop', 'loop-director', 'loop-watch', 'mcp', 'merge3', 'mime', 'model-ladder',
    'model-page-url', 'model-rank-groups', 'model-router', 'model-update', 'mouse-input', 'msg-queue', 'native-exec', 'native-running',
    'node-fs-adapter', 'node-sqlite-adapter', 'nudge-emitter', 'office-text', 'openrouter-oauth', 'page-check-guard', 'page-expect', 'panel-defs',
    'paste-sanitize', 'path-norm', 'payload-builder', 'polyfills', 'post-turn', 'prefs', 'preview-pane', 'privacy',
    'profile-keys', 'prompt-suggest', 'providers', 'proxy', 'py-runner-html', 'pyodide-pinned', 'pyodide-run', 'pyodide-threads-shim',
    'pyodide-version', 'pyodide-worker', 'read-capped', 'relay-session', 'render-adapter', 'reply-channel', 'repo-map-symbols', 'request-ledger',
    'request-trim', 'runner', 'runtime', 'safe-log', 'search-providers', 'secret-egress', 'secret-env', 'secrets',
    'session', 'session-event', 'session-persistence', 'session-registry', 'session-schema', 'settings-defs', 'sheet-table', 'shell-writes',
    'skill-guidance', 'skip-dirs', 'state', 'static-hosts', 'step-label', 'step-shared', 'step-validator', 'storage-keys',
    'storage-usage', 'stored-credentials', 'stream-decode', 'syntax-check', 'system-prompt', 'task-policy', 'task-status', 'tasks',
    'text-decode', 'tool-call-repair', 'tool-effects', 'tool-schemas', 'tui-checkpoint', 'tui-env', 'tui-input-history', 'tui-input-log',
    'tui-local-model', 'tui-placeholder', 'tui-store', 'turn-context', 'turn-owner', 'turn-protocol', 'turn-sound', 'turn-terminal',
    'types', 'verification', 'vitest.config', 'worker-status', 'workspace-scan', 'workspace-zip', 'write-allow', 'yaml-scalar',
];
const r = spawnSync('npx', ['tsc', '-p', 'tsconfig.node-strict.json'], { encoding: 'utf8' });
const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
// "No diagnostic in my files" proves the files are clean only when the compiler ran and checked: a missing process, a signal, a configuration error before any file was
// checked, or a nonzero exit with nothing to explain it would otherwise read as success (codex R66).
if (r.error || r.signal || r.status === null) { console.error(`strict typecheck did not run: ${r.error?.message ?? r.signal ?? 'no exit status'}`); process.exit(1); }
const lines = out.split('\n');
const fileDiag = (l) => /^[^\s(][^(]*\(\d+,\d+\): error TS\d+/.test(l);
const globalDiag = lines.filter(l => /\berror TS\d+/.test(l) && !fileDiag(l));
if (globalDiag.length || (r.status !== 0 && !lines.some(fileDiag))) {
    console.error(globalDiag.length ? globalDiag.join('\n') : out.trim() || '(no output)');
    console.error(`\nstrict typecheck failed without checking the files (exit ${r.status})`); process.exit(1);
}
const mine = lines.filter(l => STRICT.some(f => l.startsWith(`${f}.ts(`)));
if (mine.length) { console.error(mine.join('\n')); console.error(`\n${mine.length} strict-mode error(s) in Node-only files`); process.exit(1); }
console.log(`strict typecheck: ${STRICT.length} files clean`);
