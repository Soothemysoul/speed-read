import fs from 'node:fs';

/**
 * Атомарная запись — вынесена из app.ts, чтобы её могли переиспользовать
 * спутниковые модули (library.ts) без циклического импорта к HTTP-серверу.
 * app.ts реэкспортирует writeFileAtomic — публичный контракт не менялся.
 */

let tmpSeq = 0;

/**
 * Атомарная запись текстового файла: tmp (уникальное имя, чтобы параллельные
 * писатели не затаптывали друг друга) + renameSync — на NTFS это replace
 * одной операцией, читатель видит либо старый файл, либо новый, никогда
 * не полутралый json (review MINOR).
 */
export function writeFileAtomic(target: string, data: string): void {
  const tmp = `${target}.${process.pid}.${tmpSeq++}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* мусора нет или уже убран */
    }
    throw e;
  }
}
