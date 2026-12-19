// shell-writes.ts — FreeGent: what a bash command line writes to, read from the command text.
//
// Container task runs report no files_written, so the loop reads the command: verification.ts decides
// whether the change was edited, detectors.ts whether a supplied file was overwritten. Two regexes had
// grown for this and disagreed (`ls 2>&1` was an "edit", `x >= 1` inside python -c was an "edit",
// `a->b` named a file `b`, `git apply /tmp/x.patch` was dropped as scratch). One scanner reads the
// shell's own quoting, so text inside quotes or a heredoc body is never an operator.
//
// Not a shell parser: no variables, globs, functions or nested substitution. It errs toward fewer
// paths, never toward inventing one from quoted text.

interface ShellWrites {
    /** Files named as the target of a redirect, tee, sed -i or perl -i. */
    paths: string[];
    /** `patch` or `git apply` ran for real: the workspace changed whatever file the patch came from. */
    patched: boolean;
}

type Tok = { k: 'w'; v: string } | { k: 'op' } | { k: 'sep' } | { k: 'in' };

function _stripHeredocs(code: string): string {
    const out: string[] = [];
    let term: string | null = null, dash = false;
    for (const line of code.split('\n')) {
        if (term !== null) {
            if ((dash ? line.replace(/^\t+/, '') : line) === term) term = null;
            continue;
        }
        const m = /(?:^|[^<])<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2/.exec(line);
        // The marker word is not a word of the command: `cat <<EOF > out.txt` is `cat > out.txt` (the terminator used to be read as a written path, R20-3).
        out.push(m ? line.slice(0, m.index + (m[0][0] === '<' ? 0 : 1)) + line.slice(m.index + m[0].length) : line);
        if (m) { term = m[3]; dash = m[1] === '-'; }
    }
    return out.join('\n');
}

function _tokens(src: string): Tok[] {
    const toks: Tok[] = [];
    let cur = '', inWord = false;
    const flush = () => { if (inWord) toks.push({ k: 'w', v: cur }); cur = ''; inWord = false; };
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (c === "'") {
            const j = src.indexOf("'", i + 1);
            cur += src.slice(i + 1, j === -1 ? src.length : j); inWord = true;
            i = j === -1 ? src.length : j;
        } else if (c === '"') {
            let j = i + 1;
            for (; j < src.length && src[j] !== '"'; j++) {
                if (src[j] === '\\' && j + 1 < src.length) j++;
                cur += src[j];
            }
            inWord = true; i = j;
        } else if (c === '\\') {
            if (src[i + 1] === '\n') { i++; continue; }
            cur += src[i + 1] ?? ''; inWord = true; i++;
        } else if (c === '#' && !inWord) {
            while (i < src.length && src[i] !== '\n') i++;
            i--;
        } else if (c === '\n' || c === ';' || c === '|' || c === '(' || c === ')') {
            flush(); toks.push({ k: 'sep' });
        } else if (c === ' ' || c === '\t' || c === '\r') {
            flush();
        } else if (c === '&') {
            if (src[i + 1] === '>') {                      // &> and &>>
                flush(); i += src[i + 2] === '>' ? 2 : 1; toks.push({ k: 'op' });
            } else { flush(); toks.push({ k: 'sep' }); }
        } else if (c === '<') {
            flush();                                        // input redirect or heredoc marker: not a write, and its operand is not an argument of the command
            const heredoc = src[i + 1] === '<';
            if (src[i + 1] === '<') i++;
            if (src[i + 1] === '<') i++;
            if (!heredoc) toks.push({ k: 'in' });
        } else if (c === '>') {
            if (inWord && /^\d+$/.test(cur)) { cur = ''; inWord = false; }   // 2>file: the fd is not an argument
            else flush();
            if (src[i + 1] === '(') continue;               // process substitution
            if (src[i + 1] === '&') {
                // >&1, >&2, >&- duplicate a descriptor; >&file writes both streams to file
                const m = /^&(\d+|-)(?![\w./~$-])/.exec(src.slice(i + 1));
                if (m) { i += m[0].length; continue; }
                i++;
            } else if (src[i + 1] === '>' || src[i + 1] === '|') i++;
            toks.push({ k: 'op' });
        } else { cur += c; inWord = true; }
    }
    flush();
    return toks;
}

const _ENV_ASSIGN = /^[A-Za-z_]\w*=/;
// Words that run the next command: its write is the write (`nohup tee f`, `timeout 5 cp a b`).
const _WRAPPERS = new Set(['sudo', 'env', 'command', 'xargs', 'nohup', 'nice', 'time', 'timeout']);

// The git subcommand after its global options (`git -C sub -c k=v apply`).
function _gitSub(args: string[]): string | undefined {
    let k = 0;
    while (k < args.length && args[k].startsWith('-')) k += /^-[Cc]$/.test(args[k]) ? 2 : 1;
    return args[k];
}

