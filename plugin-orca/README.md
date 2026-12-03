# Скорочтение (Orca plugin)

ОРКА-нативный плагин (marketplace «Команды и панели», manifest v2, `trusted-worker`):

1. **Custom editor `.md`** — RSVP-читалка «Скорочтение» прямо во вкладке редактора Орки
   (toggle у каждого markdown-файла рядом с Source).
2. **Команды палитры** — печатают установленную команду `sr` в терминал активного workspace.

| Команда палитры | Что делает |
| --- | --- |
| «Скорочтение: последний документ» | `sr --last` |
| «Скорочтение: последний (адаптировано)» | `sr --last --adapt` |

## Markdown-редактор

`contributes.customEditors` (`speed-read-md`, `.md/.markdown/.mdown`, `priority: option` —
у `.md` Орка всегда даёт option, файл открывается в Source, читалка включается переключателем
view у вкладки). Требует десктопный isolated frame (`"frame": "isolated"`): в браузерных
клиентах файл останется в Source с уведомлением.

Механика: entry `editor/index.html` грузит собранный бандл `editor/dist/editor.js`;
тот открывает документ через `orca.document.session()` (кадр получает **текст файла,
ни пути, ни файловой системы, ни сети** — network-fence Орки), строит программу
`buildReadingProgram` из `src/core` и рисует **полный хром SPA** (см. ниже). Позиция
при внешней правке файла сохраняется внутри сеанса (пересборка программы с текущего
слова), но ПРОГРЕСС в localStorage не пишется — редактор ephemeral.

### Что реюзается из src/web (один источник правды)

Редактор не перерисовывает UI, а импортирует настоящие компоненты SPA (vite бандлит
их относительными путями, React/JSX — из корневых node_modules):

| Модуль | Что даёт редактору |
| --- | --- |
| `src/web/components/Chrome.tsx` | header (имя = первый H1 + «§ N/M»), строка секции, трек прогресса, footer с SVG-иконками (play/pause/restart/next/±wpm/⚙), wpm-flash, панель настроек `SettingsPanel` (ui-scale 0.6–2.5 → inline `zoom` корня, ширина панели → CSS-переменная `--appw`, высота сцены 130–500, длительность пауз, пресеты экрана save/apply/remove, «театр»), применение палитр |
| `src/web/components/Stage.tsx` | RSVP-сцена: рельсы/перекрестие, ORP-глиф, fit-политика, countdown-карточки границ, ghost-кадр, end-card |
| `src/web/components/Drawers.tsx` | полка «Контент/Ссылки» — `SectionTabs` в слот `shelf` Chrome (под футером, как в SPA): unread-бейдж из `snap.statics`, «Ссылки» из `program.references`, ghost-логика — в `useDrawerState`; DOM-пины 1-в-1 с SPA |
| `src/web/useReader.ts` | движок: RsvpEngine-binding, snapshot (statics/ghost), countdown границ, capture-буст, pauseScale |
| `src/web/store.ts` | настройки в localStorage `sr.settings.*` — **общие с SPA**: палитра/wpm/boundary/fieldBudget/fitFloor/stageHeight/uiScale/pauseScale/panelWidth/пресеты, выбрал в редакторе — подхватит и браузер |
| `src/web/theme.ts` | палитры A–F (`applyPalette`); до первого пользовательского выбора стартовая палитра следует light/dark теме Орки (dark→A, light→C) |
| `src/core/*` | buildProgram/engine/orp/progress — как у SPA |

Не реюзуется и почему: `Reader.tsx` целиком (сеть/api/роуты/progress-карта — недоступны
в изолированном кадре). Всё остальное — включая theater-режим и полку табов — общее.
Клавиша-гарды панели (`data-panel-open`, интерактивные цели) — дословная копия
неэкспортируемых хелперов Reader.tsx; контракт Chrome (bubble-фаза глобальных хоткеев)
соблюдён. Колонка паритетна с панелью SPA по механизму: `min(100%, var(--appw,900px))`
(`--appw` инлайнит реюзнутый Chrome из `settings.panelWidth`, поэтому пресеты с
panelWidth работают и здесь; кап `100%` — карточка не шире таба). Переопределение
специфичнее, чем базовое `.app` Chrome — без копирования CSS.

Регресс собранного бандла (jsdom): `node plugin-orca/editor/editor.dom.regress.mjs` —
рендер через реальные Stage/Chrome, presence кнопок по testid, Space/клик/±wpm,
открытие панели, смена палитры (→ `<html>` + `sr.settings`), стабильный бокс сцены,
theater-класс в playing, полка «Контент/Ссылки» (unread-бейдж, drawer), `zoom`/`--appw`
из настроек и применение пресета (stageHeight/zoom/panelWidth едут).
`node plugin-orca/editor/adapt.dom.regress.mjs` — двухрежимное чтение (см. ниже).

