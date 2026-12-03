import { describe, it, expect } from 'vitest';
import { openOrca, openSystemBrowser, ORCA_BIN } from './open.ts';
import { testDeps, makeSpawnSync, okSync, failSync } from './test-helpers.ts';

const ORCA_URL = 'http://127.0.0.1:4321/#/read?file=C%3A%5Cwork%5CREADME.md&wpm=500';

describe('openOrca', () => {
  it('зовёт orca tab create --url <u> --split right --json', () => {
    const ss = makeSpawnSync([okSync('{"ok":true}')]);
    const deps = testDeps({ spawnSync: ss.spawnSync });
    expect(openOrca(ORCA_URL, deps)).toBe(true);
    expect(ss.calls).toHaveLength(1);
    expect(ss.calls[0]!.command).toBe(ORCA_BIN);
    expect(ss.calls[0]!.args).toEqual(['tab', 'create', '--url', ORCA_URL, '--split', 'right', '--json']);
    expect(deps.errLines).toEqual([]);
  });

  it('exit 0, но ok:false → false, и сообщаем почему', () => {
    const ss = makeSpawnSync([okSync('{"ok":false,"error":"no browser window"}')]);
    const deps = testDeps({ spawnSync: ss.spawnSync });
    expect(openOrca(ORCA_URL, deps)).toBe(false);
    expect(deps.errLines.join('\n')).toMatch(/no browser window/);
  });

  it('exit 0, а stdout не JSON → false', () => {
    const ss = makeSpawnSync([okSync('не знаю что это')]);
    const deps = testDeps({ spawnSync: ss.spawnSync });
    expect(openOrca(ORCA_URL, deps)).toBe(false);
    expect(deps.errLines.join('\n')).toMatch(/orca/i);
  });

  it('orca не установлен (spawnSync error) → false, без исключения', () => {
    const ss = makeSpawnSync([{ status: null, stdout: '', stderr: '', error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }]);
    const deps = testDeps({ spawnSync: ss.spawnSync });
    expect(openOrca(ORCA_URL, deps)).toBe(false);
    expect(deps.errLines.join('\n')).toMatch(/ENOENT/);
  });

  it('ненулевой код → false, stderr orca попадает в вывод', () => {
    const ss = makeSpawnSync([failSync('orca: not running')]);
    const deps = testDeps({ spawnSync: ss.spawnSync });
    expect(openOrca(ORCA_URL, deps)).toBe(false);
    expect(deps.errLines.join('\n')).toMatch(/not running/);
  });

  it('spawnSync кидает исключение → false, CLI не падает', () => {
    const deps = testDeps({
      spawnSync: () => {
        throw new Error('spawnSync EINVAL');
      },
    });
    expect(openOrca(ORCA_URL, deps)).toBe(false);
    expect(deps.errLines.join('\n')).toMatch(/EINVAL/);
  });
});

describe('openSystemBrowser', () => {
  it('win32: cmd /c start "" "<url>" кавычки держат & в URL', () => {
    const ss = makeSpawnSync([okSync('')]);
    const deps = testDeps({ platform: 'win32', spawnSync: ss.spawnSync });
    expect(openSystemBrowser(ORCA_URL, deps)).toBe(true);
    expect(ss.calls[0]!.command).toBe('cmd');
    expect(ss.calls[0]!.args).toEqual(['/d', '/s', '/c', 'start', '""', `"${ORCA_URL}"`]);
    expect(ss.calls[0]!.opts).toMatchObject({ windowsVerbatimArguments: true });
  });

  it('darwin: open <url>', () => {
    const ss = makeSpawnSync([okSync('')]);
    const deps = testDeps({ platform: 'darwin', spawnSync: ss.spawnSync });
    expect(openSystemBrowser(ORCA_URL, deps)).toBe(true);
    expect(ss.calls[0]).toEqual({ command: 'open', args: [ORCA_URL], opts: {} });
  });

  it('linux: xdg-open <url>', () => {
    const ss = makeSpawnSync([okSync('')]);
    const deps = testDeps({ platform: 'linux', spawnSync: ss.spawnSync });
    expect(openSystemBrowser(ORCA_URL, deps)).toBe(true);
    expect(ss.calls[0]!.command).toBe('xdg-open');
    expect(ss.calls[0]!.args).toEqual([ORCA_URL]);
  });

  it('браузер не открылся → false с диагностикой', () => {
    const ss = makeSpawnSync([failSync('No protocol specified')]);
    const deps = testDeps({ platform: 'linux', spawnSync: ss.spawnSync });
    expect(openSystemBrowser(ORCA_URL, deps)).toBe(false);
    expect(deps.errLines.join('\n')).toMatch(/No protocol specified/);
  });

  it('xdg-open кидает → false, CLI не падает', () => {
    const deps = testDeps({
      platform: 'linux',
      spawnSync: () => {
        throw new Error('ENOENT xdg-open');
      },
    });
    expect(openSystemBrowser(ORCA_URL, deps)).toBe(false);
    expect(deps.errLines.join('\n')).toMatch(/ENOENT xdg-open/);
  });
});
