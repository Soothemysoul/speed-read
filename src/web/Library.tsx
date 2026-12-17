import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import {
  fetchLibrary,
  removeLibraryItem,
  type FetchImpl,
  type LibraryItem,
  type LibraryKind,
  type PostFetchImpl,
} from './api.ts';
import { PARAM_ADAPT, PARAM_FILE, READ_HASH_PATH } from '../shared/routes.ts';
import { loadSettings } from './store.ts';

/**
 * Library — экран «Библиотека для быстрого чтения» (#/library, task: library-view).
 *
 * GET /api/library: {items:[{id,title,kind,project,path,addedAt}]}, сортировка
 * addedAt desc — НА СЕРВЕРЕ, здесь только группируем по project (порядок групп —
 * первое вхождение, внутри группы — серверный порядок).
 *
 * Решения:
 *  - строка — <a href="#/read?file=…&adapt=1"> + соседняя кнопка ✕ внутри
 *    .lib-row: вложенного интерактива в <a> нет (Recents-паттерн: среднюю
 *    кнопку/статус-бар даёт браузер, hashchange ловит App);
 *  - ✕ → removeLibraryItem → УСПЕХ: локальный рефреш (фильтр state, без
 *    повторного GET — сервер уже ничего не должен знать об удалённом);
 *    ОТКАЗ: полный reload, state-на-сервере истина;
 *  - страница НЕ скроллится (PAGE_SHELL_CSS html,body overflow hidden): корень
 *    ограничен max-height:calc(100vh − отступы body), скролл — только внутри
 *    .lib-scroll (min-height:0 — обязательный flex-антадот);
 *  - error-ветка отдельна от «пусто» (словарь причин — как у Recents).
 */

export const LIBRARY_HASH_PATH = '/library';

/** '#/library' с любыми параметрами, но ровно сегмент 'library' ('#/libraryx' — нет). */
export function isLibraryHash(hash: string): boolean {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const q = raw.indexOf('?');
  const path = (q === -1 ? raw : raw.slice(0, q)).replace(/^\/+/, '');
  return path === 'library';
}

/**
 * Ссылка чтения из строки. adapt=false (редизайн 5.1 §1) — «читать как есть»,
 * без &adapt=1; true/undefined (легаси) — адаптированный вариант.
 */
