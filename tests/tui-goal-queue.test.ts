// The terminal's goal host takes what waits in the queue panel into the goal's next turn, does not let a steering stop pause the goal, and starts the queue when
// the goal ends (the WebUI's host does all three: codex and qwen reviews of db319f0). The host is wired inside fg-tui.tsx, which needs a terminal, so the wiring is read.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = readFileSync(join(__dirname, '..', 'fg-tui.tsx'), 'utf8');
const host = src.slice(src.indexOf('function goalHost()'), src.indexOf('export function stopAgent'));

describe('TUI goal host and the message queue', () => {
    it('runTurn takes queued messages and maps a steering stop to running', () => {
        expect(host).toMatch(/_goalTakeQueued\?\.\(\)[\s\S]*steered && r\?\.finishSignal === 'stopped' \? 'running'/);
    });
    it('waitQuiet takes queued messages before the next turn', () => {
        expect(host.slice(host.indexOf('waitQuiet'))).toMatch(/_goalTakeQueued\?\.\(\)/);
    });
    it('runGoal starts the queue when the goal ends', () => {
        expect(host.slice(host.indexOf('export async function runGoal'))).toMatch(/finally \{[\s\S]*_processQueue/);
    });
});
