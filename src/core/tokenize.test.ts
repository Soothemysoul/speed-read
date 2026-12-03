import { describe, it, expect } from 'vitest';
import { tokenizeWords, tokenizeRaw, mergeReferenceFrames, pauseOf } from './tokenize';
import type { Word } from './types';

// План 3.5, решения приёмки №3 (length-ярусы) и №4/№11 (кадр обязан
// содержать букву/цифру; чисто-символьные токены склеиваются).
describe('pauseOf — length-ярусы 9–12→×1.4, 13–16→×1.7, 17+→×2.0', () => {
  it('до 8 букв — без length-множителя', () => {
    expect(pauseOf('дом')).toBe(1);
    expect(pauseOf('a'.repeat(8))).toBe(1);
  });
  it('ярус 9–12 → ×1.4', () => {
    expect(pauseOf('a'.repeat(9))).toBeCloseTo(1.4);
    expect(pauseOf('a'.repeat(12))).toBeCloseTo(1.4);
  });
  it('ярус 13–16 → ×1.7', () => {
    expect(pauseOf('a'.repeat(13))).toBeCloseTo(1.7); // латиница — тоже \p{L}
    expect(pauseOf('a'.repeat(16))).toBeCloseTo(1.7);
    expect(pauseOf('тринадцатибукв')).toBeCloseTo(1.7); // 15 букв
  });
  it('ярус 17+ → ×2.0', () => {
    expect(pauseOf('a'.repeat(17))).toBeCloseTo(2.0);
    expect(pauseOf('сверхъестественно')).toBeCloseTo(2.0); // 17 букв
    expect(pauseOf('непрерывнопродолжающаяся')).toBeCloseTo(2.0); // 24 буквы
  });
  it('сильная пунктуация ×2.5, слабая ×1.5', () => {
    expect(pauseOf('конец.')).toBeCloseTo(2.5);
    expect(pauseOf('вопрос!?')).toBeCloseTo(2.5);
    expect(pauseOf('конец…')).toBeCloseTo(2.5);
    expect(pauseOf('запятая,')).toBeCloseTo(1.5);
    expect(pauseOf('пауза:')).toBeCloseTo(1.5);
    expect(pauseOf('тире—')).toBeCloseTo(1.5);          // ×1.5, не ×2.5
    expect(pauseOf('полутире–')).toBeCloseTo(1.5);
  });
  it('хвостовая пунктуация — максимальный класс, без перемножения между собой', () => {
    expect(pauseOf('конец...—')).toBeCloseTo(2.5); // '.' сильная главенствует над '—', ×4 нет
    expect(pauseOf('конец…—')).toBeCloseTo(2.5);   // '…' тоже сильная
    expect(pauseOf('конец—,')).toBeCloseTo(1.5);   // только слабый класс — ×1.5, не ×2.25
  });
  it('композиция: length × пунктуация перемножаются', () => {
    expect(pauseOf('сверхъестественно.')).toBeCloseTo(2.5 * 2.0);
    expect(pauseOf('тринадцатибукв.')).toBeCloseTo(2.5 * 1.7);
    expect(pauseOf('многоточие…')).toBeCloseTo(2.5 * 1.4);
    expect(pauseOf('двоеточие:')).toBeCloseTo(1.5 * 1.4);
  });
});

describe('tokenizeWords — склейка чисто-символьных токенов (решение №4)', () => {
  it('режет по whitespace, фильтрует пустые', () => {
    const w = tokenizeWords('  раз\tдва\n три  ');
    expect(w.map((x) => x.text)).toEqual(['раз', 'два', 'три']);
  });
  it('в выходе не может быть слов без букв/цифр', () => {
    const w = tokenizeWords('текст — это ... автор → старт');
    expect(w.every((x) => /[\p{L}\p{N}]/u.test(x.text))).toBe(true);
  });
  it('символьный токен клеится к ПРЕДЫДУЩЕМУ слову', () => {
    const w = tokenizeWords('текст — это');
    expect(w.map((x) => x.text)).toEqual(['текст—', 'это']);
    expect(w[0].pauseAfter).toBeCloseTo(1.5); // хвост '—' → ×1.5
  });
  it('первый в строке/блоке — клеится к СЛЕДУЮЩЕМУ', () => {
    const w = tokenizeWords('→ старт');
    expect(w.map((x) => x.text)).toEqual(['→старт']);
    expect(w[0].pauseAfter).toBe(1);
  });
  it('терминальная точка не понижается склейкой с тире («... —» → ×2.5, не ×4/×3.75)', () => {
    const w = tokenizeWords('сказал... — автор');
    expect(w.map((x) => x.text)).toEqual(['сказал...—', 'автор']);
    expect(w[0].pauseAfter).toBeCloseTo(2.5);
  });
  it('не к кому — выбросить (вся строка из символов)', () => {
    expect(tokenizeWords('— ... →')).toEqual([]);
  });
  it('эмодзи без букв склеивается с предыдущим словом (кадр = слово)', () => {
    const w = tokenizeWords('привет 👋 мир');
    expect(w.map((x) => x.text)).toEqual(['привет👋', 'мир']);
  });
  it('тайминг склеенного хвоста считается по последним символам', () => {
    const w = tokenizeWords('конец. ...');
    expect(w).toHaveLength(1);
    expect(w[0].text).toBe('конец....');
    expect(w[0].pauseAfter).toBeCloseTo(2.5);
  });
});