export function libraryReadHref(path: string, adapt: boolean | undefined = true): string {
  const href = `#${READ_HASH_PATH}?${PARAM_FILE}=${encodeURIComponent(path)}`;
  return adapt === false ? href : `${href}&${PARAM_ADAPT}=1`;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** ISO addedAt → «дд.мм чч:мм» (локальное время); битая дата → «—» (чистим DOM от NaN). */
export function formatAdded(isoStr: string): string {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export const KIND_ICONS: Record<LibraryKind, string> = { answer: '💬', spec: '📐', doc: '📄' };

const KIND_LABELS: Record<LibraryKind, string> = { answer: 'Ответы', spec: 'Спеки', doc: 'Документы' };
const KIND_ORDER: LibraryKind[] = ['answer', 'spec', 'doc'];

export const LIBRARY_CSS = `
.library{width:min(92vw,var(--appw,900px));max-height:calc(100vh - var(--chrome-min-offset,70px));display:flex;flex-direction:column;gap:12px;font-family:'Golos Text',system-ui,sans-serif;color:var(--text)}
.lib-head{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
.lib-head .lib-title{font-weight:600}
.lib-link{color:var(--dim);text-decoration:none;border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:6px 13px;font-size:12.5px;letter-spacing:normal;text-transform:none;transition:.12s}
.lib-link:hover{border-color:var(--text);color:var(--text)}
.lib-link:focus-visible{outline:2px solid var(--orp);outline-offset:2px}
/* чипы-фильтры: те же .chip/.chip.on из макета (CHROME_CSS), но на токенах палитры */
.lib-chips{display:flex;gap:6px;flex-wrap:wrap}
.lib-chip{border:1px solid var(--line);background:var(--bg);color:var(--dim);border-radius:16px;padding:5px 12px;font:inherit;font-size:12px;cursor:pointer;transition:.12s}
.lib-chip.on{border-color:var(--text);background:var(--text);color:var(--bg);font-weight:600}
.lib-chip:hover{color:var(--text)}
.lib-chip.on:hover{color:var(--bg)}
.lib-chip:focus-visible{outline:2px solid var(--orp);outline-offset:2px}
/* инвариант фикс-приёмки: НЕ скроллить страницу — скролл только здесь
   (min-height:0 — flex-ребёнок без него растёт до содержимого и overflow не работает) */
.lib-scroll{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:14px;padding:2px}
.lib-ghead{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--amber);border-bottom:1px dashed var(--line);padding-bottom:4px}
.lib-gcount{font:500 10.5px 'IBM Plex Mono',ui-monospace,monospace;color:var(--dim)}
.lib-rows{list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:6px}
.lib-row{display:flex;align-items:stretch;background:var(--panel);border:1px solid var(--line);border-radius:12px;transition:border-color .12s,background .12s}
.lib-row:hover{border-color:var(--text);background:color-mix(in srgb,var(--panel) 70%,var(--bg))}
.lib-item{flex:1;min-width:0;display:flex;align-items:center;gap:10px;padding:10px 12px;text-decoration:none;color:inherit}
.lib-item:focus-visible{outline:2px solid var(--orp);outline-offset:2px;border-radius:12px}
.lib-kind{flex:none;font-size:14px;line-height:1}
.lib-name{flex:1;min-width:0;font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* бейдж «✨ авто-адаптация» — только для adapt=true/легаси; false — читаем как есть */
.lib-adapt{flex:none;font-size:10px;font-weight:500;letter-spacing:.04em;color:var(--prog);border:1px solid var(--line);border-radius:10px;padding:2px 8px;white-space:nowrap}
.lib-date{flex:none;font:500 10.5px 'IBM Plex Mono',ui-monospace,monospace;color:var(--prog);letter-spacing:.06em}
.lib-del{flex:none;border:none;background:transparent;color:var(--dim);font:inherit;font-size:13px;padding:0 12px;cursor:pointer;border-left:1px solid transparent;transition:.12s}
.lib-del:hover{color:var(--text)}
.lib-del:focus-visible{outline:2px solid var(--orp);outline-offset:-2px;border-radius:0 12px 12px 0}
.lib-status{font-size:12px;color:var(--dim)}
.lib-hint{background:var(--bg);border:1px dashed var(--line);border-radius:12px;padding:14px;font-size:13px;color:var(--dim)}
.lib-hint code{display:block;margin-top:8px;font:600 12.5px 'IBM Plex Mono',ui-monospace,monospace;color:var(--amber);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 10px;white-space:pre-wrap}
@media (prefers-reduced-motion: reduce){.lib-row,.lib-chip,.lib-link{transition:none}}
`;

/** причины отказа — тот же словарь, что у Recents/error-card (spec §6). */
const REASONS: Record<string, string> = {
  network: 'демон недоступен',
  not_found: 'библиотека не найдена',
  missing: 'библиотека не найдена',
  no_library: 'библиотека не найдена',
  bad_payload: 'демон ответил непонятно',
  unknown: 'демон ответил ошибкой',
};

type View = { kind: 'loading' } | { kind: 'error'; code: string } | { kind: 'list'; items: LibraryItem[] };

/** 'all' | kind — активный фильтр-чип. */
type Filter = 'all' | LibraryKind;

interface Group {
  project: string;
  items: LibraryItem[];
}

/** Группировка по project: порядок групп — первое вхождение, внутри — серверный (addedAt desc). */
export function groupByProject(items: LibraryItem[]): Group[] {
  const byKey = new Map<string, Group>();
  const out: Group[] = [];
  for (const it of items) {
    let g = byKey.get(it.project);
    if (g === undefined) {
      g = { project: it.project, items: [] };
      byKey.set(it.project, g);
      out.push(g);
    }
    g.items.push(it);
  }
  return out;
}

export interface LibraryProps {
  /** инъекция fetch для тестов (api.ts стиль) */
  fetchImpl?: FetchImpl;
  removeFetchImpl?: PostFetchImpl;
}

export function Library({ fetchImpl, removeFetchImpl }: LibraryProps): ReactElement {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [filter, setFilter] = useState<Filter>('all');
  // ширина экрана — та же настройка панели, снимок на mount (как Recents)
  const [appw] = useState(() => loadSettings().panelWidth);
  /** GET/DELETE в полёте: не плодим параллельные запросы и двойные удаления */
  const getInFlight = useRef(false);
  const removingIds = useRef(new Set<string>());

  const load = useCallback((): void => {
    if (getInFlight.current) return;
    getInFlight.current = true;
    setView({ kind: 'loading' });
    fetchLibrary(fetchImpl).then((r) => {
      getInFlight.current = false;
      setView(r.kind === 'ok' ? { kind: 'list', items: r.items } : { kind: 'error', code: r.code });
    });
  }, [fetchImpl]);

  useEffect(() => {
    load();
  }, [load]);

  const remove = (id: string): void => {
    if (removingIds.current.has(id)) return;
    removingIds.current.add(id);
    void removeLibraryItem(id, removeFetchImpl).then((ok) => {
      removingIds.current.delete(id);
      if (ok) {
        // локальный рефреш: подтверждение не нужно, повторный GET не обязателен
        setView((v) => (v.kind === 'list' ? { ...v, items: v.items.filter((it) => it.id !== id) } : v));
      } else {
        load(); // сервер НЕ подтвердил удаление — состояние на сервере истина
      }
    });
  };

  const head = (
    <div className="lib-head">
      <span className="lib-title">библиотека для быстрого чтения</span>
      <a className="lib-link" data-testid="lib-home" href="#/" title="к недавним файлам">
        ← недавнее
      </a>
    </div>
  );

  const chips = (
    <div className="lib-chips" role="group" aria-label="Фильтр по типу">
      <button
        className={'lib-chip' + (filter === 'all' ? ' on' : '')}
        data-testid="lib-filter-all"
        aria-pressed={filter === 'all'}
        onClick={() => setFilter('all')}
      >
        Все
      </button>
      {KIND_ORDER.map((k) => (
        <button
          key={k}
          className={'lib-chip' + (filter === k ? ' on' : '')}
          data-testid={`lib-filter-${k}`}
          aria-pressed={filter === k}
          onClick={() => setFilter(k)}
        >
          {KIND_LABELS[k]}
        </button>
      ))}
    </div>
  );

  let body: ReactElement;
  if (view.kind === 'loading') {
    body = (
      <div className="lib-status" data-testid="lib-status">
        загружаем…
      </div>
    );
  } else if (view.kind === 'error') {
    body = (
      <div className="lib-hint" data-testid="lib-error" role="alert">
        {REASONS[view.code] ?? view.code} — проверьте, что демон поднят, и нажмите «повторить».
        <div style={{ marginTop: 10 }}>
          <button className="lib-chip" data-testid="lib-retry" onClick={load}>
            повторить
          </button>
        </div>
      </div>
    );
  } else if (view.items.length === 0) {
    body = (
      <div className="lib-hint" data-testid="lib-empty">
        Библиотека пуста. Положите первый материал командой:
        <code>sr inbox push ответ.md --kind answer --requested --no-open</code>
      </div>
    );
  } else {
    const visible = view.items.filter((it) => filter === 'all' || it.kind === filter);
    const groups = groupByProject(visible);
    body =
      groups.length === 0 ? (
        <div className="lib-hint" data-testid="lib-filter-empty">
          Нет документов этого типа — выберите «Все».
        </div>
      ) : (
        <>
          {groups.map((g) => (
            <section className="lib-group" key={g.project} data-testid="lib-group" data-project={g.project}>
              <div className="lib-ghead">
                <span>{g.project}</span>
                <span className="lib-gcount">{g.items.length}</span>
              </div>
              <ul className="lib-rows">
                {g.items.map((it) => (
                  <li className="lib-row" key={it.id}>
                    <a
                      className="lib-item"
                      data-testid="lib-item"
                      href={libraryReadHref(it.path, it.adapt)}
                      title={it.path}
                    >
                      <span className="lib-kind" aria-label={it.kind}>
                        {KIND_ICONS[it.kind]}
                      </span>
                      <span className="lib-name">{it.title}</span>
                      {it.adapt !== false && (
                        <span className="lib-adapt" data-testid={`lib-adapt-${it.id}`} title="при открытии прогонится через пайплайн адаптации">
                          ✨ авто-адаптация
                        </span>
                      )}
                      <span className="lib-date">{formatAdded(it.addedAt)}</span>
                    </a>
                    <button
                      className="lib-del"
                      data-testid={`lib-remove-${it.id}`}
                      title="убрать из библиотеки"
                      onClick={() => remove(it.id)}
                    >
                      ✕
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </>
      );
  }

  return (
    <main data-testid="library" className="library" style={{ '--appw': `${appw}px` } as CSSProperties}>
      <style data-library dangerouslySetInnerHTML={{ __html: LIBRARY_CSS }} />
      {head}
      {chips}
      <div className="lib-scroll" data-testid="lib-scroll">
        {body}
      </div>
    </main>
  );
}
