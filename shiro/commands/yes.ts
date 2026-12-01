
import type { Command } from './index';
import { parseArgs } from './flags';
export const yes: Command = {
  name: "yes",
  description: "Output a string repeatedly until killed",
  async exec(ctx) {
    const args = ctx.args;
    const { positional } = parseArgs(args);

    // Default to "y" if no argument provided
    const output = positional.length > 0 ? positional.join(" ") : "y";

    // The output is buffered whole (a pipeline cannot be stopped by its reader), so it is bounded: 1,000,000 lines or 4 MB, whichever is first.
    // 1,000 lines made `yes | head -n 100000 | wc -l` print 1000.
    const maxLines = Math.min(1_000_000, Math.floor(4_000_000 / (output.length + 1)) || 1);
    const lines: string[] = new Array(maxLines).fill(output);

    ctx.stdout += lines.join("\n") + "\n";
    return 0;
  },
};
