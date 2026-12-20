import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { showModelUpdateModal } from '../models/model-update.ts';
// TokenRouter's /models has no prices: the "-free" / ":free" ids are the free models (checked 2026-12-18), and without a key nothing is fetched.
beforeEach(() => { localStorage.clear(); document.body.innerHTML = ''; });
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); document.body.innerHTML = ''; });
const run = async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
    const target = init?.body ? JSON.parse(init.body).url : url;
    return { ok: true, json: async () => target === 'https://api.tokenrouter.com/v1/models'
      ? { data: [{ id: 'acme/new-model-free', created: 1797000000 }, { id: 'acme/paid-model', created: 1797000000 }] } : null };
  }));
  showModelUpdateModal();
  await vi.waitFor(() => expect(document.getElementById('fg-mu-body')?.textContent).toBeTruthy(), { timeout: 10_000 });
  await new Promise(r => setTimeout(r, 300));
};
it('proposes the free model of a TokenRouter key, not the paid one', async () => {
  localStorage.setItem('fg_tokenrouter_key', 'synthetic-tokenrouter-credential');
  await run();
  expect(document.querySelector('input[data-spec="tokenrouter|acme/new-model-free"]')).not.toBeNull();
  expect(document.querySelector('input[data-spec="tokenrouter|acme/paid-model"]')).toBeNull();
});
it('proposes nothing without a key', async () => {
  await run();
  expect(document.querySelector('input[data-spec^="tokenrouter|"]')).toBeNull();
});