Управление: `Space` — пауза/старт, `←/→` — шаг по словам, `↑/↓` — ±25 wpm, `R` — перечитать
раздел, `Home` — в начало; **каждое действие дублируется кнопками** хрома Chrome.tsx
(на случай, если клавиатура уйдёт фокусом в хром Орки).

### Два режима чтения («Как есть» / «Адаптировано»)

Под header читалки — тонкий сегмент-переключатель (рисуется в App.tsx через слот
`headerNote` реюзнутого Chrome, Chrome.tsx не тронут):

- **«Как есть»** — исходный markdown документа (всегда в памяти, возврат мгновенный);
- **«✨ Адаптировано»** — ИИ-адаптация текста демоном speed-read (`/api/adapt-text`).

Кадр редактора закрыт network-fence'ом (ни fetch, ни localhost), поэтому весь
диалог с демоном ведёт **worker** — endpoint-агностичный мост
(`plugin.request`/`panels.post`, контракт — `src/adapt-protocol.ts`):

```
панель                      worker (Node)                  демон
  │ request('adapt-text')     │  server.json → POST /api/adapt-text
  ├──────────────────────────▶│ 202 → {jobId} ── сразу: {state:'started'}
  │                           │  GET ?job= каждые 1.5 c (до 120 с, ctx.signal)
  │◀── post('adapt-progress') ─┤  {jobId, done, total}
  │◀── post('adapt-ready')  ──┤  текст в кэш Map<sha1(content), text>
  │ request('adapt-result')   │
  └──────────────────────────▶│ кэш-хит → {state:'ready', content}
```

По готовности панель пересобирает программу из адаптированного текста и
**пересоздаёт сеанс** (позиция обнулена, движок новый). UI-статусы: спиннер
«ИИ адаптирует… N/M» на кнопке (disabled на время загрузки); ошибки —
тост-строка и отжатая назад кнопка (повторный клик = retry):

| Случай | Текст |
| --- | --- |
| нет `server.json` | «демон не запущен — читайте как есть» |
| 503 | «gateway не настроен — читайте как есть» |
| job `error` | «адаптация не удалась: detail» |
| worker недоступен | «worker недоступен — читайте как есть» |

**Требование:** запущенный демон speed-read — любой `sr <файл>.md --url-only`
поднимает его сам (плюс настроенный LLM gateway, иначе 503). Частоту поллинга
можно перебить через `SPEEDREAD_ADAPT_POLL_MS` / `SPEEDREAD_ADAPT_TIMEOUT_MS`.

Регресс: `node plugin-orca/editor/adapt.dom.regress.mjs` (jsdom, мок `orca.plugin`):
запрос/прогресс по событиям/замена программы/возврат, фильтр чужих jobId,
no_daemon-тост и retry.

### Сборка бандла (dist не коммитится — `editor/dist/` в .gitignore)

```sh
npm --prefix plugin-orca run build   # vite lib-mode → plugin-orca/editor/dist/editor.js
```

Dev-зависимости (react, react-dom, unified/remark, vite) резолвятся из `node_modules`
корня репозитория; внутри `plugin-orca/` ставить ничего не нужно. `orca plugin validate` /
`check` / `dev load` требуют, чтобы `editor/dist/editor.js` уже был собран.

## Workers-команды

`contributes.commands` в `orca-plugin.json` объявляет пункты палитры (без `action`,
поэтому Orca вызывает worker), `src/worker.ts` регистрирует команды через
`orca.commands.register(id, handler)`; handler читает `host call workspace.readContext`
(capability `workspace:read`) и печатает команду через `host call terminal.sendText`
(`terminal:send`, только worker) в первый терминал сфокусированного workspace.
Если активного workspace или терминалов нет — результат команды объясняет это, ничего не печатается.

Worker не собирается (Orca транспилирует TypeScript при загрузке), стартует по запуску команды.
Новый editor capability worker'у не добавляет: документ читается frame API без capabilities.

## Develop

```sh
npm --prefix plugin-orca run build   # собрать editor.js (нужен для validate/check/dev load)
orca plugin types plugin-orca        # typings в .orca/types (в Git не коммитятся)
npx tsc -p plugin-orca               # typecheck worker + editor + тестов
orca plugin test plugin-orca         # worker-команды и editor-логика (keys, doc) на mock host
orca plugin validate plugin-orca     # строгие проверки манифеста, как при загрузке
orca plugin check plugin-orca        # статический обход entry-фрейма (html → dist/editor.js)
orca plugin dev load plugin-orca     # load как development plugin: попросит --approve <fingerprint>
```

Шрифты сцены (IBM Plex Mono / Golos Text, весты SPA) лежат в `editor/fonts/` и грузятся
кадром относительным URL — в plugin frames это разрешено (`font-src` своей папки).

Плагин запрашивает `workspace:read` и `terminal:send` — при загрузке Orca покажет эти два
согласия (plus запуск trusted-worker кода). Publisher для локальной папки — `local`,
ключ — `local.speed-read`.
