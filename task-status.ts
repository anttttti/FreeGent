// task-status.ts — one spelling for task statuses, shared by the board (tasks.ts), the lifecycle
// gates (qa.ts) and the runner. The board writes "review", files say "in-review", finished tasks
// may read "completed"; everything keyed on a status works on the canonical form.

const ALIASES: Record<string, string> = { review: 'in-review', completed: 'done' };

export function canonTaskStatus(status: any): string {
    const s = String(status || 'todo').trim().toLowerCase().replace(/[\s_]+/g, '-');   // `in_review` and `in progress` are the board's `in-review` and `in-progress`
    return ALIASES[s] ?? s;
}

// The Kanban column (its data-status) a status is shown in.
const COLUMN: Record<string, string> = { todo: 'todo', open: 'todo', blocked: 'todo', 'in-progress': 'in-progress', 'in-review': 'review', done: 'done' };
export const columnOfStatus = (status: any): string => COLUMN[canonTaskStatus(status)] ?? 'todo';

// Task title as compared for duplicates: case, spacing and a leading id ("#3", "003", "3.") are ignored. A bare quantity is part of the title:
// "1 MB attachment" and "10 MB attachment" are two tasks.
export const taskTitleKey = (title: any): string =>
    String(title || '').toLowerCase().replace(/^(?:#\d+|0\d+|\d+[.:)—–-])\s+/, '').replace(/\s+/g, ' ').trim();

// One task per title. The lowest id (the original) is kept; copies are dropped, so the board and the
// runner never see the same task twice. Tasks without a title are never merged.
export function dedupeTasksByTitle<T extends { path: string; fm: any }>(tasks: T[]): T[] {
    const num = (t: T) => Number(t.fm?.id) || Number((t.path.match(/\/(\d+)-/) || [])[1]) || Infinity;
    const keep = new Map<string, T>();
    for (const t of tasks) {
        const k = taskTitleKey(t.fm?.title);
        if (!k) continue;
        const cur = keep.get(k);
        if (!cur || num(t) < num(cur)) keep.set(k, t);
    }
    return tasks.filter(t => { const k = taskTitleKey(t.fm?.title); return !k || keep.get(k) === t; });
}

// Folders that hold task files: the workspace's fg-tasks/ and the same folder inside an attached Local
// Folder. (`local/fg-tasks/` was once missing from every check, so a Local Folder project's tasks did
// not reach the board.) The older `tasks/` and `local/tasks/` are no longer task folders: nothing
// writes tasks there and files left there are not read as tasks.
export const TASK_DIRS = ['fg-tasks/', 'local/fg-tasks/'];
/** The root a task belongs to: `local/` for a task kept in the attached Local Folder, '' for the workspace. Its project files, package.json,
 *  tests and ledger are in the same root (codex R381, R384). */
export const taskRootOf = (taskPath: string): '' | 'local/' => _canonPath(String(taskPath)).startsWith('local/') ? 'local/' : '';   // './local/…' and '/workspace/local/…' are the same root
/** Where a new task goes: with the board's tasks all in the Local Folder (and none in the workspace), there; otherwise the workspace (codex R383). */
export const newTaskRoot = (existing: Array<{ path: string }>): '' | 'local/' =>
    existing.length > 0 && existing.every(t => taskRootOf(t.path) === 'local/') ? 'local/' : '';
// The spellings workspace I/O resolves to one file: `./fg-tasks/x.md`, `fg-tasks/./x.md`, `/workspace/fg-tasks/x.md`, doubled slashes (reviews of 637e3e7, 6cd1c5b).
const _canonPath = (p: string): string => p.replace(/^\/workspace\//, '').replace(/(^|\/)\.(?=\/)/g, '$1').replace(/\/{2,}/g, '/').replace(/^\//, '').replace(/\/$/, '');
export function isTaskPath(path: unknown): boolean {
    // `fg-tasks/../AGENTS.md` starts with the task folder and resolves outside it (codex R362).
    return typeof path === 'string' && TASK_DIRS.some(d => _canonPath(path).startsWith(d)) && !/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(path);
}
/** The board's index file: a task folder's ledger.md is not a task (codex R365). */
export const isLedgerPath = (path: unknown): boolean => /(?:^|\/)ledger\.md$/.test(_canonPath(String(path ?? '')));   // `fg-tasks/ledger.md/` and `fg-tasks/./ledger.md` are the ledger too (review of de28506)
/** Statuses a task can have, after aliases (review, completed) are mapped; anything else is a typo the board and the runner would read differently (codex R366). */
export const TASK_STATUSES = ['todo', 'open', 'in-progress', 'in-review', 'done', 'blocked', 'failed'];
// fg-tasks/current.md is the scratch note a chat starts with (task-setup skill), not a board task: no gates, no duplicate check against it.
export const isScratchTask = (path: unknown): boolean => /^(?:local\/)?fg-tasks\/current\.md$/.test(_canonPath(String(path ?? '')));
/** A task file: an .md (either case) in a task folder that is neither the ledger nor the chat's scratch note. The one rule of the board, the ledger and the write guards; the board and the ledger once disagreed about a scratch or uppercase file (codex A05). */
export const isTaskFile = (path: unknown): boolean => isTaskPath(path) && /\.md$/i.test(String(path)) && !isLedgerPath(path) && !isScratchTask(path);

// A task file written by a worker run's merge keeps the front matter it has on disk (id, title, status, depends…); only the body is the worker's. A status
// moves through the gates only (kanbanflow set 3, vague: a worker's copy said done, the unticked box and every gate went unseen), and a copy without the `id`
// line took the task out of every dependency lookup ("#005 needs #004" with #004 done, the board stopped with two tasks open).
const _FM_BLOCK = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;   // an opening `---` may be followed by spaces, as the shared parser reads it (review of dde5141)
export function keepTaskFrontMatter(path: string, previous: string | null, next: string): string {
    if (previous === null || !isTaskFile(path)) return next;
    const was = _FM_BLOCK.exec(previous)?.[0];
    if (!was) return next;
    return (was.endsWith('\n') ? was : was + '\n') + next.replace(_FM_BLOCK, '');
}

// A task's id: the front matter's, else the number its file name starts with (a file whose `id:` line was lost is still #004 to the tasks that depend on it).
/** The task files a `depends:` entry names, for the start gate (qa.ts) and the runner (runner.ts) alike. Ids compare as numbers (`5` is `005`). Two attached roots number their tasks on their own, so a bare id means
 *  the dependent task's own root when that has it, and another root's task only when its own has none (codex A06). Files that share an id are all returned: the dependency is met when every one is done. */
export function dependencyTasks<T extends { path: string; fm?: any }>(dep: string, task: { path: string }, tasks: T[]): T[] {
    const key = (x: unknown) => { const v = String(x ?? '').trim(); return /^\d+$/.test(v) ? String(parseInt(v, 10)) : v; };
    const named = tasks.filter(t => key(taskIdOf(t)) === key(dep));
    const own = named.filter(t => taskRootOf(t.path) === taskRootOf(task.path));
    return own.length ? own : named;
}
export const taskIdOf = (t: { path?: string; fm?: any }): string => String(t.fm?.id ?? '').trim() || (String(t.path ?? '').match(/\/(\d+)-[^/]*$/) || [])[1] || '';
