import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ensureServer, stopServer, fetchRecent, baseUrlFor, EnsureError, HEALTH_POLL_MS } from './ensure.ts';
import { readState } from '../server/daemon.ts';
import { SERVER_VERSION } from '../server/app.ts';
import {
  testDeps,
  putState,
  healthBody,
  DEAD,
  throwFetch,
  makeChild,
  makeSpawn,
  makeFetch,
  makeSpawnSync,
  makeClock,
  okSync,
  failSync,
  type FakeChild,
} from './test-helpers.ts';

/** Пид-менеджер для мок-проверок «жив ли процесс» (как process.kill). */
function makeKill(alivePids: Set<number>, onSignal?: (pid: number, sig: string) => void) {
  const signals: Array<{ pid: number; sig: string }> = [];
  const kill = (pid: number, sig: NodeJS.Signals | 0 = 0): void => {
    if (!alivePids.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    if (sig !== 0) {
      signals.push({ pid, sig: String(sig) });
      onSignal?.(pid, String(sig));
    }
  };
  return { kill, signals };
}

describe('baseUrlFor', () => {
  it('http-адрес loopback без завершающего слеша', () => {
    expect(baseUrlFor(4321)).toBe('http://127.0.0.1:4321');
  });
});

describe('ensureServer: живой демон переиспользуется', () => {
  it('state + /health (тот же pid, та же версия) → baseUrl, спавна нет', async () => {
    const deps0 = testDeps();
    putState(deps0.home, { port: 4321, pid: 999 });
    const f = makeFetch(() => healthBody(999));
    const { spawn, rec } = makeSpawn(() => {
      throw new Error('спавнить некого');
    });
    const kills: Array<{ pid: number; sig: string }> = [];
    const deps = {
      ...deps0,
      fetch: f.fetch,
      spawn,
      kill: (pid: number, sig: NodeJS.Signals | 0 = 0) => {
        kills.push({ pid, sig: String(sig) });
      },
      spawnSync: () => {
        throw new Error('taskkill не нужен, когда версия наша');
      },
    };

    await expect(ensureServer(deps)).resolves.toEqual({
      baseUrl: 'http://127.0.0.1:4321',
      port: 4321,
      spawned: false,
    });
    expect(f.urls).toEqual(['http://127.0.0.1:4321/health']);
    expect(rec.calls).toEqual([]);
    expect(kills).toEqual([]); // живой СВОЙ демон не убивается
  });

  it('remembers the address of a live pre-upgrade daemon before returning its URL', async () => {
    const deps = testDeps({ fetch: makeFetch(() => healthBody(999)).fetch });
    putState(deps.home, { port: 4321, pid: 999 });
    await ensureServer(deps);
    expect(fs.readFileSync(path.join(deps.home, 'reader-port'), 'utf8')).toBe('4321');
  });

  it('порт занят чужим процессом (pid в /health другой) → спавним свой', async () => {
    const deps0 = testDeps();
    putState(deps0.home, { port: 4321, pid: 999 });
    const f = makeFetch((url) => (url.includes(':5000/') ? healthBody(4242) : healthBody(111)));
    const { spawn, rec } = makeSpawn(() => makeChild({ portLine: '{"port":5000}\n' }));
    const deps = { ...deps0, fetch: f.fetch, spawn };

    const r = await ensureServer(deps);
    expect(r).toEqual({ baseUrl: 'http://127.0.0.1:5000', port: 5000, spawned: true });
    expect(rec.calls).toHaveLength(1);
  });

  it('демон старой версии → перезапускаем (state будет перезаписан новым)', async () => {
    const deps0 = testDeps();
    putState(deps0.home, { port: 4321, pid: 999, version: '1' });
    const f = makeFetch((url) =>
      url.includes(':5000/') ? healthBody(4242) : healthBody(999, '1'),
    );
    const { spawn, rec } = makeSpawn(() => makeChild({ portLine: '{"port":5000}\n' }));
    const deps = { ...deps0, fetch: f.fetch, spawn, kill: makeKill(new Set()).kill };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000, spawned: true });
    expect(rec.calls).toHaveLength(1);
  });

  it('MAJOR-2: старый демон той же версии, но НЕ наш pid на порту → не убиваем чужого', async () => {
    const deps0 = testDeps();
    putState(deps0.home, { port: 4321, pid: 999 });
    const f = makeFetch((url) => (url.includes(':5000/') ? healthBody(4242) : healthBody(111)));
    const { spawn } = makeSpawn(() => makeChild({ portLine: '{"port":5000}\n' }));
    const kills: number[] = [];
    const ss: Array<{ command: string; args: readonly string[] }> = [];
    const deps = {
      ...deps0,
      fetch: f.fetch,
      spawn,
      kill: (pid: number) => {
        kills.push(pid);
      },
      spawnSync: (command: string, args: readonly string[]) => {
        ss.push({ command, args });
        return okSync();
      },
    };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000 });
    expect(kills).toEqual([]);
    expect(ss).toEqual([]);
  });

  it('битый/старый state (readState → null) → сразу спавним, сети не трогаем', async () => {
    const deps0 = testDeps();
    const f = makeFetch(() => healthBody(4242));
    const { spawn, rec } = makeSpawn(() => makeChild({ portLine: '{"port":5000}\n' }));
    const deps = { ...deps0, fetch: f.fetch, spawn };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000, spawned: true });
    expect(f.urls.every((u) => u.includes(':5000'))).toBe(true);
    expect(rec.calls).toHaveLength(1);
  });
});

