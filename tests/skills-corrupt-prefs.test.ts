// skills.ts reads the enabled built-ins from localStorage while the module loads; a corrupt value made the import throw and the app boot blank.
import { it, expect, vi } from 'vitest';

it('loads with a corrupt or non-array built-in skill list in storage', async () => {
    localStorage.setItem('fg_builtin_skills', '{not json');
    localStorage.setItem('fg_builtin_rules', '{"x":1}');
    vi.resetModules();
    await expect(import('../skills.ts')).resolves.toBeTruthy();
    localStorage.clear();
});
