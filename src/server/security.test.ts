import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateDocPath, DOC_EXT_WHITELIST, MAX_DOC_BYTES } from './security.ts';
import type { DocFs } from './security.ts';

const MB = 1024 * 1024;

let dir: string;
let home: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-sec-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-home-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

/**
 * M-A: win32-канон (realpathSync.native) — тот же способ, что у validateDocPath.
 */
const realPath = (p: string): string =>
  process.platform === 'win32' ? fs.realpathSync.native(p) : fs.realpathSync(p);

/** Create a file inside the temp dir and return its absolute path. */
function make(name: string, content: string | Buffer): string {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

// ── whitelist: abs + existing file + allowed ext ────────────────────────────

describe('validateDocPath: acceptance (spec §2.2)', () => {
  it('принимает абсолютный .md и возвращает realpath и размер в байтах', () => {
    const body = '# Привет\n';
    const p = make('readme.md', body);
    const r = validateDocPath(p, home);
    expect(r).toEqual({ ok: true, real: realPath(p), size: Buffer.byteLength(body, 'utf8') });
  });

  it('принимает каждое расширение из whitelist', () => {
    for (const ext of DOC_EXT_WHITELIST) {
      const p = make(`doc${ext}`, 'text');
      expect(validateDocPath(p, home).ok, `ext ${ext}`).toBe(true);
    }
  });

  it('расширение регистронезависимо (Windows: README.MD)', () => {
    const p = make('upper.MD', 'x');
    expect(validateDocPath(p, home).ok).toBe(true);
  });

  it('граница размера: ровно MAX_DOC_BYTES проходит, +1 байт — size', () => {
    const at = make('at-limit.md', Buffer.alloc(MAX_DOC_BYTES, 0x61));
    const over = make('over-limit.md', Buffer.alloc(MAX_DOC_BYTES + 1, 0x61));
    expect(validateDocPath(at, home).ok).toBe(true);
    expect(validateDocPath(over, home)).toEqual({ ok: false, code: 'size' });
  });

  it('abs-путь с «..» внутри разрешается normal-ом и принимается', () => {
    const p = make('nested/real.md', 'a');
    const indirect = path.join(dir, 'nested', '..', 'nested', 'real.md');
    const r = validateDocPath(indirect, home);
    expect(r).toEqual({ ok: true, real: realPath(p), size: 1 });
  });
});

// ── rejects ─────────────────────────────────────────────────────────────────

describe('validateDocPath: rejects (spec §2.2)', () => {
  it('относительный путь → not_abs', () => {
    expect(validateDocPath('notes/readme.md', home)).toEqual({ ok: false, code: 'not_abs' });
  });

  it('пустая строка → not_abs', () => {
    expect(validateDocPath('', home)).toEqual({ ok: false, code: 'not_abs' });
  });

  it('whitelist-расширение, но 3 МБ → size', () => {
    const p = make('big.md', Buffer.alloc(3 * MB, 0x61));
    expect(validateDocPath(p, home)).toEqual({ ok: false, code: 'size' });
  });

  it('.exe → ext (даже когда файл существует)', () => {
    const p = make('evil.exe', 'MZ');
    expect(validateDocPath(p, home)).toEqual({ ok: false, code: 'ext' });
  });

  it('нет расширения → ext', () => {
    const p = make('LICENSE', 'MIT');
    expect(validateDocPath(p, home)).toEqual({ ok: false, code: 'ext' });
  });

  it('несуществующий .md → missing', () => {
    expect(validateDocPath(path.join(dir, 'ghost.md'), home)).toEqual({ ok: false, code: 'missing' });
  });

  it('каталог вместо файла → missing', () => {
    const d = path.join(dir, 'a-dir.md');
    fs.mkdirSync(d, { recursive: true });
    expect(validateDocPath(d, home)).toEqual({ ok: false, code: 'missing' });
  });

  it('NUL в пути → missing (не роняет процесс)', () => {
    expect(validateDocPath(path.join(dir, 'nul\0.md'), home)).toEqual({ ok: false, code: 'missing' });
  });
});

// ── symlink-трюки: реальные симлинки, если ОС разрешает ─────────────────────

/** Windows без Dev Mode/прав администратора запрещает symlink (EPERM). */
function symlinksAllowed(): boolean {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-symprobe-'));
  try {
    const t = path.join(probe, 't.txt');
    fs.writeFileSync(t, 'x');
    fs.symlinkSync(t, path.join(probe, 'l.md'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
}

const CAN_SYMLINK = symlinksAllowed();
const itSymlink = CAN_SYMLINK ? it : it.skip;

/* ── M-A (final review): win32-канонизация пути ───────────────────────────
 * fs.realpathSync на Windows НЕ канонит ни регистр, ни букву тома, а doc.path —
 * КЛЮЧ прогресса (ledger handoff). Значит `sr README.md` и `sr readme.md` для
 * одного файла давали разные ключи, и resume терялся (recents при этом
 * дедуплицируются samePath-ом в нижнем регистре — asymметрия и есть баг).
 * fs.realpathSync.native = GetFinalPathNameByHandle: канонит регистр, том и
 * 8.3-сокращения. На POSIX тест пропускается: там регистр значим, и двух
 * «разных написаний одного файла» не существует в природе.
 */
describe('M-A: realpath на win32 канонит регистр/том', () => {
  const itWin = process.platform === 'win32' ? it : it.skip;

  itWin('два написания одного файла → ОДИНАКОВЫЙ real (регистр имени)', () => {
    const p = make('Case-Test.md', 'x');
    const lower = path.join(dir, 'case-test.md');
    const a = validateDocPath(p, home);
    const b = validateDocPath(lower, home);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) throw new Error('unreachable');
    expect(b.real).toBe(a.real);
  });

  itWin('буква тома в нижнем регистре → тот же real', () => {
    const p = make('Volume.md', 'x');
    const flipped = p.charAt(0).toLowerCase() + p.slice(1);
    expect(flipped.toLowerCase()).toBe(p.toLowerCase()); // sanity: путь тот же
    const a = validateDocPath(p, home);
    const b = validateDocPath(flipped, home);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) throw new Error('unreachable');
    expect(b.real).toBe(a.real);
  });

  itWin('real — канон с правильным регистром имени файла', () => {
    const p = make('Canonical-Name.md', 'x');
    const r = validateDocPath(path.join(dir, 'canonical-name.md'), home);
    if (!r.ok) throw new Error('expected ok');
    expect(path.basename(r.real)).toBe('Canonical-Name.md');
  });

  it('POSIX: realpathSync обычный (без .native) — регистр значим, поведение не меняется', () => {
    const calls: string[] = [];
    const deps: DocFs = {
      statSync: () => ({ isFile: () => true, size: 1 }),
      realpathSync: (p: string) => {
        calls.push(p);
        return '/srv/x.md';
      },
      // .native НЕ задан: любой путь обязан обработаться без него
    };
    expect(validateDocPath('/doc/x.md', home, deps)).toEqual({ ok: true, real: '/srv/x.md', size: 1 });
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe('validateDocPath: реальные симлинки', () => {
  itSymlink('симлинк .md → .txt принимается (whitelist включает txt)', () => {
    const target = make('txt-target.txt', 'plain text');
    const link = path.join(dir, 'ok-link.md');
    fs.rmSync(link, { force: true });
    fs.symlinkSync(target, link, 'file');
    const r = validateDocPath(link, home);
    expect(r).toEqual({ ok: true, real: realPath(target), size: 10 });
  });

  itSymlink('симлинк .md → .exe отклоняется как symlink (проверка на realpath)', () => {
    const target = make('exe-target.exe', 'MZ');
    const link = path.join(dir, 'bad-link.md');
    fs.rmSync(link, { force: true });
    fs.symlinkSync(target, link, 'file');
    expect(validateDocPath(link, home)).toEqual({ ok: false, code: 'symlink' });
  });

  itSymlink('симлинк .md → файл >2 МБ отклоняется как size (размер с realpath)', () => {
    const target = make('big-target.txt', Buffer.alloc(3 * MB, 0x61));
    const link = path.join(dir, 'big-link.md');
    fs.rmSync(link, { force: true });
    fs.symlinkSync(target, link, 'file');
    expect(validateDocPath(link, home)).toEqual({ ok: false, code: 'size' });
  });
});

// ── symlink-трюки через подменённый fs: тот же код, работает и без прав ─────

/**
 * На этой машине (Windows без Dev Mode) symlink создать нельзя, поэтому
 * ветка realpath-перепроверки покрывается подменой fs: это ровно та же
 * логика, что проверяют тесты выше там, где симлинки разрешены.
 */
function fakeFs(files: Record<string, { size: number; isFile?: boolean; real: string }>): DocFs {
  return {
    statSync(p: string) {
      const f = files[p];
      if (!f) {
        throw Object.assign(new Error(`ENOENT: no such file, stat '${p}'`), { code: 'ENOENT' });
      }
      const isFile = f.isFile !== false;
      return { isFile: () => isFile, size: f.size } as never;
    },
    realpathSync(p: string) {
      const f = files[p];
      if (!f) {
        throw Object.assign(new Error(`ENOENT: no such file, realpath '${p}'`), { code: 'ENOENT' });
      }
      return f.real;
    },
  };
}

describe('validateDocPath: realpath-перепроверка (подменённый fs)', () => {
  const exe = { '/doc/note.md': { size: 4, real: '/secret/note.exe' } };

  it('realpath меняет расширение на non-whitelist → symlink', () => {
    expect(validateDocPath('/doc/note.md', home, fakeFs(exe))).toEqual({ ok: false, code: 'symlink' });
  });

  it('realpath больше 2 МБ → size', () => {
    const f = { '/doc/note.md': { size: 4, real: '/other/huge.md' }, '/other/huge.md': { size: 3 * MB, real: '/other/huge.md' } };
    expect(validateDocPath('/doc/note.md', home, fakeFs(f))).toEqual({ ok: false, code: 'size' });
  });

  it('realpath — каталог → missing', () => {
    const f = { '/doc/note.md': { size: 4, real: '/other/dir.md' }, '/other/dir.md': { size: 0, isFile: false, real: '/other/dir.md' } };
    expect(validateDocPath('/doc/note.md', home, fakeFs(f))).toEqual({ ok: false, code: 'missing' });
  });

  it('realpath падает (висячий симлинк) → missing', () => {
    const f = { '/doc/note.md': { size: 4, real: '/nowhere/x.md' }, '/nowhere/x.md': undefined as never };
    expect(validateDocPath('/doc/note.md', home, fakeFs(f))).toEqual({ ok: false, code: 'missing' });
  });

  it('realpathSync падает сразу (оборванная ссылка) → missing', () => {
    const deps: DocFs = {
      statSync: (p) => ({ isFile: () => true, size: p === '/doc/note.md' ? 4 : 0 }),
      realpathSync: () => {
        throw Object.assign(new Error("ENOENT: no such file, realpath '/doc/note.md'"), { code: 'ENOENT' });
      },
    };
    expect(validateDocPath('/doc/note.md', home, deps)).toEqual({ ok: false, code: 'missing' });
  });

  it('realpath в whitelist и ≤2 МБ → ok с canonical real', () => {
    const f = { '/doc/note.md': { size: 4, real: '/srv/notes/note.md' }, '/srv/notes/note.md': { size: 4, real: '/srv/notes/note.md' } };
    expect(validateDocPath('/doc/note.md', home, fakeFs(f))).toEqual({ ok: true, real: '/srv/notes/note.md', size: 4 });
  });
});
