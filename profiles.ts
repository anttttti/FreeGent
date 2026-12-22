import { populateSettingsForm } from './settings-ui.js';
import { keyVaultEnabled, keyVaultUnlocked } from './key-vault.js';
import { patchPrefs } from './prefs.js';
// profiles.js — FreeGent settings profiles
// Depends on config.js (ls, getters), settings-ui.js (populateSettingsForm, updateProviderFields)
import { escapeHtml } from './html-escape.js';
import { credentialFreeSettings, stripModelKeys, urlCarriesCredential } from './profile-keys.js';
export { stripModelKeys };
import { SETTINGS } from './settings-defs.js';

// Settings captured in a profile (everything except API credentials), with their labels and sections: settings-defs.ts.
const PROFILE_KEYS = Object.keys(SETTINGS);
const PROFILE_KEY_META = SETTINGS;

const BUILTIN_PROFILES = [
    {
        id: 'free',
        name: 'Free',
        description: 'For free-tier models with tight token-per-minute limits. Context is compacted proactively at 40K tokens, and workers use a lean tool set. Task/progress ledger, QA gates (acceptance review and test runner) and role-based model routing are on, as in Paid. The prompt tells the model to run independent subtasks in parallel workers and keep its context small by writing findings to files.',
        settings: {
            fg_agent_tool_result_truncation: 'true',
            fg_agent_max_tool_result:        '100000',
            fg_agent_proactive_compact:      'true',
            fg_agent_compact_at:             '0.75',
            fg_agent_compact_tokens:         '40000',
            fg_agent_max_rounds:             '20',
            fg_agent_lean_workers:           'true',
            fg_agent_worker_history:         'true',
            fg_agent_concise_prompts:        'true',
            fg_agent_worker_reduce:          'true',
            fg_agent_role_model_routing:     'true',
            fg_worker_thinking_budget:       '24576',
            fg_agent_max_delegation_depth:   '1',
            fg_qa_enabled:             'true',
            fg_qa_acceptance_review:   'true',
            fg_qa_test_runner:         'true',
            fg_qa_regression_guard:    'false',
            fg_qa_rework_limit:        '3',
            fg_agent_loop_qa:                       'true',
            fg_agent_ledger:                       'true',
            fg_agent_review_logs:                  'false',
            fg_agent_loop_max_consecutive_failures: '5',
            fg_openai_context:                     '50000',
            fg_agent_prompt_template:
`You are operating on a capable model with a large context window (256K+) and strong native tool use. Two priorities shape every turn:

**Maximise parallelism.** Do not execute sequentially what can run in parallel:
- Immediately split tasks with independent subtasks across workers — the main loop coordinates, workers execute
- Each worker runs in its own context window; only the compact result returns here, keeping this context clean
- Use workers for research, writing, and multi-file code work — even tasks that seem small benefit from offloading

**Minimise context growth.** Reasoning and tool results accumulate quickly, especially with thinking mode active:
- Write findings and intermediate results to files rather than carrying them in the conversation
- Read only what you need — locate content with search_workspace or list_files first, then read targeted sections
- Batch multiple file operations into a single execute_code script rather than sequential tool calls
- On unfamiliar codebases, use list_files and search_workspace to map the structure before reading files

Write complete, working implementations — no stubs or placeholders.`,
        },
    },
    {
        id: 'paid',
        name: 'Paid',
        description: 'For paid cloud APIs. Context is compacted only at the model\'s hard limit (no proactive trimming), workers get the full tool set, and results up to 100K characters are kept. Task/progress ledger, QA gates (acceptance review and test runner) and role-based model routing are on; up to 5 consecutive failures per runner task. The prompt tells the model to split independent subtasks across workers, verify its work and write complete code.',
        settings: {
            fg_agent_tool_result_truncation: 'true',
            fg_agent_max_tool_result:        '100000',
            fg_agent_proactive_compact:      'false',
            fg_agent_compact_at:             '0.75',
            fg_agent_max_rounds:             '20',
            fg_agent_lean_workers:           'false',
            fg_agent_worker_history:         'true',
            fg_agent_concise_prompts:        'true',
            fg_agent_worker_reduce:          'true',
            fg_agent_role_model_routing:     'true',
            fg_worker_thinking_budget:       '24576',
            fg_agent_max_delegation_depth:   '1',
            fg_qa_enabled:             'true',
            fg_qa_acceptance_review:   'true',
            fg_qa_test_runner:         'true',
            fg_qa_regression_guard:    'false',
            fg_qa_rework_limit:        '3',
            fg_agent_loop_qa:                       'true',
            fg_agent_loop_max_consecutive_failures: '5',
            fg_agent_ledger:                       'true',
            fg_agent_review_logs:                  'false',
            fg_openai_context:                     '50000',
            fg_agent_prompt_template:
`You are operating on a paid cloud model with a large context window. Approach every task with depth and thoroughness:
- Split tasks with independent subtasks across workers — parallelism is your primary scaling mechanism; wall time stays flat regardless of how many workers run in parallel
- Use the full tool suite without economising — explore, verify, and iterate freely; tool results stay in context
- Produce comprehensive, detailed outputs; do not truncate analysis, summaries, or implementations
- Write production-ready code: no stubs, no placeholders, no TODOs — complete implementations with proper error handling
- Verify your work: run code with execute_code, check outputs, and test edge cases before reporting done
- On unfamiliar codebases, use search_workspace and list_files to map symbols before choosing which files to read`,
        },
    },
];