describe('ensureServer: демон старой версии снимается с порта (review MAJOR-2)', () => {
  it('ждёт выхода старого процесса перед запуском новой версии', async () => {
    const deps = testDeps({ platform: 'linux' });
    putState(deps.home, { version: '1' });
    const alive = new Set([999]);
    const { kill } = makeKill(alive);
    const fetch = makeFetch((url) => url.includes(':5700/') ? healthBody(4242) : healthBody(999, '1')).fetch;
    const { spawn } = makeSpawn(() => {
      expect(alive.has(999)).toBe(false);
      return makeChild({ portLine: '{"port":5700}\n' });
    });
    await ensureServer({ ...deps, fetch, spawn, kill, sleep: async (ms) => {
      await deps.sleep(ms);
      alive.clear();
    } });
  });
  it('POSIX: /health подтверждает pid из state, версия чужая → SIGTERM до спавна', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999, version: '1' });
    const seq: string[] = [];
    const f = makeFetch((url) => (url.includes(':5000/') ? healthBody(4242) : healthBody(999, '1')));
    const { spawn } = makeSpawn(() => {
      seq.push('spawn');
      return makeChild({ portLine: '{"port":5000}\n' });
    });
    const deps = {
      ...deps0,
      fetch: f.fetch,
      spawn,
      kill: (pid: number, sig: NodeJS.Signals | 0 = 0) => {
        if (sig === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        seq.push(`kill:${pid}:${String(sig)}`);
      },
    };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000, spawned: true });
    expect(seq).toEqual(['kill:999:SIGTERM', 'spawn']);
  });

  it('Windows: taskkill /F /PID <state.pid> до спавна', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999, version: '1' });
    const seq: string[] = [];
    const f = makeFetch((url) => (url.includes(':5000/') ? healthBody(4242) : healthBody(999, '1')));
    const { spawn } = makeSpawn(() => {
      seq.push('spawn');
      return makeChild({ portLine: '{"port":5000}\n' });
    });
    const deps = {
      ...deps0,
      fetch: f.fetch,
      spawn,
      kill: makeKill(new Set()).kill,
      spawnSync: (command: string, args: readonly string[]) => {
        seq.push(`${command} ${args.join(' ')}`);
        return okSync();
      },
    };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000, spawned: true });
    expect(seq).toEqual(['taskkill /PID 999 /F', 'spawn']);
  });

  it('kill бросает (процесс уже умер / права) → игнорим, спавн продолжается', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999, version: '1' });
    const f = makeFetch((url) => (url.includes(':5000/') ? healthBody(4242) : healthBody(999, '1')));
    const { spawn } = makeSpawn(() => makeChild({ portLine: '{"port":5000}\n' }));
    const deps = {
      ...deps0,
      fetch: f.fetch,
      spawn,
      kill: () => {
        throw new Error('EPERM');
      },
    };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000, spawned: true });
  });

  it('чужой pid на порту из state (I-2) → не убиваем никого, просто спавним', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999, version: '1' });
    const f = makeFetch((url) => (url.includes(':5000/') ? healthBody(4242) : healthBody(555, '1')));
    const { spawn } = makeSpawn(() => makeChild({ portLine: '{"port":5000}\n' }));
    const kills: number[] = [];
    const deps = {
      ...deps0,
      fetch: f.fetch,
      spawn,
      kill: (pid: number) => {
        kills.push(pid);
      },
    };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000 });
    expect(kills).toEqual([]);
  });

  it('на порту никого нет (health не отвечает) → kill не дёргаем', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999, version: '1' });
    const f = makeFetch((url) => (url.includes(':5000/') ? healthBody(4242) : throwFetch()));
    const { spawn } = makeSpawn(() => makeChild({ portLine: '{"port":5000}\n' }));
    const kills: number[] = [];
    const deps = {
      ...deps0,
      fetch: f.fetch,
      spawn,
      kill: (pid: number) => {
        kills.push(pid);
      },
    };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5000 });
    expect(kills).toEqual([]);
  });
});

