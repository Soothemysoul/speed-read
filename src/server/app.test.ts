import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeServer, readDoc, SERVER_VERSION, LOOPBACK_HOST, statusForDocError } from './app.ts';
import type { DocReadFs } from './app.ts';
import { MAX_DOC_BYTES } from './security.ts';
import type { DocPathError } from './security.ts';

const MB = 1024 * 1024;

let tmp: string;
let home: string;
let webRoot: string;
let docDir: string;

/** Per-test server on the loopback interface, random port. */
async function start(overrides?: Partial<{ home: string; webRoot: string }>) {
  const server: http.Server = makeServer({ home: overrides?.home ?? home, webRoot: overrides?.webRoot ?? webRoot });
  await new Promise<void>((res) => server.listen(0, LOOPBACK_HOST, res));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  const base = `http://${LOOPBACK_HOST}:${addr.port}`;
  return { base, close: () => new Promise<void>((res) => server.close(() => res())) };
}

/**
 * M-A: сервер отдаёт doc.path КАНОНЧЕСКИМ (realpathSync.native на Windows — см.
 * security.ts), поэтому ожидаемое значение в тестах считается тем же способом.
 * На POSIX — обычный realpathSync (tam регистр значим, native не применяется).
 */
const realPath = (p: string): string =>
  process.platform === 'win32' ? fs.realpathSync.native(p) : fs.realpathSync(p);

function writeDoc(name: string, body: string): string {
  const p = path.join(docDir, name);
  fs.writeFileSync(p, body);
  return p;
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-app-'));
  home = path.join(tmp, 'home');
  webRoot = path.join(tmp, 'web');
  docDir = path.join(tmp, 'docs');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(webRoot, { recursive: true });
  fs.mkdirSync(docDir, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>speed-read</title><div id=root></div>');
  fs.writeFileSync(path.join(webRoot, 'app.js'), 'console.log(1)');
  fs.writeFileSync(path.join(webRoot, 'theme.css'), ':root{--bg:#000}');
  fs.writeFileSync(path.join(webRoot, 'icon.svg'), '<svg/>');
  // хэшированные ассеты vite — для теста cache-control (public, immutable)
  fs.mkdirSync(path.join(webRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'assets', 'index-abc123.js'), 'export const x=1');
  fs.mkdirSync(path.join(webRoot, 'fonts'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'fonts', 'golos-400.woff2'), 'wOF2');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'DO-NOT-SERVE');
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('GET /health', () => {
  it('ok, pid, version — spec §2.2', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, pid: process.pid, version: SERVER_VERSION });
    await s.close();
  });
});

