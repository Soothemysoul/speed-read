import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  writeState,
  readState,
  clearState,
  resolveHome,
  resolveWebRoot,
  stateFile,
  type ServerState,
} from './daemon.ts';
import { SERVER_VERSION, LOOPBACK_HOST } from './app.ts';

const DAEMON = fileURLToPath(new URL('./daemon.ts', import.meta.url));
const ROOT = path.resolve(path.dirname(DAEMON), '..', '..');
const IS_WINDOWS = process.platform === 'win32';
const START_TIMEOUT = 15_000;
const STOP_TIMEOUT = 8_000;

let tmp: string;
let webRoot: string;

/** Каждый spawned демон регистрируется здесь — послеAll добивает недотёп. */
const live: ChildProcessWithoutNullStreams[] = [];

function killAll(): Promise<unknown> {
  const wait = live
    .filter((c) => c.exitCode === null && c.signalCode === null)
    .map((c) => onceExit(c, 3_000));
  for (const c of live) {
    try {
      c.kill('SIGKILL');
    } catch {
      /* already dead */
    }
  }
  live.length = 0;
  return Promise.allSettled(wait);
}

function onceExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-daemon-'));
  webRoot = path.join(tmp, 'web');
  fs.mkdirSync(webRoot, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<!doctype html><title>daemon-web</title>');
});

afterAll(async () => {
  await killAll();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── state file ──────────────────────────────────────────────────────────────

describe('server.json', () => {
  it('write → read возвращает те же port/pid/version', () => {
    const home = path.join(tmp, 'h1');
    const state: ServerState = { port: 4321, pid: 9999, version: SERVER_VERSION };
    writeState(home, state);
    expect(fs.existsSync(path.join(home, 'server.json'))).toBe(true);
    expect(readState(home)).toEqual(state);
  });

  it('writeState создаёт home, если его нет', () => {
    const home = path.join(tmp, 'deep', 'nested');
    writeState(home, { port: 1, pid: 1, version: SERVER_VERSION });
    expect(readState(home)?.port).toBe(1);
  });

  it('нет файла / битый json / мусорные поля → null', () => {
    const home = path.join(tmp, 'h2');
    fs.mkdirSync(home, { recursive: true });
    expect(readState(home)).toBeNull();

    fs.writeFileSync(path.join(home, 'server.json'), '{not json');
    expect(readState(home)).toBeNull();

    const bad: unknown[] = [
      { port: 'x', pid: 1, version: '2' },
      { port: 0, pid: 1, version: '2' },
      { port: 1.5, pid: 1, version: '2' },
      { port: 1, pid: 0, version: '2' },
      { port: 1, pid: -3, version: '2' },
      { port: 1, pid: 1 },
      [],
      'x',
      null,
      7,
    ];
    for (const shape of bad) {
      fs.writeFileSync(path.join(home, 'server.json'), JSON.stringify(shape));
      expect(readState(home), JSON.stringify(shape)).toBeNull();
    }
  });

  it('clearState убирает файл и идемпотентен', () => {
    const home = path.join(tmp, 'h3');
    writeState(home, { port: 1, pid: process.pid, version: SERVER_VERSION });
    clearState(home);
    expect(fs.existsSync(stateFile(home))).toBe(false);
    expect(() => clearState(home)).not.toThrow();
    expect(() => clearState(path.join(tmp, 'no-such-dir'))).not.toThrow();
  });

  it('writeState перезаписывает предыдущий (stale state → новый демон)', () => {
    const home = path.join(tmp, 'h4');
    writeState(home, { port: 1, pid: 111, version: '1' });
    writeState(home, { port: 2, pid: 222, version: SERVER_VERSION });
    expect(readState(home)).toEqual({ port: 2, pid: 222, version: SERVER_VERSION });
  });

  it('writeState атомарен: tmp+rename, в home не остаётся *.tmp (review MINOR)', () => {
    const home = path.join(tmp, 'h-atomic');
    writeState(home, { port: 7, pid: 777, version: SERVER_VERSION });
    expect(fs.readdirSync(home).sort()).toEqual(['server.json']);
    writeState(home, { port: 8, pid: 888, version: SERVER_VERSION }); // перезапись — тоже без мусора
    expect(fs.readdirSync(home).sort()).toEqual(['server.json']);
    expect(readState(home)).toEqual({ port: 8, pid: 888, version: SERVER_VERSION });
  });
});

describe('resolveHome / resolveWebRoot', () => {
  it('SPEEDREAD_HOME перекрывает всё', () => {
    expect(resolveHome({ SPEEDREAD_HOME: '/custom/home' })).toBe('/custom/home');
  });

  it('без override: LOCALAPPDATA/speed-read, иначе XDG state, иначе ~/.local/state', () => {
    expect(resolveHome({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' })).toBe(
      path.join('C:\\Users\\me\\AppData\\Local', 'speed-read'),
    );
    expect(resolveHome({ HOME: '/home/me', LOCALAPPDATA: undefined })).toBe(
      path.join('/home/me', '.local', 'state', 'speed-read'),
    );
    expect(resolveHome({ HOME: '/home/me', XDG_STATE_HOME: '/state', LOCALAPPDATA: undefined })).toBe(
      path.join('/state', 'speed-read'),
    );
  });

  it('webRoot: по умолчанию dist/web в корне проекта, SPEEDREAD_WEB_ROOT перекрывает', () => {
    expect(resolveWebRoot({ SPEEDREAD_WEB_ROOT: '/tmp/whatever' })).toBe('/tmp/whatever');
    expect(resolveWebRoot({})).toBe(path.join(ROOT, 'dist', 'web'));
  });
});

// ── daemon entry ────────────────────────────────────────────────────────────

function spawnDaemon(home: string, extraEnv: Record<string, string> = {}): {
  child: ChildProcessWithoutNullStreams;
  port: Promise<number>;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: string | null }>;
} {
  const child = spawn(process.execPath, [DAEMON], {
    cwd: ROOT,
    env: { ...process.env, SPEEDREAD_HOME: home, SPEEDREAD_WEB_ROOT: webRoot, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  }) as ChildProcessWithoutNullStreams;
  live.push(child);

  let err = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => (err += c));

  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal })),
  );

  // Контракт для CLI (task 5): ровно одна строка JSON {"port":N} на stdout.
  const port = new Promise<number>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(
      () => reject(new Error(`daemon не поднялся за ${START_TIMEOUT}ms; stdout=${JSON.stringify(out)} stderr=${JSON.stringify(err)}`)),
      START_TIMEOUT,
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const line = out.split('\n').find((l) => l.trim().startsWith('{'));
      if (line) {
        clearTimeout(timer);
        try {
          resolve((JSON.parse(line) as { port: number }).port);
        } catch (e) {
          reject(e);
        }
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`daemon вышел преждевременно (${code}/${signal}); stderr=${err}`));
    });
  });

  return { child, port, stderr: () => err, exited };
}

