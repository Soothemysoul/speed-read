/**
 * Единственная точка, где редактор касается документа Орки.
 *
 * Из разведки (orca-frame typings, plugin-authoring.md «Custom editors»):
 *  - entry-фрейм custom editor получает `window.orca.document` — НИ file path,
 *    НИ file system, НИ сетевой доступ (кадр закрыт network-fence'ом);
 *  - `session()` резолвится, когда theme/locale и первый документ уже в фрейме,
 *    далее сам ведёт синхронизацию: `value` — текст, `onReplace` — внешние
 *    изменения файла (агент переписала .md), applyEdit — только при правках
 *    (у нас их нет: читалка ничего не меняет, readOnly-документ нам не помеха).
 */
import type { EditorSession } from 'orca/frame';

export async function openDocument(): Promise<EditorSession<string>> {
  const doc = globalThis.orca?.document;
  if (!doc) {
    throw new Error('speed-read: orca.document недоступен — страница открыта не как custom editor');
  }
  return doc.session<string>();
}
