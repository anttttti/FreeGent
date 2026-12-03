// Creating, moving and deleting a task in the Tasks tab keeps fg-tasks/ledger.md in step.
const W = globalThis;
await import('../post-turn.ts');
await import('../tasks.ts');

const STUBBED = ['agentListFiles', 'agentReadFile', 'agentWriteFile', 'agentDeleteFile', 'parseFrontmatter',
    'transitionTask', 'confirm', 'alert', 'getAgentLedger'];
let saved, files;

function fm(c) {
    return Object.fromEntries((c.match(/^---\n([\s\S]*?)\n---/) ?? [, ''])[1].split('\n').filter(Boolean)
        .map(l => { const i = l.indexOf(':'); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
}
const ledgerRows = () => (files['fg-tasks/ledger.md'] ?? '').split('\n').filter(l => /^\| \d/.test(l)).map(l => l.split('|').map(s => s.trim()).filter(Boolean));

beforeEach(() => {
    saved = Object.fromEntries(STUBBED.map(k => [k, W[k]]));
    document.body.innerHTML = '<div id="col-todo"></div><div id="col-in-progress"></div><div id="col-review"></div><div id="col-done"></div>';
    files = {
        'fg-tasks/001-first.md': '---\nid: 001\ntitle: First\nstatus: open\npriority: High\n---\n# First\n',
        'fg-tasks/ledger.md': '| ID  | Status       | Priority | Title |\n|-----|--------------|----------|-------|\n| 001 | open         | High     | First |\n\n## Archive\nold stuff\n',
    };
    W.agentListFiles = async () => Object.keys(files).map(name => ({ name }));
    W.agentReadFile = async (p) => { if (!(p in files)) throw new Error('nf'); return files[p]; };
    W.agentWriteFile = async (p, c) => { files[p] = c; };
    W.agentDeleteFile = async (p) => { delete files[p]; };
    W.parseFrontmatter = fm;
    W.getAgentLedger = () => true;
    W.confirm = () => true;
    W.alert = () => {};
    W.transitionTask = async (p, s) => { files[p] = files[p].replace(/^status: .*$/m, `status: ${s}`); return { transitioned: true }; };
});
afterEach(() => { for (const k of STUBBED) W[k] = saved[k]; });

describe('ledger follows the Tasks tab', () => {
    it('creating a task adds its row', async () => {
        W.openAddTaskDialog('in-progress');
        document.getElementById('atd-title').value = 'Second task';
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(ledgerRows()).toHaveLength(2));
        expect(ledgerRows()[1]).toEqual(['002', 'in-progress', 'Medium', 'Second task']);
        expect(files['fg-tasks/ledger.md']).toContain('## Archive\nold stuff');
    });

    it('editing a task rewrites its file in place and updates its row', async () => {
        files['fg-tasks/001-first.md'] = '---\nid: 001\ntitle: First\nstatus: open\npriority: High\ncreated: 2026-01-01\n---\n# First\nOld desc\n## Acceptance Criteria\n- [x] kept\n- [ ] dropped\n## Log\n### 2026-01-02 — did a thing\n';
        await W.refreshTasks();
        document.querySelector('.kanban-card-edit').click();
        await vi.waitFor(() => expect(document.getElementById('atd-title')).toBeTruthy());
        expect(document.getElementById('atd-title').value).toBe('First');
        expect(document.getElementById('atd-desc').value).toBe('Old desc');
        document.getElementById('atd-title').value = 'Renamed';
        document.getElementById('atd-priority').value = 'Low';
        document.getElementById('atd-criteria').value = 'kept\nnew one';
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(ledgerRows()).toEqual([['001', 'open', 'Low', 'Renamed']]));
        const out = files['fg-tasks/001-first.md'];
        expect(out).toContain('id: 001');
        expect(out).toContain('created: 2026-01-01');
        expect(out).toContain('- [x] kept\n- [ ] new one');
        expect(out).toContain('### 2026-01-02 — did a thing');
        expect(Object.keys(files).filter(k => /^fg-tasks\/\d/.test(k))).toEqual(['fg-tasks/001-first.md']);
    });

    it('attachments are listed in the task file and survive an edit', async () => {
        W.saveFileToWorkspace = async f => { const p = `attachments/1-x/${f.name}`; files[p] = 'bytes'; return p; };
        W.pickWorkspaceFiles = async () => ['docs/spec.md'];
        W.openAddTaskDialog('todo');
        document.getElementById('atd-title').value = 'With files';
        document.getElementById('atd-attach-ws').click();
        await vi.waitFor(() => expect(document.getElementById('atd-attached').textContent).toContain('spec.md'));
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(files['fg-tasks/002-with-files.md']).toBeDefined());
        expect(files['fg-tasks/002-with-files.md']).toContain('## Attachments\n- docs/spec.md\n## Log');
        await W.refreshTasks();
        await W.openEditTaskDialog('fg-tasks/002-with-files.md');
        expect(document.getElementById('atd-attached').textContent).toContain('spec.md');
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(document.getElementById('atd-ok')).toBeNull());
        const out = files['fg-tasks/002-with-files.md'];
        expect(out.match(/## Attachments/g)).toHaveLength(1);
        expect(out).toContain('- docs/spec.md');
        delete W.saveFileToWorkspace; delete W.pickWorkspaceFiles;
    });

    it('moving a task updates its row', async () => {
        await W.refreshTasks();
        await W.moveTaskToColumn('fg-tasks/001-first.md', 'done');
        expect(ledgerRows()).toEqual([['001', 'done', 'High', 'First']]);
    });

    // Uploaded logs: cards that no gate and no agent could move. A failed task is drawn under To Do, so dropping it there did nothing; a refused move had no way through.
    it('a failed card dropped on To Do is opened again', async () => {
        files['fg-tasks/001-first.md'] = files['fg-tasks/001-first.md'].replace('status: open', 'status: failed');
        await W.refreshTasks();
        await W.moveTaskToColumn('fg-tasks/001-first.md', 'todo');
        expect(files['fg-tasks/001-first.md']).toMatch(/^status: open$/m);
    });
    it('an override of a task that was deleted meanwhile does not make a stub (review of b0c3c0f)', async () => {
        const { forceTaskStatus } = await import('../qa.ts');
        delete files['fg-tasks/001-first.md'];
        W.agentReadFile = async (p) => { if (!(p in files)) throw new Error('File not found: ' + p); return files[p]; };
        await forceTaskStatus('fg-tasks/001-first.md', 'done', 'because');
        expect(files['fg-tasks/001-first.md']).toBeUndefined();
    });
    it('a move the gates refuse is made when the user confirms it, a done task marked unverified, and not when the user declines', async () => {
        W.transitionTask = async () => ({ transitioned: false, reason: '[test-runner] Tests failed: test_a.mjs' });
        W.forceTaskStatus = (await import('../qa.ts')).forceTaskStatus;
        await W.refreshTasks();
        W.confirm = () => false;
        await W.moveTaskToColumn('fg-tasks/001-first.md', 'done');
        expect(files['fg-tasks/001-first.md']).toMatch(/^status: open$/m);
        W.confirm = (m) => { expect(m).toMatch(/test_a\.mjs/); return true; };
        await W.moveTaskToColumn('fg-tasks/001-first.md', 'done');
        expect(files['fg-tasks/001-first.md']).toMatch(/^status: done$/m);
        expect(files['fg-tasks/001-first.md']).toMatch(/^qa: unverified$/m);
        expect(files['fg-tasks/001-first.md']).toMatch(/Moved by the user over the gates/);
    });

    it('deleting a task removes its row, including the last one', async () => {
        await W.refreshTasks();
        document.querySelector('.kanban-card-trash').click();
        await vi.waitFor(() => expect(files['fg-tasks/001-first.md']).toBeUndefined());
        await vi.waitFor(() => expect(ledgerRows()).toEqual([]));
        expect(files['fg-tasks/ledger.md']).toContain('## Archive\nold stuff');
    });

    it('a folder task and a workspace task each get their own ledger (review of de28506)', async () => {
        files['local/fg-tasks/002-folder.md'] = '---\nid: 002\ntitle: Folder task\nstatus: open\n---\n# F\n';
        files['local/fg-tasks/ledger.md'] = '| ID  | Status       | Priority | Title |\n|-----|--------------|----------|-------|\n';
        await W.syncLedgerWithTaskFiles();
        expect(files['fg-tasks/ledger.md']).not.toContain('Folder task');
        expect(files['local/fg-tasks/ledger.md']).toContain('Folder task');
    });

    it('does not create a ledger for a project that has none', async () => {
        delete files['fg-tasks/ledger.md'];
        delete files['fg-tasks/001-first.md'];
        await W.syncLedgerWithTaskFiles();
        expect(files['fg-tasks/ledger.md']).toBeUndefined();
    });

    it('a stale edit form does not bring back a task that was deleted meanwhile (codex 217/235)', async () => {
        files['fg-tasks/001-first.md'] = '---\nid: 001\ntitle: First\nstatus: open\npriority: High\n---\n# First\nDesc\n## Acceptance Criteria\n## Log\n';
        await W.refreshTasks();
        document.querySelector('.kanban-card-edit').click();
        await vi.waitFor(() => expect(document.getElementById('atd-title')).toBeTruthy());
        delete files['fg-tasks/001-first.md'];   // another tab deleted it
        document.getElementById('atd-desc').value = 'edited description';
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(document.getElementById('atd-err').textContent).toMatch(/no longer be read/));
        expect(files['fg-tasks/001-first.md']).toBeUndefined();
        expect(document.getElementById('atd-ok').disabled).toBe(false);
        document.getElementById('atd-close').click();
    });

    it('a description-only save keeps a title renamed elsewhere (codex 218)', async () => {
        const base = t => `---\nid: 001\ntitle: ${t}\nstatus: open\npriority: High\n---\n# ${t}\nDesc\n## Acceptance Criteria\n## Log\n`;
        files['fg-tasks/001-first.md'] = base('First');
        await W.refreshTasks();
        document.querySelector('.kanban-card-edit').click();
        await vi.waitFor(() => expect(document.getElementById('atd-title')).toBeTruthy());
        files['fg-tasks/001-first.md'] = base('Renamed elsewhere');
        document.getElementById('atd-desc').value = 'new description';
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(document.getElementById('atd-ok')).toBeNull());
        const out = files['fg-tasks/001-first.md'];
        expect(out).toContain('title: Renamed elsewhere');
        expect(out).toContain('# Renamed elsewhere');
        expect(out).toContain('new description');
    });

    it('titles with quotes, colons and backslashes survive create then edit (codex 207-209)', async () => {
        for (const t of ['Prepare: "Quarterly report"', 'Review C:\\reports\\Q4', 'Ends with quote"']) {
            W.openAddTaskDialog('todo');
            document.getElementById('atd-title').value = t;
            document.getElementById('atd-ok').click();
            await vi.waitFor(() => expect(Object.values(files).some(c => c.includes(`# ${t}\n`))).toBe(true));
            const path = Object.keys(files).find(k => files[k].includes(`# ${t}\n`));
            await W.refreshTasks();
            await W.openEditTaskDialog(path);
            expect(document.getElementById('atd-title').value).toBe(t);
            document.getElementById('atd-close').click();
            delete files[path];
        }
    });
});

