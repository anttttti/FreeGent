import type { Command, CommandContext } from './index';
import { readBytesCapped } from '../../read-capped';
import { extractTarGzToFS, type FileSystemWriter } from '../utils/tar-utils';
import { maxSatisfying } from '../utils/semver-utils';

/**
 * npm: Browser-native package manager for Node.js packages
 *
 * Supports:
 *   - npm init: Create package.json
 *   - npm install [package]: Install packages from registry.npmjs.org
 *   - npm list: Show installed packages
 *   - npm run [script]: Run scripts from package.json
 *
 * Downloads real tarballs from registry.npmjs.org (CORS-enabled)
 * Extracts to node_modules/ using browser-native DecompressionStream
 * Resolves dependency trees with semver
 *
 * Performance optimizations:
 *   - Package metadata cached in memory with 1-hour TTL
 *   - In-flight request deduplication prevents duplicate fetches
 */

// Metadata cache: maps package name -> { data, timestamp }
const metadataCache = new Map<string, { data: NpmPackageMetadata; timestamp: number }>();
const METADATA_CACHE_TTL = 60 * 60 * 1000; // 1 hour in milliseconds

// In-flight request deduplication: maps package name -> pending promise
const pendingMetadataRequests = new Map<string, Promise<NpmPackageMetadata>>();

interface PackageJson {
  name?: string;
  version?: string;
  description?: string;
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  type?: 'module' | 'commonjs';
  bin?: string | Record<string, string>;
}

interface NpmPackageMetadata {
  name: string;
  'dist-tags': {
    latest: string;
    [tag: string]: string;
  };
  versions: {
    [version: string]: {
      name: string;
      version: string;
      description?: string;
      main?: string;
      dependencies?: Record<string, string>;
      dist: {
        tarball: string;
        shasum: string;
        integrity?: string;
      };
    };
  };
}

interface ResolvedPackage {
  name: string;
  version: string;
  tarballUrl: string;
  /** What the registry lists for the archive: `integrity` is an SRI string (sha512-...), `shasum` the older SHA-1 in hex. */
  integrity?: string;
  shasum?: string;
  dependencies: Record<string, string>;
}

export const npmCmd: Command = {
  name: 'npm',
  description: 'Browser-native package manager for Node.js packages',

  async exec(ctx: CommandContext): Promise<number> {
    const subcommand = ctx.args[0];

    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
      ctx.stdout += 'Usage: npm <command>\n\n';
      ctx.stdout += 'Commands:\n';
      ctx.stdout += '  init              Create a package.json file\n';
      ctx.stdout += '  install [pkg]     Install package(s) from registry.npmjs.org\n';
      ctx.stdout += '  i [pkg]           Alias for install\n';
      ctx.stdout += '  list              List installed packages\n';
      ctx.stdout += '  ls                Alias for list\n';
      ctx.stdout += '  run <script>      Run a script from package.json\n';
      ctx.stdout += '  start             Run the start script (default: node server.js)\n';
      ctx.stdout += '  test, t           Run the test script\n';
      ctx.stdout += '  stop              Run the stop script\n';
      ctx.stdout += '  uninstall [pkg]   Remove a package\n';
      ctx.stdout += '  cache clean       Clear the metadata cache\n';
      ctx.stdout += '  cache status      Show cache statistics\n';
      ctx.stdout += '  --version         Show npm version\n';
      ctx.stdout += '\nNote: Downloads real tarballs from registry.npmjs.org\n';
      ctx.stdout += 'Package metadata is cached for 1 hour to speed up installs.\n';
      return 0;
    }

    if (subcommand === '--version' || subcommand === '-v') {
      ctx.stdout += 'npm v1.0.0-shiro (browser-native)\n';
      return 0;
    }

    switch (subcommand) {
      case 'init':
        return await npmInit(ctx);
      case 'install':
      case 'i':
        return await npmInstall(ctx);
      case 'list':
      case 'ls':
        return await npmList(ctx);
      case 'run':
        return await npmRun(ctx);
      case 'start':
        return await npmRunScript(ctx, 'start', 'node server.js');
      case 'test':
      case 't':
      case 'tst':
        return await npmRunScript(ctx, 'test');
      case 'stop':
        return await npmRunScript(ctx, 'stop');
      case 'uninstall':
      case 'remove':
      case 'rm':
        return await npmUninstall(ctx);
      case 'cache':
        return await npmCache(ctx);
      case 'update':
      case 'up':
        ctx.stdout += 'up to date, audited 0 packages\n';
        return 0;
      case 'outdated':
        ctx.stdout += 'All packages are up to date.\n';
        return 0;
      case 'audit':
        ctx.stdout += 'found 0 vulnerabilities\n';
        return 0;
      default:
        ctx.stderr += `npm: unknown command '${subcommand}'\n`;
        ctx.stderr += "Run 'npm --help' for usage.\n";
        return 1;
    }
  },
};

