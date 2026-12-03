import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildReadingProgram } from '../../src/core/buildProgram.ts';
import { RsvpEngine } from '../../src/core/engine.ts';
import { readState } from '../../src/server/daemon.ts';
import { CSP } from '../../src/server/app.ts';
import { FONT_FACES_CSS } from '../../src/web/fonts.ts';

/**
 * Task 13 (plan 2): e2e-смок ПРОИЗВОДСТВЕННОЙ сборки — TODO(task13) из
 * vite.config.ts.
 *
 * Проверяет не исходники и не поддельный webRoot, а когерентность реального
 * `dist/` сразу после боевого `npm run build` (= build:web + build:server-cli):
 *
 *  1. dist/cli/index.js runnable (import-цепочка жива: после task 11 он тянет
 *     ../shared/routes.js — артефакт tsc-ноги, лежащий ВНЕ dist/web, поэтому
 *     vite может чистить свой outDir без урона CLI);
 *  2. dist/server/daemon.js runnable — НАСТОЯЩИЙ демон поднимается и сам
 *     находит dist/web как webRoot (без SPEEDREAD_WEB_ROOT);
 *  3. демон раздаёт dist/web/index.html и каждый ассет, на который он ссылается;
 *  4. /api/doc читает реальный README.md проекта, и всю программу от начала до
 *     конца проигрывает RsvpEngine (node-env, fake timers, без браузера);
 *  5. sr --help / sr --url-only переиспользуют живой демон, sr stop его гасит.
 *
 * Домашний каталог — mkdtemp + SPEEDREAD_HOME в env: пользовательский
 * %LOCALAPPDATA%/speed-read не тревожится. afterAll добивает демон в любом
 * случае (incident T2-4: detached-ребёнок переживёт очередь vitest), поэтому
 * суит exit-ит сам — висячих ручек здесь не остаётся.
 *
 * Сборка в beforeAll обязательна: тест всегда проверяет СВЕЖИЙ dist, а не то,
 * что там отprevious руки наложили; gate «e2e дважды подряд» на том же файле.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..'); // test/e2e → корень проекта

const dist = (...p: string[]): string => path.join(ROOT, 'dist', ...p);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-build-smoke-home-'));
const env = { ...process.env, SPEEDREAD_HOME: home };

let daemon: ChildProcess | null = null;
let port = 0;

/** Первая строка `{"port":N}` в stdout демона — его «я слушаю» (контракт daemon.ts). */
function waitPortLine(child: ChildProcess, budgetMs: number): Promise<number> {
  const out = child.stdout!;
  const err = child.stderr!;
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      let tail = '';
      try {
        tail = err.read().toString();
      } catch {
        /* ручки уже нет — и так сойдёт */
      }
      reject(new Error(`демон не сообщил порт за ${budgetMs} мс; stderr: ${tail}`));
    }, budgetMs);
    out.setEncoding('utf8');
    out.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(buf.slice(0, nl)) as { port?: unknown };
        if (typeof parsed.port === 'number' && parsed.port > 0) resolve(parsed.port);
        else reject(new Error(`нет порта в строке: ${JSON.stringify(parsed)}`));
      } catch (e) {
        reject(e);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`демон умер до готовности, code=${code}`));
    });
  });
}