/**
 * Graceful stop, работающий на обеих ОС: SIGTERM на POSIX; на Windows
 * child.kill() = TerminateProcess и обработчики не успевают, поэтому
 * демонов просим встать по IPC (тот же путь завершения).
 */
/** Ждёт промис с дедлайном; по истечении — внятная ошибка, а не вечное ожидание. */
async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} (не дождались за ${ms}ms)`)), ms);
  });
  try {
    return await Promise.race([p, guard]);
  } finally {
    clearTimeout(timer);
  }
}

async function stop(child: ChildProcessWithoutNullStreams, how: 'sigterm' | 'ipc' = IS_WINDOWS ? 'ipc' : 'sigterm'): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (how === 'ipc') child.send({ type: 'shutdown' });
  else child.kill('SIGTERM');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`демон не завершился за ${STOP_TIMEOUT}ms`)), STOP_TIMEOUT);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe('daemon.ts', () => {
  it.each(['html', 'null', 'redirect', 'timeout'])('проверяет ответ прежнего порта перед стартом (%s)', async (mode) => {
    const home = path.join(tmp, 'health-' + mode);
    const foreign = http.createServer((_req, res) => {
      if (mode === 'timeout') {
        res.writeHead(200).write('{');
        return;
      }
      if (mode === 'redirect') res.writeHead(302, { Location: '/' });
      res.end(mode === 'html' ? '<html/>' : 'null');
    });
    await new Promise<void>(resolve => foreign.listen(0, LOOPBACK_HOST, resolve));
    const state = { port: (foreign.address() as AddressInfo).port, pid: process.pid, version: SERVER_VERSION };
    writeState(home, state);
    const d = spawnDaemon(home);
    try {
      if (mode === 'timeout') {
        await expect(d.port).rejects.toThrow();
        expect(readState(home)).toEqual(state);
      } else {
        expect(await d.port).not.toBe(state.port);
        expect(readState(home)?.pid).toBe(d.child.pid);
      }
    } finally {
      foreign.closeAllConnections();
      await new Promise<void>(resolve => foreign.close(() => resolve()));
      await stop(d.child);
    }
  });

  it('preserves the previous link after a crash and a subsequent clean restart', async () => {
    const home = path.join(tmp, 'stable-links');
    const previous = http.createServer();
    await new Promise<void>(resolve => previous.listen(0, LOOPBACK_HOST, resolve));
    const port = (previous.address() as AddressInfo).port;
    await new Promise<void>(resolve => previous.close(() => resolve()));
    writeState(home, { pid: 12345, port, version: SERVER_VERSION });
    const first = spawnDaemon(home);
    try {
      expect(await first.port).toBe(port);
    } finally {
      await stop(first.child);
    }
    expect(readState(home)).toBeNull();
    const restarted = spawnDaemon(home);
    try {
      expect(await restarted.port).toBe(port);
      const response = await fetch(`http://${LOOPBACK_HOST}:${port}/health`);
      expect(await response.json()).toMatchObject({ pid: restarted.child.pid });
    } finally {
      await stop(restarted.child);
    }
  });

  it('keeps the saved port if another listener occupies it', async () => {
    const home = path.join(tmp, 'stable-links-busy');
    fs.mkdirSync(home);
    const foreign = http.createServer();
    await new Promise<void>(resolve => foreign.listen(0, LOOPBACK_HOST, resolve));
    const port = (foreign.address() as AddressInfo).port;
    const portFile = path.join(home, 'reader-port');
    fs.writeFileSync(portFile, String(port));
    try {
      const daemon = spawnDaemon(home);
      await expect(daemon.port).rejects.toThrow(String(port));
      expect(readState(home)).toBeNull();
      expect(fs.readFileSync(portFile, 'utf8')).toBe(String(port));
    } finally {
      await new Promise<void>(resolve => foreign.close(() => resolve()));
    }
  });

  it('stdout {port} → server.json → /health → /api/doc → статика → stop убирает state', async () => {
    const home = path.join(tmp, 'run-1');
    const d = spawnDaemon(home);
    try {
      const port = await d.port;
      expect(Number.isInteger(port) && port > 1023).toBe(true);
      expect(readState(home)).toEqual({ port, pid: d.child.pid, version: SERVER_VERSION });

      const base = `http://${LOOPBACK_HOST}:${port}`;
      expect(await (await fetch(`${base}/health`)).json()).toEqual({
        ok: true,
        pid: d.child.pid,
        version: SERVER_VERSION,
      });

      const doc = path.join(tmp, 'doc.md');
      fs.writeFileSync(doc, '# Daemon\n');
      const docJson = (await (await fetch(`${base}/api/doc?path=${encodeURIComponent(doc)}`)).json()) as {
        content: string;
      };
      expect(docJson.content).toBe('# Daemon\n');

      const index = await fetch(`${base}/`);
      expect(index.status).toBe(200);
      expect(await index.text()).toContain('daemon-web');

      await stop(d.child);
      expect((await d.exited).code).toBe(0);
      expect(readState(home)).toBeNull();
    } finally {
      await stop(d.child).catch(() => {});
    }
  });

  it('импорт daemon.ts НЕ запускает сервер — иначе CLI (task 5) поднимет демона из себя', async () => {
    // Доказательство: дочерний процесс сам завершается. Если бы main()
    // выполнялся на import, слушающий сокет держал бы event loop вечно.
    const h = path.join(tmp, 'import-safety');
    const url = pathToFileURL(DAEMON).href;
    const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(url)})`], {
      cwd: ROOT,
      env: { ...process.env, SPEEDREAD_HOME: h },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(r.error, String(r.error?.message ?? '')).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(readState(h)).toBeNull();
    expect(fs.existsSync(path.join(h, 'server.json'))).toBe(false);
  });

  it('state-файл выглядит как JSON {port,pid,version} одной строкой', async () => {
    const home = path.join(tmp, 'run-raw');
    const d = spawnDaemon(home);
    try {
      const port = await d.port;
      const raw = fs.readFileSync(stateFile(home), 'utf8');
      expect(JSON.parse(raw)).toEqual({ port, pid: d.child.pid, version: SERVER_VERSION });
    } finally {
      await stop(d.child).catch(() => {});
    }
  });

  it('SIGTERM убирает state (POSIX: на Windows сигнал не доставляется)', async () => {
    const home = path.join(tmp, 'run-2');
    const d = spawnDaemon(home);
    try {
      const port = await d.port;
      expect(readState(home)?.port).toBe(port);
      if (IS_WINDOWS) return;
      d.child.kill('SIGTERM');
      await d.exited;
      expect(readState(home)).toBeNull();
    } finally {
      await stop(d.child, 'ipc').catch(() => {});
    }
  });

  it('simultaneous cold starts announce one writer and preserve both publications', async () => {
    const home = path.join(tmp, 'run-race');
    const children = [spawnDaemon(home), spawnDaemon(home)];
    try {
      const ports = await Promise.all(children.map(child => child.port));
      expect(ports[0]).toBe(ports[1]);
      const state = readState(home)!;
      expect(state.port).toBe(ports[0]);
      const follower = children.find(child => child.child.pid !== state.pid)!;
      expect((await withTimeout(follower.exited, 4000, 'follower still alive')).code).toBe(0);
      const posts = await Promise.all(ports.map(async (port, i) => {
        const source = path.join(tmp, 'race-' + i + '.md');
        fs.writeFileSync(source, '# Document ' + i);
        return fetch(`http://${LOOPBACK_HOST}:${port}/api/library`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({sourcePath: source, kind: 'answer'}),
        });
      }));
      expect(posts.map(response => response.status)).toEqual([201, 201]);
      const result = await (await fetch(`http://${LOOPBACK_HOST}:${state.port}/api/library`)).json();
      expect(result).toMatchObject({ items: [expect.any(Object), expect.any(Object)] });
    } finally {
      await Promise.all(children.map(child => stop(child.child)));
    }
  });

  it('self-GC не убивает демона, если state просто отсутствует (stale-разбор — дело CLI)', async () => {
    const home = path.join(tmp, 'run-gc-nostate');
    const a = spawnDaemon(home);
    const pa = await a.port;
    try {
      // state убрали извне (или это home с ручным SPEEDREAD_HOME): выхода нет —
      // иначе демон с живыми вкладками валился бы без причины.
      clearState(home);
      const gone = await Promise.race([
        a.exited.then(() => true),
        new Promise((res) => setTimeout(() => res(false), 3_000)),
      ]);
      expect(gone).toBe(false);
      expect(((await (await fetch(`http://${LOOPBACK_HOST}:${pa}/health`)).json()) as { ok: boolean }).ok).toBe(true);
    } finally {
      await stop(a.child).catch(() => {});
    }
  });

  it('бинд только loopback: с непритекающего адреса порта соединения нет (spec §2.2)', async () => {
    // ВНИМАНИЕ: за файрволом/политикой сети тест может пройти вакуумно (соединения нет и при 0.0.0.0).
    const lan = Object.values(os.networkInterfaces())
      .flat()
      .filter((i): i is os.NetworkInterfaceInfo => Boolean(i) && i!.family === 'IPv4' && !i!.internal)
      .map((i) => i!.address);
    const home = path.join(tmp, 'run-bind');
    const d = spawnDaemon(home);
    try {
      const port = await d.port;
      // loopback обязан отвечать
      expect(((await (await fetch(`http://${LOOPBACK_HOST}:${port}/health`)).json()) as { ok: boolean }).ok).toBe(true);
      if (lan.length === 0) return; // машина без неподинного IPv4 — проверять не с чего
      for (const addr of lan) {
        await expect(fetch(`http://${addr}:${port}/health`, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow();
      }
    } finally {
      await stop(d.child).catch(() => {});
    }
  });

  it('npm run server поднимает тот же демон', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.server).toBe('node src/server/daemon.ts');
  });

  it('несуществующий webRoot: /health жив, статика 404 без 500', async () => {
    const home = path.join(tmp, 'run-4');
    const d = spawnDaemon(home, { SPEEDREAD_WEB_ROOT: path.join(tmp, 'no-such-web') });
    try {
      const port = await d.port;
      expect(((await (await fetch(`http://${LOOPBACK_HOST}:${port}/health`)).json()) as { ok: boolean }).ok).toBe(true);
      const r = await fetch(`http://${LOOPBACK_HOST}:${port}/`);
      expect(r.status).toBe(404);
    } finally {
      await stop(d.child).catch(() => {});
    }
  });

  it('демон не падает, если home уже занят мусором: server.json перезаписывается', async () => {
    const home = path.join(tmp, 'run-5');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(stateFile(home), 'stale-garbage{');
    const d = spawnDaemon(home);
    try {
      const port = await d.port;
      expect(readState(home)).toEqual({ port, pid: d.child.pid, version: SERVER_VERSION });
      await stop(d.child);
      expect(readState(home)).toBeNull();
    } finally {
      await stop(d.child).catch(() => {});
    }
  });
});