describe('ensureServer: спавн демона', () => {
  it('detached-спавн node <daemon.js> с cwd=home, порт из stdout, ручки pipe закрыты', async () => {
    const deps0 = testDeps();
    const f = makeFetch(() => healthBody(4242));
    const { spawn, rec } = makeSpawn(() => makeChild({ portLine: '{"port":5100}\n' }));
    const deps = { ...deps0, fetch: f.fetch, spawn };

    await expect(ensureServer(deps)).resolves.toEqual({
      baseUrl: 'http://127.0.0.1:5100',
      port: 5100,
      spawned: true,
    });
    expect(rec.calls[0]).toEqual({
      command: deps.nodePath,
      args: [deps.daemonEntry],
      opts: {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: deps.env,
        // демон живёт дольше терминала: не имеем права держать cwd вызвавшего
        // каталога (на Windows это делает worktree неудаляемым до `sr stop`).
        cwd: deps.home,
      },
    });
    const child = rec.children[0]!;
    expect(child.destroyed).toBe(true); // иначе `sr` висит с открытым пайпом демона
    expect(child.errDestroyed).toBe(true);
    expect(child.unrefbed).toBe(true);
  });

  it('I-1 гонка: server.json достался другому → убиваем своего ребёнка и идём к победителю', async () => {
    const f = makeFetch((url) => {
      if (url.includes(':6001/')) return healthBody(4242); // наш демон здоров
      if (url.includes(':6002/')) return healthBody(888); // демон победителя гонки
      return throwFetch();
    });
    const homeRef = { home: '' };
    const { spawn, rec } = makeSpawn(() => {
      putState(homeRef.home, { port: 6002, pid: 888 }); // параллельный `sr` записался раньше
      return makeChild({ portLine: '{"port":6001}\n' });
    });
    const deps = testDeps({ fetch: f.fetch, spawn });
    homeRef.home = deps.home;

    await expect(ensureServer(deps)).resolves.toEqual({
      baseUrl: 'http://127.0.0.1:6002',
      port: 6002,
      spawned: false,
    });
    expect(rec.children[0]!.killed).toEqual(['SIGTERM']);
    expect(rec.children[0]!.destroyed).toBe(true);
  });

  it('I-1: state назван нашим портом — мы и есть победитель, ребёнка не трогаем', async () => {
    const f = makeFetch(() => healthBody(4242));
    const { spawn, rec } = makeSpawn(() => makeChild({ portLine: '{"port":6100}\n' }));
    const deps = testDeps({ fetch: f.fetch, spawn });

    await expect(ensureServer(deps)).resolves.toEqual({
      baseUrl: 'http://127.0.0.1:6100',
      port: 6100,
      spawned: true,
    });
    expect(rec.children[0]!.killed).toEqual([]);
  });

  it('I-1: state назван чужим портом, но там никого нет — остаёмся на своём', async () => {
    const f = makeFetch((url) => (url.includes(':6200/') ? healthBody(4242) : throwFetch()));
    const { spawn, rec } = makeSpawn(() => {
      putState(homeRef.home, { port: 6201, pid: 777 });
      return makeChild({ portLine: '{"port":6200}\n' });
    });
    const homeRef = { home: '' };
    const deps0 = testDeps({ fetch: f.fetch, spawn });
    homeRef.home = deps0.home;

    await expect(ensureServer(deps0)).resolves.toMatchObject({ port: 6200, spawned: true });
    expect(rec.children[0]!.killed).toEqual([]);
  });

  it('порт приходит частями строк и после мусора в stdout', async () => {
    const deps0 = testDeps();
    const f = makeFetch(() => healthBody(4242));
    const { spawn } = makeSpawn(() =>
      makeChild({ chunks: ['(node) ExperimentalWarning: typescript\n', '{"po', 'rt":52', '11}\n'] }),
    );
    const deps = { ...deps0, fetch: f.fetch, spawn };

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 5211 });
  });

  it('подтверждение ждёт /health поллингом 400 мс, пока демон не ответит', async () => {
    const clock = makeClock();
    const f = makeFetch((url, attempt) => (attempt <= 3 ? throwFetch() : healthBody(4242)));
    const { spawn } = makeSpawn(() => makeChild({ portLine: '{"port":5300}\n' }));
    const deps = testDeps({ fetch: f.fetch, spawn, now: clock.now, sleep: clock.sleep });

    const r = await ensureServer(deps);
    expect(r).toMatchObject({ port: 5300, spawned: true });
    expect(f.urls).toHaveLength(4); // 1 мгновенно + по одному за каждые 400 мс
    expect(clock.slept.every((ms) => ms === HEALTH_POLL_MS)).toBe(true);
  });

  it('порт есть, но /health молчит весь бюджет → EnsureError с stderr демона (spec §6)', async () => {
    const clock = makeClock();
    const f = makeFetch(() => throwFetch());
    const { spawn } = makeSpawn(() =>
      makeChild({ portLine: '{"port":5400}\n', errChunks: ['Error: listen EPERM 127.0.0.1\n'] }),
    );
    const deps = testDeps({ fetch: f.fetch, spawn, now: clock.now, sleep: clock.sleep });

    let err: unknown;
    try {
      await ensureServer(deps);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EnsureError);
    const message = (err as Error).message;
    expect(message).toMatch(/health/i);
    expect(message).toMatch(/EPERM/); // хвост stderr демона — иначе ошибку не диагностировать
    // Общий бюджет spec §2.1 «ожидание health ≤ 3 с» — на порт И на health.
    expect(clock.elapsed()).toBeLessThanOrEqual(3000);
    expect(f.urls.length).toBe(7); // поллинг был, а не один прогон
  });

  it('демон умер до строки порта → EnsureError с его stderr', async () => {
    const f = makeFetch(() => throwFetch());
    const { spawn } = makeSpawn(() =>
      makeChild({ errChunks: ['EADDRINUSE: address already in use\n'], autoExit: true }),
    );
    const deps = testDeps({ fetch: f.fetch, spawn });

    await expect(ensureServer(deps)).rejects.toThrow(/EADDRINUSE/);
  });

  it('гонка: наш спавн молчит, но параллельный sr успел поднять демон → берём его', async () => {
    const homeRef: { home: string } = { home: '' };
    const f = makeFetch((url) => (url.includes(':5500/') ? healthBody(777) : throwFetch()));
    const { spawn, rec } = makeSpawn(() => {
      putState(homeRef.home, { port: 5500, pid: 777 }); // победитель гонки записал state
      return makeChild({}); // наш демон молчит в stdout
    });
    const deps = testDeps({ fetch: f.fetch, spawn });
    homeRef.home = deps.home;

    // polish task 13: победил ЧУЖОЙ демон — мы своего спавнили, но обслуживает
    // не он, и «spawned» честно означает «демон поднят ЭТИМ вызовом».
    await expect(ensureServer(deps)).resolves.toEqual({
      baseUrl: 'http://127.0.0.1:5500',
      port: 5500,
      spawned: false,
    });
    expect(rec.children[0]!.destroyed).toBe(true);
  });

  it('даёт время на восстановление оставшегося startup.lock при штатном бюджете', async () => {
    const deps = testDeps();
    const start = deps.now();
    fs.mkdirSync(path.join(deps.home, 'startup.lock'));
    const child = makeChild();
    const fetch = makeFetch(() => healthBody(4242)).fetch;
    await expect(ensureServer({ ...deps, fetch, spawn: () => child, sleep: async (ms) => {
      await deps.sleep(ms);
      if (deps.now() - start >= 3400) child.feed('{"port":5700}\n');
    } })).resolves.toMatchObject({ port: 5700 });
  });

  it('deps.ensureBudgetMs: на медленной машине ждём дольше spec-3с', async () => {
    const slowStart = () => {
      let n = 0;
      return makeFetch(() => (++n <= 12 ? throwFetch() : healthBody(4242)));
    };
    const child = () => makeSpawn(() => makeChild({ portLine: '{"port":5700}\n' }));

    const impatient = child();
    const f1 = slowStart();
    const deps = testDeps({ fetch: f1.fetch, spawn: impatient.spawn });
    await expect(ensureServer(deps)).rejects.toBeInstanceOf(EnsureError); // дефолт — 3 с (spec §2.1)

    const patient = child();
    const f2 = slowStart();
    const deps2 = testDeps({ fetch: f2.fetch, spawn: patient.spawn, ensureBudgetMs: 60_000 });
    await expect(ensureServer(deps2)).resolves.toMatchObject({ port: 5700, spawned: true });
  });

  it('spawn бросает синхронно (EPERM) → EnsureError с объяснением, а не сырое исключение', async () => {
    const f = makeFetch(() => throwFetch());
    const deps = testDeps({
      fetch: f.fetch,
      spawn: () => {
        throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
      },
    });

    let err: unknown;
    try {
      await ensureServer(deps);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EnsureError);
    expect((err as Error).message).toMatch(/EPERM/);
  });

  it('node < 22.18 и .ts-точка входа (сборки нет) → внятная ошибка, без спавна', async () => {
    const f = makeFetch(() => throwFetch());
    const { spawn, rec } = makeSpawn(() => makeChild({ portLine: '{"port":9001}\n' }));
    const deps = testDeps({
      fetch: f.fetch,
      spawn,
      daemonEntry: 'C:\\repo\\src\\server\\daemon.ts',
      nodeVersion: '20.11.0',
    });

    let err: unknown;
    try {
      await ensureServer(deps);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EnsureError);
    expect((err as Error).message).toBe(
      'сборка не найдена, запусти npm run build (или Node >=22.18)',
    );
    expect(rec.calls).toEqual([]);
    expect(f.urls).toEqual([]);
  });

  it('node 22.18+ может гонять .ts — спавним без предупреждения про сборку', async () => {
    const f = makeFetch(() => healthBody(4242));
    const { spawn, rec } = makeSpawn(() => makeChild({ portLine: '{"port":9002}\n' }));
    const deps = testDeps({
      fetch: f.fetch,
      spawn,
      daemonEntry: '/repo/src/server/daemon.ts',
      nodeVersion: '22.18.0',
    });

    await expect(ensureServer(deps)).resolves.toMatchObject({ port: 9002 });
    expect(rec.calls).toHaveLength(1);
  });

  it('демон умер без порта и без stderr → EnsureError с внятным текстом', async () => {
    const f = makeFetch(() => throwFetch());
    const { spawn } = makeSpawn(() => makeChild({ autoExit: true }));
    const deps = testDeps({ fetch: f.fetch, spawn });

    await expect(ensureServer(deps)).rejects.toThrow(/не удалось запустить/);
  });
});