// Находка приёмки: «буквам/цифрам,» был ОДНИМ кадром, а по-человечески это
// два слова. Правило: токен режется по каждому `/`, только если НЕПОСРЕДСТВЕННО
// слева и справа — буква \p{L}; хвостовая пунктуация приклеивается к последней
// части; части — полноценные слова с обычными правилами (ярусы, паузы).
describe('tokenizeWords — резка letter/letter по косой черте (находка приёмки)', () => {
  it('«буквам/цифрам,» → 2 слова, хвостовая пунктуация на последней части', () => {
    const w = tokenizeWords('буквам/цифрам,');
    expect(w.map((x) => x.text)).toEqual(['буквам', 'цифрам,']);
    expect(w[0].pauseAfter).toBe(1);            // 6 букв — ниже length-яруса
    expect(w[1].pauseAfter).toBeCloseTo(1.5);   // ×1.5 от хвоста ','
  });
  it('«a/b/c» → 3 слова; «в/в» → 2', () => {
    expect(tokenizeWords('a/b/c').map((x) => x.text)).toEqual(['a', 'b', 'c']);
    expect(tokenizeWords('в/в').map((x) => x.text)).toEqual(['в', 'в']);
  });
  it('length-ярусы считаются по каждой части отдельно', () => {
    const w = tokenizeWords('сверхъестественно/сверхъестественно,');
    expect(w.map((x) => x.text)).toEqual(['сверхъестественно', 'сверхъестественно,']);
    expect(w[0].pauseAfter).toBeCloseTo(2.0);        // 17+ букв ×2.0
    expect(w[1].pauseAfter).toBeCloseTo(2.0 * 1.5);  // ×2.0 и слабый хвост
  });
  it('НЕ режем, если хоть по одну сторону `/` не буква', () => {
    // слева «)», справа цифра
    expect(tokenizeWords('floor((L−1)/2)').map((x) => x.text)).toEqual(['floor((L−1)/2)']);
    // дата без слэшей — один кусок; букв в ней нет → по инварианту склеена
    // с предыдущим кадром через пробел (правило 3, принято 2026-11-11)
    expect(tokenizeWords('дата (2026-11-11).').map((x) => x.text)).toEqual(['дата (2026-11-11).']);
    // двойной слэш: у каждого `/` одна сторона — не буква
    expect(tokenizeWords('https://example.com').map((x) => x.text)).toEqual(['https://example.com']);
    // справа «#»
    expect(tokenizeWords('С#/F#').map((x) => x.text)).toEqual(['С#/F#']);
    // «:» — не слэш, не режем
    expect(tokenizeWords('node:http').map((x) => x.text)).toEqual(['node:http']);
    // цифры по обе стороны — не режется (BARE: в tokenizeWords безбуквенный
    // токен без носителя по инварианту правила 3 отбрасывается)
    expect(tokenizeRaw('10/20').map((x) => x.text)).toEqual(['10/20']);
    expect(tokenizeWords('счёт 10/20').map((x) => x.text)).toEqual(['счёт 10/20']);
    // слэш на краю токена (нет буквы слева/справа в строке)
    expect(tokenizeWords('x/ /y').map((x) => x.text)).toEqual(['x/', '/y']);
  });
  it('одиночный «/» в строке — не кадр, клеится к предыдущему слову', () => {
    const w = tokenizeWords('текст / текст');
    expect(w.map((x) => x.text)).toEqual(['текст/', 'текст']);
    expect(w[0].pauseAfter).toBe(1);
  });
  it('«— /» — символьные токены (со слэшем) склеиваются с предыдущим словом', () => {
    const w = tokenizeWords('текст — / ещё');
    expect(w.map((x) => x.text)).toEqual(['текст—/', 'ещё']);
    expect(w[0].pauseAfter).toBeCloseTo(1.5); // WEAK-хвост «—/»
  });
});