function killDaemon(): void {
  const child = daemon;
  daemon = null;
  if (child === null || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/F']);
  else child.kill('SIGKILL');
}

beforeAll(async () => {
  const build = spawnSync('npm', ['run', 'build'], {
    cwd: ROOT,
    shell: true, // на Windows npm — это npm.cmd
    encoding: 'utf8',
    timeout: 220_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (build.status !== 0) {
    throw new Error(`npm run build упал: status=${build.status}\n${build.stderr ?? ''}\n${build.stdout ?? ''}`);
  }

  daemon = spawn(process.execPath, [dist('server', 'daemon.js')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  port = await waitPortLine(daemon, 20_000);
}, 240_000);

afterAll(() => {
  killDaemon(); // если тесты дожили не до `sr stop` — добить, иначе suite не exit-нет
  fs.rmSync(home, { recursive: true, force: true });
});

describe('dist coherence после npm run build', () => {
  it('все артефакты на месте: CLI, демон, index.html, ассеты, shared/routes.js для импорт-цепочки CLI', () => {
    for (const f of ['cli/index.js', 'server/daemon.js', 'web/index.html', 'shared/routes.js']) {
      expect(fs.existsSync(dist(...f.split('/'))), `dist/${f}`).toBe(true);
    }
    // Task 11-замок: CLI обязан импортировать routes из dist/shared, а не из
    // dist/web — иначе возврат пустой ссылки на ../web/routes.js молча
    // восстановит зависимость «CLI живёт внутри vite-артефактов».
    const cliJs = fs.readFileSync(dist('cli', 'index.js'), 'utf8');
    expect(cliJs).toContain('../shared/routes.js');
    expect(cliJs).not.toContain('../web/routes.js');
    // index.html обязан ссылаться хотя бы на один js-ассет, и тот обязан лежать
    // в dist/web — иначе «собранный, но пустой» dist проходил бы смок молча.
    const html = fs.readFileSync(dist('web', 'index.html'), 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(fs.existsSync(path.join(dist('web'), ref)), ref).toBe(true);
    }
  });
});

describe('настоящий демон из dist/', () => {
  it('GET / → index.html 200 (text/html), каждый ассет — 200', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    // C-1 (final review): собранный сервер обязан ОТДАВАТЬ CSP — в исходниках
    // это тест app.test.ts, а здесь проверяется боевой путь (заголовок реально
    // доезжает до браузера через dist + демон). Значение — импорт константы
    // из src/server/app.ts, а не копия строки: правка CSP не должна уметь
    // тихо разъезжаться с ожидаем (395b473 уже одну такую рассинхронизацию
    // здесь оставил).
    expect(res.headers.get('content-security-policy')).toBe(CSP);
    const html = await res.text();
    const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const asset = await fetch(`http://127.0.0.1:${port}${ref}`);
      expect(asset.status, ref).toBe(200);
      expect((await asset.text()).length, ref).toBeGreaterThan(0);
    }
  });

  it('T1-plan3: self-host шрифты (spec §10) — каждый /fonts/*.woff2 из @font-face лежит в dist/web и отдаётся 200 font/woff2', async () => {
    // URL'y берём из FONT_FACES_CSS (того же модуля, что инлайнится в App),
    // а не копией списка: рассинхрон CSS↔файлов ловится здесь, а не глазами.
    const urls = [...new Set([...FONT_FACES_CSS.matchAll(/url\('(\/fonts\/[^']+)'\)/g)].map((m) => m[1]))];
    expect(urls.length).toBeGreaterThanOrEqual(4);
    for (const u of urls) {
      expect(fs.existsSync(path.join(dist('web'), u)), `dist/web${u}`).toBe(true);
      const res = await fetch(`http://127.0.0.1:${port}${u}`);
      expect(res.status, u).toBe(200);
      expect(res.headers.get('content-type'), u).toContain('font/woff2');
      // CSP не менялся: font-src 'self' обязан пропускать тот же origin
      expect(res.headers.get('content-security-policy')).toBe(CSP);
      expect(CSP).toContain("font-src 'self'");
    }
  });

  it('демон сам нашёл dist/web (webRoot из argv[0]-пути, без SPEEDREAD_WEB_ROOT)', async () => {
    // глубокое ссылки SPA без расширения → тот же index.html (SPA-fallback)
    const res = await fetch(`http://127.0.0.1:${port}/some/deep/route`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<div id="root">');
  });

  it('I-1: чужой Host (DNS-rebinding) → 403 {error:"host"} — демон не отдаёт ни статику, ни /api', async () => {
    // fetch не годится: undici берёт Host из URL и свою заголовок-подмену молча
    // игнорирует, а атака и есть «вредный Host».просим node:http напрямую.
    const raw = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/recent', method: 'GET', headers: { host: 'evil.example' } },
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
  });

  it('T234 #5: голый /api → 404 JSON, не index.html', async () => {
    const r = await fetch(`http://127.0.0.1:${port}/api`);
    expect(r.status).toBe(404);
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
  });

  it('/api/doc реального README.md → вся программа читается RsvpEngine до конца без throw', async () => {
    const readme = fs.realpathSync(path.join(ROOT, 'README.md'));
    const res = await fetch(`http://127.0.0.1:${port}/api/doc?path=${encodeURIComponent(readme)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; content: string };
    expect(body.path.toLowerCase()).toBe(readme.toLowerCase());
    expect(body.content).toContain('speed-read');

    const program = buildReadingProgram(body.content, { boundary: 'all' });
    const totalWords = program.sections.reduce(
      (n, s) => n + s.blocks.reduce((m, b) => m + (b.kind === 'words' ? b.words.length : 0), 0),
      0,
    );
    expect(totalWords).toBeGreaterThan(0);

    const engine = new RsvpEngine(program, { wpm: 600, autoTiming: true });
    const seen = new Set<string>();
    engine.on((e) => {
      if (e.type === 'word') seen.add(`${e.view.sectionIdx}:${e.view.blockIdx}:${e.view.wordIdx}`);
    });
    // fake timers только для движка: сеть уже закрыта, висеть на await больше негде
    vi.useFakeTimers();
    try {
      engine.play();
      let guard = 0;
      while (engine.state !== 'done' && guard++ < 50_000) {
        if (engine.state === 'awaitSection' || engine.state === 'awaitStatic' || engine.state === 'paused') {
          engine.toggle(); // «пробел» пользователя через границу/паузу
        } else {
          vi.advanceTimersByTime(1000); // ≥ любого слова при 600 wpm с авто-множителями
        }
      }
      expect(engine.state).toBe('done');
      expect(seen.size, 'каждое слово прочитано ровно один+ раз').toBe(totalWords);
    } finally {
      engine.destroy();
      vi.useRealTimers();
    }
  });
});

describe('собранный sr', () => {
  const sr = (args: string[], entry = dist('cli', 'index.js')): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [entry, ...args], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };

  it('--help exits 0', () => {
    const r = sr(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage: sr');
  });

  it('--url-only переиспользует живой демон (без нового спавна), stop — гасит', () => {
    const pidBefore = readState(home)?.pid;
    const readme = fs.realpathSync(path.join(ROOT, 'README.md'));
    const r = sr(['--url-only', readme]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(`http://127.0.0.1:${port}/#/read?file=${encodeURIComponent(readme)}`);
    // порт в URL — наш демон, и pid в state не сменился: нового спавна не было
    expect(readState(home)?.pid).toBe(pidBefore);

    const stop = sr(['stop']);
    expect(stop.status, stop.stderr).toBe(0);
    expect(stop.stdout).toContain('остановлен');
    expect(readState(home)).toBeNull();
  });

  it('после stop демона нет: health не отвечает, процесс finished', async () => {
    // sr stop уже погасил демона (прошлый кейс) — проверка, что suite self-exit-ит:
    // живой child не переживёт afterAll.
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    // exitCode выставляется событием 'exit' — даём ему догнать (без висяния)
    const deadline = Date.now() + 5000;
    while (daemon !== null && daemon.exitCode === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(daemon === null || daemon.exitCode !== null).toBe(true);
  });

  it('starts the built CLI without web assets and keeps the production bundle', () => {
    const fixture = fs.mkdtempSync(path.join(ROOT, 'node_modules', '.sr-cli-test-'));
    try {
      fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(fixture, 'package.json'));
      const fixtureDist = path.join(fixture, 'dist');
      fs.mkdirSync(fixtureDist);
      for (const dir of ['cli', 'server', 'shared']) {
        fs.cpSync(dist(dir), path.join(fixtureDist, dir), { recursive: true });
      }
      const result = sr(['--help'], path.join(fixtureDist, 'cli', 'index.js'));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Usage: sr');
      expect(fs.existsSync(dist('web', 'index.html'))).toBe(true);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
});