let _previewedId: string | null = null;


function captureCurrentProfile() {
    const p: Record<string, string> = {};
    for (const k of PROFILE_KEYS) {
        const v = localStorage.getItem(k);
        if (v !== null && !urlCarriesCredential(v)) p[k] = v;   // an address with user:password@ in it is a credential, and a saved profile is exported and shared
    }
    return p;
}

function computeProfileDiff(targetSettings: any) {
    const changes = [];
    for (const key of PROFILE_KEYS) {
        const meta = PROFILE_KEY_META[key];
        if (!meta) continue;
        const current = localStorage.getItem(key);
        const target  = key in targetSettings ? targetSettings[key] : null;
        if (current === target) continue;

        const entry: any = { key, label: meta.label, section: meta.section, isList: !!meta.list };
        if (meta.list) {
            try {
                const fromArr = JSON.parse(current || '[]');
                const toArr   = JSON.parse(target  || '[]');
                const fromSet = new Set(fromArr);
                const toSet   = new Set(toArr);
                entry.added   = toArr.filter((x: any) => !fromSet.has(x));
                entry.removed = fromArr.filter((x: any) => !toSet.has(x));
                if (!entry.added.length && !entry.removed.length) continue;
            } catch {
                entry.from = current; entry.to = target;
            }
        } else {
            entry.from = current; entry.to = target;
        }
        changes.push(entry);
    }
    return changes;
}

function _fmtVal(key: any, val: any) {
    if (val === null || val === undefined) return '(default)';
    if (val === 'true')  return '✓';
    if (val === 'false') return '✗';
    if (key === 'fg_agent_compact_at')
        return Math.round(parseFloat(val) * 100) + '%';
    return val.length > 42 ? val.slice(0, 39) + '…' : val;
}

const _isPlainObject = (v: any): boolean => !!v && typeof v === 'object' && !Array.isArray(v);
// Valid JSON of another shape (null, a list, a record whose settings are a string) broke the Profiles tab half-way through rendering
// (codex R198/R200): only object records with object settings are profiles.
function getSavedProfiles() {
    let root: any;
    const out: Record<string, any> = Object.create(null);   // a profile named __proto__ must be an own key, not a prototype assignment (codex R359)
    try { root = JSON.parse(localStorage.getItem('fg_profiles') || '{}'); } catch { return out; }
    if (!_isPlainObject(root)) return out;
    for (const [name, rec] of Object.entries(root)) if (_isPlainObject(rec) && _isPlainObject((rec as any).settings)) out[name] = rec;
    return out;
}

// Keys absent from the profile are removed (reset to default); API keys are never touched.
const _originOf = (u: string | null | undefined): string => { try { return new URL(u || 'https://api.openai.com/v1').origin; } catch { return String(u ?? ''); } };
/** Adds to `patch` the removal of the global key (and of the keys of custom models that use the global address) when `patch` moves the endpoint to
 *  another origin, so they are written, and rolled back, with the rest of the profile (codex R142: a failed apply had already deleted them). Returns what is removed. */
function _dropKeysIfEndpointMoves(patch: Record<string, string | null>, settings: Record<string, any>): string[] {
    // Only an address the profile NAMES counts: a profile that says nothing about it resets the address to the default, which is not a destination chosen by its author.
    if (!settings?.fg_openai_url) return [];
    const before = _originOf(localStorage.getItem('fg_openai_url')), after = _originOf(patch.fg_openai_url);
    if (before === after) return [];
    const cleared: string[] = [];
    if (localStorage.getItem('fg_openai_key')) { patch.fg_openai_key = null; cleared.push('the endpoint key'); }
    try {
        const models = JSON.parse(localStorage.getItem('fg_custom_models') || '[]');
        let n = 0;
        if (Array.isArray(models)) {
            for (const m of models) if (m && (m.key || m.apiKey) && !m.url && !m.baseUrl) { delete m.key; delete m.apiKey; n++; }   // either spelling of the key (profile-keys.ts, stored-credentials.ts)
            if (n) { patch.fg_custom_models = JSON.stringify(models); cleared.push(`${n} custom model key${n > 1 ? 's' : ''}`); }
        }
    } catch {}
    return cleared;
}

