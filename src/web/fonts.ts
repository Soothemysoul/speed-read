/**
 * Self-host шрифты (spec §10, plan 3 task 1): RSVP — IBM Plex Mono 700
 * (+500 для мелких UI-подписей), UI — Golos Text 400/500/600/700, кириллица+латиница.
 *
 * Источник — Google Fonts gstatic subsets (woff2, unicode-range 1-в-1 из
 * css2 API): Plex Mono — статичные доли 500 и 700 (прототип грузит
 * wght@500;700; без 500 браузер синтетически утяжелял `font:500 …'IBM Plex Mono'`
 * в .wpmbox small / kbd / .rec-dir / .rec-ago до 700 — final review 1);
 * Golos Text отдаётся только
 * переменной осью (один файл на долю для всех 400..700), поэтому здесь
 * font-weight:400 700 — браузер сам интерполирует нужный вес.
 * Пути относительные ('/fonts/…') — CSP font-src 'self' (app.ts) их пропускает;
 * файлы лежат в src/web/public/fonts (vite publicDir) и в dist/web/fonts после build.
 *
 * Паттерн «CSS-константа в TS», как PAGE_SHELL_CSS/STAGE_CSS: инлайнится в
 * <style data-fonts> первым элементом App — до первого кадра, fallback-цепочки
 * в компонентах не трогает (они просто начинают попадать в настоящий шрифт).
 * Калибровка Stage.fitFs (FIT_FACTOR 0.6006, рельсы ±37%) заточена под метрику
 * Plex Mono — подключение настоящего family обязательно для авто-фита.
 */
export const FONT_FACES_CSS = `
@font-face{font-family:'IBM Plex Mono';font-style:normal;font-weight:500;font-display:swap;src:url('/fonts/ibm-plex-mono-500-cyrillic.woff2') format('woff2');unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
@font-face{font-family:'IBM Plex Mono';font-style:normal;font-weight:500;font-display:swap;src:url('/fonts/ibm-plex-mono-500-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'IBM Plex Mono';font-style:normal;font-weight:700;font-display:swap;src:url('/fonts/ibm-plex-mono-700-cyrillic.woff2') format('woff2');unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
@font-face{font-family:'IBM Plex Mono';font-style:normal;font-weight:700;font-display:swap;src:url('/fonts/ibm-plex-mono-700-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
@font-face{font-family:'Golos Text';font-style:normal;font-weight:400 700;font-display:swap;src:url('/fonts/golos-text-400-700-cyrillic.woff2') format('woff2');unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
@font-face{font-family:'Golos Text';font-style:normal;font-weight:400 700;font-display:swap;src:url('/fonts/golos-text-400-700-latin.woff2') format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}
`;
