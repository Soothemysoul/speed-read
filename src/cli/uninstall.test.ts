import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

// Keep the fixture under node_modules so the isolated CLI can resolve the
// checkout's dependencies without installing anything from the network.
const root = path.resolve(import.meta.dirname, '../..');
let build: string;
let fixture: string;
let checkout: string;
let prefix: string;
let state: string;
let profile: string;
let env: NodeJS.ProcessEnv;
let installedEntry: string;
let installedPackage: string;

beforeAll(() => {
  build = fs.mkdtempSync(path.join(root, 'node_modules', '.sr-uninstall-build-'));
  const result = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.cli.json',
    '--outDir', build], { cwd: root, encoding: 'utf8' });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
afterAll(() => fs.rmSync(build, { recursive: true, force: true }));

function runNode(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, args, { cwd: fixture, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20_000 });
}

function install(linked = false) {
  const npm = process.env.npm_execpath;
  const args = ['install', '--global', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--prefix', prefix, linked ? '--no-install-links' : '--install-links', checkout];
  const result = npm ? runNode([npm, ...args]) :
    process.platform === 'win32' ? runNode([path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args]) :
      spawnSync('npm', args, { cwd: fixture, env, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(root, 'node_modules', '.sr-uninstall-'));
  checkout = path.join(fixture, 'checkout');
  prefix = path.join(fixture, 'custom prefix & cli');
  state = path.join(fixture, 'settings');
  profile = path.join(fixture, 'profile');
  env = { ...process.env, HOME: profile, USERPROFILE: profile, CODEX_HOME: path.join(profile, '.agents'),
    CLAUDE_CONFIG_DIR: path.join(profile, '.claude'), OPENCODE_CONFIG_DIR: path.join(profile, 'opencode'),
    PI_CODING_AGENT_DIR: path.join(profile, 'pi'), SPEEDREAD_HOME: state,
    npm_config_cache: path.join(fixture, 'npm-cache'), npm_config_userconfig: path.join(fixture, '.npmrc') };
  installedEntry = process.platform === 'win32' ? path.join(prefix, 'node_modules/speed-read/dist/cli/index.js') :
    path.join(prefix, 'bin/sr');
  installedPackage = path.join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules', 'speed-read');
  fs.cpSync(build, path.join(checkout, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({
    name: 'speed-read', version: '1.0.0', type: 'module', bin: { sr: 'dist/cli/index.js' },
  }));
  fs.cpSync(path.join(root, 'skills'), path.join(checkout, 'skills'), { recursive: true });
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'library.json'), 'personal library');
});

afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

it.each([false, true])('uninstalls a custom npm prefix, preserves documents and checkout (link=%s)', (linked) => {
  install(linked);
  expect(fs.lstatSync(installedPackage).isSymbolicLink()).toBe(linked);
  const setup = runNode([installedEntry, 'setup', '--agent', 'codex']);
  expect(setup.status, setup.stderr).toBe(0);
  const skill = path.join(profile, '.agents/skills/speed-read-inbox/SKILL.md');
  expect(fs.existsSync(skill)).toBe(true);
  const result = runNode([installedEntry, 'uninstall']);
  expect(result.status, result.stderr).toBe(0);
  expect(fs.existsSync(installedEntry)).toBe(false);
  expect(fs.lstatSync(installedPackage, { throwIfNoEntry: false })).toBeUndefined();
  expect(fs.existsSync(skill)).toBe(false);
  expect(fs.existsSync(path.join(state, 'disabled'))).toBe(false);
  expect(fs.readFileSync(path.join(state, 'library.json'), 'utf8')).toBe('personal library');
  expect(fs.existsSync(path.join(checkout, 'dist/cli/index.js'))).toBe(true);
}, 30_000);

it('rejects a checkout targeting another global installation before touching the reader or skill', () => {
  install();
  expect(runNode([installedEntry, 'setup', '--agent', 'codex']).status).toBe(0);
  const result = runNode([path.join(checkout, 'dist/cli/index.js'), 'uninstall', '--prefix', prefix]);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/npm|prefix/i);
  expect(fs.existsSync(installedEntry)).toBe(true);
  expect(fs.existsSync(path.join(profile, '.agents/skills/speed-read-inbox/SKILL.md'))).toBe(true);
  expect(fs.existsSync(path.join(state, 'disabled'))).toBe(false);
}, 30_000);

it('preserves a replacement launcher before asking npm to remove anything', () => {
  install();
  const launcher = path.join(prefix, process.platform === 'win32' ? 'sr.cmd' : 'bin/sr');
  fs.unlinkSync(launcher);
  fs.writeFileSync(launcher, 'my other command');
  const result = runNode([path.join(installedPackage, 'dist/cli/index.js'), 'uninstall']);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(launcher);
  expect(fs.readFileSync(launcher, 'utf8')).toBe('my other command');
  expect(fs.existsSync(installedPackage)).toBe(true);
}, 30_000);

it('keeps installed skills and restores activation when npm cannot remove the package', () => {
  install();
  const setup = runNode([installedEntry, 'setup', '--agent', 'codex']);
  expect(setup.status, setup.stderr).toBe(0);
  const result = runNode([installedEntry, 'uninstall'], { npm_config_dry_run: 'true' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(installedPackage);
  expect(fs.existsSync(installedPackage)).toBe(true);
  expect(fs.existsSync(path.join(profile, '.agents/skills/speed-read-inbox/SKILL.md'))).toBe(true);
  expect(fs.existsSync(path.join(state, 'disabled'))).toBe(false);
}, 30_000);

it('reports when npm already removed the CLI but cleanup still needs attention', () => {
  install();
  const setup = runNode([installedEntry, 'setup', '--agent', 'codex']);
  expect(setup.status, setup.stderr).toBe(0);
  const skill = path.join(profile, '.agents/skills/speed-read-inbox/SKILL.md');
  const simulateError = path.join(fixture, 'deny-skill-removal.cjs');
  fs.writeFileSync(simulateError, [
    "const fs = require('node:fs');",
    'const unlink = fs.unlinkSync;',
    'fs.unlinkSync = file => {',
    "  if (file === process.env.TEST_SKILL_PATH) throw new Error('EACCES: ' + file);",
    '  return unlink(file);',
    '};',
  ].join('\n'));
  const result = runNode(['--require', simulateError, installedEntry, 'uninstall'], { TEST_SKILL_PATH: skill });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/npm removed Speed Read\. Cleanup incomplete/i);
  expect(result.stderr).toContain(skill);
  expect(fs.existsSync(installedEntry)).toBe(false);
  expect(fs.existsSync(skill)).toBe(true);
}, 30_000);