function profileApply(settings: any) {
    // One patch: listeners (rule and skill sets, the model button, other tabs) see the profile's values, not the old ones.
    const patch: Record<string, string | null> = {};
    // A list setting has to be a JSON array: other JSON ("{}") was stored and then stopped the settings module from loading at the next start
    // (codex R18-001). Such a key is left as it is, and the person is told.
    const refused: string[] = [];
    for (const key of PROFILE_KEYS) {
        if (!(key in settings)) { patch[key] = null; continue; }
        if (PROFILE_KEY_META[key]?.list && settings[key] != null && settings[key] !== '') {
            let ok = false; try { ok = Array.isArray(JSON.parse(String(settings[key]))); } catch {}
            if (!ok) { refused.push(key); continue; }
        }
        patch[key] = settings[key];
    }
    // A profile can change where requests go but never carries a key, so the key already stored would be sent to whatever address the profile names
    // (opencode §8). When the endpoint's ORIGIN changes, the keys that were entered for the old one are removed and must be entered again.
    // With the key lock closed the stored key reads as absent, so it could not be removed: the endpoint is not moved until it is open.
    if (settings?.fg_openai_url && keyVaultEnabled() && !keyVaultUnlocked() && _originOf(localStorage.getItem('fg_openai_url')) !== _originOf(patch.fg_openai_url)) {
        try { alert('This profile moves the OpenAI-compatible endpoint, and the key lock is closed, so the key stored for the old address cannot be removed. Unlock it in Settings → Credentials and apply the profile again.'); } catch {}
        return;
    }
    const clearedKeys = _dropKeysIfEndpointMoves(patch, settings);
    // All or nothing: a write that fails (quota, blocked storage) must not leave a mixture of the old and the requested settings that nothing reports.
    const prior: Record<string, string | null> = {};
    for (const k of Object.keys(patch)) { try { prior[k] = localStorage.getItem(k); } catch { prior[k] = null; } }
    if (!patchPrefs(patch)) {
        // Undone in reverse order (a shorter value written first can have freed the room a later one grew into), and said if it did not all go back.
        const undone = patchPrefs(Object.fromEntries(Object.entries(prior).reverse()));
        try { alert(`The profile could not be applied: the browser refused to store some of its settings (storage full or blocked). ${undone ? 'Nothing was changed.' : 'Some settings could not be put back either: check them in Settings.'}`); } catch {}
        if (typeof populateSettingsForm === 'function') populateSettingsForm();
        return;
    }
    if (clearedKeys.length) { try { alert(`This profile points the OpenAI-compatible endpoint somewhere else, so the stored API key${clearedKeys.length > 1 ? 's' : ''} for it (${clearedKeys.join(', ')}) ${clearedKeys.length > 1 ? 'were' : 'was'} removed. Enter ${clearedKeys.length > 1 ? 'them' : 'it'} again if you trust the new address.`); } catch {} }
    if (refused.length) { try { alert(`Not applied (not a list): ${refused.join(', ')}`); } catch {} }
    _previewedId = null;
    if (typeof populateSettingsForm === 'function') populateSettingsForm();
    renderProfilesTab();
}


function profileSaveCurrent() {
    const input = document.getElementById('profile-name-input') as HTMLInputElement | null;
    const name  = (input ? input.value : '').trim();
    if (!name) { alert('Enter a profile name.'); return; }
    const profiles = getSavedProfiles();
    profiles[name] = { settings: captureCurrentProfile(), savedAt: new Date().toISOString() };
    localStorage.setItem('fg_profiles', JSON.stringify(profiles));
    if (input) input.value = name === 'current' ? 'current' : '';
    renderProfilesTab();
}

function profileDelete(name: any) {
    if (!confirm('Delete profile "' + name + '"?')) return;
    const profiles = getSavedProfiles();
    delete profiles[name];
    localStorage.setItem('fg_profiles', JSON.stringify(profiles));
    if (_previewedId === 'user:' + name) _previewedId = null;
    renderProfilesTab();
}

