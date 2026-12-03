import fs from 'node:fs';
import path from 'node:path';

/**
 * Безопасность `/api/doc` — spec §2.2.
 *
 * Only `path.isAbsolute` inputs whose extension (and whose RESOLVED extension)
 * is in the whitelist, that point at an existing regular file of at most
 * MAX_DOC_BYTES, are accepted. `realpathSync` + re-check closes the
 * symlink-swap hole (a whitelisted `.md` that resolves to `something.exe`).
 */

/** Whitelist from spec §2.1/§2.2 (txt is valid markdown, read as-is). */
export const DOC_EXT_WHITELIST: readonly string[] = ['.md', '.markdown', '.mdown', '.txt'];

/** 2 MiB — spec §2.2 «размер ≤ 2 МБ». */
export const MAX_DOC_BYTES = 2_097_152;

export type DocPathError = 'not_abs' | 'ext' | 'size' | 'missing' | 'symlink';

export type DocPathResult =
  | { ok: true; real: string; size: number }
  | { ok: false; code: DocPathError };

/** The slice of `node:fs` this module needs — injectable for tests. */
export interface DocFs {
  statSync(p: string): { isFile(): boolean; size: number };
  /** `.native` — тот же realpath, но через GetFinalPathNameByHandle (win32). */
  realpathSync: RealpathFn;
}

export type RealpathFn = ((p: string) => string) & { native?: (p: string) => string };

/**
 * M-A (final review): на Windows fs.realpathSync НЕ канонит ни регистр, ни
 * букву тома, а doc.path — КЛЮЧ прогресса (ledger handoff): `sr README.md` и
 * `sr readme.md` для одного файла давали разные ключи, resume терялся.
 * realpathSync.native — GetFinalPathNameByHandle: канонит регистр, том и
 * 8.3-сокращения. На POSIX не применяем: там регистр значим, «двух написаний
 * одного файла» нет, а native к тому же резолвит симлинки иначе.
 * Нет `.native` у подменённого fs (тесты) — работаем на обычном.
 */
function canonicalReal(p: string, deps: DocFs): string {
  if (process.platform === 'win32' && typeof deps.realpathSync.native === 'function') {
    return deps.realpathSync.native(p);
  }
  return deps.realpathSync(p);
}

/** Extension test, case-insensitive (Windows returns `README.MD`). */
function extAllowed(p: string): boolean {
  return DOC_EXT_WHITELIST.includes(path.extname(p.toLowerCase()));
}

/**
 * @param input absolute path to a document, as requested
 * @param home  per-user state dir (`server.json`/`recent.json`). Policy §2.2
 *              does not depend on it — the document may live anywhere the
 *              user can read. Kept in the signature because the CLI and the
 *              server both resolve `home` first and any future home-relative
 *              rule needs it.
 * @param deps  fs override (tests on machines where symlinks need privileges)
 */
export function validateDocPath(input: string, home: string, deps: DocFs = fs): DocPathResult {
  void home;

  if (!path.isAbsolute(input)) return { ok: false, code: 'not_abs' };
  if (!extAllowed(input)) return { ok: false, code: 'ext' };

  const first = stat(input, deps);
  if (!first) return { ok: false, code: 'missing' };
  if (!first.isFile()) return { ok: false, code: 'missing' };
  if (first.size > MAX_DOC_BYTES) return { ok: false, code: 'size' };

  let real: string;
  try {
    real = canonicalReal(input, deps);
  } catch {
    return { ok: false, code: 'missing' }; // dangling link, or vanished file
  }

  if (!extAllowed(real)) return { ok: false, code: 'symlink' };
  const resolved = stat(real, deps);
  if (!resolved || !resolved.isFile()) return { ok: false, code: 'missing' };
  if (resolved.size > MAX_DOC_BYTES) return { ok: false, code: 'size' };

  return { ok: true, real, size: resolved.size };
}

function stat(p: string, deps: DocFs): { isFile(): boolean; size: number } | null {
  try {
    return deps.statSync(p);
  } catch {
    return null; // ENOENT / EACCES / NUL in path — all read as "no such document"
  }
}