// Решение владельца (приёмка 3.5, принято 2026-11-11): кадры-ссылки не должны
// дробиться. Паттерн-склейка — новый проход ПОСЛЕ mergeSymbolWords, в границах
// блока: (1) §-последовательности со продолжениями («п. N»/«пп.»/дата) → ОДИН
// кадр, токены через пробел; (2) ISO-дата сразу за §-кадром приклеивается;
// (3) фолбэк-инвариант: кадр без единой буквы \p{L} не существует — клеится
// к предыдущему через пробел (первый в блоке — к следующему; без носителя —
// отбрасывается).
describe('паттерн-склейка ссылок и инвариант букв (приёмка 3.5)', () => {
  it('«§11 п. 1)» → ОДИН кадр; тире остаётся при своём слове', () => {
    const w = tokenizeWords('пунктуация не считается — §11 п. 1) и заперта');
    expect(w.map((x) => x.text)).toEqual([
      'пунктуация', 'не', 'считается—', '§11 п. 1)', 'и', 'заперта',
    ]);
  });
  it('«§11, п. 2,» → ОДИН кадр, хвостовая запятая → пауза ×1.5', () => {
    const w = tokenizeWords('поля (§11, п. 2, бюджет');
    expect(w.map((x) => x.text)).toEqual(['поля', '(§11, п. 2,', 'бюджет']);
    expect(w[1].pauseAfter).toBeCloseTo(1.5);
  });
  it('«пп.» — тоже продолжение', () => {
    const w = tokenizeWords('см. §9 пп. 3).');
    expect(w.map((x) => x.text)).toEqual(['см.', '§9 пп. 3).']);
    expect(w[1].pauseAfter).toBeCloseTo(2.5); // терминальная «).» → сильная
  });
  it('ISO-дата сразу за §-кадром приклеивается; букв нет → инвариант уводит кадр к предыдущему', () => {
    // «спеки §11 (2026-11-11).» — после паттерн-склейки кадр без \p{L},
    // инвариант (правило 3, главная гарантия) главнее: склейка через пробел
    const w = tokenizeWords('решениям спеки §11 (2026-11-11).');
    expect(w.map((x) => x.text)).toEqual(['решениям', 'спеки §11 (2026-11-11).']);
    // хвост «).» → ×2.5; 15 букв/цифр целого кадра → ярус ×1.7 (правило 4)
    expect(w[1].pauseAfter).toBeCloseTo(2.5 * 1.7);
  });
  it('дата за §-кадром С буквами («п.») — остаётся отдельным кадром, соседям не трогать', () => {
    const w = tokenizeWords('документ §11 п. 1) (2026-11-11). готов');
    expect(w.map((x) => x.text)).toEqual(['документ', '§11 п. 1) (2026-11-11).', 'готов']);
  });
  it('одиночное «1)» без §-контекста → к ПРЕДЫДУЩЕМУ через пробел', () => {
    const w = tokenizeWords('текст 1) дальше');
    expect(w.map((x) => x.text)).toEqual(['текст 1)', 'дальше']);
  });
  it('одиночное «1)» в начале блока → к СЛЕДУЮЩЕМУ', () => {
    const w = tokenizeWords('1) раз два');
    expect(w.map((x) => x.text)).toEqual(['1) раз', 'два']);
  });
  it('«спеки §11.» — склейка через пробел, не «спеки§11»', () => {
    expect(tokenizeWords('спеки §11.').map((x) => x.text)).toEqual(['спеки §11.']);
  });
  it('тайминг склейки: терминальная пунктуация последней части задаёт паузу', () => {
    const w = tokenizeWords('текст. 45');
    expect(w.map((x) => x.text)).toEqual(['текст. 45']);
    expect(w[0].pauseAfter).toBe(1); // хвост у целого кадра — цифра, не «.»; 7 букв/цифр — без яруса
  });
  it('инвариант: после прохода безбуквенных кадров не остаётся', () => {
    const w = tokenizeWords('один — §11 два 5) три (2026-11-11).');
    expect(w.map((x) => x.text)).toEqual(['один— §11', 'два 5)', 'три (2026-11-11).']);
    expect(w.every((x) => /\p{L}/u.test(x.text))).toBe(true);
  });
  it('правило 5: «floor((L−1)/2)» — кадр с буквами, §-паттерн не матчит, не трогать', () => {
    expect(tokenizeWords('формула floor((L−1)/2) тут').map((x) => x.text))
      .toEqual(['формула', 'floor((L−1)/2)', 'тут']);
  });
  it('правило 5: части слэш-резки «буквам», «цифрам,» обратно не склеивать', () => {
    expect(tokenizeWords('буквам/цифрам, конец').map((x) => x.text))
      .toEqual(['буквам', 'цифрам,', 'конец']);
  });
  it('правило 5: URL-путь «/fonts/*.woff2» — буквы есть, не трогать', () => {
    expect(tokenizeWords('сеть /fonts/*.woff2').map((x) => x.text))
      .toEqual(['сеть', '/fonts/*.woff2']);
  });
});