describe('GET /api/doc', () => {
  it('200 с path/mtimeMs/size/content', async () => {
    const body = '# Заголовок\n\nПервый абзац.\n';
    const p = writeDoc('ok.md', body);
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { path: string; mtimeMs: number; size: number; content: string };
    expect(j).toEqual({
      path: realPath(p),
      mtimeMs: expect.any(Number),
      size: Buffer.byteLength(body, 'utf8'),
      content: body,
    });
    await s.close();
  });

  it('400 not_abs на относительный путь', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=README.md`);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'not_abs' });
    await s.close();
  });

  it('400 ext на .exe', async () => {
    // Настоящий файл в docDir-фикстуре, а не «C:\Windows\notepad.exe»: на POSIX
    // такой путь не абсолютный, и маршрут ответил бы not_abs вместо ext.
    const p = writeDoc('evil.exe', 'MZ');
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'ext' });
    await s.close();
  });

  it('400 size на >2 МБ', async () => {
    const p = writeDoc('big.md', Buffer.alloc(3 * MB, 0x61).toString('utf8'));
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'size' });
    await s.close();
  });

  it('404 missing на несуществующий файл', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(path.join(docDir, 'ghost.md'))}`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'missing' });
    await s.close();
  });

  it('ответ /api/doc не кэшируется (баннер «файл изменён» читает свежий mtime)', async () => {
    const p = writeDoc('nocache.md', 'x');
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(r.headers.get('cache-control')).toBe('no-store');
    await s.close();
  });

  it('маппинг кодов ошибки в HTTP-статус — spec §2.2', () => {
    const codes: DocPathError[] = ['not_abs', 'ext', 'size', 'symlink', 'missing'];
    expect(codes.map(statusForDocError)).toEqual([400, 400, 400, 400, 404]);
  });

  it('400 not_abs без параметра path', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api/doc`);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'not_abs' });
    await s.close();
  });

  it('не-JSON ответ не ломает: content отдаётся как есть (utf8)', async () => {
    const body = 'Привет, мир — txt как markdown\n';
    const p = writeDoc('plain.txt', body);
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    const j = (await r.json()) as { content: string };
    expect(j.content).toBe(body);
    await s.close();
  });
});

describe('GET /api/stat', () => {
  /** Дом с историей: stat НЕ должен двигать «Недавние». */
  const homes: string[] = [];
  function isolatedHome(): string {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-home-stat-'));
    homes.push(h);
    return h;
  }
  afterAll(() => {
    for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
  });

  it('200 {mtimeMs,size} — без поля content', async () => {
    const body = '# Заголовок\n\nПервый абзац.\n';
    const p = writeDoc('stat.md', body);
    const s = await start();
    const r = await fetch(`${s.base}/api/stat?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { mtimeMs: number; size: number; content?: string };
    expect(j).toEqual({ mtimeMs: fs.statSync(p).mtimeMs, size: Buffer.byteLength(body, 'utf8') });
    expect('content' in j).toBe(false); // опрос mtime не тянет тело файла
    expect(r.headers.get('cache-control')).toBe('no-store');
    await s.close();
  });

  it('отдаёт СВЕЖИЙ mtime после правки файла (для mtime-баннера читалки)', async () => {
    const p = writeDoc('stat-fresh.md', 'old');
    const s = await start();
    const before = (await (await fetch(`${s.base}/api/stat?path=${encodeURIComponent(p)}`)).json()) as {
      mtimeMs: number;
    };
    // mtimeMs берётся из fs, поэтому правку делаем с заметно более поздным временем
    const touched = new Date(Date.now() + 5000);
    fs.utimesSync(p, touched, touched);
    const after = (await (await fetch(`${s.base}/api/stat?path=${encodeURIComponent(p)}`)).json()) as {
      mtimeMs: number;
      size: number;
    };
    expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs);
    expect(after.size).toBe(3);
    await s.close();
  });

  it('НЕ трогает recent.json: ни новой записи, ни lastOpened, ни порядка', async () => {
    const a = writeDoc('stat-a.md', 'a');
    const b = writeDoc('stat-b.md', 'bb');
    const s = await start({ home: isolatedHome() });
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(a)}`);
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(b)}`);
    const list = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{
      path: string;
      lastOpened: number;
    }>;
    expect(list.map((e) => e.path)).toEqual([realPath(b), realPath(a)]);

    // 20 «опросов mtime» открытого файла — как у читалки, которая висит час
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${s.base}/api/stat?path=${encodeURIComponent(a)}`);
      expect(r.status).toBe(200);
    }
    const after = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{
      path: string;
      lastOpened: number;
    }>;
    expect(after).toEqual(list); // ни порядка, ни lastOpened
    await s.close();
  });

  it('404 missing на несуществующий файл — тот же код, что /api/doc', async () => {
    const s = await start();
    const ghost = await fetch(`${s.base}/api/stat?path=${encodeURIComponent(path.join(docDir, 'ghost.md'))}`);
    expect(ghost.status).toBe(404);
    expect(await ghost.json()).toEqual({ error: 'missing' });
    await s.close();
  });

  it('тот же маппинг 400/404, что /api/doc: not_abs, ext, size, без path', async () => {
    const big = writeDoc('stat-big.md', Buffer.alloc(3 * MB, 0x61).toString('utf8'));
    const exe = writeDoc('stat-evil.exe', 'MZ');
    const s = await start();
    const cases: [string, number, string][] = [
      ['README.md', 400, 'not_abs'],
      [exe, 400, 'ext'],
      [big, 400, 'size'],
      ['', 400, 'not_abs'],
    ];
    for (const [p, status, code] of cases) {
      const r = await fetch(`${s.base}/api/stat?path=${encodeURIComponent(p)}`);
      expect(r.status, p || '<empty>').toBe(status);
      expect(await r.json(), p || '<empty>').toEqual({ error: code });
    }
    await s.close();
  });

  it('POST /api/stat → 405', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api/stat?path=${encodeURIComponent(writeDoc('stat-m.md', 'x'))}`, {
      method: 'POST',
    });
    expect(r.status).toBe(405);
    await s.close();
  });
});