describe('task dialog uploads (codex 233, 236-240)', () => {
    const pick = (name) => ({ files: [{ name }], value: 'x' });
    it('a file finishing after Cancel is removed again, and later files of the batch are not stored', async () => {
        const stored = [];
        let release;
        W.saveFileToWorkspace = (f) => new Promise(r => { release = () => { const p = `attachments/u/${f.name}`; files[p] = 'b'; stored.push(p); r(p); }; });
        W.openAddTaskDialog('todo');
        const input = document.getElementById('atd-file-any');
        const batch = { files: [{ name: 'one.txt' }, { name: 'two.txt' }], value: 'x' };
        const done = (async () => { input.onchange({ target: batch }); })();
        await done;
        document.getElementById('atd-close').click();       // Cancel while one.txt is still being stored
        release();
        await vi.waitFor(() => expect(files['attachments/u/one.txt']).toBeUndefined());
        expect(stored).toEqual(['attachments/u/one.txt']);   // two.txt was never stored
        delete W.saveFileToWorkspace;
    });
    it('Save is refused while a chosen file is still being stored', async () => {
        let release;
        W.saveFileToWorkspace = (f) => new Promise(r => { release = () => { files[`attachments/u/${f.name}`] = 'b'; r(`attachments/u/${f.name}`); }; });
        W.openAddTaskDialog('todo');
        document.getElementById('atd-title').value = 'Needs file';
        document.getElementById('atd-file-any').onchange({ target: { files: [{ name: 'late.txt' }], value: 'x' } });
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(document.getElementById('atd-err').textContent).toMatch(/still being attached/));
        expect(Object.keys(files).filter(k => /^fg-tasks\/\d/.test(k))).toEqual(['fg-tasks/001-first.md']);
        release();
        await vi.waitFor(() => expect(document.getElementById('atd-attached').textContent).toContain('late.txt'));
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(Object.keys(files).some(k => /^fg-tasks\/002/.test(k))).toBe(true));
        expect(files[Object.keys(files).find(k => /^fg-tasks\/002/.test(k))]).toContain('attachments/u/late.txt');
        delete W.saveFileToWorkspace;
    });
});

