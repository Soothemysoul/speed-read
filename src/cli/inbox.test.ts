import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { main } from './index.ts';
import {
  formatLibraryTable,
  formatAddedAt,
  resolveProject,
  libraryReadUrl,
  libraryIndexUrl,
  LIBRARY_HASH_PATH,
  type LibraryItem,
} from './inbox.ts';
import type { CliDeps, FetchResponseLike, FetchInit } from './deps.ts';
import { testDeps, putState, healthBody, makeHome, type SpawnRecorder } from './test-helpers.ts';

/**
 * Тесты inbox-команд — против фикстур HTTP (контракт /api/library параллельного
 * server-worker'а), по образцу index.test.ts: fake deps.fetch + mock spawnSync.
 */

const ITEM: LibraryItem = {
  id: 'a1b2c3d4',
  title: 'Ответ про CLI',
  kind: 'answer',
  project: 'speed-read',
  path: 'C:\\Users\\me\\AppData\\Local\\speed-read\\library\\speed-read\\2026-11-17T10-00-otvet-a1b2c3d4.md',
  addedAt: '2026-11-17T10:00:00',
};

const OTHER: LibraryItem = {
  id: 'ff009911',
  title: 'Спека',
  kind: 'doc',
  project: 'demo',
  path: 'C:\\lib\\spec.md',
  addedAt: '2026-11-16T08:05:00',
};