describe('GET /api/recent', () => {
  /** Дом с историей от других тестов не годится: список сверяется точно. */
  const homes: string[] = [];
  function isolatedHome(): string {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-home-'));
    homes.push(h);
    return h;
  }
  afterAll(() => {
    for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
  });

  it('пустой список до первого обращения', async () => {
    const s = await start({ home: isolatedHome() });
    const r = await fetch(`${s.base}/api/recent`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([]);
    await s.close();
  });

  it('пополняется при каждом успешном /api/doc, новые сверху', async () => {
    const a = writeDoc('a.md', 'a');
    const b = writeDoc('b.md', 'bb');
    const s = await start({ home: isolatedHome() });
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(a)}`);
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(b)}`);
    const list = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{
      path: string; mtimeMs: number; lastOpened: number;
    }>;
    expect(list.map((e) => e.path)).toEqual([realPath(b), realPath(a)]);
    expect(list[0].mtimeMs).toBe(fs.statSync(b).mtimeMs);
    for (const e of list) {
      expect(e.lastOpened).toEqual(expect.any(Number));
      expect(path.isAbsolute(e.path)).toBe(true); // канонический абсолютный путь
    }
    await s.close();
  });

  it('повторное открытие не дублирует запись, а поднимает её наверх', async () => {
    const a = writeDoc('dup-a.md', 'a');
    const b = writeDoc('dup-b.md', 'b');
    const s = await start({ home: isolatedHome() });
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(a)}`);
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(b)}`);
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(a)}`);
    const list = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{ path: string }>;
    expect(list.map((e) => e.path)).toEqual([realPath(a), realPath(b)]);
    await s.close();
  });

  it('не добавляет запись при неудачном /api/doc', async () => {
    const s = await start({ home: isolatedHome() });
    const before = await (await fetch(`${s.base}/api/recent`)).json();
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(path.join(docDir, 'nope.md'))}`);
    expect(await (await fetch(`${s.base}/api/recent`)).json()).toEqual(before);
    await s.close();
  });

  it('режет до 20 записей, оставляет последние', async () => {
    const s = await start({ home: isolatedHome() });
    const names: string[] = [];
    for (let i = 0; i < 23; i++) {
      const p = writeDoc(`r${i}.md`, String(i));
      names.push(realPath(p));
      await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    }
    const list = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{ path: string }>;
    expect(list).toHaveLength(20);
    expect(list.map((e) => e.path)).toEqual(names.slice(3).reverse());
    await s.close();
  });

  it('recent.json лежит в home и переживает перезапуск сервера', async () => {
    const p = writeDoc('persist.md', 'x');
    const h = isolatedHome();
    const s1 = await start({ home: h });
    await fetch(`${s1.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(fs.existsSync(path.join(h, 'recent.json'))).toBe(true);
    await s1.close();

    const s2 = await start({ home: h });
    const list = (await (await fetch(`${s2.base}/api/recent`)).json()) as Array<{ path: string }>;
    expect(list.map((e) => e.path)).toEqual([realPath(p)]);
    await s2.close();
  });

  it('recent.json недоступен для записи (это каталог): /api/doc всё равно 200', async () => {
    // Recents — best-effort: сломанный state-dir не имеет права ломать чтение.
    const h = isolatedHome();
    fs.mkdirSync(path.join(h, 'recent.json'));
    const s = await start({ home: h });
    const p = writeDoc('unwritable-recent.md', 'x');
    const doc = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(doc.status).toBe(200);
    // список живёт в памяти, а на диск не лёг (каталог вместо файла цел)
    const list = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{ path: string }>;
    expect(list.map((e) => e.path)).toEqual([realPath(p)]);
    expect(fs.statSync(path.join(h, 'recent.json')).isDirectory()).toBe(true);
    await s.close();
  });

  it('recent.json пишется атомарно: tmp+rename, в home не остаётся *.tmp (review MINOR)', async () => {
    const h = isolatedHome();
    const s = await start({ home: h });
    const a = writeDoc('atomic-a.md', 'a');
    const b = writeDoc('atomic-b.md', 'b');
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(a)}`);
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(b)}`);
    // читатель никогда не видит полутралый json: единственный файл — сам recent.json
    expect(fs.readdirSync(h)).toEqual(['recent.json']);
    expect(fs.existsSync(path.join(h, 'recent.json.tmp'))).toBe(false);
    const list = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{ path: string }>;
    expect(list.map((e) => e.path)).toEqual([realPath(b), realPath(a)]);
    await s.close();
  });

  it('битый recent.json не роняет сервер и перечитывается при след. открытии', async () => {
    const h = isolatedHome();
    fs.writeFileSync(path.join(h, 'recent.json'), '{ this is not json');
    const s = await start({ home: h });
    const r = await fetch(`${s.base}/api/recent`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([]);
    const p = writeDoc('after-corrupt.md', 'x');
    await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    const list = (await (await fetch(`${s.base}/api/recent`)).json()) as Array<{ path: string }>;
    expect(list.map((e) => e.path)).toEqual([realPath(p)]);
    await s.close();
  });
});

describe('статика webRoot', () => {
  it('`/` отдаёт index.html с content-type text/html', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    expect(await r.text()).toContain('speed-read');
    await s.close();
  });

  it('отдаёт .js/.css/.svg с правильными content-type', async () => {
    const s = await start();
    for (const [file, type] of [['app.js', /javascript/], ['theme.css', /text\/css/], ['icon.svg', /image\/svg\+xml/]] as const) {
      const r = await fetch(`${s.base}/${file}`);
      expect(r.status, file).toBe(200);
      expect(r.headers.get('content-type'), file).toMatch(type);
    }
    await s.close();
  });

  it('роут SPA (`/read`) → index.html fallback', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/read`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('speed-read');
    // content-type обязан прийти из index.html, а не из запрошенного пути
    expect(r.headers.get('content-type')).toMatch(/^text\/html/);
    await s.close();
  });

  it('traversal `/..%2f..%2fx` → 404 и файл не утекает', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/..%2f..%2fsecret.txt`, { redirect: 'manual' });
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain('DO-NOT-SERVE');
    await s.close();
  });

  it('traversal `/../secret.txt` (сырой, не нормализованный путь) → 404', async () => {
    const s = await start();
    const raw = await rawGet(s.base, '/../secret.txt');
    expect(raw.status).toBe(404);
    expect(raw.body).not.toContain('DO-NOT-SERVE');
    await s.close();
  });

  it('traversal через `%2e%2e%2f` → 404', async () => {
    const s = await start();
    const raw = await rawGet(s.base, '/%2e%2e%2fsecret.txt');
    expect(raw.status).toBe(404);
    expect(raw.body).not.toContain('DO-NOT-SERVE');
    await s.close();
  });

  it('несуществующий ассет с расширением → 404 (не index)', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/missing.css`);
    expect(r.status).toBe(404);
    await s.close();
  });

  it('неизвестный /api/* → 404 JSON, не index.html', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api/nope`);
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
    await s.close();
  });

  it('POST /health → 405', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/health`, { method: 'POST' });
    expect(r.status).toBe(405);
    await s.close();
  });

  it('без index.html в webRoot: `/` и роуты → 404, а не 500', async () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-web-empty-'));
    const s = await start({ webRoot: emptyRoot });
    expect((await fetch(`${s.base}/`)).status).toBe(404);
    expect((await fetch(`${s.base}/read`)).status).toBe(404);
    await s.close();
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  });

  it('битый request-target (`//%zz`) → 400, а не exception', async () => {
    const s = await start();
    const raw = await rawGet(s.base, '//%zz%zz');
    expect(raw.status).toBe(400);
    // сервер жив после плохого запроса
    expect((await fetch(`${s.base}/health`)).status).toBe(200);
    await s.close();
  });

  it('битая процент-кодировка в пути → 404, не 500', async () => {
    const s = await start();
    const raw = await rawGet(s.base, '/%zz%zz.png');
    expect(raw.status).toBe(404);
    // сервер жив: следующий запрос обслуживается как обычно
    expect(((await (await fetch(`${s.base}/health`)).json()) as { ok: boolean }).ok).toBe(true);
    await s.close();
  });

  it('последний рубеж: исключение внутри маршрута не убивает процесс', async () => {
    // Единственный способ детерминированно получить внутреннюю ошибку —
    // сломать запись ответа. Проверяем, что барьер ловит её, а не отдаёт
    // дело до uncaughtException (демон живёт дольше одной вкладки).
    const server = makeServer({ home, webRoot });
    const req = { method: 'GET', url: '/', headers: {} } as unknown as http.IncomingMessage;
    const attempts: number[] = [];
    let destroyed = 0;
    const res = {
      headersSent: false,
      writeHead(status: number) {
        attempts.push(status);
        throw new Error('socket exploded');
      },
      end() {},
      destroy() {
        destroyed++;
      },
    } as unknown as http.ServerResponse;

    expect(() => server.emit('request', req, res)).not.toThrow();
    expect(attempts).toEqual([200, 500]); // отдали 500, и он тоже не лёг в сокет
    expect(destroyed).toBe(1); // гасим сокет, процесс жив

    // если часть ответа уже ушла — только destroy, без попытки дописать 500
    const half = { ...res, headersSent: true } as unknown as http.ServerResponse;
    attempts.length = 0;
    destroyed = 0;
    expect(() => server.emit('request', req, half)).not.toThrow();
    expect(attempts).toEqual([200]); // первая запись, повторной (500) не было
    expect(destroyed).toBe(1);
  });
});

