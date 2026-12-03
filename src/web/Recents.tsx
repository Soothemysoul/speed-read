import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { fetchRecent, type FetchImpl } from './api.ts';
import { PARAM_FILE, READ_HASH_PATH } from '../shared/routes.ts';
import { fileLabel } from './components/Chrome.tsx';
import { loadSettings } from './store.ts';
import type { RecentEntry } from '../server/app.ts';

/**
 * Recents — домашний экран #/ (task 12, spec §5 «Недавние файлы»).
 *
 * Список серверного recent.json (GET /api/recent: path + lastOpened), клик по
 * строке — ссылка '#/read?file=…' (имена параметров общие с CLI из routes.ts,
 * поэтому «sr файл.md» и клик по строке дают один и тот же маршрут), пустой
 * экран — подсказка, как вообще что-то прочитать, и везде — кнопка «Обновить».
 *
 * Решения:
 *  - строка — <a href="#/…">, не <button onClick>: средняя кнопка/«открыть в
 *    новой вкладке» и статус-бар работают бесплатно, а hashchange ловит App;
 *  - «Обновить» — единственная команда экрана (перечитать recent.json: файл
 *    могли прочитать в другой вкладке/терминале);
 *  - давность — своя relTime: CLI-человек humanAgo живёт в src/cli, который
 *    тянет commander+node:fs и в SPA-бандл не едет. Текст обязан совпадать со
 *    «sr --list» — это скован тест (разъезд ловится красным CI);
 *  - запрос в полёте: повторный клик игнорируется (не плодим параллельные
 *    fetch'и и гонку «старый ответ победил новый»);
 *  - error-ветка отдельна от «пусто»: «демона нет» и «файлов ещё нет» — разные
 *    подсказки, пустой экран без причины — самый бесячий UI.
 */

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** epoch ms → «N дн назад» или «YYYY-MM-DD HH:MM», если уже слишком давно. */
function dateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** epoch ms → «только что» / «5 мин назад» / «3 ч назад» / «2 дн назад» / дата. */
export function relTime(ms: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - ms) / 1000));
  if (secs < 60) return 'только что';
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} мин назад`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ч назад`;
  const days = Math.floor(hours / 24);
  if (days < 8) return `${days} дн назад`;
  return dateTime(ms); // дальше «N дн назад» только туманит: показываем дату
}

/** Ссылка на чтение файла — те же имена параметров, что печатает CLI. */
export function readHref(path: string): string {
  return `#${READ_HASH_PATH}?${PARAM_FILE}=${encodeURIComponent(path)}`;
}

/** Директория пути (basename показывает fileLabel). */
function dirLabel(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i <= 0 ? '' : p.slice(0, i);
}

export const RECENTS_CSS = `
.recents{width:min(92vw,var(--appw,900px));display:flex;flex-direction:column;gap:12px;font-family:'Golos Text',system-ui,sans-serif;color:var(--text)}
.rec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--dim)}
.rec-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}.rec-item{display:block;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px 12px;text-decoration:none;color:inherit;transition:border-color .12s,background .12s}
.rec-item:hover{border-color:var(--text);background:color-mix(in srgb,var(--panel) 70%,var(--bg))}
.rec-item:focus-visible{outline:2px solid var(--orp);outline-offset:2px}
.rec-name{display:block;font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rec-dir{display:block;font:500 10.5px 'IBM Plex Mono',ui-monospace,monospace;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rec-ago{display:block;margin-top:4px;font:500 10.5px 'IBM Plex Mono',ui-monospace,monospace;color:var(--prog);letter-spacing:.06em}
.rec-btn{align-self:flex-start;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:10px;padding:6px 13px;font:inherit;font-size:12.5px;cursor:pointer;transition:.12s}
.rec-btn:hover{border-color:var(--text)}
.rec-btn:active{transform:scale(.96)}
.rec-btn:focus-visible{outline:2px solid var(--orp);outline-offset:2px}
.rec-hint{background:var(--bg);border:1px dashed var(--line);border-radius:12px;padding:14px;font-size:13px;color:var(--dim)}
.rec-hint code{font:600 12.5px 'IBM Plex Mono',ui-monospace,monospace;color:var(--amber);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:1px 6px}
.rec-status{font-size:12px;color:var(--dim)}
@media (prefers-reduced-motion: reduce){.rec-item,.rec-btn{transition:none}.rec-btn:active{transform:none}}
`;

type View = { kind: 'loading' } | { kind: 'error'; code: string } | { kind: 'list'; rows: RecentEntry[] };

/** причины отказа — тот же словарь, что у error-card читалки (spec §6). */
const REASONS: Record<string, string> = {
  network: 'демон недоступен',
  not_found: 'список не найден',
  missing: 'список не найден',
  bad_payload: 'демон ответил непонятно',
  unknown: 'демон ответил ошибкой',
};

export interface RecentsProps {
  /** инъекция fetch для тестов (api.ts стиль) */
  fetchImpl?: FetchImpl;
}

export function Recents({ fetchImpl }: RecentsProps): ReactElement {
  const [view, setView] = useState<View>({ kind: 'loading' });
  // приёмка 2026-11-13: ширина экрана — та же настройка панели (снимок на mount:
  // домашний экран не подписан на store, правки применяются следующим открытием)
  const [appw] = useState(() => loadSettings().panelWidth);
  /** запрос в полёте: «Обновить» не должен плодить параллельные fetch'и */
  const inFlight = useRef(false);

  const load = useCallback((): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setView({ kind: 'loading' });
    fetchRecent(fetchImpl).then((r) => {
      inFlight.current = false;
      setView(r.ok ? { kind: 'list', rows: r.data } : { kind: 'error', code: r.code });
    });
  }, [fetchImpl]);

  useEffect(() => {
    load();
  }, [load]);

  const body: ReactElement[] = [
    <div key="head" className="rec-head">
      <span>недавнее чтение</span>
      <button className="rec-btn" data-testid="recents-refresh" onClick={load}>
        Обновить
      </button>
    </div>,
  ];

  if (view.kind === 'loading') {
    body.push(
      <div key="st" className="rec-status" data-testid="recents-status">
        ищем…
      </div>,
    );
  } else if (view.kind === 'error') {
    body.push(
      <div key="err" className="rec-hint" data-testid="recents-error" role="alert">
        {REASONS[view.code] ?? view.code} — подними демон командой <code>sr файл.md</code> и нажми
        «Обновить».
      </div>,
    );
  } else if (view.rows.length === 0) {
    body.push(
      <div key="empty" className="rec-hint" data-testid="recents-empty">
        Пока ничего не читано. Запусти <code>sr файл.md</code> в терминале Orca — файл появится здесь
        и откроется в сплите.
      </div>,
    );
  } else {
    body.push(
      <ul key="list" className="rec-list">
        {view.rows.map((r) => (
          <li key={r.path}>
            <a className="rec-item" data-testid="recent-item" href={readHref(r.path)} title={r.path}>
              <span className="rec-name">{fileLabel(r.path)}</span>
              {dirLabel(r.path) !== '' && <span className="rec-dir">{dirLabel(r.path)}</span>}
              <span className="rec-ago">{relTime(r.lastOpened, Date.now())}</span>
            </a>
          </li>
        ))}
      </ul>,
    );
  }

  return (
    <main data-testid="recents" className="recents" style={{ '--appw': `${appw}px` } as CSSProperties}>
      <style data-recents dangerouslySetInnerHTML={{ __html: RECENTS_CSS }} />
      {body}
    </main>
  );
}
