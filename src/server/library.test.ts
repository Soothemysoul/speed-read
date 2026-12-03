import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer, LOOPBACK_HOST } from './app.ts';
import { enqueueLibrary, makeLibraryCtx, slugify, defaultTitle, LIBRARY_MAX_BYTES } from './library.ts';

/**
 * План 5 (inbox-библиотека): хранилище «для быстрого чтения» + HTTP API
 * GET/POST/DELETE /api/library. baseDir инжектируется через ServerOptions.libraryDir
 * (как home/webRoot) — тесты не трогают реальный %LOCALAPPDATA%.
 */

const MB = 1024 * 1024;

let tmp: string;
let home: string;
let webRoot: string;
let docDir: string;

type ServerHandle = { base: string; close: () => Promise<void> };

/** Пер-тестовый сервер со СВОИМ libraryDir: isolate state between tests. */
async function start(libDir: string, overrides?: { home?: string }): Promise<ServerHandle> {
  const server = makeServer({
    home: overrides?.home ?? home,
    webRoot,
    libraryDir: libDir,
  });
  await new Promise<void>((res) => server.listen(0, LOOPBACK_HOST, res));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  const base = `http://${LOOPBACK_HOST}:${addr.port}`;
  return { base, close: () => new Promise<void>((res) => server.close(() => res())) };
}

function isolatedBaseDir(name: string): string {
  return path.join(tmp, 'lib-' + name);
}

function writeSource(name: string, body: string): string {
  const p = path.join(docDir, name);
  fs.writeFileSync(p, body);
  return p;
}

const realPath = (p: string): string =>
  process.platform === 'win32' ? fs.realpathSync.native(p) : fs.realpathSync(p);