/* ──────── Polish task 13: хвостовые слеши на health и api-маршрутах ────────
 * «5 маршрутов» spec §2.2 не означают «ровно этот текст URL»: /health/ не
 * обязан уезжать в SPA-fallback (index.html 200 там, где клиент ждёт JSON, —
 * худший из возможных ответов API). Нормализация только для /health|/api,
 * статика (включая SPA-роуты со слешем) живёт по-старому.
 */
describe('trailing slash на health/api (polish task 13)', () => {
  it('/health/ → тот же JSON, что /health', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/health/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
    expect(await r.json()).toEqual({ ok: true, pid: process.pid, version: SERVER_VERSION });
    await s.close();
  });

  it('/api/recent/ → JSON-массив, а не index.html', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api/recent/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
    expect(Array.isArray(await r.json())).toBe(true);
    await s.close();
  });

  it('/api/doc/?path=… → работает, маршрут узнаётся без хвостового слеша', async () => {
    const p = writeDoc('slash-doc.md', '# t\n');
    const s = await start();
    const r = await fetch(`${s.base}/api/doc/?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { content: string }).content).toContain('# t');
    await s.close();
  });

  it('/api/ → 404 JSON (namespace, не SPA)', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api/`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'not_found' });
    await s.close();
  });

  it('HEAD /health → 405 (как есть: GET-only, HEAD не обещали)', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/health`, { method: 'HEAD' });
    expect(r.status).toBe(405);
    await s.close();
  });

  it('SPA-роут со слешем (`/read/`) остаётся index.html, не ломается', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/read/`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('speed-read');
    await s.close();
  });
});

/* ───────────── W1c: Content-Security-Policy ───────────────────────
 * C-1 (final review): CSP — последний рубеж после XSS в static-блоке: без него
 * инлайновый `onerror` дотягивает до произвольного.origin. default-deny +
 * скрипты/соединения только себе; инлайные стили — нужны (Chrome/Stage/Reader
 * кладут <style> в DOM); font-src 'self' — self-host шрифтов (spec §10,
 * заваливается заранее, до приезда woff2), img-src data: — инлайн-SVG иконки.
 * Мутации-контроль: убрать CSP из sendFile → красные оба теста.
 */
describe('CSP на html-ответах (C-1)', () => {
  const CSP =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'";

  it('`/` (index.html) отдаёт CSP spec-значения', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/`);
    expect(r.headers.get('content-security-policy')).toBe(CSP);
    await s.close();
  });

  it('SPA-fallback (`/read`) тоже с CSP — это тот же html-документ', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/read`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toBe(CSP);
    await s.close();
  });

  it('js-ассет CSP не нужен (заголовок действует на документ), но и он не ломается', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/app.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toBe(CSP);
    await s.close();
  });
});

