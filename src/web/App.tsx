import { useEffect, useState, type ReactElement } from 'react';
import { parseHash } from '../shared/routes.ts';
import { FONT_FACES_CSS } from './fonts.ts';
import { Library, isLibraryHash } from './Library.tsx';
import { Reader } from './Reader.tsx';
import { Recents } from './Recents.tsx';

/**
 * Роутер SPA (task 7): location.hash → маршрут, подписка на hashchange.
 * '#/read?file=…&wpm=…&flow=…' (такую ссылку печатает CLI) → Reader,
 * '#/library' (распознаёт web-слой, см. Library.isLibraryHash) → Library,
 * всё остальное → Recents (страницы — tasks 11–12).
 *
 * key={file} на Reader: переход между двумя файлами НЕ должен переиспользовать
 * сеанс чтения — файл-цикл (загрузка, resume, позиция движка) живёт на файл.
 *
 * Здесь же PAGE_SHELL_CSS — оболочка страницы (body/*) из prototype-v6: она
 * обязана быть на обоих маршрутах (и у читалки, и дома), поэтому принадлежит
 * роутеру, а не странице. Chrome/Stage/Recents рисуют свои <style> сами;
 * правило here — только фон/типографика окна, дизайн-истина — макет
 * (App.test сверяет его со prototype-v6 слово в слово). Шрифты spec §10 —
 * FONT_FACES_CSS первым <style> до shell: @font-face обязан быть в DOM
 * до первого кадра, иначе body успевает отрендериться фолбэком (swap).
 */

export const PAGE_SHELL_CSS = `
*{box-sizing:border-box;margin:0}
body{background:#07080a;color:#c9d3de;font:400 14px 'Golos Text',system-ui,sans-serif;padding:20px 14px 50px;display:flex;flex-direction:column;align-items:center;gap:14px}
/* фикс-приёмка 2026-11-15 v4 (требование владельца): страница НЕ скроллится
   никогда. drawer (Drawers.tsx) — fixed sheet в portal вне карточки; раньше
   absolute-панель удлиняла документ → прокрутка страницы съезжала карточку.
   Скролл — только ВНУТРИ панели (overflow-y:auto в DRAWER_CSS). html и body
   обоим: overflow body'а наследуется вьюпортом только когда overflow html =
   visible — явный дубликат надёжнее. Отдельной строкой, а не правкой
   body-правила: дизайн-истина prototype-v6 сверяется App.test подстрочно. */
html,body{overflow:hidden}
`;

function useHashLocation(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = (): void => setHash(window.location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

export function App(): ReactElement {
  // parseHash (shared, CLI-контракт) трогать нельзя: '#/library' распознаётся
  // web-слоем ДО фолбэка «всё прочее → Recents» — иначе библиотека свалилась
  // бы на домашний экран.
  const hash = useHashLocation();
  const route = parseHash(hash);
  return (
    <>
      <style data-fonts dangerouslySetInnerHTML={{ __html: FONT_FACES_CSS }} />
      <style data-shell dangerouslySetInnerHTML={{ __html: PAGE_SHELL_CSS }} />
      {route.route === 'read' ? (
        <Reader
          key={route.file}
          file={route.file}
          wpm={route.wpm}
          flow={route.flow}
          adapt={route.adapt}
        />
      ) : isLibraryHash(hash) ? (
        <Library />
      ) : (
        <Recents />
      )}
    </>
  );
}