async function postJson(base: string, body: unknown): Promise<Response> {
  return fetch(`${base}/api/library`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

interface LibraryItem {
  id: string;
  title: string;
  kind: string;
  project: string;
  path: string;
  addedAt: string;
  /** редизайн 5.1 §1: true — гнать через пайплайн, false — читать как есть */
  adapt?: boolean;
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-lib-'));
  home = path.join(tmp, 'home');
  webRoot = path.join(tmp, 'web');
  docDir = path.join(tmp, 'docs');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(webRoot, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>speed-read</title>');
  fs.mkdirSync(docDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/* ────────────────────────── юниты: slugify / title ────────────────────────── */

describe('slugify (транслит + sanitize)', () => {
  it('lowercase, не [a-z0-9_-] → «-», кириллица транслитом', () => {
    expect(slugify('Hello World')).toBe('hello-world');
    expect(slugify('README.md')).toBe('readme-md');
    expect(slugify('План 5/5 — Библиотека')).toBe('plan-5-5-biblioteka');
    expect(slugify('Щука')).toBe('shchuka');
    expect(slugify('Ёлка')).toBe('yolka');
    expect(slugify('ъ и ь')).toBe('i'); // твёрдый/мягкий знаки — пустые транслитеранты
    expect(slugify('ЦЕХ')).toBe('tseh');
    expect(slugify('speak english')).toBe('speak-english');
  });

  it('краи: ведущие/хвостовые «-» режутся, пустой вход → пустая строка', () => {
    expect(slugify('  !!  ')).toBe('');
    expect(slugify('')).toBe('');
    expect(slugify('---abc---')).toBe('abc');
  });
});

describe('defaultTitle', () => {
  it('первый «# »-заголовок wins, правки в теле не считаются', () => {
    expect(defaultTitle('# Первый\n\n## Второй\n# Третий\n', 'x.md')).toBe('Первый');
    expect(defaultTitle('intro\n# Заголовок в середине\n', 'x.md')).toBe('Заголовок в середине');
    expect(defaultTitle('#   с пробелами   \n', 'x.md')).toBe('с пробелами');
  });

  it('без заголовка — basename файла без расширения', () => {
    expect(defaultTitle('just text', path.join('a', 'b', 'my-notes.txt'))).toBe('my-notes');
    expect(defaultTitle('', 'C:\\x\\README.MD')).toBe('README');
  });
});

/* ────────────────────────── HTTP: round-trip и ветки ──────────────────────── */

describe('POST /api/library — round-trip', () => {
  it('201 {item}; GET видит запись; файл-копия на диске; DELETE снимает всё', async () => {
    const libDir = isolatedBaseDir('roundtrip');
    const src = writeSource('answer.md', '# Ответ агента\n\nТело ответа.\n');
    const s = await start(libDir);

    const r = await postJson(s.base, { sourcePath: src, kind: 'answer', project: 'speed-read' });
    expect(r.status).toBe(201);
    const { item } = (await r.json()) as { item: LibraryItem };
    expect(Object.keys(item).sort()).toEqual(['adapt', 'addedAt', 'id', 'kind', 'path', 'project', 'title']);
    expect(item.adapt).toBe(true); // по умолчанию — читать через пайплайн
    expect(item.id).toMatch(/^[0-9a-f]{8}$/);
    expect(item.title).toBe('Ответ агента'); // первый '# '-заголовок
    expect(item.kind).toBe('answer');
    expect(item.project).toBe('speed-read');
    expect(new Date(item.addedAt).getTime()).not.toBeNaN();

    // копия: <projectSlug>/<YYYY-MM-DDTHH-MM>-<titleSlug>-<id8>.md, транслит в имени
    const copy = realPath(item.path);
    expect(copy.startsWith(realPath(libDir) + path.sep)).toBe(true);
    const rel = path.relative(libDir, item.path);
    expect(rel.split(path.sep)).toHaveLength(2);
    const [projSlug, fileSlug] = rel.split(path.sep);
    expect(projSlug).toBe('speed-read');
    expect(fileSlug).toBe(
      `${item.addedAt.slice(0, 16).replace(':', '-')}-${slugify(item.title) || 'doc'}-${item.id}.md`,
    );
    expect(fs.readFileSync(item.path, 'utf8')).toBe('# Ответ агента\n\nТело ответа.\n');

    const list = (await (await fetch(`${s.base}/api/library`)).json()) as { items: LibraryItem[] };
    expect(list.items.map((e) => e.id)).toEqual([item.id]);

    const del = await fetch(`${s.base}/api/library/${item.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true });
    expect(fs.existsSync(item.path)).toBe(false);
    const after = (await (await fetch(`${s.base}/api/library`)).json()) as { items: LibraryItem[] };
    expect(after.items).toEqual([]);
    await s.close();
  });

  it('default kind = doc, default project = basename cwd, .txt принимается', async () => {
    const libDir = isolatedBaseDir('defaults');
    const src = writeSource('plain-notes.txt', 'text without heading\n');
    const s = await start(libDir);
    const r = await postJson(s.base, { sourcePath: src });
    expect(r.status).toBe(201);
    const { item } = (await r.json()) as { item: LibraryItem };
    expect(item.kind).toBe('doc');
    expect(item.project).toBe(path.basename(process.cwd()));
    expect(item.title).toBe('plain-notes');
    await s.close();
  });

  it('GET сортирует addedAt desc (детерминированно — через index.json вручную)', async () => {
    const libDir = isolatedBaseDir('sorting');
    fs.mkdirSync(libDir, { recursive: true });
    const mk = (id: string, addedAt: string): LibraryItem => ({
      id,
      title: `t-${id}`,
      kind: 'doc',
      project: 'p',
      path: path.join(libDir, 'p', `${id}.md`),
      addedAt,
    });
    fs.writeFileSync(
      path.join(libDir, 'index.json'),
      JSON.stringify([mk('aaa1', '2026-01-01T00:00:00.000Z'), mk('bbb2', '2026-06-01T00:00:00.000Z'), mk('ccc3', '2026-03-01T00:00:00.000Z')]),
    );
    const s = await start(libDir);
    const { items } = (await (await fetch(`${s.base}/api/library`)).json()) as { items: LibraryItem[] };
    expect(items.map((e) => e.id)).toEqual(['bbb2', 'ccc3', 'aaa1']);
    await s.close();
  });
});

describe('POST /api/library — ветки ошибок', () => {
  it('400 bad_source: относительный путь', async () => {
    const s = await start(isolatedBaseDir('e-rel'));
    const r = await postJson(s.base, { sourcePath: 'relative/file.md' });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toBe('bad_source');
    await s.close();
  });

  it('400 bad_source: файла нет / это каталог', async () => {
    const s = await start(isolatedBaseDir('e-missing'));
    const ghost = await postJson(s.base, { sourcePath: path.join(docDir, 'ghost.md') });
    expect(ghost.status).toBe(400);
    const dir = await postJson(s.base, { sourcePath: docDir });
    expect(dir.status).toBe(400);
    await s.close();
  });

  it('400 bad_source: не .md/.txt (и .markdown в библиотеку не пускаем)', async () => {
    const exe = writeSource('evil.exe', 'MZ');
    const md = writeSource('other.markdown', '# t\n');
    const s = await start(isolatedBaseDir('e-ext'));
    for (const p of [exe, md]) {
      const r = await postJson(s.base, { sourcePath: p });
      expect(r.status, p).toBe(400);
      expect(((await r.json()) as { error: string }).error, p).toBe('bad_source');
    }
    await s.close();
  });

  it('400 bad_source: пустой файл (и пусто-пробельный)', async () => {
    const empty = writeSource('empty.md', '');
    const blank = writeSource('blank.md', '   \n\t\n');
    const s = await start(isolatedBaseDir('e-empty'));
    for (const p of [empty, blank]) {
      const r = await postJson(s.base, { sourcePath: p });
      expect(r.status, p).toBe(400);
      expect(((await r.json()) as { error: string }).error, p).toBe('bad_source');
    }
    await s.close();
  });

  it('400 bad_source: файл внутри самой библиотеки (защита от самовсасывания)', async () => {
    const libDir = isolatedBaseDir('e-self');
    const src = writeSource('seed.md', '# seed\n');
    const s = await start(libDir);
    const first = (await (await postJson(s.base, { sourcePath: src })).json()) as { item: LibraryItem };
    const again = await postJson(s.base, { sourcePath: first.item.path });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe('bad_source');
    // и index.json — тоже не источник (не .md → bad_source по расширению)
    const idx = await postJson(s.base, { sourcePath: path.join(libDir, 'index.json') });
    expect(idx.status).toBe(400);
    await s.close();
  });

  it('413 too_large: > 2 MiB', async () => {
    const big = path.join(docDir, 'big.md');
    fs.writeFileSync(big, Buffer.alloc(LIBRARY_MAX_BYTES + 1, 0x61));
    const s = await start(isolatedBaseDir('e-big'));
    const r = await postJson(s.base, { sourcePath: big });
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: string }).error).toBe('too_large');
    await s.close();
  });

  it('400 bad_source с detail: неизвестный kind; answer|spec|doc — ок', async () => {
    const src = writeSource('kinds.md', '# k\n');
    const s = await start(isolatedBaseDir('e-kind'));
    const bad = await postJson(s.base, { sourcePath: src, kind: 'memoir' });
    expect(bad.status).toBe(400);
    const body = (await bad.json()) as { error: string; detail?: string };
    expect(body.error).toBe('bad_source');
    expect(typeof body.detail).toBe('string');
    for (const kind of ['answer', 'spec', 'doc']) {
      const ok = await postJson(s.base, { sourcePath: src, kind });
      expect(ok.status, kind).toBe(201);
    }
    await s.close();
  });

  it('400 bad_body: не-JSON / sourcePath не строка / title не строка', async () => {
    const s = await start(isolatedBaseDir('e-body'));
    const raw = await fetch(`${s.base}/api/library`, { method: 'POST', body: 'not json' });
    expect(raw.status).toBe(400);
    expect(((await raw.json()) as { error: string }).error).toBe('bad_body');
    const noPath = await postJson(s.base, { title: 'x' });
    expect(((await noPath.json()) as { error: string }).error).toBe('bad_body');
    const badTitle = await postJson(s.base, { sourcePath: writeSource('bt.md', '# t\n'), title: 7 });
    expect(badTitle.status).toBe(400);
    expect(((await badTitle.json()) as { error: string }).error).toBe('bad_body');
    await s.close();
  });

  it('методы: PUT /api/library → 405; GET /api/library/<id> → 404 JSON', async () => {
    const s = await start(isolatedBaseDir('e-method'));
    const put = await fetch(`${s.base}/api/library`, { method: 'PUT' });
    expect(put.status).toBe(405);
    const getOne = await fetch(`${s.base}/api/library/deadbeef`);
    expect(getOne.status).toBe(404);
    expect(((await getOne.json()) as { error: string }).error).toBe('not_found');
    await s.close();
  });

  it('DELETE несуществующего id → 404 not_found', async () => {
    const s = await start(isolatedBaseDir('e-del'));
    const r = await fetch(`${s.base}/api/library/deadbeef`, { method: 'DELETE' });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'not_found' });
    await s.close();
  });
});

/* ──────────────────── редизайн 5.1 §1: флаг adapt ─────────────────────────── */

describe('POST /api/library — adapt: строгая проверка и default', () => {
  it('adapt:false → 201, запись и на диске с adapt:false; ссылка читалки без пайплайна', async () => {
    const libDir = isolatedBaseDir('adapt-false');
    const src = writeSource('agent-answer.md', '# Уже адаптирован\n');
    const s = await start(libDir);
    const r = await postJson(s.base, { sourcePath: src, kind: 'answer', adapt: false });
    expect(r.status).toBe(201);
    const { item } = (await r.json()) as { item: LibraryItem };
    expect(item.adapt).toBe(false);
    const onDisk = JSON.parse(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8')) as LibraryItem[];
    expect(onDisk.find((e) => e.id === item.id)?.adapt).toBe(false);
    await s.close();
  });

  it('adapt:true (явно) → 201, adapt:true', async () => {
    const src = writeSource('adapt-true.md', '# t\n');
    const s = await start(isolatedBaseDir('adapt-true'));
    const r = await postJson(s.base, { sourcePath: src, adapt: true });
    expect(r.status).toBe(201);
    const { item } = (await r.json()) as { item: LibraryItem };
    expect(item.adapt).toBe(true);
    await s.close();
  });

  it('adapt не boolean → 400 bad_source с detail (строгость как у kind)', async () => {
    const src = writeSource('adapt-bad.md', '# t\n');
    const s = await start(isolatedBaseDir('adapt-bad'));
    for (const bad of ['yes', 1, null, {}, []]) {
      const r = await postJson(s.base, { sourcePath: src, adapt: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      const body = (await r.json()) as { error: string; detail?: string };
      expect(body.error, JSON.stringify(bad)).toBe('bad_source');
      expect(typeof body.detail).toBe('string');
    }
    await s.close();
  });
});

describe('миграция: старый index.json без adapt', () => {
  const mkEntry = (id: string): Omit<LibraryItem, 'adapt'> => ({
    id,
    title: `t-${id}`,
    kind: 'doc',
    project: 'p',
    path: path.join(tmp, 'legacy-copy', `${id}.md`), // вне baseDir: DELETE не тронет чужой файл
    addedAt: '2026-01-01T00:00:00.000Z',
  });

  function seedLegacyIndex(libDir: string, ids: string[]): void {
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(libDir, 'index.json'), JSON.stringify(ids.map(mkEntry)));
  }

  it('GET отдаёт adapt:true, НО файл на диске не переписан (мутации не было)', async () => {
    const libDir = isolatedBaseDir('mig-readonly');
    seedLegacyIndex(libDir, ['leg00001']);
    const s = await start(libDir);
    const { items } = (await (await fetch(`${s.base}/api/library`)).json()) as { items: LibraryItem[] };
    expect(items.map((e) => [e.id, e.adapt])).toEqual([['leg00001', true]]);
    expect(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8')).not.toContain('adapt');
    await s.close();
  });

  it('POST поверх легаси-индекса: все записи на диске получают adapt', async () => {
    const libDir = isolatedBaseDir('mig-post');
    seedLegacyIndex(libDir, ['leg00002']);
    const src = writeSource('mig-new.md', '# new\n');
    const s = await start(libDir);
    const r = await postJson(s.base, { sourcePath: src });
    expect(r.status).toBe(201);
    const onDisk = JSON.parse(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8')) as LibraryItem[];
    expect(onDisk).toHaveLength(2);
    expect(onDisk.every((e) => typeof e.adapt === 'boolean')).toBe(true);
    await s.close();
  });

  it('DELETE поверх легаси-индекса: оставшиеся записи получают adapt', async () => {
    const libDir = isolatedBaseDir('mig-del');
    seedLegacyIndex(libDir, ['leg00003', 'leg00004']);
    const s = await start(libDir);
    const del = await fetch(`${s.base}/api/library/leg00003`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const onDisk = JSON.parse(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8')) as LibraryItem[];
    expect(onDisk.map((e) => e.id)).toEqual(['leg00004']);
    expect(onDisk[0]!.adapt).toBe(true);
    await s.close();
  });
});

/* ──────────────────────── index.json: устойчивость ────────────────────────── */

describe('битый index.json — не падаем', () => {
  it('GET → {items: []} + warning в stderr; POST сохраняет исходные байты', async () => {
    const libDir = isolatedBaseDir('corrupt');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(libDir, 'index.json'), '{ this is not json');
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const s = await start(libDir);
      const r = await fetch(`${s.base}/api/library`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ items: [] });
      expect(spy.mock.calls.map((c) => String(c[0])).some((m) => m.includes('library'))).toBe(true);

      const src = writeSource('after-corrupt.md', '# rebuilt\n');
      const post = await postJson(s.base, { sourcePath: src });
      expect(post.status).toBe(500);
      expect(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8')).toBe('{ this is not json');
      await s.close();
    } finally {
      spy.mockRestore();
    }
  });

  it('нечитаемые записи отбрасываются, валидные — остаются', async () => {
    const libDir = isolatedBaseDir('junk');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'index.json'),
      JSON.stringify([
        { id: 'ok000001', title: 't', kind: 'doc', project: 'p', path: path.join(libDir, 'p', 'x.md'), addedAt: '2026-01-01T00:00:00.000Z' },
        { id: 42 },
        'junk',
        { id: 'ok000002', title: 't', kind: 'nope', project: 'p', path: 'rel.md', addedAt: '2026-01-01T00:00:00.000Z' },
      ]),
    );
    const s = await start(libDir);
    const { items } = (await (await fetch(`${s.base}/api/library`)).json()) as { items: LibraryItem[] };
    expect(items.map((e) => e.id)).toEqual(['ok000001']);
    const index = path.join(libDir, 'index.json');
    const before = fs.readFileSync(index);
    const deletion = await fetch(s.base + '/api/library/ok000001', { method: 'DELETE' });
    expect(deletion.status).toBe(500);
    expect(fs.readFileSync(index)).toEqual(before);
    await s.close();
  });
});

/* ─────────────────────────── конкурентные POST ────────────────────────────── */

describe('параллельные POST сериализуются (in-process chain)', () => {
  it('independent writers sharing a library cannot enter the index transaction together', async () => {
    const dir = isolatedBaseDir('writer-lock');
    const order: string[] = [];
    async function write(label: string) {
      await enqueueLibrary(makeLibraryCtx(dir), async () => {
        order.push(label);
        await new Promise(resolve => setTimeout(resolve, 40));
        order.push(label);
      });
    }
    await Promise.all([write('a'), write('b')]);
    expect(order[0]).toBe(order[1]);
    expect(order[2]).toBe(order[3]);
  });

  it('два одновременных POST → обе записи в index.json', async () => {
    const libDir = isolatedBaseDir('concurrent');
    const a = writeSource('conc-a.md', '# A\n');
    const b = writeSource('conc-b.md', '# B\n');
    const s = await start(libDir);
    const [ra, rb] = await Promise.all([
      postJson(s.base, { sourcePath: a, project: 'p' }),
      postJson(s.base, { sourcePath: b, project: 'p' }),
    ]);
    expect(ra.status).toBe(201);
    expect(rb.status).toBe(201);
    const indexRaw = JSON.parse(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8')) as unknown[];
    expect(indexRaw).toHaveLength(2);
    const ids = new Set(indexRaw.map((e) => (e as { id: string }).id));
    expect(ids.size).toBe(2);
    const { items } = (await (await fetch(`${s.base}/api/library`)).json()) as { items: LibraryItem[] };
    expect(items).toHaveLength(2);
    // обе копии на диске
    for (const it of items) expect(fs.existsSync(it.path)).toBe(true);
    await s.close();
  });
});

/* ───── allowlist: /api/adapted|/api/doc НЕ имеют регистрации путей — копия
 * библиотеки читается тем же механизмом, что файл из `sr <file>`. Тест
 * фиксирует фактическое поведение (см. security.ts: «the document may live
 * anywhere the user can read»). ─────────────────────────────────────────────── */

describe('library-копия читаема read-endpoint’ами (allowlist-факт)', () => {
  it('POST /api/library → GET /api/doc читает копию; /api/adapted не 403', async () => {
    const libDir = isolatedBaseDir('allowlist');
    const src = writeSource('readable.md', '# Readable\n\nbody\n');
    const s = await start(libDir, { home: path.join(tmp, 'home-allowlist') });
    const r = await postJson(s.base, { sourcePath: src, project: 'p' });
    const { item } = (await r.json()) as { item: LibraryItem };

    const doc = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(item.path)}`);
    expect(doc.status).toBe(200);
    expect(((await doc.json()) as { content: string }).content).toContain('Readable');

    const adapted = await fetch(`${s.base}/api/adapted?path=${encodeURIComponent(item.path)}`);
    // без LLM-конфига — 503 no_llm_config; главное: путь НЕ отвергнут (не 400/403/404)
    expect(adapted.status).not.toBe(403);
    expect([400, 403, 404]).not.toContain(adapted.status);
    expect(adapted.status).toBe(503);
    await s.close();
  });
});

/* ─────────────────────── не ломаем чужие 404-ожидания ─────────────────────── */

describe('маршрутизация /api/library не мешает прочим маршрутам', () => {
  it('GET /api/library требует GET; неизвестный /api/* остаётся 404 JSON', async () => {
    const s = await start(isolatedBaseDir('routes'));
    const nope = await fetch(`${s.base}/api/nope`);
    expect(nope.status).toBe(404);
    expect(nope.headers.get('content-type')).toMatch(/application\/json/);
    const health = await fetch(`${s.base}/health`);
    expect(health.status).toBe(200);
    await s.close();
  });

  it('Host allowlist действует и на /api/library (403 до маршрутизации)', async () => {
    const s = await start(isolatedBaseDir('host'));
    const port = Number(new URL(s.base).port);
    const raw = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: LOOPBACK_HOST, port, path: '/api/library', method: 'GET', headers: { host: 'evil.com' } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(raw.status).toBe(403);
    expect(JSON.parse(raw.body)).toEqual({ error: 'host' });
    await s.close();
  });
});

describe('publication identity', () => {
  it('concurrent retries converge, a later adapted copy wins and survives restart', async () => {
    const dir = isolatedBaseDir('replay');
    let server = await start(dir);
    const raw = { sourcePath: writeSource('raw.md', 'raw'), kind: 'answer', project: 'p', sourceId: 'turn1' };
    const adapted = { ...raw, sourcePath: writeSource('adapted.md', 'adapted'), title: 'Ready', adapt: false };
    try {
      const first = await (await postJson(server.base, raw)).json() as { item: LibraryItem };
      await server.close();
      server = await start(dir);
      for (const payload of [adapted, raw]) {
        const responses = await Promise.all([postJson(server.base, payload), postJson(server.base, payload)]);
        for (const r of responses) {
          expect(r.status).toBe(201);
          const { item } = await r.json() as { item: LibraryItem };
          expect(item).toMatchObject({ id: first.item.id, sourceId: 'turn1', adapt: false, title: 'Ready' });
          expect(fs.readFileSync(item.path, 'utf8')).toBe('adapted');
        }
      }
      await postJson(server.base, { ...raw, sourceId: 'otherSession' });
      await postJson(server.base, { ...raw, project: 'otherProject', sourceId: 'otherTurn' });
      await postJson(server.base, { sourcePath: raw.sourcePath, kind: 'answer' });
      const list = await (await fetch(server.base + '/api/library')).json() as { items: LibraryItem[] };
      expect(list.items).toHaveLength(4);
    } finally { await server.close(); }
  });
});
