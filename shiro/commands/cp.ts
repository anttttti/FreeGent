
import type { Command } from './index';
import { cannotCreate, targetDirectoryLast, parseArgs, readdirEntries, statEntry } from './flags';
export const cp: Command = {
  name: "cp",
  description: "Copy files and directories",
  async exec(ctx) {
    const args = targetDirectoryLast(ctx.args);
    const { flags, positional } = parseArgs(args);
    const recursive = flags.r || flags.R;

    // -t names a directory that must exist: reordered to the end it would otherwise be an ordinary destination (a file, overwritten).
    if (args !== ctx.args && positional.length >= 2) {
      const t = positional[positional.length - 1];
      let isDir = false;
      try { isDir = (await ctx.fs.stat(ctx.fs.resolvePath(t, ctx.cwd))).isDirectory(); } catch {}
      if (!isDir) { ctx.stderr += `cp: target '${t}' is not a directory\n`; return 1; }
    }

    if (positional.length < 2) {
      ctx.stderr += "cp: missing operand\n";
      return 1;
    }

    const dest = ctx.fs.resolvePath(positional[positional.length - 1], ctx.cwd);
    const sources = positional.slice(0, -1);

    let destIsDir = false;
    try {
      const stat = await statEntry(ctx.fs, dest);
      destIsDir = stat.type === "dir";
    } catch { /* doesn't exist */ }

    if (sources.length > 1 && !destIsDir) {
      ctx.stderr += "cp: target is not a directory\n";
      return 1;
    }
    const destArg = positional[positional.length - 1];
    if (destArg.endsWith('/') && !destIsDir) {
      ctx.stderr += `cp: cannot create regular file '${destArg}': Not a directory\n`;
      return 1;
    }

    // -v: one line per file or directory copied, in the paths as the person would write them (relative to the working directory).
    const verbose = !!(flags.v || flags.verbose);
    const show = (p: string) => p.startsWith(ctx.cwd + '/') ? p.slice(ctx.cwd.length + 1) : p;
    async function copyFile(src: string, dst: string): Promise<void> {
      if ((flags.n || flags['no-clobber']) && await ctx.fs.exists(dst)) return;
      const why = await cannotCreate(ctx.fs, dst);
      if (why) throw new Error(`cannot create regular file '${dst === dest ? destArg : dst}': ${why}`);
      const content = await ctx.fs.readFile(src);
      await ctx.fs.writeFile(dst, content);
      if (verbose) ctx.stdout += `'${show(src)}' -> '${show(dst)}'\n`;
    }

    async function copyDir(src: string, dst: string): Promise<void> {
      await ctx.fs.mkdir(dst, { recursive: true });
      if (verbose) ctx.stdout += `'${show(src)}' -> '${show(dst)}'\n`;
      const entries = await readdirEntries(ctx.fs, src);
      for (const entry of entries) {
        const srcChild = src + "/" + entry.name;
        const dstChild = dst + "/" + entry.name;
        if (entry.type === "dir") {
          await copyDir(srcChild, dstChild);
        } else {
          await copyFile(srcChild, dstChild);
        }
      }
    }

    let source = '';
    try {
      for (const src of sources) {
        source = src;
        const srcResolved = ctx.fs.resolvePath(src, ctx.cwd);
        const stat = await statEntry(ctx.fs, srcResolved);
        const name = src.split("/").pop()!;
        const target = destIsDir ? dest + "/" + name : dest;

        if (stat.type === "dir") {
          if (!recursive) {
            ctx.stderr += `cp: -r not specified; omitting directory '${src}'\n`;
            return 1;
          }
          // A target inside the source: copyDir made it, then found it in the source and copied it into itself again, without end (codex R282).
          if (target === srcResolved || target.startsWith(srcResolved + '/')) throw new Error(`cannot copy a directory, '${src}', into itself, '${target}'`);
          await copyDir(srcResolved, target);
        } else {
          await copyFile(srcResolved, target);
        }
      }
      return 0;
    } catch (e: unknown) {
      ctx.stderr += (e as any)?.code === 'ENOENT' ? `cp: cannot stat '${source}': No such file or directory\n` : `cp: ${e instanceof Error ? e.message : e}\n`;
      return 1;
    }
  },
};
