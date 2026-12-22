// How many real tokens a token of estimateTokens() is, per model, learned from the server's own counts. estimateTokens is characters/4 and runs under the real
// count for numbers and code, by an amount that depends on the model's tokenizer; the compaction test used fixed margins for it.
// The server's count includes the system prompt and tools, which the history estimate does not: what is compared is the growth between two responses, the
// change in reported tokens over the estimate of the messages added. Kept in memory only.

const MIN_SAMPLE = 500;            // estimated tokens added: below this, per-message framing and a changed tool list are most of the difference
const LOW = 0.8, HIGH = 2.0;       // one odd response cannot swing the margin further
const _ratio = new Map<string, number>();

/** Record one step's growth; returns the model's ratio now, or undefined while there is no usable sample. */
export function noteTokenGrowth(model: string, reportedDelta: number, estimatedDelta: number): number | undefined {
    if (estimatedDelta >= MIN_SAMPLE && reportedDelta > 0) {
        const sample = Math.min(HIGH, Math.max(LOW, reportedDelta / estimatedDelta)), prev = _ratio.get(model);
        _ratio.set(model, prev === undefined ? sample : prev * 0.7 + sample * 0.3);
    }
    return _ratio.get(model);
}

/** The factor to put on an estimate for this model: the learned one, or `fallback` before there is one. */
export const tokenRatio = (model: string, fallback: number): number => _ratio.get(model) ?? fallback;
export const hasTokenRatio = (model: string): boolean => _ratio.has(model);
export const resetTokenRatios = (): void => _ratio.clear();