/* ─────────────── Polish task 2: nosniff + cache-control статики ────────────
 * nosniff на всю статику: без него браузер может «понюхать» octet-stream и
 * исполнить. Кэш: index.html (содержимое без хэша) — no-cache, иначе после
 * пересборки браузер кормит старым <script src="/assets/…">; /assets/* (имена
 * с хэшем vite) — immutable, перечитывать их смысла нет; прочая статика без
 * хэша в имени — тоже no-cache (safe default).
 */
describe('заголовки статики (polish task 2)', () => {
  it('x-content-type-options: nosniff на html, js и svg', async () => {
    const s = await start();
    for (const p of ['/', '/app.js', '/icon.svg', '/read']) {
      const r = await fetch(`${s.base}${p}`);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('x-content-type-options'), p).toBe('nosniff');
    }
    await s.close();
  });

  it('index.html (и SPA-fallback) — cache-control: no-cache', async () => {
    const s = await start();
    expect((await fetch(`${s.base}/`)).headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(`${s.base}/read`)).headers.get('cache-control')).toBe('no-cache');
    await s.close();
  });

  it('хэшированный /assets/* — public, immutable; не-asset js — no-cache', async () => {
    const s = await start();
    const asset = await fetch(`${s.base}/assets/index-abc123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toMatch(/^public,/);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect((await fetch(`${s.base}/app.js`)).headers.get('cache-control')).toBe('no-cache');
    await s.close();
  });

  it('woff2 отдаётся как font/woff2 (self-host шрифтов, spec §10)', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/fonts/golos-400.woff2`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('font/woff2');
    await s.close();
  });
});

/* ─────────── fix-review: nosniff на JSON-ответах (sendJson) ────────────────
 * Тело не HTML, но однотипный заголовок со статикой обходится дешевле, чем
 * вспоминать, какой маршрут что прикрывает: ни один json-ответ не должен
 * отдаваться «на понюх» как другой тип (X-Content-Type-Options: nosniff).
 */
describe('x-content-type-options: nosniff на JSON (sendJson)', () => {
  it('все JSON-ответы — 200 и ошибочные — идут с nosniff', async () => {
    const s = await start();
    const targets = ['/health', '/api/recent', '/api', '/api/doc?path=relative.md'];
    for (const t of targets) {
      const r = await fetch(`${s.base}${t}`);
      expect(r.headers.get('content-type'), t).toMatch(/application\/json/);
      expect(r.headers.get('x-content-type-options'), t).toBe('nosniff');
    }
    const p = writeDoc('nosniff-doc.md', 'x');
    const ok = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    await s.close();
  });
});

/* ───────────────── W2 (I-1): DNS-rebinding → allowlist заголовка Host ─────
 * Bind на loopback от rebinding НЕ защищает: вредоносный домен переезжает на
 * 127.0.0.1 и браузер шлёт запрос «как на свой» origin. Порт фактический
 * (listen(0)), поэтому Host сверяется с ним же. 403 {error:'host'} — и Маршрут
 * дальше не выполняется (ни /api/doc, ни статика).
 */