// Решение владельца (приёмка 3.5, принято 2026-11-11): дефис МЕЖДУ БУКВАМИ —
// граница слова: «рельсы-направляющие» → два кадра, как и «буквам/цифрам».
// Дефис остаётся ХВОСТОМ первой части; цифры и буква-цифра (2026-11-11, L-1,
// F-16) не режутся; U+2013/U+2014 — не дефис. Части — обычные слова: ярусы,
// паузы и ORP по каждой части; хвостовой дефис — вне WEAK-класса (без паузы).
describe('tokenizeWords — резка letter-letter по дефису (приёмка 3.5)', () => {
  it('«рельсы-направляющие» → 2 слова, дефис хвостом первой части', () => {
    const w = tokenizeWords('рельсы-направляющие');
    expect(w.map((x) => x.text)).toEqual(['рельсы-', 'направляющие']);
    // инвариант тайминга: части — полноценные слова со своими ярусами
    expect(w[0].pauseAfter).toBe(1);          // 6 букв; хвостовой дефис — НЕ пауза
    expect(w[1].pauseAfter).toBeCloseTo(1.4); // 12 букв → length-ярус ×1.4
  });
  it('хвостовой дефис первой части не даёт пунктуационную паузу', () => {
    expect(pauseOf('рельсы-')).toBe(1);
    expect(pauseOf('анти-')).toBe(1);
    const w = tokenizeWords('рельсы-направляющие, конец');
    expect(w.map((x) => x.text)).toEqual(['рельсы-', 'направляющие,', 'конец']);
    expect(w[1].pauseAfter).toBeCloseTo(1.4 * 1.5); // ×1.5 даёт запятая, не дефис
  });
  it('НЕ режем: цифры по обе/одну сторону, ведущий/хвостовой дефис токена', () => {
    // ISO-дата: дефисы между цифрами — один токен (основа паттерн-склейки §11)
    expect(tokenizeRaw('2026-11-11').map((x) => x.text)).toEqual(['2026-11-11']);
    // буква-цифра: справа/слева от дефиса цифра — не режется
    expect(tokenizeWords('версия L-1 и F-16').map((x) => x.text))
      .toEqual(['версия', 'L-1', 'и', 'F-16']);
    // ведущий/хвостовой дефис: нет буквы с одной стороны
    expect(tokenizeRaw('-5').map((x) => x.text)).toEqual(['-5']);
    expect(tokenizeRaw('слово-').map((x) => x.text)).toEqual(['слово-']);
    expect(tokenizeRaw('—дом').map((x) => x.text)).toEqual(['—дом']);
  });
  it('тире/полутрафе (U+2013/2014) — не дефис, не режутся', () => {
    expect(tokenizeRaw('тире—слово').map((x) => x.text)).toEqual(['тире—слово']);
    expect(tokenizeRaw('полутрафе–слово').map((x) => x.text)).toEqual(['полутрафе–слово']);
  });
  it('подтверждённые владельцем кейсы: e-mail, анти-дисциплинарность, авто-фитом → 2 кадра', () => {
    expect(tokenizeWords('e-mail').map((x) => x.text)).toEqual(['e-', 'mail']);
    expect(tokenizeWords('анти-дисциплинарность').map((x) => x.text))
      .toEqual(['анти-', 'дисциплинарность']);
    expect(tokenizeWords('авто-фитом').map((x) => x.text)).toEqual(['авто-', 'фитом']);
  });
  it('SLASH и HYPHEN — в одном проходе flatMap: «a-b/c-d» → 4 части', () => {
    expect(tokenizeRaw('a-b/c-d').map((x) => x.text)).toEqual(['a-', 'b', 'c-', 'd']);
    // «д/р» — справа буква, режется slash-правилом (принято ранее), дефис не мешает
    expect(tokenizeWords('ук д/р тут').map((x) => x.text)).toEqual(['ук', 'д', 'р', 'тут']);
  });
  it('паттерн-склейка не сломана: «§11 п. 1)» без дефисов — не распадается', () => {
    const w = tokenizeWords('смотри §11 п. 1) дальше');
    expect(w.map((x) => x.text)).toEqual(['смотри', '§11 п. 1)', 'дальше']);
    // ISO-дата внутри §-кадра — дефисы между ЦИФРАМИ, резка до неё не доходит
    expect(tokenizeWords('документ §11 п. 1) (2026-11-11). готов').map((x) => x.text))
      .toEqual(['документ', '§11 п. 1) (2026-11-11).', 'готов']);
  });
});