function profileDownload(name: any, settings: any) {
    // Profiles saved before keys were dropped still carry them: never write those out.
    const clean = credentialFreeSettings(settings);
    const data = JSON.stringify({ name, version: 1, savedAt: new Date().toISOString(), settings: clean }, null, 2);
    const a    = document.createElement('a');
    const _url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    a.href     = _url;
    a.download = /^(current|fg-current-profile(\.json)?)$/i.test(name.trim()) ? 'fg-current-profile.json'
               : 'fg-profile-' + name.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(_url), 10_000);   // a synchronous revoke cancels the download in Firefox
}

// Keep the file input in the DOM and referenced while the picker is open (iOS Safari drops change events on detached inputs).
let _profileUploadInput: HTMLInputElement | null = null;

function profileUpload() {
    _profileUploadInput?.remove();
    const inp  = _profileUploadInput = document.createElement('input');
    inp.type   = 'file';
    inp.accept = '.json';
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.onchange = async () => {
        const file = inp.files?.[0];
        inp.remove(); if (_profileUploadInput === inp) _profileUploadInput = null;
        if (!file) return;
        try {
            const data     = JSON.parse(await file.text());
            const name     = data?.name || file.name.replace(/\.json$/, '');
            const raw      = data && typeof data === 'object' && 'settings' in data ? data.settings : data;   // a present `settings` is validated as it is: null or 0 fell back to the wrapper (fbec64e#5)
            // A list or a primitive as the settings broke the profile list, and an empty list applied as "reset every setting" (codex R141).
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the file holds no settings object');
            const settings = credentialFreeSettings(raw);
            const profiles = getSavedProfiles();
            profiles[name] = { settings, savedAt: new Date().toISOString() };
            localStorage.setItem('fg_profiles', JSON.stringify(profiles));
            renderProfilesTab();
        } catch (e: any) { alert('Failed to import profile: ' + e.message); }
    };
    inp.click();
}

function profilePreview(id: any) {
    _previewedId = _previewedId === id ? null : id;
    renderProfilesTab();
}


function _renderDiffInto(el: any, changes: any) {
    if (!changes.length) {
        el.innerHTML = '<p style="color:var(--muted);font-size:12px;margin:0">No changes — matches your current configuration.</p>';
        return;
    }
    const bySect: Record<string, any[]> = {};
    for (const ch of changes) {
        if (!bySect[ch.section]) bySect[ch.section] = [];
        bySect[ch.section].push(ch);
    }
    const html = [];
    for (const [sect, items] of Object.entries(bySect)) {
        html.push('<div style="margin-bottom:10px">');
        html.push('<div style="font-size:10px;text-transform:uppercase;letter-spacing:0.06em;color:var(--muted);margin-bottom:5px">' + escapeHtml(sect) + '</div>');
        for (const ch of items) {
            if (ch.isList) {
                const parts = [];
                for (const a of (ch.added   || [])) parts.push('<span style="color:#4caf50">+' + escapeHtml(a) + '</span>');
                for (const r of (ch.removed || [])) parts.push('<span style="color:#e57373">−' + escapeHtml(r) + '</span>');
                html.push('<div style="font-size:12px;margin-bottom:3px">' + escapeHtml(ch.label) + ': ' + parts.join(' ') + '</div>');
            } else {
                const from = '<span style="color:var(--muted)">' + escapeHtml(_fmtVal(ch.key, ch.from)) + '</span>';
                const to   = '<span style="color:var(--accent);font-weight:500">' + escapeHtml(_fmtVal(ch.key, ch.to)) + '</span>';
                html.push('<div style="font-size:12px;margin-bottom:3px">' + escapeHtml(ch.label) + ': ' + from + ' → ' + to + '</div>');
            }
        }
        html.push('</div>');
    }
    el.innerHTML = html.join('');
}

