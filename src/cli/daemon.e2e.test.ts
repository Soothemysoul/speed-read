import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { defaultDeps, type ChildLike, type CliDeps } from './deps.ts';
import { ensureServer, stopServer, fetchRecent, baseUrlFor } from './ensure.ts';
import { SERVER_VERSION } from '../server/app.ts';
import { readState } from '../server/daemon.ts';
import { main } from './index.ts';
import { runDisable, runEnable } from './activation.ts';

/**
 * e2e: CLI + НАСТОЯЩИЙ демон (spec §2.1 шаг 2 в живом процессе).
 *
 * Единственный файл, который поднимает реальный процесс. Домашний каталог —
 * mkdtemp, спавн идёт с SPEEDREAD_HOME в нём, поэтому пользовательский
 * `%LOCALAPPDATA%/speed-read` не тревожится. afterAll добивает демон в любом
 * случае: иначе detached-ребёнок переживёт очередь vitest (ledger, incident T2-4).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.join(HERE, '..', 'server', 'daemon.ts');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-e2e-home-'));
const webRoot = path.join(home, 'web');
const docDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-e2e-doc-'));
fs.mkdirSync(webRoot, { recursive: true });
const doc = path.join(docDir, 'README.md');
fs.writeFileSync(doc, '# Заголовок\n\nОдно слово.\n');

/** pid последнего поднятого демона — чтобы послеAll убил его, если тесты упали раньше. */
let pid: number | null = null;

function makeDeps(onStdout?: (line: string) => void): CliDeps {
  return defaultDeps({
    home,
    cwd: docDir,
    env: { ...process.env, SPEEDREAD_HOME: home, SPEEDREAD_WEB_ROOT: webRoot },
    daemonEntry: DAEMON,
    // spec-3с мало для холодного старта node на загруженной машине: тест должен
    // падать по сути, а не по таймеру.
    ensureBudgetMs: 15_000,
    stdout: onStdout ?? (() => {}),
    stderr: () => {},
  });
}

function notePid(): void {
  pid = readState(home)?.pid ?? pid;
}

afterAll(() => {
  const target = readState(home)?.pid ?? pid;
  if (target) {
    try {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(target), '/F']);
      else process.kill(target, 'SIGKILL');
    } catch {
      /* уже мёртв */
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(docDir, { recursive: true, force: true });
});

describe('sr ↔ настоящий демон', () => {
  it('disables the live reader and direct login startup until enabled, then reuses its port', async () => {
    const deps = makeDeps();
    const first = await ensureServer(deps);
    notePid();
    try {
      expect(await runDisable(deps)).toBe(0);
      expect(readState(home)).toBeNull();
      await expect(fetch(first.baseUrl + '/health')).rejects.toThrow();
      const login = spawnSync(process.execPath, [DAEMON], {
        env: deps.env, timeout: 15_000, encoding: 'utf8', windowsHide: true,
      });
      expect(login.status, login.stderr).toBe(0);
      expect(login.stdout).toBe('');
      expect(readState(home)).toBeNull();
      await expect(ensureServer(deps)).rejects.toThrow('sr enable');
      expect(await runEnable(deps)).toBe(0);
      expect(readState(home)).toBeNull();
      expect((await ensureServer(deps)).port).toBe(first.port);
      notePid();
    } finally {
      await runEnable(deps);
      await stopServer(deps);
      pid = null;
    }
  });
  it('восстанавливает осиротевшую стартовую блокировку и останавливает запущенный демон', async () => {
    const lockPath = path.join(home, 'startup.lock');
    fs.mkdirSync(lockPath);
    const expired = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, expired, expired);
    const deps = makeDeps();
    const result = await ensureServer(deps);
    notePid();
    expect(result.spawned).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(readState(home)?.port).toBe(result.port);
    expect((await stopServer(deps)).status).toBe('stopped');
    pid = null;
  });
  it('spawn → /health → /api/doc → recent → повторный вызов не спавнит → stop', async () => {
    const deps = makeDeps();

    const first = await ensureServer(deps);
    notePid();
    expect(first.spawned).toBe(true);
    expect(readState(home)?.port).toBe(first.port);

    const health = await deps.fetch(`${first.baseUrl}/health`).then((r) => r.json());
    expect(health).toMatchObject({ ok: true, version: SERVER_VERSION, pid });

    const docRes = await deps.fetch(`${first.baseUrl}/api/doc?path=${encodeURIComponent(doc)}`);
    expect(docRes.status).toBe(200);
    const body = (await docRes.json()) as { path: string; content: string };
    expect(body.content).toContain('Одно слово');
    // сервер отвечает REALPATH — им SPA позже ключует прогресс (handoff T2-4)
    expect(path.extname(body.path).toLowerCase()).toBe('.md');

    const rows = await fetchRecent(deps, first.baseUrl);
    expect(rows.map((r) => path.basename(r.path))).toEqual([path.basename(doc)]);

    const second = await ensureServer(deps);
    expect(second).toEqual({ ...first, spawned: false });

    expect((await stopServer(deps)).status).toBe('stopped');
    expect(readState(home)).toBeNull();
    pid = null;
  });

  it('main(--url-only): URL живого демона, orca не дёргается', async () => {
    const lines: string[] = [];
    const deps = makeDeps((l) => lines.push(l));
    // любой spawnSync уронил бы тест: --url-only не должен открывать вкладку
    const armed = { ...deps, spawnSync: (command: string) => { throw new Error(`лишний spawnSync: ${command}`) } };

    expect(await main(['--url-only', 'README.md'], armed)).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#\/read\?file=/);
    notePid();

    expect((await stopServer(deps)).status).toBe('stopped');
    pid = null;
  });

  it('parallel ensure calls return the same live daemon', async () => {
    const children: ChildLike[] = [];
    const racing = (): CliDeps => {
      const base = makeDeps();
      return {
        ...base,
        spawn: (command, args, opts) => {
          const child = base.spawn(command, args, opts);
          children.push(child);
          return child;
        },
      };
    };
    const [ra, rb] = await Promise.all([ensureServer(racing()), ensureServer(racing())]);
    try {
      expect(children).toHaveLength(2);

      const state = readState(home);
      expect(state, 'state-файл обязан существовать').not.toBeNull();
      const winner = state as { port: number; pid: number; version: string };
      expect([ra.port, rb.port]).toEqual([winner.port, winner.port]);
      expect([ra.spawned, rb.spawned].sort()).toEqual([false, true]);

      // Победитель жив и это именно он отвечает на записанном порту.
      const h = (await (await fetch(`${baseUrlFor(winner.port)}/health`)).json()) as {
        pid: number;
        version: string;
      };
      expect(h.pid).toBe(winner.pid);
      expect(h.version).toBe(SERVER_VERSION);
      try {
        process.kill(winner.pid, 0);
      } catch {
        throw new Error(`pid ${winner.pid} из state мёртв`);
      }

      // финальный инвариант: указатель всё ещё на победителе
      expect(readState(home)).toEqual(winner);
      expect((await stopServer(makeDeps())).status).toBe('stopped');
    } finally {
      // на случай падения в середине: добить то, что осталось в state
      const leftover = readState(home);
      if (leftover) {
        try {
          if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(leftover.pid), '/F']);
          else process.kill(leftover.pid, 'SIGKILL');
        } catch {
          /* уже мёртв */
        }
      }
    }
  });

  it('sr stop без демона — not-running, а не ошибка', async () => {
    const r = await stopServer(makeDeps());
    expect(r.status).toBe('not-running');
    expect(readState(home)).toBeNull();
  });
});
