import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main, readUrl, humanAgo, formatRecent } from './index.ts';
import type { CliDeps } from './deps.ts';
import { testDeps, putState, healthBody, makeSpawnSync, okSync, failSync, makeHome, makeFetch, makeSpawn, makeChild, throwFetch } from './test-helpers.ts';

/** Реальный документ на диске + deps с cwd рядом с ним. */
function makeDoc(name = 'README.md', content = '# Заголовок\n\nТекст.\n'): { file: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-doc-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return { file, dir };
}

/** deps: живой демон в state, orca открывает вкладку. */
function happy(over: Parameters<typeof testDeps>[0] = {}) {
  const deps0 = testDeps(over);
  putState(deps0.home, { port: 4321, pid: 999 });
  const ss = makeSpawnSync([okSync('{"ok":true}')]);
  const f = makeFetch((url) =>
    url.endsWith('/api/recent') ? { ok: true, status: 200, json: async () => [] } : healthBody(999),
  );
  return { ...deps0, deps: { ...deps0, spawnSync: ss.spawnSync, fetch: f.fetch }, ss, f };
}

describe('readUrl', () => {
  it('file= в процент-кодировке, без wpm/flow', () => {
    expect(readUrl('http://127.0.0.1:4321', 'C:\\work\\a b.md')).toBe(
      'http://127.0.0.1:4321/#/read?file=C%3A%5Cwork%5Ca%20b.md',
    );
  });

  it('флаги уходят в тот же query', () => {
    expect(readUrl('http://127.0.0.1:1', '/x.md', { wpm: 300, flow: true })).toBe(
      'http://127.0.0.1:1/#/read?file=%2Fx.md&wpm=300&flow=1',
    );
  });

  it('--adapt → adapt=1 в хвосте query (plan 4)', () => {
    expect(readUrl('http://127.0.0.1:1', '/x.md', { adapt: true })).toBe(
      'http://127.0.0.1:1/#/read?file=%2Fx.md&adapt=1',
    );
    expect(readUrl('http://127.0.0.1:1', '/x.md', { wpm: 300, flow: true, adapt: true })).toBe(
      'http://127.0.0.1:1/#/read?file=%2Fx.md&wpm=300&flow=1&adapt=1',
    );
    expect(readUrl('http://127.0.0.1:1', '/x.md', {})).not.toContain('adapt');
  });
});

describe('humanAgo / formatRecent', () => {
  const now = 1_767_000_000_000;
  it('свежее минуты — «только что»', () => {
    expect(humanAgo(now - 30_000, now)).toBe('только что');
  });
  it('минуты, часы, дни', () => {
    expect(humanAgo(now - 5 * 60_000, now)).toBe('5 мин назад');
    expect(humanAgo(now - 3 * 3_600_000, now)).toBe('3 ч назад');
    expect(humanAgo(now - 2 * 86_400_000, now)).toBe('2 дн назад');
  });
  it('старше недели — дата-время вместо «давно»', () => {
    expect(humanAgo(now - 40 * 86_400_000, now)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });
  it('будущее значение не даёт отрицательного возраста', () => {
    expect(humanAgo(now + 10_000, now)).toBe('только что');
  });
  it('пустой список — одна строка, а не пустой вывод', () => {
    expect(formatRecent([], now)).toEqual(['пока ничего не читано']);
  });
  it('строки: время + путь', () => {
    const rows = [
      { path: 'C:\\a.md', mtimeMs: 1, lastOpened: now - 600_000 },
      { path: 'C:\\b.md', mtimeMs: 1, lastOpened: now - 7_200_000 },
    ];
    const out = formatRecent(rows, now);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/10 мин назад\s+C:\\a\.md/);
    expect(out[1]).toMatch(/2 ч назад\s+C:\\b\.md/);
  });
});

