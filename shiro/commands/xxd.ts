/**
 * xxd — hex dump and reverse
 */

import type { Command } from './index';
import { parseArgs, readOperands } from './flags';
import { fromByteString, toByteString } from '../utils/bytes';

export const xxdCmd: Command = {
  name: 'xxd',
  description: 'Make a hex dump or reverse it',
  async exec(ctx) {
    try {
      const { values, positional, flags } = parseArgs(ctx.args, ['l', 'c', 's','g']);

      const reverse = flags.r;
      const plain = flags.p;
      const limit = values.l ? parseInt(values.l, 10) : -1;
      const cols = values.c ? parseInt(values.c, 10) : (plain ? 30 : 16);
      const seekOffset = values.s ? parseInt(values.s, 10) : 0;
      if (!Number.isInteger(cols) || cols < 1) throw new Error(`invalid number of columns: ${values.c}`);   // the dump advances by `cols`: 0 or a negative number never ended
      const group = Math.max(1,Math.min(cols,values.g ? parseInt(values.g,10) : 2));

      const inputs = await readOperands(ctx, 'xxd', positional);
      if (inputs.failed) return 2;
      const content = inputs.map(input => input.text).join('');

      if (reverse) {
        // Reverse hex dump → binary
        let hex = '';
        if (plain) {
          hex = content.replace(/\s/g, '');
        } else {
          // Parse standard xxd format: skip offset and ASCII columns
          for (const line of content.split('\n')) {
            if (!line.trim()) continue;
            // Standard format: "00000000: 4865 6c6c ..."
            const colonIdx = line.indexOf(':');
            if (colonIdx >= 0) {
              const hexPart = line.substring(colonIdx + 1);
              // Take only hex part (before ASCII section marked by two spaces)
              const parts = hexPart.split('  ').filter(p => p.trim());
              if (parts.length > 0) {
                hex += parts[0].replace(/\s/g, '');
              }
            } else {
              hex += line.replace(/\s/g, '');
            }
          }
        }

        let result = '';
        for (let i = 0; i + 1 < hex.length; i += 2) {
          result += String.fromCharCode(parseInt(hex.substring(i, i + 2), 16));
        }
        ctx.stdout += fromByteString(result);
        return 0;
      }

      // Forward: create hex dump
      let data = toByteString(content);   // one char per byte (utils/bytes.ts)
      if (seekOffset > 0) data = data.substring(seekOffset);
      if (limit >= 0) data = data.substring(0, limit);

      if (plain) {
        // Plain hex dump
        const output: string[] = [];
        let line = '';
        for (let i = 0; i < data.length; i++) {
          line += data.charCodeAt(i).toString(16).padStart(2, '0');
          if ((i + 1) % cols === 0) {
            output.push(line);
            line = '';
          }
        }
        if (line) output.push(line);
        ctx.stdout += output.join('\n') + '\n';
      } else {
        // Standard xxd format
        const output: string[] = [];
        for (let i = 0; i < data.length; i += cols) {
          const chunk = data.substring(i, i + cols);
          const offset = (seekOffset + i).toString(16).padStart(8, '0');

          // Hex groups (2-byte pairs separated by spaces)
          const hexParts: string[] = [];
          for (let j = 0; j < chunk.length; j += group) {
            hexParts.push(Array.from(chunk.slice(j,j+group),byte=>byte.charCodeAt(0).toString(16).padStart(2,'0')).join(''));
          }

          // ASCII representation
          let ascii = '';
          for (let j = 0; j < chunk.length; j++) {
            const code = chunk.charCodeAt(j);
            ascii += (code >= 32 && code < 127) ? chunk[j] : '.';
          }

          output.push(`${offset}: ${hexParts.join(' ').padEnd(cols * 2 + Math.ceil(cols / group) - 1)}  ${ascii}`);
        }
        ctx.stdout += output.join('\n') + '\n';
      }

      return 0;
    } catch (e: unknown) {
      ctx.stderr += `xxd: ${e instanceof Error ? e.message : e}\n`;
      return 1;
    }
  },
};
