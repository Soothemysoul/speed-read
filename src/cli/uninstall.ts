import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isDisabled, setDisabled } from '../server/daemon.ts';
import { withActivationLock } from './activation.ts';
import type { CliDeps } from './deps.ts';
import { stopServer } from './ensure.ts';
import { prepareRemoveAgentSkills } from './setup.ts';

const bin = 'dist/cli/index.js';
const run = promisify(execFile);

async function npm(deps: CliDeps, args: string[], prefix?: string): Promise<string> {
  const env = { ...deps.env };
  if (prefix !== undefined) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'npm_config_prefix') delete env[key];
    }
    env.npm_config_prefix = prefix;
  }
  const options = { env, cwd: deps.cwd, windowsHide: true };
  if (deps.platform === 'win32') {
    const cli = path.join(path.dirname(deps.nodePath), 'node_modules/npm/bin/npm-cli.js');
    if (fs.existsSync(cli)) return (await run(deps.nodePath, [cli, ...args], options)).stdout.trim();
    // Alternative Node distributions may provide only an npm.cmd shim on PATH.
    // Prefixes are passed via env; only fixed arguments reach the shell.
    return (await run('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], options)).stdout.trim();
  }
  return (await run('npm', args, options)).stdout.trim();
}

function inferPrefix(entry: string, windows: boolean): string | undefined {
  if (!windows && path.basename(entry) === 'sr' && path.basename(path.dirname(entry)) === 'bin') {
    return path.resolve(entry, '../..');
  }
  const packageDir = path.resolve(entry, '../../..');
  const modules = path.dirname(packageDir);
  if (path.basename(packageDir) === 'speed-read' && path.basename(modules) === 'node_modules') {
    if (windows) return path.dirname(modules);
    if (path.basename(path.dirname(modules)) === 'lib') return path.resolve(modules, '../..');
  }
  return undefined;
}

// npm removes the bin paths named in the manifest, even when a user has
// replaced one since installation. Check each existing launcher first.
function checkBins(prefix: string, target: string, windows: boolean): void {
  const directory = windows ? prefix : path.join(prefix, 'bin');
  let found = false;
  for (const name of windows ? ['sr', 'sr.cmd', 'sr.ps1'] : ['sr']) {
    const launcher = path.join(directory, name);
    const stat = fs.lstatSync(launcher, { throwIfNoEntry: false });
    if (!stat) continue;
    let dest: string | undefined;
    if (stat.isSymbolicLink()) {
      dest = fs.realpathSync(launcher);
    } else if (windows && stat.isFile()) {
      const contents = fs.readFileSync(launcher, 'utf8');
      const re = name === 'sr.cmd' ? /"%(?:~dp0|dp0%)\\([^"]+)"\s+%\*/i :
        name === 'sr.ps1' ? /"\$basedir\/([^"]+)"\s+\$args/i : /"\$basedir\/([^"]+)"\s+"\$@"/;
      const relative = re.exec(contents)?.[1];
      if (relative) dest = path.resolve(directory, relative);
    }
    if (!dest || fs.realpathSync(dest) !== target) {
      throw new Error(`Unrecognized launcher: ${launcher}. Check the npm prefix before uninstalling.`);
    }
    found = true;
  }
  if (!found) throw new Error(`No global npm launcher for Speed Read at ${directory}.`);
}

async function locateInstall(deps: CliDeps, explicitPrefix?: string) {
  const windows = deps.platform === 'win32';
  const entry = path.resolve(process.argv[1]);
  const inferred = inferPrefix(entry, windows);
  const requested = explicitPrefix === undefined ? inferred : path.resolve(deps.cwd, explicitPrefix);
  const modules = await npm(deps, ['root', '--global'], requested);
  if (!path.isAbsolute(modules)) throw new Error('npm root --global did not return an absolute path.');
  const prefix = path.resolve(modules, windows ? '..' : '../..');
  if ((inferred && fs.realpathSync(inferred) !== fs.realpathSync(prefix)) ||
      (requested && fs.realpathSync(requested) !== fs.realpathSync(prefix))) {
    throw new Error(`npm prefix ${prefix} does not match the invoking CLI.`);
  }
  const directory = path.join(modules, 'speed-read');
  const installed = path.join(directory, bin);
  const ownEntry = fileURLToPath(new URL('./index.js', import.meta.url));
  if (!fs.existsSync(installed) || !fs.existsSync(ownEntry) ||
      fs.realpathSync(installed) !== fs.realpathSync(ownEntry) || fs.realpathSync(installed) !== fs.realpathSync(entry)) {
    throw new Error(`This CLI is not the global npm installation at ${prefix}. Run the installed sr or specify its --prefix.`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (manifest.name !== 'speed-read' || manifest.bin?.sr !== bin || Object.keys(manifest.bin).length !== 1 || manifest.man) {
    throw new Error(`Unrecognized npm package or launchers at ${directory}.`);
  }
  checkBins(prefix, fs.realpathSync(installed), windows);
  return { prefix, directory };
}

export async function runUninstall(deps: CliDeps, prefix?: string): Promise<number> {
  let removed = false;
  try {
    const install = await locateInstall(deps, prefix);
    await withActivationLock(deps, async () => {
      const removeSkills = prepareRemoveAgentSkills(deps);
      const previouslyDisabled = isDisabled(deps.home);
      try {
        await setDisabled(deps.home, true);
        const stopped = await stopServer(deps);
        if (stopped.status === 'failed') throw new Error(stopped.message);
        await npm(deps, ['uninstall', '--global', '--ignore-scripts', '--no-audit', '--no-fund', 'speed-read'], install.prefix);
        if (fs.lstatSync(install.directory, { throwIfNoEntry: false })) {
          throw new Error(`npm left the installation at ${install.directory}.`);
        }
        removed = true;
        removeSkills();
      } finally {
        if (removed || !previouslyDisabled) await setDisabled(deps.home, false);
      }
    });
    deps.stdout(`Speed Read uninstalled from ${install.prefix}. Library and settings: ${deps.home}`);
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    deps.stderr(`sr: ${removed ? 'npm removed Speed Read. Cleanup incomplete. ' : ''}${detail}`);
    return 1;
  }
}
