import { describe, it, expect } from 'vitest';
import { renderRoleTemplate } from '../role-template.js';

const on = (...names: string[]) => (t: string) => names.includes(t);

describe('role templates', () => {
    it('shows the if branch when the tool is on and the else branch when it is off', () => {
        const t = 'A {{#if tool:run_workers}}delegate{{else}}do it yourself{{/if}} B';
        expect(renderRoleTemplate(t, on('run_workers'))).toBe('A delegate B');
        expect(renderRoleTemplate(t, on())).toBe('A do it yourself B');
    });
    it('unless is the opposite, and blocks nest', () => {
        const t = '{{#unless tool:execute_code}}no code. {{/unless}}{{#if tool:a}}a{{#if tool:b}}b{{else}}-{{/if}}{{/if}}!';
        expect(renderRoleTemplate(t, on())).toBe('no code. !');
        expect(renderRoleTemplate(t, on('a'))).toBe('no code. a-!');
        expect(renderRoleTemplate(t, on('a', 'b', 'execute_code'))).toBe('ab!');
    });
    it('is not code: braces, a block without a tool and a stray close stay text', () => {
        const t = 'x {{constructor.constructor("return 1")()}} {{/if}} {{#if}} ${1+1}';
        expect(renderRoleTemplate(t, on())).toBe(t);
    });
});

describe('resolveRoleBody', () => {
    it('renders a saved template and never runs saved JavaScript', async () => {
        const { resolveRoleBody } = await import('../system-prompt.js');
        const { enabledTools } = await import('../config.js');
        (globalThis as any).__ran = false;
        const role = { name: 'tpl-test-role', body_fn: () => 'built-in' };
        localStorage.setItem('fg_role_body_fn_tpl-test-role', "function(){ globalThis.__ran = true; return 'from code'; }");
        expect(resolveRoleBody(role)).toBe('built-in');   // the saved JavaScript is ignored
        expect((globalThis as any).__ran).toBe(false);
        localStorage.setItem('fg_role_body_tpl_tpl-test-role', 'Hi {{#if tool:read_file}}with reads{{else}}without{{/if}}');
        enabledTools.add('read_file');
        expect(resolveRoleBody(role)).toBe('Hi with reads');
        localStorage.removeItem('fg_role_body_tpl_tpl-test-role'); localStorage.removeItem('fg_role_body_fn_tpl-test-role');
    });
});