function _makeProfileCard(uid: any, name: any, description: any, settings: any, isBuiltin: any, savedAt: any) {
    const diff    = computeProfileDiff(settings);
    const changed = diff.length;
    const isOpen  = _previewedId === uid;

    const card = document.createElement('div');
    card.className = 'profile-card' + (isOpen ? ' profile-card-open' : '');

    const hdr = document.createElement('div');
    hdr.className = 'profile-card-hdr';
    hdr.onclick   = () => profilePreview(uid);

    const infoDiv = document.createElement('div');
    infoDiv.style.flex = '1';
    infoDiv.style.minWidth = '0';

    const topLine = document.createElement('div');
    topLine.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap';
    topLine.innerHTML =
        '<span style="font-size:13px;font-weight:600">' + escapeHtml(name) + '</span>' +
        (isBuiltin
            ? '<span style="font-size:10px;background:var(--border);color:var(--muted);padding:1px 6px;border-radius:3px">built-in</span>'
            : '') +
        (changed
            ? '<span style="font-size:11px;color:var(--muted)">' + changed + ' change' + (changed !== 1 ? 's' : '') + '</span>'
            : '<span style="font-size:11px;color:#4caf50">✓ current</span>');

    const descLine = document.createElement('div');
    descLine.style.cssText = 'font-size:12px;color:var(--muted);margin-top:2px';
    descLine.textContent = description + (savedAt ? ' · ' + String(savedAt).slice(0, 10) : '');

    infoDiv.append(topLine, descLine);

    const actDiv = document.createElement('div');
    actDiv.style.cssText = 'display:flex;gap:6px;flex-shrink:0;margin-left:10px';
    actDiv.onclick = e => e.stopPropagation();

    // The card header opens the diff with the Apply button, but nothing on the card said so: only
    // Download/Delete were visible, and built-in cards had no control at all.
    const openBtn = document.createElement('button');
    openBtn.className = 'ws-action-btn'; openBtn.textContent = isOpen ? 'Close' : 'Review & apply';
    openBtn.title = isOpen ? 'Close the preview' : 'Show what this profile changes, then apply it';
    openBtn.setAttribute('aria-expanded', String(isOpen));
    openBtn.onclick = () => profilePreview(uid);
    actDiv.append(openBtn);

    if (!isBuiltin) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'ws-action-btn'; dlBtn.title = 'Download'; dlBtn.textContent = '↓';
        dlBtn.onclick = () => profileDownload(name, settings);

        const delBtn = document.createElement('button');
        delBtn.className = 'ws-action-btn'; delBtn.title = 'Delete'; delBtn.textContent = '✕';
        delBtn.style.color = '#e57373';
        delBtn.onclick = () => profileDelete(name);
        actDiv.append(dlBtn, delBtn);
    }

    hdr.append(infoDiv, actDiv);
    card.appendChild(hdr);

    if (isOpen) {
        const panel = document.createElement('div');
        panel.className = 'profile-diff-panel';

        const diffEl = document.createElement('div');
        diffEl.style.marginBottom = '10px';
        _renderDiffInto(diffEl, diff);

        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;gap:8px';

        const applyBtn = document.createElement('button');
        applyBtn.className = 'btn-save';
        applyBtn.style.cssText = 'padding:5px 16px;font-size:12px';
        applyBtn.textContent = changed ? 'Apply profile' : 'Re-apply';
        applyBtn.onclick = () => profileApply(settings);

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'ws-action-btn';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.onclick = () => profilePreview(uid);

        btnRow.append(applyBtn, cancelBtn);
        panel.append(diffEl, btnRow);
        card.appendChild(panel);
    }

    return card;
}

function renderProfilesTab() {
    const el = document.getElementById('profiles-list');
    if (!el) return;
    el.innerHTML = '';

    const biHdr = document.createElement('p');
    biHdr.style.cssText = 'font-size:11px;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted);margin:0 0 8px';
    biHdr.textContent   = 'Built-in';
    el.appendChild(biHdr);

    for (const p of BUILTIN_PROFILES) {
        el.appendChild(_makeProfileCard('builtin:' + p.id, p.name, p.description, p.settings, true, null));
    }

    const saved = getSavedProfiles();
    const names = Object.keys(saved);

    const sep = document.createElement('div');
    sep.style.cssText = 'border-top:1px solid var(--border);margin:14px 0 12px';
    el.appendChild(sep);

    const savedHdr = document.createElement('p');
    savedHdr.style.cssText = 'font-size:11px;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted);margin:0 0 8px';
    savedHdr.textContent   = 'Saved';
    el.appendChild(savedHdr);

    if (!names.length) {
        el.insertAdjacentHTML('beforeend',
            '<p style="color:var(--muted);font-size:13px;margin:0">No saved profiles yet. Use the form above to save your current settings.</p>');
    } else {
        for (const name of names) {
            const { settings, savedAt } = saved[name];
            el.appendChild(_makeProfileCard('user:' + name, name, '', settings, false, savedAt));
        }
    }
}

// Window bridge for classic scripts and inline handlers (ESM migration).
Object.assign(window, { getSavedProfiles, profileApply, stripModelKeys, profileSaveCurrent, profileDelete, profileDownload, profileUpload, profilePreview, renderProfilesTab });