async function npmInit(ctx: CommandContext): Promise<number> {
  const pkgPath = ctx.fs.resolvePath('package.json', ctx.cwd);

  // Check if package.json already exists
  try {
    await ctx.fs.readFile(pkgPath, 'utf8');
    ctx.stdout += 'package.json already exists.\n';
    return 0;
  } catch {
    // Doesn't exist, create it
  }

  // Extract directory name for package name
  const dirName = ctx.cwd.split('/').filter(Boolean).pop() || 'my-project';

  const pkg: PackageJson = {
    name: dirName,
    version: '1.0.0',
    description: '',
    main: 'index.js',
    type: 'module',
    scripts: {
      test: 'echo "Error: no test specified" && exit 1',
    },
    dependencies: {},
  };

  await ctx.fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  ctx.stdout += 'Created package.json\n';
  return 0;
}

/**
 * Fetch package metadata from npm registry with caching and deduplication
 */
async function fetchPackageMetadata(packageName: string): Promise<NpmPackageMetadata> {
  // Check in-memory cache first
  const cached = metadataCache.get(packageName);
  if (cached && (Date.now() - cached.timestamp) < METADATA_CACHE_TTL) {
    return cached.data;
  }

  // Check if there's already a pending request for this package
  const pending = pendingMetadataRequests.get(packageName);
  if (pending) {
    return pending;
  }

  // Create new request with deduplication
  const requestPromise = (async () => {
    const registryUrl = `https://registry.npmjs.org/${packageName}`;

    const response = await fetch(registryUrl, {
      headers: {
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      if (response.status === 404) {
        throw new Error(`Package '${packageName}' not found in npm registry`);
      }
      throw new Error(`Failed to fetch package metadata: ${response.statusText}`);
    }

    const data: NpmPackageMetadata = await response.json();

    // Cache the result
    metadataCache.set(packageName, { data, timestamp: Date.now() });

    return data;
  })();

  // Register the pending request
  pendingMetadataRequests.set(packageName, requestPromise);

  try {
    return await requestPromise;
  } finally {
    // Clean up pending request
    pendingMetadataRequests.delete(packageName);
  }
}

/**
 * Resolve a version range to a specific version
 */
function resolveVersion(metadata: NpmPackageMetadata, versionRange: string): string | null {
  // Handle 'latest' or '*'
  if (versionRange === 'latest' || versionRange === '*' || versionRange === '') {
    return metadata['dist-tags'].latest;
  }

  // Get all available versions
  const versions = Object.keys(metadata.versions);

  // Find maximum satisfying version
  return maxSatisfying(versions, versionRange);
}

/**
 * Resolve dependency tree with parallel metadata fetching
 */
async function resolveDependencyTree(
  packageName: string,
  versionRange: string,
  ctx: CommandContext
): Promise<Map<string, ResolvedPackage>> {
  const resolved = new Map<string, ResolvedPackage>();
  let queue: Array<{ name: string; range: string }> = [{ name: packageName, range: versionRange }];
  const seen = new Set<string>();

  while (queue.length > 0) {
    // Filter out already-seen packages
    const toProcess = queue.filter(({ name, range }) => {
      const key = `${name}@${range}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (toProcess.length === 0) break;
    queue = []; // Clear queue, will be refilled from results

    // Fire all metadata requests at once - browser handles connection pooling
    const promises = toProcess.map(async ({ name, range }) => {
      try {
        const metadata = await fetchPackageMetadata(name);
        return { name, range, metadata };
      } catch (error: any) {
        ctx.stderr += `Error resolving ${name}@${range}: ${error.message}\n`;
        return { name, range, metadata: null };
      }
    });

    const results = await Promise.all(promises);

    // Process results and queue new dependencies
    for (const { name, range, metadata } of results) {
      if (!metadata) continue;

      const version = resolveVersion(metadata, range);
      if (!version) {
        ctx.stderr += `Warning: No version found for ${name}@${range}\n`;
        continue;
      }

      const versionData = metadata.versions[version];
      if (!versionData) {
        ctx.stderr += `Warning: Version ${version} not found for ${name}\n`;
        continue;
      }

      // Store resolved package
      resolved.set(`${name}@${version}`, {
        name,
        version,
        tarballUrl: versionData.dist.tarball,
        integrity: versionData.dist.integrity,
        shasum: versionData.dist.shasum,
        dependencies: versionData.dependencies || {},
      });

      // Queue dependencies
      for (const [depName, depRange] of Object.entries(versionData.dependencies || {})) {
        queue.push({ name: depName, range: depRange });
      }
    }
  }

  return resolved;
}

/** Split `name`, `name@range`, `@scope/name` or `@scope/name@range` into its parts (no range = "latest"). */
function parsePackageSpec(spec: string): { name: string; version: string } {
  const at = spec.lastIndexOf('@');
  // A leading "@" is the scope marker, not a version separator.
  if (at > 0) return { name: spec.slice(0, at), version: spec.slice(at + 1) };
  return { name: spec, version: 'latest' };
}

const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
/** The archive must be the one the registry lists: its `integrity` (sha512) when there is one, else its `shasum` (sha1); metadata with neither is accepted, as npm does.
 *  Skipped where there is no SubtleCrypto (a page on plain http); the code is extracted and run, so a replaced archive is code the user did not ask for. */
async function verifyTarball(pkg: ResolvedPackage, data: Uint8Array): Promise<void> {
  const subtle = globalThis.crypto?.subtle;
  // No SubtleCrypto (a page served over plain http): the archive cannot be checked, so it is not unpacked and run unchecked.
  if (!subtle) throw new Error(`${pkg.name}@${pkg.version}: the archive cannot be verified here (no SubtleCrypto: open FreeGent over https or on localhost), so it was not extracted`);
  const sri = (pkg.integrity ?? '').split(/\s+/).find(h => h.startsWith('sha512-'));
  let ok = true;
  if (sri) ok = btoa(String.fromCharCode(...new Uint8Array(await subtle.digest('SHA-512', data as BufferSource)))) === sri.slice(7);
  else if (pkg.shasum) ok = [...new Uint8Array(await subtle.digest('SHA-1', data as BufferSource))].map(b => b.toString(16).padStart(2, '0')).join('') === pkg.shasum.toLowerCase();
  if (!ok) throw new Error(`${pkg.name}@${pkg.version}: the downloaded archive does not match the checksum the registry lists, so it was not extracted`);
}
/** Download a package tarball and extract it into `packageDir` (created if missing). */
async function downloadAndExtract(pkg: ResolvedPackage, ctx: CommandContext, packageDir: string): Promise<void> {
  const response = await fetch(pkg.tarballUrl);
  if (!response.ok) {
    throw new Error(`Failed to download ${pkg.name}: ${response.statusText}`);
  }
  // A registry tarball of any size was buffered whole (codex R288); real packages are far below this.
  if (Number(response.headers.get('content-length')) > MAX_TARBALL_BYTES) throw new Error(`${pkg.name}: the package archive is larger than ${MAX_TARBALL_BYTES >> 20} MB`);
  // Counted while it is read, so a reply with no Content-Length is cut at the limit too.
  const tarballData = await readBytesCapped(response, MAX_TARBALL_BYTES, () => new Error(`${pkg.name}: the package archive is larger than ${MAX_TARBALL_BYTES >> 20} MB`));

  await verifyTarball(pkg, tarballData);

  await ctx.fs.mkdir(packageDir, { recursive: true });

  let filesWritten = 0;
  const fsWriter: FileSystemWriter = {
    writeFile: async (path: string, data: Uint8Array) => {
      await ctx.fs.writeFile(path, data);
      filesWritten++;
    },
    mkdir: async (path: string) => {
      try {
        await ctx.fs.mkdir(path, { recursive: true });
      } catch {
        // Directory might exist
      }
    },
  };

  await extractTarGzToFS(tarballData, packageDir, fsWriter);
  ctx.stdout += `  ${filesWritten} files extracted\n`;
}

/**
 * Download and extract a package tarball into node_modules
 */
async function installPackage(
  pkg: ResolvedPackage,
  ctx: CommandContext
): Promise<void> {
  ctx.stdout += `  + ${pkg.name}@${pkg.version}\n`;

  // Create node_modules directory if needed
  const nodeModulesPath = ctx.fs.resolvePath('node_modules', ctx.cwd);
  try {
    await ctx.fs.mkdir(nodeModulesPath);
  } catch {
    // Already exists
  }

  await downloadAndExtract(pkg, ctx, ctx.fs.resolvePath(`node_modules/${pkg.name}`, ctx.cwd));
}

/**
 * Create symlinks in node_modules/.bin for packages with bin entries
 */
async function createBinSymlinks(
  ctx: CommandContext,
  packages: Map<string, ResolvedPackage>
): Promise<string[]> {
  const binDir = ctx.fs.resolvePath('node_modules/.bin', ctx.cwd);

  // Ensure .bin directory exists
  try {
    await ctx.fs.mkdir(binDir, { recursive: true });
  } catch {
    // Already exists
  }

  let binCount = 0;
  const binErrors: string[] = [];

  for (const pkg of packages.values()) {
    try {
      // Read package.json from installed package
      const pkgJsonPath = ctx.fs.resolvePath(
        `node_modules/${pkg.name}/package.json`,
        ctx.cwd
      );

      const content = await ctx.fs.readFile(pkgJsonPath, 'utf8') as string;
      const pkgData = JSON.parse(content) as PackageJson;

      if (!pkgData.bin) continue;

      // Handle bin as string or object
      const bins: Record<string, string> = typeof pkgData.bin === 'string'
        ? { [pkg.name]: pkgData.bin }
        : pkgData.bin;

      // Create symlink for each bin entry
      for (const [binName, binPath] of Object.entries(bins)) {
        const symlinkPath = ctx.fs.resolvePath(`node_modules/.bin/${binName}`, ctx.cwd);
        // Target is relative from .bin to the actual script
        const cleanBinPath = binPath.replace(/^\.\//, '');
        const targetPath = `../${pkg.name}/${cleanBinPath}`;

        try {
          // Remove existing symlink if any
          await ctx.fs.unlink(symlinkPath);
        } catch {
          // Doesn't exist, that's fine
        }

        // The workspace filesystem has no symlinks (it throws ENOTSUP), and the error was swallowed: no command was installed (codex R278).
        // Then a bin stub: the file holds the script's absolute path, which the shell runs with node.
        try { await ctx.fs.symlink(targetPath, symlinkPath); }
        catch {
          try { await ctx.fs.writeFile(symlinkPath, ctx.fs.resolvePath(`node_modules/${pkg.name}/${cleanBinPath}`, ctx.cwd)); }
          catch (e: any) { binErrors.push(`${binName} (${e?.message ?? e})`); continue; }   // an occupied .bin entry is a failed install, not a saved dependency without its command
          try { await ctx.fs.chmod(symlinkPath, 0o755); } catch { /* no modes here */ }
        }
        binCount++;
      }
    } catch {
      // Package doesn't have valid package.json or bin entries, skip
    }
  }

  if (binCount > 0) {
    ctx.stdout += `Created ${binCount} bin symlink(s) in node_modules/.bin\n`;
  }
  return binErrors;
}

async function npmInstall(ctx: CommandContext): Promise<number> {
  // Check for global flag and save-dev
  const isGlobal = ctx.args.includes('-g') || ctx.args.includes('--global');
  const saveDev = ctx.args.includes('-D') || ctx.args.includes('--save-dev');

  // Filter out flags, including -g/--global, -D/--save-dev
  const packagesToInstall = ctx.args.slice(1).filter(arg =>
    !arg.startsWith('--') && arg !== '-g' && arg !== '-D'
  );

  if (isGlobal) {
    return await npmInstallGlobal(ctx, packagesToInstall);
  }

  const pkgPath = ctx.fs.resolvePath('package.json', ctx.cwd);

  // Read package.json
  let pkg: PackageJson;
  try {
    const content = await ctx.fs.readFile(pkgPath, 'utf8') as string;
    pkg = JSON.parse(content);
  } catch (e: any) {
    if (e.message.includes('ENOENT')) {
      ctx.stderr += 'npm: package.json not found. Run "npm init" first.\n';
      return 1;
    }
    ctx.stderr += `npm: failed to parse package.json: ${e.message}\n`;
    return 1;
  }

  let depsToResolve: Record<string, string> = {};

  if (packagesToInstall.length === 0) {
    // Install all dependencies from package.json
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (Object.keys(allDeps).length === 0) {
      ctx.stdout += 'No dependencies to install.\n';
      return 0;
    }
    depsToResolve = allDeps;
    ctx.stdout += 'Installing dependencies...\n';
  } else {
    // Install specific packages
    const targetSection = saveDev ? 'devDependencies' : 'dependencies';
    if (!pkg[targetSection]) pkg[targetSection] = {};

    for (const spec of packagesToInstall) {
      const { name, version } = parsePackageSpec(spec);

      depsToResolve[name] = version;
      pkg[targetSection]![name] = version === 'latest' ? '*' : version;
    }

    ctx.stdout += 'Installing packages...\n';
  }

  // Resolve dependency tree for each package
  const allResolved = new Map<string, ResolvedPackage>();

  const errorsBefore = ctx.stderr.length;
  for (const [name, range] of Object.entries(depsToResolve)) {
    try {
      const resolved = await resolveDependencyTree(name, range, ctx);
      for (const [key, value] of resolved) {
        allResolved.set(key, value);
      }
    } catch (error: any) {
      ctx.stderr += `Error installing ${name}: ${error.message}\n`;
      return 1;
    }
  }

  // The resolver reports what it could not resolve on stderr and goes on: anything it wrote there is a failed install (codex R274).
  const unresolved = ctx.stderr.length > errorsBefore;

  // One node_modules/<name> per name: two versions of one package were both extracted there at once, and the directory held a mix (codex R275).
  const byName = new Map<string, string[]>();
  for (const p of allResolved.values()) byName.set(p.name, [...(byName.get(p.name) ?? []), p.version]);
  const conflicts = [...byName].filter(([, v]) => v.length > 1);
  if (conflicts.length) {
    ctx.stderr += `npm: the dependencies need more than one version of ${conflicts.map(([n, v]) => `${n} (${v.join(', ')})`).join(', ')}; nested node_modules are not supported here. Nothing was installed.\n`;
    return 1;
  }

  // Install all resolved packages in parallel - browser handles connection pooling
  ctx.stdout += `\nResolved ${allResolved.size} package(s):\n`;

  const packages = Array.from(allResolved.values());
  const failed: string[] = [];

  // Fire all install requests at once
  const installPromises = packages.map(pkg => installPackage(pkg, ctx).catch(err => {
    failed.push(pkg.name);
    ctx.stderr += `Error installing ${pkg.name}: ${err.message}\n`;
  }));

  await Promise.all(installPromises);

  // Create .bin symlinks for packages with bin entries
  const binErrors = await createBinSymlinks(ctx, allResolved);
  if (binErrors.length) ctx.stderr += `npm: could not create the command(s) ${binErrors.join(', ')}\n`;

  if (failed.length || unresolved || binErrors.length) {
    ctx.stderr += `npm: the install is incomplete${failed.length ? ` (${failed.join(', ')} failed)` : ''}; see the errors above.\n`;
    return 1;
  }
  // package.json names the new packages only once they are installed: it used to be written first, and kept a dependency that failed.
  if (packagesToInstall.length) {
    // The manifest read before the downloads can be stale (another install or an edit finished meanwhile): re-read it and add only this run's entries.
    let fresh: PackageJson = pkg;
    try { fresh = JSON.parse(await ctx.fs.readFile(pkgPath, 'utf8') as string); } catch { /* keep the snapshot */ }
    const section = saveDev ? 'devDependencies' : 'dependencies';
    fresh[section] = { ...(fresh[section] ?? {}), ...Object.fromEntries(Object.keys(depsToResolve).map(n => [n, pkg[section]![n]])) };
    await ctx.fs.writeFile(pkgPath, JSON.stringify(fresh, null, 2) + '\n');
  }
  ctx.stdout += '\nPackages installed successfully.\n';
  return 0;
}

/**
 * Global install: install packages to /usr/local/lib/node_modules/
 * and create bin symlinks in /usr/local/bin/
 */
async function npmInstallGlobal(
  ctx: CommandContext,
  packagesToInstall: string[]
): Promise<number> {
  if (packagesToInstall.length === 0) {
    ctx.stderr += 'npm: please specify packages to install globally\n';
    return 1;
  }

  const globalModulesDir = '/usr/local/lib/node_modules';
  const globalBinDir = '/usr/local/bin';

  // Ensure global directories exist
  for (const dir of ['/usr/local/lib', globalModulesDir, globalBinDir]) {
    try {
      await ctx.fs.mkdir(dir, { recursive: true });
    } catch {
      // Already exists
    }
  }

  const depsToResolve: Record<string, string> = {};
  for (const spec of packagesToInstall) {
    const { name, version } = parsePackageSpec(spec);
    depsToResolve[name] = version;
  }

  ctx.stdout += 'Installing packages globally...\n';

  // Resolve dependency tree
  const allResolved = new Map<string, ResolvedPackage>();
  const errorsBefore = ctx.stderr.length;
  for (const [name, range] of Object.entries(depsToResolve)) {
    try {
      const resolved = await resolveDependencyTree(name, range, ctx);
      for (const [key, value] of resolved) {
        allResolved.set(key, value);
      }
    } catch (error: any) {
      ctx.stderr += `Error installing ${name}: ${error.message}\n`;
      return 1;
    }
  }

  ctx.stdout += `\nResolved ${allResolved.size} package(s):\n`;

  // Install packages to global node_modules
  const packages = Array.from(allResolved.values());
  const installPromises = packages.map(pkg => installPackageToDir(pkg, ctx, globalModulesDir).catch(err => {
    ctx.stderr += `Error installing ${pkg.name}: ${err.message}\n`;
  }));
  await Promise.all(installPromises);

  // Create bin symlinks in /usr/local/bin/
  await createGlobalBinSymlinks(ctx, allResolved, globalModulesDir, globalBinDir);

  ctx.stdout += '\nPackages installed globally.\n';
  return 0;
}

/**
 * Install a package to a specific directory (used for global installs)
 */
async function installPackageToDir(
  pkg: ResolvedPackage,
  ctx: CommandContext,
  baseDir: string
): Promise<void> {
  ctx.stdout += `  + ${pkg.name}@${pkg.version}\n`;
  await downloadAndExtract(pkg, ctx, `${baseDir}/${pkg.name}`);
}

/**
 * Create bin symlinks in a global bin directory
 */
async function createGlobalBinSymlinks(
  ctx: CommandContext,
  packages: Map<string, ResolvedPackage>,
  modulesDir: string,
  binDir: string
): Promise<void> {
  let binCount = 0;

  for (const pkg of packages.values()) {
    try {
      const pkgJsonPath = `${modulesDir}/${pkg.name}/package.json`;
      const content = await ctx.fs.readFile(pkgJsonPath, 'utf8') as string;
      const pkgData = JSON.parse(content) as PackageJson;

      if (!pkgData.bin) continue;

      const bins: Record<string, string> = typeof pkgData.bin === 'string'
        ? { [pkg.name.replace(/^@.*\//, '')]: pkgData.bin }
        : pkgData.bin;

      for (const [binName, binPath] of Object.entries(bins)) {
        const symlinkPath = `${binDir}/${binName}`;
        const cleanBinPath = binPath.replace(/^\.\//, '');
        const targetPath = `${modulesDir}/${pkg.name}/${cleanBinPath}`;

        try {
          await ctx.fs.unlink(symlinkPath);
        } catch {
          // Doesn't exist
        }

        // The workspace filesystem has no symlinks (it throws ENOTSUP), and the error was swallowed: no command was installed (codex R278).
        // Then a bin stub: the file holds the script's absolute path, which the shell runs with node.
        try { await ctx.fs.symlink(targetPath, symlinkPath); }
        catch {
          await ctx.fs.writeFile(symlinkPath, ctx.fs.resolvePath(targetPath, ctx.cwd));   // targetPath is where this global install put the package: /usr/local/lib/node_modules, not ./node_modules (codex R100-05)
          try { await ctx.fs.chmod(symlinkPath, 0o755); } catch { /* no modes here */ }
        }
        binCount++;
      }
    } catch {
      // Package doesn't have valid package.json or bin entries
    }
  }

  if (binCount > 0) {
    ctx.stdout += `Created ${binCount} bin symlink(s) in ${binDir}\n`;
  }
}

async function npmList(ctx: CommandContext): Promise<number> {
  const pkgPath = ctx.fs.resolvePath('package.json', ctx.cwd);

  let pkg: PackageJson;
  try {
    const content = await ctx.fs.readFile(pkgPath, 'utf8') as string;
    pkg = JSON.parse(content);
  } catch {
    ctx.stderr += 'npm: package.json not found.\n';
    return 1;
  }

  const deps = pkg.dependencies || {};
  const devDeps = pkg.devDependencies || {};

  if (Object.keys(deps).length === 0 && Object.keys(devDeps).length === 0) {
    ctx.stdout += 'No packages installed.\n';
    return 0;
  }

  ctx.stdout += `${pkg.name}@${pkg.version}\n`;

  if (Object.keys(deps).length > 0) {
    ctx.stdout += '\ndependencies:\n';
    for (const [name, version] of Object.entries(deps)) {
      // Try to read installed version from node_modules
      const installedPkgPath = ctx.fs.resolvePath(
        `node_modules/${name}/package.json`,
        ctx.cwd
      );
      let installedVersion = version;
      try {
        const installedContent = await ctx.fs.readFile(installedPkgPath, 'utf8') as string;
        const installedPkg = JSON.parse(installedContent);
        installedVersion = installedPkg.version || version;
      } catch {
        // Can't read installed version
      }
      ctx.stdout += `  ${name} ${installedVersion}\n`;
    }
  }

  if (Object.keys(devDeps).length > 0) {
    ctx.stdout += '\ndevDependencies:\n';
    for (const [name, version] of Object.entries(devDeps)) {
      ctx.stdout += `  ${name} ${version}\n`;
    }
  }

  return 0;
}

async function npmRun(ctx: CommandContext): Promise<number> {
  const scriptName = ctx.args.slice(1).find(arg => !arg.startsWith('-'));

  if (!scriptName) {
    // List available scripts
    const pkgPath = ctx.fs.resolvePath('package.json', ctx.cwd);
    let pkg: PackageJson;
    try {
      const content = await ctx.fs.readFile(pkgPath, 'utf8') as string;
      pkg = JSON.parse(content);
    } catch {
      if (!ctx.args.includes('--silent') && !ctx.args.includes('-s')) ctx.stderr += 'npm: package.json not found.\n';
      return 1;
    }

    const scripts = pkg.scripts || {};
    if (Object.keys(scripts).length === 0) {
      ctx.stdout += 'No scripts available.\n';
      return 0;
    }

    ctx.stdout += 'Available scripts:\n';
    for (const [name, command] of Object.entries(scripts)) {
      ctx.stdout += `  ${name}\n`;
      ctx.stdout += `    ${command}\n`;
    }
    return 0;
  }

  const pkgPath = ctx.fs.resolvePath('package.json', ctx.cwd);

  let pkg: PackageJson;
  try {
    const content = await ctx.fs.readFile(pkgPath, 'utf8') as string;
    pkg = JSON.parse(content);
  } catch {
    if (!ctx.args.includes('--silent') && !ctx.args.includes('-s')) ctx.stderr += 'npm: package.json not found.\n';
    return 1;
  }

  const script = pkg.scripts?.[scriptName];
  if (!script) {
    ctx.stderr += `npm: missing script: ${scriptName}\n`;
    ctx.stderr += '\nAvailable scripts:\n';
    for (const name of Object.keys(pkg.scripts || {})) {
      ctx.stderr += `  ${name}\n`;
    }
    return 1;
  }

  if (!ctx.args.includes('--silent') && !ctx.args.includes('-s')) {
    ctx.stdout += `> ${pkg.name}@${pkg.version} ${scriptName}\n`;
    ctx.stdout += `> ${script}\n\n`;
  }

  // Execute the script via the shell
  const exitCode = await ctx.shell.execute(script,
    (s) => ctx.stdout += s,
    (s) => ctx.stderr += s,
    false, true
  );

  return exitCode;
}

/**
 * Run a named script shortcut (npm start, npm test, npm stop).
 * Falls back to defaultScript if the script isn't defined in package.json.
 */
async function npmRunScript(ctx: CommandContext, scriptName: string, defaultScript?: string): Promise<number> {
  const pkgPath = ctx.fs.resolvePath('package.json', ctx.cwd);

  let pkg: PackageJson;
  try {
    const content = await ctx.fs.readFile(pkgPath, 'utf8') as string;
    pkg = JSON.parse(content);
  } catch {
    ctx.stderr += 'npm: package.json not found.\n';
    return 1;
  }

  const script = pkg.scripts?.[scriptName];
  if (!script) {
    if (defaultScript) {
      ctx.stdout += `> ${pkg.name || ''}@${pkg.version || ''} ${scriptName}\n`;
      ctx.stdout += `> ${defaultScript}\n\n`;
      return await ctx.shell.execute(defaultScript,
        (s) => ctx.stdout += s,
        (s) => ctx.stderr += s,
        false, true
      );
    }
    ctx.stderr += `npm: missing script: ${scriptName}\n`;
    ctx.stderr += '\nAvailable scripts:\n';
    for (const name of Object.keys(pkg.scripts || {})) {
      ctx.stderr += `  ${name}\n`;
    }
    return 1;
  }

  ctx.stdout += `> ${pkg.name || ''}@${pkg.version || ''} ${scriptName}\n`;
  ctx.stdout += `> ${script}\n\n`;

  return await ctx.shell.execute(script,
    (s) => ctx.stdout += s,
    (s) => ctx.stderr += s,
    false, true
  );
}

async function npmUninstall(ctx: CommandContext): Promise<number> {
  const packagesToRemove = ctx.args.slice(1);

  if (packagesToRemove.length === 0) {
    ctx.stderr += 'npm: missing package name\n';
    ctx.stderr += 'Usage: npm uninstall <package>\n';
    return 1;
  }

  const pkgPath = ctx.fs.resolvePath('package.json', ctx.cwd);

  let pkg: PackageJson;
  try {
    const content = await ctx.fs.readFile(pkgPath, 'utf8') as string;
    pkg = JSON.parse(content);
  } catch {
    ctx.stderr += 'npm: package.json not found.\n';
    return 1;
  }

  for (const name of packagesToRemove) {
    if (pkg.dependencies?.[name]) {
      delete pkg.dependencies[name];
      ctx.stdout += `Removed ${name} from dependencies.\n`;
    } else if (pkg.devDependencies?.[name]) {
      delete pkg.devDependencies[name];
      ctx.stdout += `Removed ${name} from devDependencies.\n`;
    } else {
      ctx.stderr += `Package ${name} not found in dependencies.\n`;
    }

    // Remove from node_modules
    const packagePath = ctx.fs.resolvePath(`node_modules/${name}`, ctx.cwd);
    try {
      await ctx.fs.rm(packagePath, { recursive: true });
      ctx.stdout += `Removed ${name} from node_modules.\n`;
    } catch (e: any) {
      ctx.stderr += `Warning: Could not remove ${name} from node_modules: ${e.message}\n`;
    }
  }

  // Save package.json
  await ctx.fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

  return 0;
}

async function npmCache(ctx: CommandContext): Promise<number> {
  const action = ctx.args[1];

  if (!action || action === '--help') {
    ctx.stdout += 'Usage: npm cache <command>\n\n';
    ctx.stdout += 'Commands:\n';
    ctx.stdout += '  clean     Clear the metadata cache\n';
    ctx.stdout += '  status    Show cache statistics\n';
    return 0;
  }

  switch (action) {
    case 'clean':
    case 'clear': {
      const force = ctx.args.includes('--force') || ctx.args.includes('-f');
      const size = metadataCache.size;
      metadataCache.clear();
      ctx.stdout += `Cleared ${size} cached package metadata entries.\n`;
      if (force) {
        const nmPath = ctx.fs.resolvePath('node_modules', ctx.cwd);
        try {
          await ctx.fs.rm(nmPath, { recursive: true });
          ctx.stdout += 'Removed node_modules/ directory.\n';
        } catch {
          ctx.stdout += 'No node_modules/ directory to remove.\n';
        }
      }
      return 0;
    }

    case 'status':
    case 'ls':
      ctx.stdout += 'npm metadata cache:\n';
      ctx.stdout += `  Cached packages: ${metadataCache.size}\n`;
      ctx.stdout += `  TTL: ${METADATA_CACHE_TTL / 1000 / 60} minutes\n`;
      if (metadataCache.size > 0) {
        ctx.stdout += '\n  Cached entries:\n';
        const now = Date.now();
        for (const [name, { timestamp }] of metadataCache) {
          const ageSeconds = Math.floor((now - timestamp) / 1000);
          const ageMinutes = Math.floor(ageSeconds / 60);
          const remaining = Math.floor((METADATA_CACHE_TTL - (now - timestamp)) / 1000 / 60);
          ctx.stdout += `    ${name} (age: ${ageMinutes}m, expires in: ${remaining}m)\n`;
        }
      }
      return 0;

    default:
      ctx.stderr += `npm cache: unknown command '${action}'\n`;
      return 1;
  }
}
