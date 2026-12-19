// role-template.ts — the text a person edits as a role's system prompt, in place of the JavaScript source it used to be.
//
// A built-in role whose prompt adapts to the tools that are on (its body_fn) shows, in Settings → Roles, its current text. The person edits that text; it is saved as a template and
// rendered with these blocks, which are all the language there is (no code runs, nothing is evaluated):
//   {{#if tool:run_workers}} … {{else}} … {{/if}}      the first part when the tool is on, else the second (optional)
//   {{#unless tool:execute_code}} … {{/unless}}         the opposite
// Blocks nest. Anything else, braces included, is plain text. A block without a tool name is left as it is, so a typo shows in the prompt instead of silently removing text.
// Pure, no imports.

const TOKEN = /\{\{\s*(#if|#unless|else|\/if|\/unless)\s*(?:tool:([\w-]+))?\s*\}\}/g;

export function renderRoleTemplate(src: string, toolOn: (name: string) => boolean): string {
    const text = String(src ?? '');
    type Frame = { cond: boolean; negate: boolean; inElse: boolean; literal?: boolean };   // literal: a block with no tool name, echoed as it is with its own else and close
    const stack: Frame[] = [];
    const shows = () => stack.every(f => f.literal || (f.inElse ? !(f.cond !== f.negate) : (f.cond !== f.negate)));
    let out = '', last = 0, m: RegExpExecArray | null;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(text))) {
        const lit = text.slice(last, m.index);
        if (lit && shows()) out += lit;
        last = m.index + m[0].length;
        const [, kind, tool] = m;
        if (kind === '#if' || kind === '#unless') {
            if (!tool) { if (shows()) out += m[0]; stack.push({ cond: true, negate: false, inElse: false, literal: true }); continue; }   // no tool named: plain text, and its own else and close are too (they used to pop the enclosing block, R114-2)
            stack.push({ cond: !!toolOn(tool), negate: kind === '#unless', inElse: false });
        } else if (kind === 'else') {
            const top = stack[stack.length - 1];
            if (top?.literal) { if (shows()) out += m[0]; } else if (top) top.inElse = true; else out += m[0];
        } else {
            if (stack.length) { const f = stack.pop()!; if (f.literal && shows()) out += m[0]; } else out += m[0];   // a close with nothing open is text
        }
    }
    const rest = text.slice(last);
    if (rest && shows()) out += rest;
    return out;
}