describe('sr <file>', () => {
  it('валидирует, поднимает демон и зовёт orca --split right с URL', async () => {
    const { file, dir } = makeDoc();
    const { deps, ss } = happy({ cwd: dir });

    const code = await main(['README.md'], deps);
    expect(code).toBe(0);
    expect(ss.calls).toHaveLength(1);
    expect(ss.calls[0]!.args).toEqual([
      'tab',
      'create',
      '--url',
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}`,
      '--split',
      'right',
      '--json',
    ]);
    expect(deps.lines).toEqual([]); // вкладка открылась — терминал не шумим
    expect(deps.errLines).toEqual([]);
  });

  it('--wpm и --no-pause-headings попадают в URL', async () => {
    const { file, dir } = makeDoc();
    const { deps, ss } = happy({ cwd: dir });

    await main(['--wpm', '300', '--no-pause-headings', 'README.md'], deps);
    expect(ss.calls[0]!.args[3]).toBe(
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}&wpm=300&flow=1`,
    );
  });

  it('--url-only: URL в stdout, orca не дёргается', async () => {
    const { dir } = makeDoc();
    const { deps, ss } = happy({ cwd: dir });

    expect(await main(['--url-only', 'README.md'], deps)).toBe(0);
    expect(deps.lines).toEqual([`http://127.0.0.1:4321/#/read?file=${encodeURIComponent(path.join(dir, 'README.md'))}`]);
    expect(ss.calls).toEqual([]);
  });

  it('--adapt попадает в URL (plan 4 T4)', async () => {
    const { file, dir } = makeDoc();
    const { deps, ss } = happy({ cwd: dir });

    expect(await main(['--adapt', 'README.md'], deps)).toBe(0);
    expect(ss.calls[0]!.args[3]).toBe(
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}&adapt=1`,
    );
  });

  it('--url-only + --adapt: URL с adapt=1 в stdout; --adapt без файла — штатная «нужен файл»', async () => {
    const { dir } = makeDoc();
    const { deps, ss } = happy({ cwd: dir });

    expect(await main(['--url-only', '--adapt', 'README.md'], deps)).toBe(0);
    expect(deps.lines).toEqual([
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(path.join(dir, 'README.md'))}&adapt=1`,
    ]);
    expect(ss.calls).toEqual([]);

    const t = happy({ cwd: dir }); // флаг без аргумента-файла парсится ок, дальше — общий фолбэк
    expect(await main(['--adapt'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/файл/);
  });

  it('не markdown → exit 1, до сети не доходит', async () => {
    const { dir } = makeDoc('notes.txt', 'просто текст\n');
    const { deps, f } = happy({ cwd: dir });
    fs.writeFileSync(path.join(dir, 'evil.exe'), 'binary');

    expect(await main(['evil.exe'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/\.md/);
    expect(f.urls).toEqual([]);
  });

  it('.txt читается как markdown', async () => {
    const { dir } = makeDoc('notes.txt', 'просто текст\n');
    const { deps } = happy({ cwd: dir });
    expect(await main(['notes.txt'], deps)).toBe(0);
  });

  it('несуществующий файл → exit 1 «не найден»', async () => {
    const { dir } = makeDoc();
    const { deps } = happy({ cwd: dir });
    expect(await main(['no-such.md'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/не найден/i);
  });

  it('каталог вместо файла → exit 1', async () => {
    const { dir } = makeDoc();
    const { deps } = happy({ cwd: dir });
    expect(await main([dir], deps)).toBe(1);
  });

  it('файл больше 2 МБ → exit 1', async () => {
    const { dir } = makeDoc();
    fs.writeFileSync(path.join(dir, 'big.md'), Buffer.alloc(2_097_153, 0x61));
    const { deps } = happy({ cwd: dir });
    expect(await main(['big.md'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/2 ?МБ|размер/i);
  });

  it('--wpm вне 50–1200 → exit 1', async () => {
    const { dir } = makeDoc();
    const { deps } = happy({ cwd: dir });
    expect(await main(['--wpm', '10', 'README.md'], deps)).toBe(1);
    expect(await main(['--wpm', 'abc', 'README.md'], { ...deps, spawnSync: makeSpawnSync([okSync()]).spawnSync })).toBe(1);
  });

  it('без аргумента → подсказка в stderr, exit 1', async () => {
    const { deps } = happy();
    expect(await main([], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/sr|файл/);
  });

  it('unknown option → exit 1', async () => {
    const { deps } = happy();
    expect(await main(['--nope'], deps)).toBe(1);
  });

  it('orca отказал → fallback на системный браузер + печать URL (spec §2.1)', async () => {
    const { file, dir } = makeDoc();
    const deps0 = testDeps({ cwd: dir });
    putState(deps0.home, { port: 4321, pid: 999 });
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const deps = {
      ...deps0,
      fetch: async (url: string) =>
        url.endsWith('/health') ? healthBody(999) : { ok: true, status: 200, json: async () => [] },
      spawnSync: (command: string, args: readonly string[]) => {
        calls.push({ command, args });
        return command === 'orca' ? failSync('orca: not running') : okSync('');
      },
    };

    expect(await main(['README.md'], deps)).toBe(0);
    expect(calls.map((c) => c.command)).toEqual(['orca', 'cmd']); // win32-fallback
    expect(calls[1]!.args).toContain(`"${`http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}`}"`);
    expect(deps.lines).toEqual([`http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}`]);
    expect(deps.errLines.join('\n')).toMatch(/not running/);
  });

  it('демон не поднялся → exit 1, вкладку не открываем', async () => {
    const { dir } = makeDoc();
    const deps0 = testDeps({ cwd: dir });
    const f = makeFetch(() => throwFetch());
    const { spawn } = makeSpawn(() => makeChild({ autoExit: true }));
    const ss = makeSpawnSync([okSync()]);
    const deps = { ...deps0, fetch: f.fetch, spawn, spawnSync: ss.spawnSync };

    expect(await main(['README.md'], deps)).toBe(1);
    expect(ss.calls).toEqual([]);
    expect(deps.errLines.join('\n')).toMatch(/не удалось запустить/);
  });
});

describe('sr --last', () => {
  /** mkdtemp-home с recent.json поверх записей (тот же парсер, что у --list). */
  function depsWithRecent(home: string, rows: Array<{ path: string; lastOpened: number }>): CliDeps & { lines: string[]; errLines: string[] } {
    fs.writeFileSync(
      path.join(home, 'recent.json'),
      JSON.stringify(rows.map((r) => ({ path: r.path, mtimeMs: 1, lastOpened: r.lastOpened }))),
    );
    return testDeps({ home });
  }

  it('открывает самый свежий документ из recent.json без явного пути', async () => {
    const { file, dir } = makeDoc();
    const older = path.join(dir, 'old.md');
    fs.writeFileSync(older, '# Старый\n');
    const home = makeHome('last');
    const base = depsWithRecent(home, [
      { path: older, lastOpened: 1_767_000_000_000 - 86_400_000 },
      { path: file, lastOpened: 1_767_000_000_000 - 60_000 },
    ]);
    putState(home, { port: 4321, pid: 999 });
    const ss = makeSpawnSync([okSync('{"ok":true}')]);
    const f = makeFetch((url) =>
      url.endsWith('/api/recent') ? { ok: true, status: 200, json: async () => [] } : healthBody(999),
    );
    const deps = { ...base, spawnSync: ss.spawnSync, fetch: f.fetch };

    expect(await main(['--last'], deps)).toBe(0);
    expect(ss.calls).toHaveLength(1);
    expect(ss.calls[0]!.args[3]).toBe(
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}`,
    );
  });

  it('«последний» — максимум по lastOpened, а не первый в файле', async () => {
    const { file, dir } = makeDoc(); // свежий документ записан в json вторым
    const older = path.join(dir, 'old.md');
    fs.writeFileSync(older, '# Старый\n');
    const home = makeHome('last-order');
    const base = depsWithRecent(home, [
      { path: older, lastOpened: 1_767_000_000_000 - 60_000 },
      { path: file, lastOpened: 1_767_000_000_000 - 30_000 },
    ]);
    putState(home, { port: 4321, pid: 999 });
    const ss = makeSpawnSync([okSync('{"ok":true}')]);
    const f = makeFetch((url) =>
      url.endsWith('/api/recent') ? { ok: true, status: 200, json: async () => [] } : healthBody(999),
    );
    const deps = { ...base, spawnSync: ss.spawnSync, fetch: f.fetch };

    expect(await main(['--url-only', '--last'], deps)).toBe(0);
    expect(deps.lines).toEqual([
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}`,
    ]);
  });

  it('пустой recent.json / нет файла → exit 1 с подсказкой', async () => {
    const deps = testDeps({ home: makeHome('last-empty') });
    expect(await main(['--last'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/Нет недавних документов/);

    fs.writeFileSync(path.join(deps.home, 'recent.json'), '[]');
    const deps2 = testDeps({ home: deps.home });
    expect(await main(['--last'], deps2)).toBe(1);
    expect(deps2.errLines.join('\n')).toMatch(/Нет недавних документов/);
  });

  it('файл из recent.json удалился → штатная «не найден», exit 1', async () => {
    const { file } = makeDoc();
    const home = makeHome('last-gone');
    const deps = depsWithRecent(home, [{ path: file, lastOpened: 1_767_000_000_000 }]);
    fs.rmSync(file);
    expect(await main(['--last'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/не найден/i);
    expect(deps.errLines.join('\n')).toContain(file);
  });

  it('--last вместе с файлом → exit 2', async () => {
    const { dir } = makeDoc();
    const deps = testDeps({ cwd: dir });
    expect(await main(['--last', 'README.md'], deps)).toBe(2);
    expect(deps.errLines.join('\n')).toMatch(/--last не сочетается с файлом/);
  });

  it('--url-only + --last: URL в stdout, orca не дёргается; --adapt и --wpm проходят', async () => {
    const { file } = makeDoc();
    const home = makeHome('last-url');
    const base = depsWithRecent(home, [{ path: file, lastOpened: 1_767_000_000_000 }]);
    putState(home, { port: 4321, pid: 999 });
    const ss = makeSpawnSync([okSync('{"ok":true}')]);
    const f = makeFetch((url) =>
      url.endsWith('/api/recent') ? { ok: true, status: 200, json: async () => [] } : healthBody(999),
    );
    const deps = { ...base, spawnSync: ss.spawnSync, fetch: f.fetch };

    expect(await main(['--url-only', '--last'], deps)).toBe(0);
    expect(deps.lines).toEqual([
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}`,
    ]);
    expect(ss.calls).toEqual([]);

    expect(await main(['--url-only', '--last', '--adapt', '--wpm', '300'], deps)).toBe(0);
    expect(deps.lines[1]).toBe(
      `http://127.0.0.1:4321/#/read?file=${encodeURIComponent(file)}&wpm=300&adapt=1`,
    );
  });
});

describe('sr stop', () => {
  it('останавливает демон и exit 0', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const deps = {
      ...deps0,
      fetch: makeFetch(() => healthBody(999)).fetch,
      kill: (pid: number, sig: NodeJS.Signals | 0 = 0) => {
        if (!alive.has(pid)) throw new Error('ESRCH');
        if (sig === 'SIGTERM') alive.delete(pid);
      },
    };

    expect(await main(['stop'], deps)).toBe(0);
    expect(deps.lines.join('\n')).toMatch(/остановлен/);
    expect(deps.errLines).toEqual([]);
  });

  it('failed → сообщение в stderr и exit 1 (не в stdout)', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const deps = {
      ...deps0,
      fetch: makeFetch(() => healthBody(999)).fetch,
      spawnSync: makeSpawnSync([failSync('Access is denied.')]).spawnSync,
    };

    expect(await main(['stop'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/Access is denied/);
    expect(deps.lines).toEqual([]);
  });

  it('демона нет → exit 0 с сообщением (не ошибка)', async () => {
    const deps = testDeps({ home: makeHome('stop-nothing') });
    expect(await main(['stop'], deps)).toBe(0);
    expect(deps.lines.join('\n')).toMatch(/не запущен/);
  });
});

describe('неожиданные исключения в action', () => {
  it('ошибка без exitCode → «sr: <message>» в stderr и exit 1, а не тишина', async () => {
    const deps0 = testDeps();
    putState(deps0.home, { port: 4321, pid: 999 });
    const rows = [{ path: 'C:\\a.md', mtimeMs: 1, lastOpened: 1 }];
    const f = makeFetch((url) =>
      url.endsWith('/api/recent') ? { ok: true, status: 200, json: async () => rows } : healthBody(999),
    );
    const deps = {
      ...deps0,
      fetch: f.fetch,
      now: () => {
        throw new Error('clock exploded');
      },
    };

    expect(await main(['--list'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/sr: clock exploded/);
  });
});

describe('sr --list', () => {
  it('читает recent.json напрямую: без демона, без fetch, без spawn', async () => {
    // Дом — реальный mkdtemp из testDeps: пишем тот же recent.json, что
    // пишет демон, и ожидаем ровно прежний формат строк.
    const deps = testDeps();
    const readme = path.join(deps.home, 'README.md');
    fs.writeFileSync(
      path.join(deps.home, 'recent.json'),
      JSON.stringify([
        { path: readme, mtimeMs: 1, lastOpened: 1_767_000_000_000 - 120_000 },
      ]),
    );
    expect(await main(['--list'], deps)).toBe(0);
    expect(deps.lines).toEqual([`2 мин назад   ${readme}`]);
  });

  it('не поднимает демон: fetch/spawn не настроены — и не вызваны', async () => {
    // testDeps по умолчанию: любой fetch бросает «не настроен», spawn — тем
    // более. Если бы --list дёргал ensureServer, тест падал бы по этой причине.
    const deps = testDeps();
    const a = path.join(deps.home, 'a.md');
    const b = path.join(deps.home, 'b.md');
    fs.writeFileSync(
      path.join(deps.home, 'recent.json'),
      JSON.stringify([
        { path: a, mtimeMs: 1, lastOpened: 1_767_000_000_000 - 120_000 },
        { path: b, mtimeMs: 1, lastOpened: 1_767_000_000_000 - 7_200_000 },
      ]),
    );
    expect(await main(['--list'], deps)).toBe(0);
    expect(deps.lines).toEqual([`2 мин назад   ${a}`, `2 ч назад     ${b}`]);
  });

  it('пустой/битый HOME → внятное сообщение, не ошибка', async () => {
    // testDeps: пустой mkdtemp-home без recent.json.
    const deps = testDeps();
    expect(await main(['--list'], deps)).toBe(0);
    expect(deps.lines).toEqual(['пока ничего не читано']);
    // и битый json — тот же исход (парсер общий с /api/recent)
    fs.writeFileSync(path.join(deps.home, 'recent.json'), '{ this is not json');
    expect(await main(['--list'], deps)).toBe(0);
    expect(deps.lines.join('\n')).toContain('пока ничего не читано');
  });
});

describe('sr --help', () => {
  it('exit 0 и текст со сценарием употребления', async () => {
    const { deps } = happy();
    expect(await main(['--help'], deps)).toBe(0);
    expect(deps.lines.join('\n')).toMatch(/Usage: sr/);
    expect(deps.lines.join('\n')).toMatch(/--url-only/);
  });
});
