// codex R346: an older asynchronous preview rebuild must not overwrite a newer one.
import { frameDoc } from '../frame-host';
import { describe, it, expect, beforeAll, vi } from 'vitest';

const W = window as any;
beforeAll(async () => { await import('../tabs.ts'); });

describe('artifact preview refresh ordering', () => {
    it('the newest rebuild wins when the older read finishes last', async () => {
        W.getEffectiveProxy = () => 'https://px.test';
        document.body.innerHTML = '<div id="tab-bar"></div><div id="tab-content"></div>';
        await W.openArtifactTab('app.html', '<html><body>v0</body></html>');
        const iframe = () => document.querySelector('iframe.artifact-iframe') as HTMLIFrameElement;
        const pending: Array<(h: string) => void> = [];
        W.agentReadFile = vi.fn(() => new Promise<string>(r => pending.push(r)));
        vi.useFakeTimers();
        try {
            W.scheduleArtifactRefresh('app.html');
            await vi.advanceTimersByTimeAsync(900);      // first rebuild starts and waits for its read
            W.scheduleArtifactRefresh('app.html');
            await vi.advanceTimersByTimeAsync(900);      // second rebuild starts: it now owns the preview
            expect(pending).toHaveLength(2);
            pending[1]('<html><body>v2</body></html>');
            await vi.advanceTimersByTimeAsync(10);
            pending[0]('<html><body>v1</body></html>');  // the older read arrives last
            await vi.advanceTimersByTimeAsync(10);
        } finally { vi.useRealTimers(); }
        expect(frameDoc(iframe())).toContain('v2');
        expect(frameDoc(iframe())).not.toContain('v1');
    });

    it('an SVG opened as a page is rebuilt from the file', async () => {
        W.getEffectiveProxy = () => 'https://px.test';
        document.body.innerHTML = '<div id="tab-bar"></div><div id="tab-content"></div>';
        await W.openArtifactTab('chart.svg', '<svg xmlns="http://www.w3.org/2000/svg"><title>v0</title></svg>');
        const iframe = () => document.querySelector('iframe.artifact-iframe') as HTMLIFrameElement;
        W.agentReadFile = vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"><title>v1</title></svg>');
        vi.useFakeTimers();
        try {
            W.scheduleArtifactRefresh('chart.svg');
            await vi.advanceTimersByTimeAsync(900);
        } finally { vi.useRealTimers(); }
        expect(frameDoc(iframe())).toContain('v1');
    });
});
