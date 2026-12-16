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
    type Frame = { cond: boolean; negate: boolean; inElse: boolean };
    const stack: Frame[] = [];
    const shows = () => stack.every(f => f.inElse ? !(f.cond !== f.negate) : (f.cond !== f.negate));
    let out = '', last = 0, m: RegExpExecArray | null;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(text))) {
        const lit = text.slice(last, m.index);
        if (lit && shows()) out += lit;
        last = m.index + m[0].length;
        const [, kind, tool] = m;
        if (kind === '#if' || kind === '#unless') {
            if (!tool) { if (shows()) out += m[0]; continue; }   // no tool named: plain text
            stack.push({ cond: !!toolOn(tool), negate: kind === '#unless', inElse: false });
        } else if (kind === 'else') {
            if (stack.length) stack[stack.length - 1].inElse = true; else out += m[0];
        } else {
            if (stack.length) stack.pop(); else out += m[0];   // a close with nothing open is text
        }
    }
    const rest = text.slice(last);
    if (rest && shows()) out += rest;
    return out;
}