describe('stopServer', () => {
  it.each(['stop', 'upgrade'])('Linux: %s завершается после SIGTERM, даже если родитель ещё не забрал zombie', async (action) => {
    const deps = testDeps({ platform: 'linux' });
    const version = action === 'upgrade' ? '1' : SERVER_VERSION;
    putState(deps.home, { version });
    let zombie = false;
    const { kill, signals } = makeKill(new Set([999]), () => { zombie = true; });
    const fetch = makeFetch(url => url.includes(':5700/') ? healthBody(4242) : healthBody(999, version)).fetch;
    const { spawn } = makeSpawn(() => makeChild({ portLine: '{"port":5700}\n' }));
    const read = fs.readFileSync;
    const status = vi.spyOn(fs, 'readFileSync').mockImplementation((p, opts) =>
      p === '/proc/999/status' ? `Name:\tnode\nState:\t${zombie ? 'Z (zombie)' : 'S (sleeping)'}\n` : read(p, opts));
    try {
      if (action === 'stop') {
        expect((await stopServer({ ...deps, kill, fetch })).status).toBe('stopped');
        expect(readState(deps.home)).toBeNull();
      } else {
        expect((await ensureServer({ ...deps, kill, fetch, spawn })).port).toBe(5700);
      }
      expect(signals).toEqual([{ pid: 999, sig: 'SIGTERM' }]);
    } finally {
      status.mockRestore();
    }
  });
  it('отказ ОС в SIGTERM сохраняет зарегистрированный живой процесс', async () => {
    const deps = testDeps({ platform: 'linux' });
    const owner = putState(deps.home);
    const kill = () => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }); };
    const result = await stopServer({ ...deps, kill, fetch: makeFetch(() => healthBody(owner.pid)).fetch });
    expect(result.status).toBe('failed');
    expect(readState(deps.home)).toEqual(owner);
  });
  it.each([true, false])('сохраняет нового владельца при смене state во время stop (stale=%s)', async (stale) => {
    const deps = testDeps({ platform: 'linux' });
    putState(deps.home);
    const newer = { pid: 432, port: 8765, version: SERVER_VERSION };
    const alive = new Set([999]);
    const { kill } = makeKill(alive, (pid) => {
      alive.delete(pid);
      putState(deps.home, newer);
    });
    const fetch = makeFetch(() => {
      if (stale) putState(deps.home, newer);
      return healthBody(stale ? 111 : 999);
    }).fetch;
    await stopServer({ ...deps, fetch, kill });
    expect(readState(deps.home)).toEqual(newer);
  });

  it('таймаут health при stop сохраняет state действующего владельца', async () => {
    const deps = testDeps();
    const old = putState(deps.home);
    const fetch = async () => { throw new DOMException('timed out', 'TimeoutError'); };
    expect((await stopServer({ ...deps, fetch })).status).toBe('failed');
    expect(readState(deps.home)).toEqual(old);
  });
  it('I-2: pid из server.json переродился чужим процессом → НЕ убиваем его, state убираем', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]); // 999 жив, но это совсем не наш демон
    const { kill, signals } = makeKill(alive);
    const f = makeFetch(() => healthBody(555)); // /health отвечает pid 555
    const deps = { ...deps0, kill, fetch: f.fetch };

    const r = await stopServer(deps);
    expect(r.status).toBe('not-running');
    expect(r.message).toMatch(/убрал старое состояние/);
    expect(signals).toEqual([]); // ни одного сигнала чужому процессу
    expect(readState(deps.home)).toBeNull();
  });

  it('I-2 windows: чужой pid на записанном порту → taskkill не дёргаем', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill } = makeKill(alive);
    const ss = makeSpawnSync([okSync('')]);
    const deps = { ...deps0, kill, fetch: makeFetch(() => healthBody(555)).fetch, spawnSync: ss.spawnSync };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'not-running' });
    expect(ss.calls).toEqual([]);
    expect(readState(deps.home)).toBeNull();
  });

  it('I-2: на порту вообще никого нет, а state остался → not-running, state убираем', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill, signals } = makeKill(alive);
    const deps = { ...deps0, kill, fetch: makeFetch(() => throwFetch()).fetch };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'not-running' });
    expect(signals).toEqual([]);
    expect(readState(deps.home)).toBeNull();
  });

  it('POSIX: демон не убивается → failed, И state сохранён (то же правило, что win32)', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]); // не реагирует ни на что
    const { kill, signals } = makeKill(alive);
    const deps = { ...deps0, kill, fetch: makeFetch(() => healthBody(999)).fetch };

    const r = await stopServer(deps);
    expect(r.status).toBe('failed');
    expect(signals.map((s) => s.sig)).toEqual(['SIGTERM', 'SIGKILL']);
    // Живой, но неубиваемый демон должен остаться отслеживаемым.
    expect(readState(deps.home)).not.toBeNull();
  });

  it('state нет → not-running, exit 0-сообщение', async () => {
    const deps = testDeps();
    const r = await stopServer(deps);
    expect(r.status).toBe('not-running');
    expect(r.message).toMatch(/не запущен/i);
  });

  it('POSIX: SIGTERM, демон вышел, state убран', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill, signals } = makeKill(alive, (pid, sig) => {
      if (sig === 'SIGTERM') alive.delete(pid);
    });
    const deps = { ...deps0, kill, fetch: makeFetch(() => healthBody(999)).fetch };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'stopped' });
    expect(signals).toEqual([{ pid: 999, sig: 'SIGTERM' }]);
    expect(readState(deps.home)).toBeNull();
  });

  it('POSIX: не умер за бюджет → SIGKILL', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill, signals } = makeKill(alive, (pid, sig) => {
      if (sig === 'SIGKILL') alive.delete(pid);
    });
    const deps = { ...deps0, kill, fetch: makeFetch(() => healthBody(999)).fetch };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'stopped' });
    expect(signals.map((s) => s.sig)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(readState(deps.home)).toBeNull();
  });

  it('POSIX: pid из state мёртв и на порту никого нет → not-running и убитый state', async () => {
    const deps0 = testDeps({ platform: 'linux' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const { kill, signals } = makeKill(new Set());
    const deps = { ...deps0, kill };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'not-running' });
    expect(signals).toEqual([]);
    expect(readState(deps.home)).toBeNull();
  });

  it('Windows: taskkill /F и server.json удаляем сами (guard демона не отработает)', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill } = makeKill(alive);
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const deps = {
      ...deps0,
      kill,
      fetch: makeFetch(() => healthBody(999)).fetch,
      spawnSync: (command: string, args: readonly string[]) => {
        calls.push({ command, args });
        alive.delete(999); // taskkill убил процесс
        return { status: 0, stdout: '', stderr: '' };
      },
    };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'stopped' });
    expect(calls[0]!.command).toBe('taskkill');
    expect(calls[0]!.args).toEqual(['/PID', '999', '/F']);
    expect(readState(deps.home)).toBeNull();
  });

  it('Windows: taskkill не смог, процесс жив → failed, state остаётся', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill } = makeKill(alive);
    const ss = makeSpawnSync([failSync('Access is denied.')]);
    const deps = { ...deps0, kill, spawnSync: ss.spawnSync, fetch: makeFetch(() => healthBody(999)).fetch };

    const r = await stopServer(deps);
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/Access is denied/);
    expect(readState(deps.home)).not.toBeNull();
  });

  it('Windows: процесс мёртв после taskkill → state убираем при любом коде taskkill', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill } = makeKill(alive);
    const deps = {
      ...deps0,
      kill,
      fetch: makeFetch(() => healthBody(999)).fetch,
      spawnSync: () => {
        alive.delete(999); // процесс уже умер, taskkill вернул «not found»
        return failSync('not found');
      },
    };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'stopped' });
    expect(readState(deps.home)).toBeNull();
  });

  it('Windows: процесс почил, но не мгновенно → допрашиваемся, а не выдумываем failed', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999 });
    let checks = 0;
    const deps = {
      ...deps0,
      // taskkill убивает асинхронно: pid «жив» ещё пару проверок после него
      kill: (pid: number, sig: NodeJS.Signals | 0 = 0) => {
        if (sig !== 0) throw new Error('ESRCH');
        checks += 1;
        if (checks > 2) throw new Error('ESRCH');
      },
      fetch: makeFetch(() => healthBody(999)).fetch,
      spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
    };

    await expect(stopServer(deps)).resolves.toMatchObject({ status: 'stopped' });
    expect(readState(deps.home)).toBeNull();
  });

  it('Windows: taskkill недоступен → failed с текстом ошибки', async () => {
    const deps0 = testDeps({ platform: 'win32' });
    putState(deps0.home, { port: 4321, pid: 999 });
    const alive = new Set([999]);
    const { kill } = makeKill(alive);
    const deps = {
      ...deps0,
      kill,
      fetch: makeFetch(() => healthBody(999)).fetch,
      spawnSync: () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT taskkill') }),
    };

    const r = await stopServer(deps);
    expect(r.status).toBe('failed');
    expect(r.message).toMatch(/ENOENT taskkill/);
  });
});

describe('fetchRecent', () => {
  it('GET /api/recent → записи', async () => {
    const rows = [{ path: 'C:\\a.md', mtimeMs: 1, lastOpened: 2 }];
    const f = makeFetch(() => ({ ok: true, status: 200, json: async () => rows }));
    const deps = testDeps({ fetch: f.fetch });
    await expect(fetchRecent(deps, 'http://127.0.0.1:4321')).resolves.toEqual(rows);
    expect(f.urls).toEqual(['http://127.0.0.1:4321/api/recent']);
  });

  it('не-200 → EnsureError', async () => {
    const f = makeFetch(() => DEAD);
    const deps = testDeps({ fetch: f.fetch });
    await expect(fetchRecent(deps, 'http://127.0.0.1:4321')).rejects.toBeInstanceOf(EnsureError);
  });

  it('порт есть, но /health отвечает чужой версией → демона не принимаем', async () => {
    const f = makeFetch(() => healthBody(4242, '1'));
    const { spawn } = makeSpawn(() => makeChild({ portLine: '{"port":5600}\n' }));
    const deps = testDeps({ fetch: f.fetch, spawn });

    await expect(ensureServer(deps)).rejects.toThrow(/health/i);
  });
});