// Находка ревью плана 3.5 №6 (NIT): спека §11 обещает в слабом классе только «—–».
// ASCII «-» (хвост переноса «слово-», «10-») давал ложный ×1.5.
describe('pauseOf — ASCII «-» вне WEAK-класса (спека §11)', () => {
  it('хвостовой дефис переноса — без паузы (×1)', () => {
    expect(pauseOf('слово-')).toBe(1);
    expect(pauseOf('перенос-')).toBe(1);
    expect(pauseOf('10-')).toBe(1);
  });
  it('тире/полутире остаются в слабом классе (×1.5)', () => {
    expect(pauseOf('тире—')).toBeCloseTo(1.5);
    expect(pauseOf('полутире–')).toBeCloseTo(1.5);
  });
});

// Находка догоняющего ревью №2 (диф 0dd91c4..31a4340): SLASH/HYPHEN резали
// литеральные URL с буквенными путями — «https://example.com/путь-к-файлу»
// давало 4 кадра. Автолинии спасает splice в buildProgram, но inline-code и
// анкоры — нет. Правило: токен, матвящий scheme:// в начале ИЛИ содержащий
// «://» / «www.» где-либо, НЕ режется вовсе (ни по `/`, ни по `-`).
describe('tokenizeWords — URL-shaped токены не режутся (находка дог-ревью)', () => {
  it('«https://example.com/путь-к-файлу» → ОДИН кадр (без exemption было бы 4)', () => {
    expect(tokenizeWords('https://example.com/путь-к-файлу').map((x) => x.text))
      .toEqual(['https://example.com/путь-к-файлу']);
  });
  it('URL в окружении текста не трогает соседей', () => {
    expect(tokenizeWords('смотри https://example.com/путь-к-файлу тут').map((x) => x.text))
      .toEqual(['смотри', 'https://example.com/путь-к-файлу', 'тут']);
  });
  it('«www.a.ru/x-y» (без scheme, но с www.) → не режется', () => {
    expect(tokenizeWords('www.a.ru/x-y').map((x) => x.text)).toEqual(['www.a.ru/x-y']);
  });
  it('«://» где-то в середине токена → не режется (консервативно)', () => {
    expect(tokenizeRaw('код ftp://user@host.ru/a-b, конец').map((x) => x.text))
      .toEqual(['код', 'ftp://user@host.ru/a-b,', 'конец']);
  });
  it('mailto:// и file:// — тоже URL-shaped', () => {
    expect(tokenizeRaw('mailto://a@b.ru/x-y').map((x) => x.text))
      .toEqual(['mailto://a@b.ru/x-y']);
    expect(tokenizeRaw('file:///d:/пап-ка').map((x) => x.text))
      .toEqual(['file:///d:/пап-ка']);
  });
  it('без scheme/www — режется как раньше (exemption не слишком широкий)', () => {
    expect(tokenizeRaw('a/b-c-d').map((x) => x.text)).toEqual(['a', 'b-', 'c-', 'd']);
    expect(tokenizeWords('буквам/цифрам, рельсы-направляющие').map((x) => x.text))
      .toEqual(['буквам', 'цифрам,', 'рельсы-', 'направляющие']);
    // доменный путь без scheme и без «www.» — не URL-shaped, режется
    expect(tokenizeRaw('example.com/путь-к-файлу').map((x) => x.text))
      .toEqual(['example.com', 'путь-', 'к-', 'файлу']);
  });
});