export function shellWrites(code: string): ShellWrites {
    const out: ShellWrites = { paths: [], patched: false };
    const toks = _tokens(_stripHeredocs(String(code ?? '')));
    let cmd: string[] = [];
    const endCommand = () => {
        const words = cmd.filter(w => w !== '\u0000');
        cmd = [];
        let i = 0;
        while (i < words.length && (_ENV_ASSIGN.test(words[i]) || _WRAPPERS.has(words[i]))) {
            const w = words[i++];
            // options of the wrapper: sudo -u USER, xargs -n N (the value is not the command)
            // env: its options (-i, -u NAME) come before the command; NAME=value words are skipped by the loop itself
            const valued = w === 'env' ? /^-[uCS]$/ : w === 'sudo' ? /^-[ugCDhpRrTU]$/ : w === 'xargs' ? /^-[nIidEsLP]$/ : w === 'timeout' ? /^-[ks]$/ : w === 'nice' ? /^-n$/ : w === 'time' ? /^-[of]$/ : null;
            while (valued && i < words.length && words[i].startsWith('-') && words[i].length > 1) i += valued.test(words[i]) ? 2 : 1;
            if (w === 'timeout' && i < words.length && /^\d/.test(words[i])) i++;   // its duration is not the command; `-k 5 10 cmd` was eaten whole by skipping again after the option's value
        }
        const name = (words[i] ?? '').split('/').pop();
        const args = words.slice(i + 1);
        const opts = args.filter(a => a.startsWith('-') && a.length > 1);
        const plain = args.filter(a => !(a.startsWith('-') && a.length > 1));
        if (name === 'tee') out.paths.push(...plain);
        else if (name === 'dd') { for (const a of args) if (a.startsWith('of=')) out.paths.push(a.slice(3)); }
        else if (name === 'install' && plain.length >= 2 && !opts.some(o => /^-[A-Za-z]*[dt]$|^--target-directory|^--directory/.test(o)) && !plain[plain.length - 1].endsWith('/')) out.paths.push(plain[plain.length - 1]);
        // cp and mv overwrite their destination: with two or more plain arguments it is the last one (a destination written as a directory is not a file) (codex R663).
        else if ((name === 'cp' || name === 'mv') && plain.length >= 2 && !opts.some(o => /^-[A-Za-z]*t$|^--target-directory/.test(o)) && !plain[plain.length - 1].endsWith('/')) out.paths.push(plain[plain.length - 1]);
        else if (name === 'sed' && opts.some(o => /^-[A-Za-z]*i/.test(o) || o.startsWith('--in-place'))) {
            // the script is the first plain argument unless -e/-f supplied it (and then it is that flag's value)
            let scripted = false;
            const files: string[] = [];
            for (let k = 0; k < args.length; k++) {
                const a = args[k];
                if (/^--(?:expression|file)=/.test(a)) { scripted = true; continue; }   // the value is in the option itself
                if (a === '--expression' || a === '--file' || /^-[A-Za-z]*[ef]$/.test(a)) { scripted = true; k++; continue; }
                if (a.startsWith('-') && a.length > 1) continue;
                files.push(a);
            }
            out.paths.push(...(scripted ? files : files.slice(1)));
        } else if (name === 'perl' && opts.some(o => /^-[A-Za-z]*i/.test(o))) {
            out.paths.push(...plain.slice(1));
        } else if (name === 'patch' && !opts.includes('--dry-run')) out.patched = true;
        else if (name === 'git' && (_gitSub(args) === 'apply' || _gitSub(args) === 'am')
            && !args.some(a => a === '--check' || a === '--stat' || a === '--numstat' || a === '--summary')) out.patched = true;
        else if (name === 'git' && _gitSub(args) === 'restore') out.paths.push(...plain.slice(1).filter(a => a !== '.'));   // its arguments are paths (R20-5); a bare . is the whole tree, which has no one name to report
    };
    let expectTarget = false, skipInput = false;
    for (const t of toks) {
        if (t.k === 'in') { skipInput = true; continue; }
        if (skipInput && t.k === 'w') { skipInput = false; continue; }   // `< file`: read, not an argument
        if (t.k === 'sep') { expectTarget = false; skipInput = false; endCommand(); continue; }
        if (t.k === 'op') { expectTarget = true; continue; }
        if (expectTarget) {
            expectTarget = false;
            const p = t.v.replace(/^\.\//, '');
            if (p && !p.startsWith('/dev/') && p !== '-') out.paths.push(p);
            continue;
        }
        cmd.push(t.v);
    }
    endCommand();
    out.paths = out.paths.map(p => p.replace(/^\.\//, '')).filter(p => p && !p.startsWith('/dev/') && p !== '-');
    return out;
}
