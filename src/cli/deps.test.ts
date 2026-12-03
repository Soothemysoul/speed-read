import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { resolveDaemonEntry, nodeSupportsTsStrip, daemonEntryNeedsBuild } from './deps.ts';

const root = process.platform === 'win32' ? 'C:\\repo' : '/repo';
const join = (...p: string[]): string => path.join(...p);

const built = join(root, 'dist', 'server', 'daemon.js');
const source = join(root, 'src', 'server', 'daemon.ts');

function resolver(exists: string[]) {
  const set = new Set(exists);
  return { existsSync: (p: string) => set.has(path.resolve(p)) };
}

describe('resolveDaemonEntry', () => {
  it('собранный dist/server/daemon.js важнее исходника', () => {
    expect(
      resolveDaemonEntry({
        moduleDir: join(root, 'dist', 'cli'),
        env: {},
        existsSync: resolver([built, source]).existsSync,
      }),
    ).toBe(built);
  });

  it('без сборки берём исходник: Node 22 снимает типы, `sr` работает из репозитория', () => {
    expect(
      resolveDaemonEntry({
        moduleDir: join(root, 'src', 'cli'),
        env: {},
        existsSync: resolver([]).existsSync,
      }),
    ).toBe(source);
  });

  it('SPEEDREAD_DAEMON перекрывает всё (тесты и эксперименты)', () => {
    expect(
      resolveDaemonEntry({
        moduleDir: join(root, 'dist', 'cli'),
        env: { SPEEDREAD_DAEMON: join(root, 'tmp', 'daemon.debug.js') },
        existsSync: resolver([built]).existsSync,
      }),
    ).toBe(join(root, 'tmp', 'daemon.debug.js'));
  });

  it('CLI запущен из src/ → соседний исходник, даже если dist собран и устарел', () => {
    expect(
      resolveDaemonEntry({
        moduleDir: join(root, 'src', 'cli'),
        env: {},
        existsSync: resolver([built, source]).existsSync,
      }),
    ).toBe(source);
  });

  it('CLI запущен из dist/ → собранный демон (продакшн-путь bin/sr)', () => {
    expect(
      resolveDaemonEntry({
        moduleDir: join(root, 'dist', 'cli'),
        env: {},
        existsSync: resolver([built, source]).existsSync,
      }),
    ).toBe(built);
  });
});

describe('nodeSupportsTsStrip / daemonEntryNeedsBuild', () => {
  // M-B (final review): без флага node снимает TS-типы с **22.18** (и с 23.6),
  // а не с 22.6: в 22.6–22.17 флаг --experimental-strip-types обязателен, и
  // dev-запуск демона из src/ падал с сырым «Unknown file extension .ts».
  // Мутации-контроль: вернуть MIN_TS_NODE.minor = 6 → красный 22.6.0/22.17.9.
  it('снимать типы умеют node ≥ 22.18 (ветка 22.x)', () => {
    expect(nodeSupportsTsStrip('20.11.0')).toBe(false);
    expect(nodeSupportsTsStrip('22.5.9')).toBe(false);
    expect(nodeSupportsTsStrip('22.17.9')).toBe(false);
    expect(nodeSupportsTsStrip('22.18.0')).toBe(true);
    expect(nodeSupportsTsStrip('v22.18.2')).toBe(true);
    expect(nodeSupportsTsStrip('23.6.0')).toBe(true);
    expect(nodeSupportsTsStrip('24.0.0')).toBe(true);
  });

  it('боевая версия машины умеет .ts (локальный node ≥ 22.18)', () => {
    expect(nodeSupportsTsStrip(process.versions.node)).toBe(true);
  });

  it('непонятная версия — считаем, что не умеет (консервативно)', () => {
    expect(nodeSupportsTsStrip('')).toBe(false);
    expect(nodeSupportsTsStrip('lts')).toBe(false);
  });

  it('.ts-точка входа на старом node = нужна сборка', () => {
    expect(daemonEntryNeedsBuild(join(root, 'src', 'server', 'daemon.ts'), '20.11.0')).toBe(true);
    expect(daemonEntryNeedsBuild(join(root, 'src', 'server', 'daemon.ts'), '22.6.0')).toBe(true);
    expect(daemonEntryNeedsBuild(join(root, 'src', 'server', 'daemon.ts'), '22.18.0')).toBe(false);
  });

  it('.js-точка входа работает на любом поддерживаемом node', () => {
    expect(daemonEntryNeedsBuild(built, '20.11.0')).toBe(false);
    expect(daemonEntryNeedsBuild(built, '22.6.0')).toBe(false);
  });
});