describe('Host allowlist (I-1)', () => {
  function rawRequest(port: number, hostHeader: string | undefined, target = '/health') {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: LOOPBACK_HOST, port, path: target, method: 'GET', ...(hostHeader === undefined ? { setHost: false } : { headers: { host: hostHeader } }) },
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
  }

  it('Host: 127.0.0.1:<порт> — ок', async () => {
    const s = await start();
    const port = new URL(s.base).port;
    const r = await rawRequest(Number(port), `127.0.0.1:${port}`);
    expect(r.status).toBe(200);
    await s.close();
  });

  it('Host: localhost:<порт> — ок', async () => {
    const s = await start();
    const port = new URL(s.base).port;
    const r = await rawRequest(Number(port), `localhost:${port}`);
    expect(r.status).toBe(200);
    await s.close();
  });

  it('Host: evil.com → 403 {error:"host"}, /health не отвечает', async () => {
    const s = await start();
    const port = new URL(s.base).port;
    const r = await rawRequest(Number(port), 'evil.com');
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toEqual({ error: 'host' });
    await s.close();
  });

  it('Host: 127.0.0.1:<чужой порт> → 403 (порт обязателен и обязан совпасть)', async () => {
    const s = await start();
    const r = await rawRequest(Number(new URL(s.base).port), '127.0.0.1:1');
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toEqual({ error: 'host' });
    await s.close();
  });

  it('Host отсутствует вовсе → 403 (дефолт — не проходить)', async () => {
    const s = await start();
    const r = await rawRequest(Number(new URL(s.base).port), undefined);
    // HTTP/1.1 без Host node режет сам (400), до нашего роутера такой запрос не
    // доживает — поэтому «без Host» проверяем HTTP/1.0-строкой ниже.
    expect(r.status).toBe(400);
    await s.close();
  });

  it('HTTP/1.0 без Host (parser его пропускает) → 403 {error:"host"}', async () => {
    const s = await start();
    const port = Number(new URL(s.base).port);
    const raw = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(port, LOOPBACK_HOST, () => sock.write('GET /health HTTP/1.0\r\n\r\n'));
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (c: string) => (buf += c));
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
    expect(raw.split('\r\n')[0]).toContain('403');
    expect(raw).toContain('"error":"host"');
    await s.close();
  });

  it('403 отдаётся и на /api/doc: вредный host не читает файлы', async () => {
    const p = writeDoc('host-doc.md', 'x');
    const s = await start();
    const port = Number(new URL(s.base).port);
    const r = await rawRequest(port, 'evil.com', `/api/doc?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toEqual({ error: 'host' });
    await s.close();
  });
});

/* ───────────── W4 (T234 #5, #7): голый /api и размер ПОСЛЕ чтения ───────── */
describe('/api без слеша и post-read размер (T234 #5/#7)', () => {
  it('GET /api (без хвостового слеша) → 404 JSON, НЕ index.html', async () => {
    const s = await start();
    const r = await fetch(`${s.base}/api`);
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
    expect(await r.text()).not.toContain('speed-read');
    await s.close();
  });

  it('/api/doc: файл вырос между stat и read → 413 {error:"size"}, тело не утекает', async () => {
    // TOCTOU: валидатор увидел 10 байт, а реальный read вернул 3 МБ. size на
    // момент stat врать может (файл дописали), а readFileSync — уже факт, поэтому
    // размер перепроверяется ПОСЛЕ чтения. Дыра «до/после» подводятся одним швом:
    // docFs (тот же инъектируемый fs, что у validateDocPath), fs для чтения —
    // НАСТОЯЩИЙ, так что проверятся реальный путь «прочитали больше, чем обещали».
    const big = path.join(docDir, 'grow.md');
    fs.writeFileSync(big, Buffer.alloc(3 * MB, 0x61).toString('utf8'));
    const lying = {
      statSync: () => ({ isFile: () => true, size: 10 }),
      realpathSync: () => fs.realpathSync(big),
    };
    const server = makeServer({ home, webRoot, docFs: lying });
    await new Promise<void>((res) => server.listen(0, LOOPBACK_HOST, res));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    const s = { base: `http://${LOOPBACK_HOST}:${addr.port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(big)}`);
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ error: 'size' });
    await s.close();
  });

  it('/api/doc: нормальный файл не задевает 413 (per-check не буфер-killer)', async () => {
    const p = writeDoc('grow-ok.md', '# заголовок\n\ntext');
    const s = await start();
    const r = await fetch(`${s.base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { content: string }).content).toContain('заголовок');
    await s.close();
  });
});

/* ─────────── Polish task 3: /api/doc читается по descriptors (TOCTOU) ─────
 * Раньше порядок «validateDocPath(path) → fs.readFileSync(path)» имел окно:
 * между проверкой и чтением путь мог указывать уже на ДРУГОЙ файл (swap на
 * symlink). readDoc держит весь жизненный цикл на одном открытом descriptor'e:
 * open → fstat → read → канон (fd-pinned readlink /proc/self/fd, фолбейк —
 * realpath ПУТИ) + повторный whitelist. win-агностично: свап подменяется
 * инъекцией fs-обёртки, symlink-привилегии не нужны.
 */
describe('readDoc — чтение по fd (polish task 3)', () => {
  const FD = 7;

  /**
   * In-memory DocReadFs: записывает порядок вызовов и аргументы, читает
   * курсором. fdReal — что отдаёт readlinkSync('/proc/self/fd/N'); по умолчанию
   * бросает ENOENT (win32/не-POSIX) → канон берётся realpath-ом пути.
   */
  function fakeFs(opts: {
    content?: string;
    isFile?: boolean;
    size?: number;
    real?: string;
    fdReal?: string;
    openThrows?: boolean;
    readThrowsAfter?: number;
  }) {
    const calls: Array<{ fn: string; fd?: number; arg?: string }> = [];
    const data = Buffer.from(opts.content ?? 'hello', 'utf8');
    let cursor = 0;
    let reads = 0;
    const fsImpl: DocReadFs = {
      openSync() {
        calls.push({ fn: 'openSync' });
        if (opts.openThrows) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return FD;
      },
      fstatSync(fd) {
        calls.push({ fn: 'fstatSync', fd });
        return {
          isFile: () => opts.isFile ?? true,
          size: opts.size ?? data.byteLength,
          mtimeMs: 111,
        };
      },
      readSync(fd, buf, offset, length) {
        calls.push({ fn: 'readSync', fd });
        if (opts.readThrowsAfter !== undefined && reads >= opts.readThrowsAfter) {
          throw new Error('EIO');
        }
        const n = Math.min(length, data.byteLength - cursor);
        if (n <= 0) return 0;
        data.copy(buf, offset, cursor, cursor + n);
        cursor += n;
        reads += 1;
        return n;
      },
      readlinkSync(target) {
        calls.push({ fn: 'readlinkSync', fd: FD, arg: target });
        if (opts.fdReal === undefined) {
          throw Object.assign(new Error('ENOENT: no /proc here'), { code: 'ENOENT' });
        }
        return opts.fdReal;
      },
      realpathSync: Object.assign(
        (p: string) => {
          calls.push({ fn: 'realpathSync', arg: p });
          return opts.real ?? 'C:\\docs\\a.md';
        },
        { native: undefined },
      ),
      closeSync(fd) {
        calls.push({ fn: 'closeSync', fd });
      },
    };
    return { fsImpl, calls };
  }

  it('порядок: open → fstat → read → readlink → realpath(путь) → close; тело и mtime на месте', () => {
    const { fsImpl, calls } = fakeFs({ content: 'Привет, документ.' });
    const r = readDoc('C:\\docs\\a.md', fsImpl);
    expect(r).toEqual({
      ok: true,
      real: 'C:\\docs\\a.md',
      body: Buffer.from('Привет, документ.', 'utf8'),
      mtimeMs: 111,
    });
    expect(calls.map((c) => c.fn)).toEqual([
      'openSync',
      'fstatSync',
      'readSync',
      'readSync', // второй вызов вернул 0 (EOF) — цикл обязан дойти до нуля
      'readlinkSync', // нет /proc → бросил, канон берётся realpath-ом пути
      'realpathSync',
      'closeSync',
    ]);
    // всё, что работает с descriptor'ом — строго на том же fd
    for (const c of calls) if (c.fd !== undefined) expect(c.fd, c.fn).toBe(FD);
    // realpath фолбейка получает СТРОКУ-путь, никогда число (см. guard-тест ниже)
    expect(calls.find((c) => c.fn === 'realpathSync')?.arg).toBe('C:\\docs\\a.md');
  });

  it('fstat: не файл → missing, fd закрыт', () => {
    const { fsImpl, calls } = fakeFs({ isFile: false });
    expect(readDoc('C:\\docs\\dir.md', fsImpl)).toEqual({ ok: false, code: 'missing' });
    expect(calls.filter((c) => c.fn === 'closeSync')).toHaveLength(1);
  });

  it('fstat: размер > 2 МБ → size, до чтения, fd закрыт', () => {
    const { fsImpl, calls } = fakeFs({ size: MAX_DOC_BYTES + 1 });
    expect(readDoc('C:\\docs\\big.md', fsImpl)).toEqual({ ok: false, code: 'size' });
    expect(calls.map((c) => c.fn)).toEqual(['openSync', 'fstatSync', 'closeSync']);
  });

  it('файл вырос после fstat → size, чтение обрывается на лимите, fd закрыт', () => {
    // fstat обещает маленький размер (файл дописан в окно), read возвращает 3 МБ
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    const { fsImpl, calls, delivered } = fakeBigRead(chunk);
    expect(readDoc('C:\\docs\\grow.md', fsImpl)).toEqual({ ok: false, code: 'size' });
    expect(calls.filter((c) => c.fn === 'closeSync')).toHaveLength(1);
    // не перечитал весь файл: суммарно потреблено ровно лимит+1 байт (стоп-кран)
    expect(delivered()).toBeLessThanOrEqual(MAX_DOC_BYTES + 1);
  });

  function fakeBigRead(chunk: Buffer) {
    const calls: Array<{ fn: string; fd?: number; arg?: string }> = [];
    let sent = 0;
    const fsImpl: DocReadFs = {
      openSync: () => (calls.push({ fn: 'openSync' }), FD),
      fstatSync: () => ({ isFile: () => true, size: 10, mtimeMs: 1 }),
      readSync(fd, buf, offset, length) {
        calls.push({ fn: 'readSync', fd });
        if (sent >= 3 * 1024 * 1024) return 0;
        const n = Math.min(length, chunk.byteLength);
        chunk.copy(buf, offset, 0, n);
        sent += n;
        return n;
      },
      readlinkSync: (target: string) => {
        calls.push({ fn: 'readlinkSync', fd: FD, arg: target });
        throw Object.assign(new Error('ENOENT: no /proc here'), { code: 'ENOENT' });
      },
      realpathSync: Object.assign(
        (p: string) => (calls.push({ fn: 'realpathSync', arg: p }), 'C:\\docs\\grow.md'),
        { native: undefined },
      ),
      closeSync: (fd: number) => void calls.push({ fn: 'closeSync', fd }),
    };
    return { fsImpl, calls, delivered: () => sent };
  }

  it('канон-path не в whitelist: symlink-swap → symlink, fd закрыт', () => {
    const { fsImpl, calls } = fakeFs({ real: 'C:\\Windows\\notepad.exe' });
    expect(readDoc('C:\\docs\\a.md', fsImpl)).toEqual({ ok: false, code: 'symlink' });
    expect(calls.filter((c) => c.fn === 'closeSync')).toHaveLength(1);
  });

  it('fd-pinned канон: readlink /proc/self/fd/<fd>, realpath при этом не зовётся', () => {
    // POSIX-ветка: ядро резолвит ссылку ИМЕННО для открытого descriptor'а —
    // свап пути после open на результат не влияет, whitelist проверяется по
    // честному fd-канону, а не по пути.
    const { fsImpl, calls } = fakeFs({ fdReal: '/srv/docs/real.md', real: 'C:\\WRONG.md' });
    const r = readDoc('/srv/docs/a.md', fsImpl);
    expect(r.ok && r.real).toBe('/srv/docs/real.md');
    expect(calls.find((c) => c.fn === 'readlinkSync')?.arg).toBe(`/proc/self/fd/${FD}`);
    expect(calls.some((c) => c.fn === 'realpathSync')).toBe(false);
  });

  it('readlink отдал не-путь или "(deleted)" — это не канон, фолбейк по пути', () => {
    for (const bogus of ['/srv/docs/gone.md (deleted)', 'srv/relative/link', '']) {
      const { fsImpl } = fakeFs({ fdReal: bogus, real: 'C:\\docs\\a.md' });
      const r = readDoc('C:\\docs\\a.md', fsImpl);
      expect(r.ok && r.real, bogus).toBe('C:\\docs\\a.md');
    }
  });

  it('guard: числовой fd НИКОГДА не резолвится как путь — «<cwd>/7.md» не проходит whitelist', () => {
    // Node 22 (проверено по исходникам): realpathSync(fd) — это НЕ realpath
    // descriptor'а: число коэрцируется в относительный путь `<cwd>/7`, и если
    // в cwd демона есть `<cwd>/7.md`, такой вызов УСПЕШНО отдаёт чужой файл,
    // whitelist проверяется не на том файле. Мок воспроизводит коэрцию:
    // получил число — «успешно» резолвит <cwd>/7.md.
    const foreign = path.join(process.cwd(), `${FD}.md`);
    const args: unknown[] = [];
    let consumed = 0;
    const fsImpl: DocReadFs = {
      openSync: () => FD,
      fstatSync: () => ({ isFile: () => true, size: 4, mtimeMs: 1 }),
      readSync(_fd, buf, offset, length) {
        const n = Math.min(length, 4 - consumed);
        if (n <= 0) return 0;
        buf.fill(0x61, offset, offset + n);
        consumed += n;
        return n;
      },
      readlinkSync: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); // не-POSIX → фолбейк
      },
      realpathSync: Object.assign(
        (p: string | number) => {
          args.push(p);
          return typeof p === 'number' ? foreign : 'C:\\docs\\a.md';
        },
        { native: undefined },
      ),
      closeSync: () => {},
    };
    const r = readDoc('C:\\docs\\a.md', fsImpl);
    expect(r.ok && r.real).toBe('C:\\docs\\a.md');
    // главное: ни одного realpath-вызова числом или цифровой строкой
    expect(args.length).toBeGreaterThan(0);
    for (const a of args) expect(typeof a, String(a)).toBe('string');
    expect(args).not.toContain(FD);
    expect(args).not.toContain(String(FD));
  });

  it('регистр расширения после свапа не обманывает whitelist (.MD ок, .Exe — нет)', () => {
    expect(readDoc('p', fakeFs({ real: 'C:\\x\\A.MD' }).fsImpl).ok).toBe(true);
    expect(readDoc('p', fakeFs({ real: 'C:\\x\\a.Exe' }).fsImpl)).toEqual({
      ok: false,
      code: 'symlink',
    });
  });

  it('open бросает (пропал между validate и open) → missing, close не дёргается', () => {
    const { fsImpl, calls } = fakeFs({ openThrows: true });
    expect(readDoc('C:\\docs\\gone.md', fsImpl)).toEqual({ ok: false, code: 'missing' });
    expect(calls.map((c) => c.fn)).toEqual(['openSync']);
  });

  it('read бросает в середине → missing, fd закрыт', () => {
    const { fsImpl, calls } = fakeFs({ readThrowsAfter: 0 });
    expect(readDoc('C:\\docs\\a.md', fsImpl)).toEqual({ ok: false, code: 'missing' });
    expect(calls.filter((c) => c.fn === 'closeSync')).toHaveLength(1);
  });

  it('инвариант: readDoc НЕ трогает readFileSync/statSync по пути (tripwire)', () => {
    // fs по умолчанию — настоящий, но путь-чтение объявлено взрывоопасным:
    // реализация, вернувшаяся к readFileSync(path), падает на этом тесте.
    const p = writeDoc('fd-read.md', 'тело по fd\n');
    const spyRead = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('read by path forbidden');
    });
    const spyStat = vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('stat by path forbidden');
    });
    try {
      const r = readDoc(p); // fs по умолчанию: обёртка над теми же fs.* методами
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.body.toString('utf8')).toBe('тело по fd\n');
        expect(r.mtimeMs).toBeGreaterThan(0);
      }
    } finally {
      spyRead.mockRestore();
      spyStat.mockRestore();
    }
  });

  it('makeServer + readFs: свап на exe после валидации → 400 {error:"symlink"}, тело не утекает', async () => {
    const p = writeDoc('swap.md', 'SECRET-BODY');
    const swapped: DocReadFs = {
      ...fs,
      // readlink по /proc на POSIX вернул бы путь настоящего файла и обошёл
      // бы свап-мок — залоом его (тест про фолбейк-ветку, канон = realpath пути)
      readlinkSync: () => {
        throw Object.assign(new Error('ENOENT: no /proc'), { code: 'ENOENT' });
      },
      realpathSync: Object.assign(
        () => 'C:\\evil.exe',
        process.platform === 'win32' ? { native: () => 'C:\\evil.exe' } : {},
      ),
    };
    const server = makeServer({ home, webRoot, readFs: swapped });
    await new Promise<void>((res) => server.listen(0, LOOPBACK_HOST, res));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no address');
    const base = `http://${LOOPBACK_HOST}:${addr.port}`;
    const r = await fetch(`${base}/api/doc?path=${encodeURIComponent(p)}`);
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'symlink' });
    await new Promise<void>((res) => server.close(() => res()));
  });
});

/** Сырой GET с непролетарским путём: fetch сам «починил» бы ../.. */
function rawGet(base: string, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request(
      { host: u.hostname, port: u.port, path: target, method: 'GET' },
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
}