function jsonRes(body: unknown, status = 200): FetchResponseLike {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

interface DepsOpts {
  /** ответы /api/library: keyed by method ('GET'|'POST'|'DELETE'); health всегда ok */
  api?: (url: string, init: FetchInit | undefined) => FetchResponseLike;
  /** stdout git rev-parse; null → git падает */
  gitRoot?: string | null;
  /** false → git не вызывается вообще (нет cwd-ветки) */
  withGit?: boolean;
}

interface InboxTest {
  deps: CliDeps & { lines: string[]; errLines: string[] };
  httpCalls: Array<{ url: string; init?: FetchInit }>;
  syncCalls: Array<{ command: string; args: readonly string[]; opts: Record<string, unknown> }>;
}

function inboxDeps(o: DepsOpts = {}): InboxTest {
  const base = testDeps({ cwd: 'C:\\work\\speed-read' });
  putState(base.home, { port: 4321, pid: 999 });
  const httpCalls: InboxTest['httpCalls'] = [];
  const api =
    o.api ??
    ((url, init) => {
      if (init?.method === 'POST') return jsonRes({ item: ITEM }, 201);
      if (init?.method === 'DELETE') return jsonRes({ ok: true });
      return jsonRes({ items: [ITEM] });
    });
  const fetch: CliDeps['fetch'] = async (url, init) => {
    httpCalls.push({ url, init });
    if (url.endsWith('/health')) return healthBody(999);
    return api(url, init);
  };
  const syncCalls: InboxTest['syncCalls'] = [];
  const withGit = o.withGit !== false;
  const gitRoot = o.gitRoot === undefined ? 'C:\\repos\\speed-read' : o.gitRoot;
  const spawnSync: CliDeps['spawnSync'] = (command, args, opts = {}) => {
    syncCalls.push({ command, args, opts });
    if (command === 'git') {
      if (!withGit) throw new Error('git не должен вызываться');
      if (gitRoot === null) {
        return { status: 128, stdout: '', stderr: 'fatal: not a git repository' };
      }
      return { status: 0, stdout: `${gitRoot}\n`, stderr: '' };
    }
    // orca / cmd (fallback браузера): успех.
    return { status: 0, stdout: '{"ok":true}', stderr: '' };
  };
  const deps = Object.assign({ ...base, fetch, spawnSync }, {
    lines: base.lines,
    errLines: base.errLines,
  });
  return { deps, httpCalls, syncCalls };
}

// ── unit: вспомогательные функции ───────────────────────────────────────────

describe('resolveProject', () => {
  it('явный флаг сильнее git', () => {
    const t = inboxDeps({ gitRoot: 'C:\\repos\\other' });
    expect(resolveProject(t.deps, 'myproj')).toBe('myproj');
    expect(t.syncCalls.filter((c) => c.command === 'git')).toEqual([]);
  });
  it('иначе basename git-root', () => {
    const { deps } = inboxDeps({ gitRoot: 'C:\\repos\\speed-read' });
    expect(resolveProject(deps)).toBe('speed-read');
  });
  it('linked worktree uses the repository common directory', () => {
    const { deps } = inboxDeps({ gitRoot: 'C:/workspaces/example/slot-2\nC:/repos/example/.git' });
    expect(resolveProject(deps)).toBe('example');
  });
  it('git упал → basename cwd', () => {
    const { deps } = inboxDeps({ gitRoot: null });
    expect(resolveProject(deps)).toBe('speed-read'); // cwd: C:\work\speed-read
  });
  it('git spawn бросает → basename cwd, без падения CLI', () => {
    const base = testDeps({ cwd: '/home/u/projects/demo' });
    const deps = {
      ...base,
      spawnSync: () => {
        throw new Error('ENOENT git');
      },
    };
    expect(resolveProject(deps)).toBe('demo');
  });
  it('git stdout пустой → basename cwd', () => {
    const { deps } = inboxDeps({ gitRoot: '' });
    expect(resolveProject(deps)).toBe('speed-read');
  });
});

describe('library urls', () => {
  it('#/library', () => {
    expect(libraryIndexUrl('http://127.0.0.1:4321')).toBe('http://127.0.0.1:4321/#/library');
    expect(LIBRARY_HASH_PATH).toBe('/library');
  });
  it('#/read?file=<encoded>&adapt=1', () => {
    expect(libraryReadUrl('http://h:1', 'C:\\lib\\a b.md')).toBe(
      'http://h:1/#/read?file=C%3A%5Clib%5Ca%20b.md&adapt=1',
    );
  });
  it('adapt=false — ссылка без &adapt=1 (читать как есть)', () => {
    expect(libraryReadUrl('http://h:1', 'C:\\lib\\a b.md', false)).toBe(
      'http://h:1/#/read?file=C%3A%5Clib%5Ca%20b.md',
    );
  });
});

describe('formatAddedAt / formatLibraryTable', () => {
  it('ISO локальное → YYYY-MM-DD HH:MM', () => {
    expect(formatAddedAt('2026-11-17T10:00:00')).toBe('2026-11-17 10:00');
    expect(formatAddedAt('2026-01-02T03:04:05')).toBe('2026-01-02 03:04');
  });
  it('epoch ms тоже форматируется, нечитаемое — как есть', () => {
    expect(formatAddedAt(1_767_000_000_000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatAddedAt('когда-то')).toBe('когда-то');
  });
  it('таблица: заголовок + выровненные колонки (столбец «адапт»: ✨ / —)', () => {
    const rows = formatLibraryTable([ITEM, { ...OTHER, adapt: false }]);
    expect(rows).toHaveLength(3);
    const cols = rows.map((r) => r.split(/ {2,}/));
    expect(cols[0]).toEqual(['id', 'kind', 'адапт', 'project', 'title', 'дата']);
    expect(cols[1]).toEqual(['a1b2c3d4', 'answer', '✨', 'speed-read', 'Ответ про CLI', '2026-11-17 10:00']);
    expect(cols[2]).toEqual(['ff009911', 'doc', '—', 'demo', 'Спека', '2026-11-16 08:05']);
    // выравнивание: колонки во всех строках начинаются на одних позициях
    expect(rows[1]).toBe('a1b2c3d4  answer  ✨      speed-read  Ответ про CLI  2026-11-17 10:00');
    expect(rows[2]).toBe('ff009911  doc     —      demo        Спека          2026-11-16 08:05');
  });
  it('легаси-запись без поля adapt — столбец ✨ (true по умолчанию)', () => {
    const legacy: LibraryItem = { ...ITEM };
    delete legacy.adapt;
    expect(formatLibraryTable([legacy])[1]).toContain('✨');
  });
});

// ── sr inbox push ───────────────────────────────────────────────────────────

describe('sr inbox push', () => {
  it.each(['answer', 'spec'])('requires an explicit request for %s in on-demand mode', async kind => {
    const t = inboxDeps();
    const args = ['inbox', 'push', 'copy.md', '--kind', kind, '--adapted', '--no-open'];
    expect(await main(['mode', 'on-demand'], t.deps)).toBe(0);
    expect(await main(args, t.deps)).toBe(1);
    expect(t.deps.errLines.at(-1)).toContain('--requested');
    expect(t.httpCalls).toEqual([]);
    expect(t.syncCalls).toEqual([]);
    expect(t.deps.lines).toEqual(['on-demand']);

    expect(await main([...args, '--requested'], t.deps)).toBe(0);
    expect(t.deps.lines.at(-1)).toBe(libraryReadUrl('http://127.0.0.1:4321', ITEM.path, false));
    expect(await main(args, t.deps)).toBe(1);
    expect(t.httpCalls.filter(c => c.init?.method === 'POST')).toHaveLength(1);
  });

  it('happy: POST контракта, строка «добавлено», браузер с adapt=1', async () => {
    const t = inboxDeps({ gitRoot: 'C:\\repos\\speed-read' });
    expect(await main(['inbox', 'push', 'answer.md'], t.deps)).toBe(0);

    const post = t.httpCalls.find((c) => c.init?.method === 'POST');
    expect(post?.url).toBe('http://127.0.0.1:4321/api/library');
    expect(JSON.parse(post!.init!.body!)).toEqual({
      sourcePath: path.resolve('C:\\work\\speed-read', 'answer.md'),
      project: 'speed-read',
    });

    expect(t.deps.lines[0]).toBe('добавлено: a1b2c3d4 — Ответ про CLI [answer]');
    const orca = t.syncCalls.find((c) => c.command === 'orca');
    expect(orca?.args).toEqual([
      'tab',
      'create',
      '--url',
      libraryReadUrl('http://127.0.0.1:4321', ITEM.path),
      '--split',
      'right',
      '--json',
    ]);
  });

  it('флаги title/kind/project уходят в POST; --project отключает git', async () => {
    const t = inboxDeps({
      withGit: false,
      api: (url, init) => {
        if (init?.method === 'POST') return jsonRes({ item: { ...ITEM, kind: 'spec' } }, 201);
        return jsonRes({ items: [] });
      },
    });
    expect(
      await main(
        ['inbox', 'push', 'spec.md', '--title', 'Спека 5', '--kind', 'spec', '--project', 'lab'],
        t.deps,
      ),
    ).toBe(0);
    const post = t.httpCalls.find((c) => c.init?.method === 'POST');
    expect(JSON.parse(post!.init!.body!)).toEqual({
      sourcePath: path.resolve('C:\\work\\speed-read', 'spec.md'),
      project: 'lab',
      title: 'Спека 5',
      kind: 'spec',
    });
    expect(t.syncCalls.filter((c) => c.command === 'git')).toEqual([]);
    expect(t.deps.lines[0]).toBe('добавлено: a1b2c3d4 — Ответ про CLI [spec]');
  });

  it('--adapted: POST с adapt:false, строка «(готово к чтению)», ссылка без &adapt=1', async () => {
    const t = inboxDeps();
    expect(await main(['inbox', 'push', 'answer.md', '--adapted'], t.deps)).toBe(0);
    const post = t.httpCalls.find((c) => c.init?.method === 'POST');
    expect(JSON.parse(post!.init!.body!)).toEqual({
      sourcePath: path.resolve('C:\\work\\speed-read', 'answer.md'),
      project: 'speed-read',
      adapt: false,
    });
    expect(t.deps.lines[0]).toBe('добавлено: a1b2c3d4 — Ответ про CLI [answer] (готово к чтению)');
    const orca = t.syncCalls.find((c) => c.command === 'orca');
    expect(orca?.args).toContain(libraryReadUrl('http://127.0.0.1:4321', ITEM.path, false));
  });

  it('без --adapted в POST теле нет ключа adapt (default держит сервер)', async () => {
    const t = inboxDeps();
    expect(await main(['inbox', 'push', 'answer.md', '--no-open'], t.deps)).toBe(0);
    const post = t.httpCalls.find((c) => c.init?.method === 'POST');
    expect('adapt' in (JSON.parse(post!.init!.body!) as Record<string, unknown>)).toBe(false);
  });

  it.each([true, false])('--no-open prints the saved document URL with adapt=%s', async (adapt) => {
    const t = inboxDeps({ api: () => jsonRes({ item: { ...ITEM, adapt } }, 201) });
    expect(await main(['inbox', 'push', 'answer.md', '--no-open'], t.deps)).toBe(0);
    expect(t.deps.lines).toEqual([
      'добавлено: a1b2c3d4 — Ответ про CLI [answer]',
      libraryReadUrl('http://127.0.0.1:4321', ITEM.path, adapt),
    ]);
    expect(t.syncCalls.filter(c => c.command !== 'git')).toEqual([]);
  });

  it('400 bad_source → stderr, exit 1, браузер молчит', async () => {
    const t = inboxDeps({ api: () => jsonRes({ error: 'bad_source' }, 400) });
    expect(await main(['inbox', 'push', 'x.md', '--no-open'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/bad_source/);
    expect(t.deps.lines).toEqual([]);
  });

  it('413 too_large → stderr, exit 1', async () => {
    const t = inboxDeps({ api: () => jsonRes({ error: 'too_large' }, 413) });
    expect(await main(['inbox', 'push', 'big.md', '--no-open'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/too_large|слишком/);
  });

  it('POST на живой демон, но сеть упала → «недоступна», exit 1', async () => {
    const t = inboxDeps({
      api: (url, init) => {
        if (init?.method === 'POST') throw new Error('ECONNREFUSED');
        return jsonRes({ items: [] });
      },
    });
    expect(await main(['inbox', 'push', 'x.md'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/недоступна/);
  });

  it('демона нет и не поднять → exit 1', async () => {
    const home = makeHome('inbox-nodemo'); // без putState: state нет
    const base = testDeps({ cwd: 'C:\\work', home });
    const deps = {
      ...base,
      spawn: () => {
        throw new Error('nope');
      },
    };
    expect(await main(['inbox', 'push', 'x.md', '--no-open'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/не удалось запустить демон/);
  });

  it('--kind вне answer|spec|doc → exit 1 до сети', async () => {
    const t = inboxDeps();
    expect(await main(['inbox', 'push', 'x.md', '--kind', 'blog'], t.deps)).toBe(1);
    expect(t.httpCalls.filter((c) => c.init?.method === 'POST')).toEqual([]);
  });

  it('orca отказал → fallback системный браузер + печать URL', async () => {
    const base = testDeps({ cwd: 'C:\\work\\speed-read' });
    putState(base.home, { port: 4321, pid: 999 });
    const rec: SpawnRecorder['calls'] = [];
    const deps = {
      ...base,
      fetch: (async (url: string, init?: FetchInit) => {
        if (url.endsWith('/health')) return healthBody(999);
        if (init?.method === 'POST') return jsonRes({ item: ITEM }, 201);
        return jsonRes({ items: [] });
      }) satisfies CliDeps['fetch'],
      spawnSync: (command: string, args: readonly string[]) =>
        command === 'git'
          ? { status: 0, stdout: 'C:\\repos\\speed-read\n', stderr: '' }
          : command === 'orca'
            ? { status: 1, stdout: '', stderr: 'orca: not running' }
            : (rec.push({ command, args, opts: {} }), { status: 0, stdout: '', stderr: '' }),
    };
    expect(await main(['inbox', 'push', 'answer.md'], deps)).toBe(0);
    expect(deps.errLines.join('\n')).toMatch(/not running/);
    expect(deps.lines).toEqual([
      'добавлено: a1b2c3d4 — Ответ про CLI [answer]',
      libraryReadUrl('http://127.0.0.1:4321', ITEM.path),
    ]);
    expect(rec.some((c) => c.command === 'cmd')).toBe(true); // win32 start
  });
});

// ── sr inbox list ───────────────────────────────────────────────────────────

describe('sr inbox list', () => {
  it('таблица с заголовком и выровненными колонками', async () => {
    const t = inboxDeps({ api: () => jsonRes({ items: [ITEM, OTHER] }) });
    expect(await main(['inbox', 'list'], t.deps)).toBe(0);
    expect(t.deps.lines).toHaveLength(3);
    expect(t.deps.lines[0]).toMatch(/^id {2,}kind/);
    expect(t.deps.lines[1]).toContain('a1b2c3d4');
    expect(t.deps.lines[1]).toContain('2026-11-17 10:00');
    expect(t.deps.lines[2]).toContain('ff009911');
    expect(t.deps.lines[2]).toContain('2026-11-16 08:05');
  });

  it('пустая библиотека — понятная строка, exit 0', async () => {
    const t = inboxDeps({ api: () => jsonRes({ items: [] }) });
    expect(await main(['inbox', 'list'], t.deps)).toBe(0);
    expect(t.deps.lines).toEqual(['библиотека пуста']);
  });

  it('--json — сырой ответ одним выводом', async () => {
    const body = { items: [ITEM, OTHER] };
    const t = inboxDeps({ api: () => jsonRes(body) });
    expect(await main(['inbox', 'list', '--json'], t.deps)).toBe(0);
    expect(t.deps.lines).toHaveLength(1);
    expect(JSON.parse(t.deps.lines[0]!)).toEqual(body);
  });

  it('500 error library → stderr, exit 1', async () => {
    const t = inboxDeps({ api: () => jsonRes({ error: 'library' }, 500) });
    expect(await main(['inbox', 'list'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/500|library/);
  });

  it('сервер недоступен (fetch бросает) → stderr, exit 1', async () => {
    const t = inboxDeps({
      api: () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(await main(['inbox', 'list'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/недоступна/);
  });
});

// ── sr inbox rm ─────────────────────────────────────────────────────────────

describe('sr inbox rm', () => {
  const two = [ITEM, OTHER];

  it('уникальный префикс → DELETE и «удалено»', async () => {
    const t = inboxDeps({ api: () => jsonRes({ items: two }) });
    expect(await main(['inbox', 'rm', 'a1b2'], t.deps)).toBe(0);
    const del = t.httpCalls.find((c) => c.init?.method === 'DELETE');
    expect(del?.url).toBe('http://127.0.0.1:4321/api/library/a1b2c3d4');
    expect(t.deps.lines).toEqual(['удалено: a1b2c3d4 — Ответ про CLI']);
  });

  it('0 совпадений → «не найдено», exit 1, без DELETE', async () => {
    const t = inboxDeps({ api: () => jsonRes({ items: two }) });
    expect(await main(['inbox', 'rm', 'zz'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/не найдено/);
    expect(t.httpCalls.some((c) => c.init?.method === 'DELETE')).toBe(false);
  });

  it('>1 → «неоднозначно» со списком, exit 1, без DELETE', async () => {
    const a = { ...ITEM, id: 'ab111111' };
    const b = { ...ITEM, id: 'ab222222', title: 'Второй' };
    const t = inboxDeps({ api: () => jsonRes({ items: [a, b] }) });
    expect(await main(['inbox', 'rm', 'ab'], t.deps)).toBe(1);
    const err = t.deps.errLines.join('\n');
    expect(err).toMatch(/неоднозначно/);
    expect(err).toContain('ab111111');
    expect(err).toContain('ab222222');
    expect(t.httpCalls.some((c) => c.init?.method === 'DELETE')).toBe(false);
  });

  it('DELETE 404 (гонка) → «не найдено», exit 1', async () => {
    const t = inboxDeps({
      api: (url, init) =>
        init?.method === 'DELETE' ? jsonRes({ error: 'not_found' }, 404) : jsonRes({ items: two }),
    });
    expect(await main(['inbox', 'rm', 'a1b2'], t.deps)).toBe(1);
    expect(t.deps.errLines.join('\n')).toMatch(/не найдено/);
  });

  it('пустой/пробельный префикс → ошибка, exit 1, сеть не дёргается (startsWith("") матчит всё)', async () => {
    for (const arg of ['', '   ']) {
      const t = inboxDeps({ api: () => jsonRes({ items: two }) });
      expect(await main(['inbox', 'rm', arg], t.deps)).toBe(1);
      expect(t.deps.errLines.join('\n')).toMatch(/префикс/);
      expect(t.httpCalls).toEqual([]); // даже /health и GET list — ни одного запроса
    }
  });

  it('полный id тоже матчится', async () => {
    const t = inboxDeps({ api: () => jsonRes({ items: two }) });
    expect(await main(['inbox', 'rm', 'ff009911'], t.deps)).toBe(0);
    expect(t.deps.lines).toEqual(['удалено: ff009911 — Спека']);
  });
});

// ── sr library ──────────────────────────────────────────────────────────────

describe('sr library', () => {
  it('открывает #/library через orca, файл не нужен', async () => {
    const t = inboxDeps();
    expect(await main(['library'], t.deps)).toBe(0);
    const orca = t.syncCalls.find((c) => c.command === 'orca');
    expect(orca?.args).toEqual([
      'tab',
      'create',
      '--url',
      'http://127.0.0.1:4321/#/library',
      '--split',
      'right',
      '--json',
    ]);
    expect(t.deps.lines).toEqual([]);
  });

  it('orca отказал → системный браузер + URL в stdout', async () => {
    const base = testDeps({ cwd: 'C:\\work' });
    putState(base.home, { port: 4321, pid: 999 });
    const cmd: Array<{ command: string; args: readonly string[] }> = [];
    const deps = {
      ...base,
      fetch: (async (url: string) => healthBody(999)) satisfies CliDeps['fetch'],
      spawnSync: (command: string, args: readonly string[]) => {
        if (command === 'orca') return { status: 1, stdout: '', stderr: 'orca: not running' };
        cmd.push({ command, args });
        return { status: 0, stdout: '', stderr: '' };
      },
    };
    expect(await main(['library'], deps)).toBe(0);
    expect(cmd.map((c) => c.command)).toEqual(['cmd']);
    expect(deps.lines).toEqual(['http://127.0.0.1:4321/#/library']);
  });

  it('демон не поднялся → exit 1', async () => {
    const home = makeHome('lib-nodemo');
    const base = testDeps({ home });
    const deps = {
      ...base,
      spawn: () => {
        throw new Error('nope');
      },
    };
    expect(await main(['library'], deps)).toBe(1);
    expect(deps.errLines.join('\n')).toMatch(/не удалось запустить демон/);
  });
});

// ── help ────────────────────────────────────────────────────────────────────

describe('help', () => {
  it('--help перечисляет inbox и library', async () => {
    const t = inboxDeps();
    expect(await main(['--help'], t.deps)).toBe(0);
    const help = t.deps.lines.join('\n');
    expect(help).toMatch(/inbox/);
    expect(help).toMatch(/library/);
  });

  it('sr inbox --help показывает push/list/rm', async () => {
    const t = inboxDeps();
    expect(await main(['inbox', '--help'], t.deps)).toBe(0);
    const help = t.deps.lines.join('\n');
    expect(help).toMatch(/push/);
    expect(help).toMatch(/list/);
    expect(help).toMatch(/rm/);
  });

  it('sr inbox push --help показывает --adapted', async () => {
    const t = inboxDeps();
    expect(await main(['inbox', 'push', 'x.md', '--help'], t.deps)).toBe(0);
    const help = t.deps.lines.join('\n');
    expect(help).toMatch(/--adapted/);
  });
});

it('carries the OpenCode turn ID from the shell argument to the API', async () => {
  const t = inboxDeps({ api: () => jsonRes({ item: { ...ITEM, sourceId: 'turn123', adapt: false } }, 201) });
  expect(await main(['inbox', 'push', 'reply.md', '--kind', 'answer', '--source-id', 'turn123', '--adapted', '--no-open'], t.deps)).toBe(0);
  expect(JSON.parse(t.httpCalls.find(c => c.init?.method === 'POST')!.init!.body!))
    .toMatchObject({ sourceId: 'turn123', adapt: false });
});

it('refuses to acknowledge a keyed publication with a mismatched receipt', async () => {
  const t = inboxDeps({ api: () => jsonRes({ item: { ...ITEM, sourceId: 'another-turn' } }, 201) });
  expect(await main(['inbox', 'push', 'reply.md', '--kind', 'answer', '--source-id', 'turn123', '--no-open'], t.deps)).toBe(1);
  expect(t.deps.lines).toEqual([]);
});
