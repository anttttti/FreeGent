// state.test.ts — state.ts shared mutable state: defaultSession/createSession parity,
// getter→setter consistency, aiBusy(), and per-session isolation of _replaceFailures /
// _replaceNudgeSent. Run the full file (no -k).
import { describe, it, expect, beforeEach } from 'vitest';
import {
    createSession, defaultSession,
    setSoftStopPending, setWorkflowMode, setAgentStreaming, setAiJob,
    setCurrentTurnSkills, setFailureCounts,
    aiBusy,
} from '../state.ts';

const W = window as any;

function sessionFields(s: any): string[] {
    return Object.keys(s).filter(k => !['_session', 'role'].includes(k));
}

describe('createSession / defaultSession field parity', () => {
    it('every createSession field is proxied or owned on defaultSession', () => {
        const c: any = createSession();
        const missing: string[] = [];
        for (const k of Object.keys(c)) {
            if (k === 'role') continue; // role → mainAgentRole, always proxied
            if (!(k in defaultSession)) missing.push(k);
        }
        expect(missing).toEqual([]);
    });

    it('createSession init fields round-trip', () => {
        const c = createSession({
            softStopPending: true,
            workflowMode: true,
            agentStreaming: true,
            lastProvider: 'openrouter|qwen/qwen3-30b-a3b',
            lastUserMessageText: 'list files',
            _currentUserIntent: 'edit-intent',
        });
        expect(c.softStopPending).toBe(true);
        expect(c.workflowMode).toBe(true);
        expect(c.agentStreaming).toBe(true);
        expect(c.lastProvider).toBe('openrouter|qwen/qwen3-30b-a3b');
        expect(c.lastUserMessageText).toBe('list files');
        expect(c._currentUserIntent).toBe('edit-intent');
        expect(c._failureCounts).toEqual({});
        expect(c._replaceFailures).toBeInstanceOf(Map);
        expect(c._replaceNudgeSent).toBeInstanceOf(Map);
        expect(c.currentTurnSkills).toBeInstanceOf(Set);
        expect(c._reactiveFired).toBeInstanceOf(Set);
        expect(c._seenReadFiles).toBeInstanceOf(Map);
        expect(c._seenListFiles).toBeInstanceOf(Set);
        expect(c._toolCallHistory).toEqual([]);
        expect(c.abortController).toBeNull();
        expect(c._toolFilter).toBeNull();
        expect(c._session).toBeNull();
    });

    it('defaultSession fields match createSession defaults', () => {
        expect(defaultSession.softStopPending).toBe(false);
        expect(defaultSession.workflowMode).toBe(false);
        expect(defaultSession.agentStreaming).toBe(false);
        expect(defaultSession.lastProvider).toBe('');
        expect(defaultSession.lastUserMessageText).toBe('');
        expect(defaultSession._currentUserIntent).toBe('');
        expect(defaultSession._failureCounts).toEqual({});
        expect(defaultSession._replaceFailures).toBeInstanceOf(Map);
        expect(defaultSession._replaceNudgeSent).toBeInstanceOf(Map);
        expect(defaultSession.currentTurnSkills).toBeInstanceOf(Set);
        expect(defaultSession._reactiveFired).toBeInstanceOf(Set);
        expect(defaultSession._seenReadFiles).toBeInstanceOf(Map);
        expect(defaultSession._seenListFiles).toBeInstanceOf(Set);
        expect(defaultSession._toolCallHistory).toEqual([]);
        expect(defaultSession._toolFilter).toBeNull();
    });
});

describe('defaultSession getter/setter consistency (setX → read back)', () => {
    beforeEach(() => {
        setSoftStopPending(false);
        setWorkflowMode(false);
        setAgentStreaming(false);
        setAiJob('');
        setCurrentTurnSkills(new Set());
        setFailureCounts({});
    });

    it('softStopPending setter + defaultSession read agree', () => {
        setSoftStopPending(true);
        expect(defaultSession.softStopPending).toBe(true);
        setSoftStopPending(false);
        expect(defaultSession.softStopPending).toBe(false);
    });

    it('workflowMode setter + defaultSession read agree', () => {
        setWorkflowMode(true);
        expect(defaultSession.workflowMode).toBe(true);
        setWorkflowMode(false);
        expect(defaultSession.workflowMode).toBe(false);
    });

    it('agentStreaming setter + defaultSession read agree', () => {
        setAgentStreaming(true);
        expect(defaultSession.agentStreaming).toBe(true);
        setAgentStreaming(false);
        expect(defaultSession.agentStreaming).toBe(false);
    });

    it('aiBusy() true while agentStreaming', () => {
        setAgentStreaming(true);
        expect(aiBusy()).toBe(true);
        setAgentStreaming(false);
        expect(aiBusy()).toBe(false);
    });

    it('aiBusy() true while aiJob set', () => {
        setAiJob('runner');
        expect(aiBusy()).toBe(true);
        setAiJob('');
        expect(aiBusy()).toBe(false);
    });
});

describe('_replaceFailures / _replaceNudgeSent per-session isolation', () => {
    it('each createSession gets independent Maps (not shared module globals)', () => {
        const a = createSession();
        const b = createSession();
        expect(a._replaceFailures).not.toBe(b._replaceFailures);
        expect(a._replaceNudgeSent).not.toBe(b._replaceNudgeSent);
        a._replaceFailures.set('replace_in_file', 3);
        expect(b._replaceFailures.get('replace_in_file')).toBeUndefined();
    });

    it('defaultSession has its own isolated Maps', () => {
        defaultSession._replaceFailures.set('replace_in_file', 1);
        const c = createSession();
        expect(c._replaceFailures.get('replace_in_file')).toBeUndefined();
    });
});