// Находка догоняющего ревью №3: mergeReferenceFrames поглощал цифровые хвосты
// неограниченно («§11 1 2 3…8» → мегакадр). Фикс в два слоя:
// (а) cap паттерн-прохода: не более 2 токенов-продолжений и не более одного
//     чистого NUMBER_TAIL подряд;
// (б) на уровне инварианта: безбуквенный кадр НЕ клеится к предыдущему, если
//     результат > 28 code points — он переносится к СЛЕДУЮЩЕМУ носителю; при
//     отсутствии следующего (или его переполнении) прилипает к предыдущему:
//     инвариант «нет безбуквенных кадров» главнее капа.
describe('mergeReferenceFrames — cap поглощения и 28- Carry-Over (находка дог-ревью)', () => {
  const mk = (text: string): Word => ({ text, pauseAfter: pauseOf(text) });
  const cp = (s: string): number => [...s].length;

  it('«§11 п. 1)» (1 продолжение = 2 токена) — в cap, склеивается как раньше', () => {
    expect(tokenizeWords('текст §11 п. 1) конец').map((x) => x.text))
      .toEqual(['текст', '§11 п. 1)', 'конец']);
  });
  it('cap 2 токена: третье продолжение не поглощается в §-кадр', () => {
    // «п.2)» — с буквой «п», полноценный кадр; паттерн-проход до него не доходит
    expect(tokenizeWords('текст §11 п. 1) п.2) конец').map((x) => x.text))
      .toEqual(['текст', '§11 п. 1)', 'п.2)', 'конец']);
  });
  it('цифровые хвосты: не более одного NUMBER_TAIL подряд (в инвариантном тексте cap заметен только через 28)', () => {
    // паттерн-проход поглощает в §-кадр только «5»; «000» — безбуквенный кадр,
    // инвариант доклеивает его к предыдущему (28-кап не превышен) — финальный
    // текст прежний, но неограниченного мегакадра паттерн больше не строит
    const w = tokenizeWords('по §11 5 000 рублей');
    expect(w.map((x) => x.text)).toEqual(['по §11 5 000', 'рублей']);
    expect(w.every((x) => /\p{L}/u.test(x.text))).toBe(true);
  });
  it('«§11 1 2 3 4 5 6 7 8 текст» — инвариант цел, кадр ≤ 28', () => {
    const w = tokenizeWords('§11 1 2 3 4 5 6 7 8 текст');
    expect(w.map((x) => x.text)).toEqual(['§11 1 2 3 4 5 6 7 8 текст']); // 25 cp
    expect(w.every((x) => /\p{L}/u.test(x.text))).toBe(true);
    expect(w.every((x) => cp(x.text) <= 28)).toBe(true);
  });
  it('28-переполнение: безбуквенный кадр переносится к следующему носителю', () => {
    const w = tokenizeWords('предыдущее §11 1 2 3 4 5 6 7 8 9 10 следующее');
    expect(w.map((x) => x.text)).toEqual([
      'предыдущее §11 1 2 3 4 5 6 7', // 28 cp: дальше клеить нельзя
      '8 9 10 следующее',             // carry-over вперёд
    ]);
    expect(w.every((x) => /\p{L}/u.test(x.text))).toBe(true);
    expect(w.every((x) => cp(x.text) <= 28)).toBe(true);
  });
  it('следующий носитель тоже переполнен — прилипание к предыдущему (инвариант главнее)', () => {
    const out = mergeReferenceFrames([mk('абв'), mk('1'.repeat(26)), mk('х'.repeat(30))]);
    expect(out.map((x) => x.text)).toEqual(['абв ' + '1'.repeat(26), 'х'.repeat(30)]);
    expect(out.every((x) => /\p{L}/u.test(x.text))).toBe(true);
  });
  it('хвост блока без следующего носителя — прилипает к предыдущему, инвариант цел', () => {
    const out = mergeReferenceFrames([mk('текст'), mk('1'.repeat(30))]);
    expect(out.map((x) => x.text)).toEqual(['текст ' + '1'.repeat(30)]);
    expect(out.every((x) => /\p{L}/u.test(x.text))).toBe(true);
  });
});