describe('concurrent task edits and creation (codex 331-339)', () => {
    const base = (extra = '', crit = '', desc = 'Desc') => `---\nid: 001\ntitle: First\nstatus: open\npriority: High\n---\n# First\n${desc}\n## Acceptance Criteria\n${crit}${extra}## Log\n`;
    const edit = async () => {
        await W.refreshTasks();
        document.querySelector('.kanban-card-edit').click();
        await vi.waitFor(() => expect(document.getElementById('atd-title')).toBeTruthy());
    };
    it('removing one attachment keeps another editor\'s added one (331)', async () => {
        files['fg-tasks/001-first.md'] = base('## Attachments\n- a.txt\n- b.txt\n');
        await edit();
        files['fg-tasks/001-first.md'] = base('## Attachments\n- a.txt\n- b.txt\n- c.txt\n');   // the other editor added c
        document.getElementById('atd-attached').querySelector('[data-path="a.txt"], button')?.click?.();
        // remove a.txt through the form's own list
        const rm = [...document.querySelectorAll('#atd-attached button')].find(b => /a\.txt/.test(b.getAttribute('aria-label') || b.title || '') || /a\.txt/.test(b.parentElement?.textContent || ''));
        rm?.click();
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(document.getElementById('atd-ok')).toBeNull());
        const out = files['fg-tasks/001-first.md'];
        expect(out).toContain('c.txt'); expect(out).toContain('b.txt'); expect(out).not.toContain('- a.txt');
    });
    it('changing only the title keeps the criteria block exactly: nesting, prose, evidence note and numbered item (codex A04)', async () => {
        const crit = '- [x] checked requirement\n  - [ ] nested unchecked requirement\n- [x] *Required* behavior\nThe criteria need the build to pass.\n- evidence: ran `npm test`, 12 passed\n1. ordered item\n';
        files['fg-tasks/001-first.md'] = base('', crit);
        await edit();
        document.getElementById('atd-title').value = 'First, renamed';
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(document.getElementById('atd-ok')).toBeNull());
        const out = files['fg-tasks/001-first.md'];
        expect(out).toContain('title: First, renamed');
        expect(out).toContain('## Acceptance Criteria\n' + crit + '## Log');
    });
    it('the board and the ledger list the same task files: a scratch current.md is in neither, an uppercase .MD is in both (codex A05)', async () => {
        files['fg-tasks/001-first.md'] = base();
        files['fg-tasks/current.md'] = base().replace('id: 001', 'id: 090').replace(/First/g, 'Scratch note');
        files['fg-tasks/009-upper.MD'] = base().replace('id: 001', 'id: 009').replace(/First/g, 'Upper case');
        await W.syncLedgerWithTaskFiles();
        await W.refreshTasks();
        const ledger = ledgerRows().map(r => r.join(' '));
        expect(ledger.some(r => /Upper case/.test(r))).toBe(true);
        expect(ledger.some(r => /Scratch note/.test(r))).toBe(false);
        const board = [...document.querySelectorAll('.kanban-card')].map(c => c.textContent).join('\n');
        expect(board).toMatch(/Upper case/); expect(board).not.toMatch(/Scratch note/);
    });
    it('a rebuild that read an older status cannot overwrite the newer rebuild\'s table (codex A07)', async () => {
        files['fg-tasks/001-first.md'] = base();
        const read = W.agentReadFile; let held = false, release;
        const gate = new Promise(r => { release = r; });
        W.agentReadFile = async (p, ...a) => { const c = await read(p, ...a); if (p === 'fg-tasks/001-first.md' && !held) { held = true; await gate; } return c; };
        try {
            const first = W.rebuildLedger('');                       // reads the task as open, then waits
            await new Promise(r => setTimeout(r, 10));
            files['fg-tasks/001-first.md'] = base().replace('status: open', 'status: done');
            const second = W.rebuildLedger('');
            await new Promise(r => setTimeout(r, 10));
            release();
            await Promise.all([first, second]);
        } finally { W.agentReadFile = read; }
        expect(ledgerRows()[0].join(' ')).toMatch(/\bdone\b/);
    });
    it('a title with a pipe stays in its table cell, and tasks without front matter sort by their file number (exploration I027, I029)', async () => {
        files['fg-tasks/003-third.md'] = '# Third\nno front matter\n## Acceptance Criteria\n- [ ] x\n';
        files['fg-tasks/001-first.md'] = base().replace('title: First', 'title: Fix a | b');
        files['fg-tasks/002-second.md'] = '# Second\nno front matter\n## Acceptance Criteria\n- [ ] y\n';
        await W.syncLedgerWithTaskFiles();
        expect(files['fg-tasks/ledger.md']).toMatch(/^\| 001 \| open +\| High +\| Fix a \\\| b \|$/m);
        const order = (await W.loadTaskFiles()).map(t => t.path.split('/').pop());
        expect(order).toEqual(['001-first.md', '002-second.md', '003-third.md']);
    });
    it('a criterion added elsewhere survives this form\'s own addition (338)', async () => {
        files['fg-tasks/001-first.md'] = base('', '- [ ] one\n');
        await edit();
        files['fg-tasks/001-first.md'] = base('', '- [x] one\n- [ ] D from elsewhere\n');
        document.getElementById('atd-criteria').value = 'one\nC from this form';
        document.getElementById('atd-ok').click();
        await vi.waitFor(() => expect(document.getElementById('atd-ok')).toBeNull());
        const out = files['fg-tasks/001-first.md'];
        expect(out).toContain('- [x] one'); expect(out).toContain('D from elsewhere'); expect(out).toContain('C from this form');
    });
    it('two dialogs saving at once get different ids and files, even with equal slugs (332/334)', async () => {
        let hold; const gate = new Promise(r => { hold = r; });
        const list = W.agentListFiles;
        W.agentListFiles = async () => { await gate; return list(); };
        for (const t of ['Résumé', 'Resume']) {
            W.openAddTaskDialog('todo');
            document.getElementById('atd-title').value = t;
            document.getElementById('atd-ok').click();
            await new Promise(r => setTimeout(r, 5));
            document.getElementById('atd-ok')?.parentElement; // dialog stays until saved
        }
        hold(); W.agentListFiles = list;
        await vi.waitFor(() => expect(Object.keys(files).filter(k => /^fg-tasks\/\d+-/.test(k) && !k.includes('first'))).toHaveLength(2));
        const names = Object.keys(files).filter(k => /^fg-tasks\/\d+-/.test(k));
        expect(new Set(names.map(n => n.match(/\/(\d+)-/)[1])).size).toBe(names.length);
    });
    it('a click on the backdrop saves the typed task; Escape and a second Add leave the form open; only the X discards it', async () => {
        const created = () => Object.keys(files).filter(k => /^fg-tasks\/\d+-/.test(k) && !k.includes('first'));
        const press = (el, type) => el.dispatchEvent(new MouseEvent(type, { bubbles: true }));
        W.openAddTaskDialog('todo');
        document.getElementById('atd-desc').value = 'details I typed';
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        W.openAddTaskDialog('todo');
        expect(document.getElementById('atd-desc').value).toBe('details I typed');   // same form, text kept
        const ov = document.getElementById('fg-add-task-dialog');
        press(document.getElementById('atd-desc'), 'mousedown'); press(ov, 'click');   // a text selection ending on the backdrop
        expect(document.getElementById('atd-desc')).not.toBeNull();
        press(ov, 'mousedown'); press(ov, 'click');                                    // a real click outside
        await vi.waitFor(() => expect(document.getElementById('atd-desc')).toBeNull());
        expect(created()).toHaveLength(1);
        expect(files[created()[0]]).toContain('details I typed');
        expect(files[created()[0]]).toMatch(/title: details I typed/);   // no title typed: the first line of the description
        W.openAddTaskDialog('todo');                                       // nothing typed: a click outside creates nothing
        press(document.getElementById('fg-add-task-dialog'), 'mousedown'); press(document.getElementById('fg-add-task-dialog'), 'click');
        expect(document.getElementById('atd-desc')).toBeNull();
        expect(created()).toHaveLength(1);
        W.openAddTaskDialog('todo');
        document.getElementById('atd-title').value = 'discard me';
        document.getElementById('atd-close').click();
        expect(document.getElementById('atd-desc')).toBeNull();
        expect(created()).toHaveLength(1);
    });
    it('Cancel while a Save is writing does not close the form or delete what it references (333)', async () => {
        files['fg-tasks/001-first.md'] = base();
        await edit();
        let release; const gate = new Promise(r => { release = r; });
        const read = W.agentReadFile;
        W.agentReadFile = async (p) => { await gate; return read(p); };
        document.getElementById('atd-desc').value = 'changed';
        document.getElementById('atd-ok').click();
        await new Promise(r => setTimeout(r, 5));
        document.getElementById('atd-close').click();
        expect(document.getElementById('atd-ok')).not.toBeNull();       // still open
        release(); W.agentReadFile = read;
        await vi.waitFor(() => expect(document.getElementById('atd-ok')).toBeNull());
        expect(files['fg-tasks/001-first.md']).toContain('changed');
    });
    it('a Save that was reading when the project was cleared writes nothing (336/339)', async () => {
        const { bumpWorkspaceEpoch } = await import('../exec-limits.ts');
        files['fg-tasks/001-first.md'] = base();
        await edit();
        let release; const gate = new Promise(r => { release = r; });
        const read = W.agentReadFile;
        W.agentReadFile = async (p) => { await gate; return read(p); };
        document.getElementById('atd-desc').value = 'old project edit';
        document.getElementById('atd-ok').click();
        await new Promise(r => setTimeout(r, 5));
        bumpWorkspaceEpoch();                                           // Clear / Load
        release(); W.agentReadFile = read;
        await vi.waitFor(() => expect(document.getElementById('atd-err').textContent).toMatch(/cleared or replaced/));
        expect(files['fg-tasks/001-first.md']).not.toContain('old project edit');
        document.getElementById('atd-close').click();
    });
});
