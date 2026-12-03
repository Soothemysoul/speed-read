import { describe, expect, it } from 'vitest';
import {
  alreadyPushed,
  turnSourceId,
  buildMarkdown,
  countWords,
  decide,
  failedFilePath,
  fallbackPushMeta,
  isPendingMdFile,
  lastUserTime,
  MAX_PUSH_ATTEMPTS,
  metaFilePath,
  newPushMeta,
  nextAttemptMeta,
  normalizeSessionID,
  parsePushMeta,
  pickFinalReply,
  probeLine,
  pushRequestBody,
  pushedFilePath,
  shouldCapture,
  shouldGiveUp,
  titleFromMarkdown,
  type FinalReply,
  type IdleFacts,
  type MessagePartLike,
  type SessionMessageLike,
} from './core.ts';

// ─── helpers ─────────────────────────────────────────────────────────────────

function user(id: string, created: number, text = 'вопрос'): SessionMessageLike {
  return { type: 'user', id, time: { created }, text };
}
function assistant(id: string, parts: ReadonlyArray<MessagePartLike>): SessionMessageLike {
  return { type: 'assistant', id, time: { created: 1 }, content: parts };
}
function text(t: string) {
  return { type: 'text', text: t };
}
const reasoning = { type: 'reasoning', text: 'думаю' };
const tool = { type: 'tool' };

const session = { id: 'ses_1' };
const reply: FinalReply = { messageID: 'm1', text: 'a b c d e' }; // 5 слов

// ─── pickFinalReply ──────────────────────────────────────────────────────────

describe('pickFinalReply', () => {
  it('берёт text-части последней assistant-реплики после последнего user', () => {
    const msgs = [
      user('u1', 100),
      assistant('a1', [text('старый ответ')]),
      user('u2', 200),
      assistant('a2', [text('первая часть'), text('вторая часть')]),
    ];
    expect(pickFinalReply(msgs)).toEqual({ messageID: 'a2', text: 'первая часть\n\nвторая часть' });
  });

  it('исключает reasoning и tool-части', () => {
    const msgs = [user('u1', 100), assistant('a1', [reasoning, tool, text('только текст'), tool])];
    expect(pickFinalReply(msgs)).toEqual({ messageID: 'a1', text: 'только текст' });
  });

  it('реплика только из tools → null', () => {
    const msgs = [user('u1', 100), assistant('a1', [tool, tool])];
    expect(pickFinalReply(msgs)).toBeNull();
  });

  it('пробельные text-части не считаются ответом → null', () => {
    const msgs = [user('u1', 100), assistant('a1', [text('   '), text('')])];
    expect(pickFinalReply(msgs)).toBeNull();
  });

  it('после последнего user нет assistant → null', () => {
    const msgs = [assistant('a1', [text('ответ')]), user('u1', 100)];
    expect(pickFinalReply(msgs)).toBeNull();
  });

  it('берёт ПОСЛЕДНИЙ assistant из нескольких после user (tool-промежуточный игнорируется)', () => {
    const msgs = [
      user('u1', 100),
      assistant('a1', [tool]),
      assistant('a2', [text('итог')]),
    ];
    expect(pickFinalReply(msgs)).toEqual({ messageID: 'a2', text: 'итог' });
  });

  it('последняя assistant — tool-only после текстовой → null (хода нет)', () => {
    const msgs = [user('u1', 100), assistant('a1', [text('ответ')]), assistant('a2', [tool])];
    expect(pickFinalReply(msgs)).toBeNull();
  });

  it('нет ни одного user-сообщения → null', () => {
    expect(pickFinalReply([assistant('a1', [text('что-то')])])).toBeNull();
    expect(pickFinalReply([])).toBeNull();
  });

  it('неизвестные члены union (system/shell/…) молча пропускаются', () => {
    const msgs: SessionMessageLike[] = [
      { type: 'system', id: 's1', text: 'инструкция' },
      user('u1', 100),
      { type: 'shell', id: 'sh1' },
      assistant('a1', [text('ответ')]),
      { type: 'compaction', id: 'c1' },
    ];
    expect(pickFinalReply(msgs)).toEqual({ messageID: 'a1', text: 'ответ' });
  });

  it('assistant без id → messageID пустая строка (дедуп по нему всё равно работает)', () => {
    const msgs: SessionMessageLike[] = [user('u1', 100), { type: 'assistant', content: [text('x')] }];
    expect(pickFinalReply(msgs)).toEqual({ messageID: '', text: 'x' });
  });
});

// ─── lastUserTime / countWords ───────────────────────────────────────────────

describe('lastUserTime', () => {
  it('время creation последнего user', () => {
    expect(lastUserTime([user('u1', 100), assistant('a1', [text('x')]), user('u2', 250)])).toBe(250);
  });
  it('нет user / нет времени → null', () => {
    expect(lastUserTime([assistant('a1', [text('x')])])).toBeNull();
    expect(lastUserTime([{ type: 'user', id: 'u1' }])).toBeNull();
  });
});

describe('countWords', () => {
  it('считает по пробельным границам, схлопывая повторные разделители', () => {
    expect(countWords('  раз\tдва\nтри ')).toBe(3);
    expect(countWords('')).toBe(0);
    expect(countWords('   ')).toBe(0);
  });
});

// ─── shouldCapture ───────────────────────────────────────────────────────────

describe('shouldCapture', () => {
  it('оркестратор с достаточным ответом → true', () => {
    expect(shouldCapture({ session, reply, minWords: 5, excludeAgents: [] })).toBe(true);
  });
  it('reply === null → false', () => {
    expect(shouldCapture({ session, reply: null, minWords: 0, excludeAgents: [] })).toBe(false);
  });
  it('субагент (parentID) → false', () => {
    expect(
      shouldCapture({ session: { ...session, parentID: 'ses_0' }, reply, minWords: 1, excludeAgents: [] }),
    ).toBe(false);
  });
  it('agent в excludeAgents → false', () => {
    expect(
      shouldCapture({ session: { ...session, agent: 'worker' }, reply, minWords: 1, excludeAgents: ['build', 'worker'] }),
    ).toBe(false);
  });
  it('слов меньше minWords → false, ровно minWords → true', () => {
    expect(shouldCapture({ session, reply, minWords: 6, excludeAgents: [] })).toBe(false);
    expect(shouldCapture({ session, reply, minWords: 5, excludeAgents: [] })).toBe(true);
  });
  it('words перебивает собственный подсчёт', () => {
    expect(shouldCapture({ session, reply, words: 1000, minWords: 100, excludeAgents: [] })).toBe(true);
  });
});

// ─── alreadyPushed ───────────────────────────────────────────────────────────

describe('alreadyPushed', () => {
  it('requires an adapted answer for this exact session and user turn', () => {
    const id = turnSourceId('ses_a', 'msg_1');
    const exact = { kind: 'answer', sourceId: id, adapt: false };
    expect(alreadyPushed([exact], id)).toBe(true);
    expect(alreadyPushed([exact], turnSourceId('ses_b', 'msg_1'))).toBe(false);
    expect(alreadyPushed([exact], turnSourceId('ses_a', 'msg_2'))).toBe(false);
    expect(alreadyPushed([{ ...exact, kind: 'spec' }, { ...exact, adapt: true }, { kind: 'answer' }], id)).toBe(false);
  });
});

// ─── buildMarkdown ───────────────────────────────────────────────────────────

describe('buildMarkdown', () => {
  it('# заголовок, пустая строка, ответ, финальный перевод строки', () => {
    expect(buildMarkdown('Заголовок', 'тело')).toBe('# Заголовок\n\nтело\n');
  });
  it('многострочный ответ сохраняется как есть', () => {
    expect(buildMarkdown('T', 'a\n\nb')).toBe('# T\n\na\n\nb\n');
  });
});

// ─── normalizeSessionID ──────────────────────────────────────────────────────

describe('normalizeSessionID', () => {
  it('V2-форма SDK: {type, data:{sessionID}}', () => {
    expect(normalizeSessionID({ type: 'session.idle', data: { sessionID: 'ses_a' } })).toBe('ses_a');
  });
  it('форма properties: {sessionID}', () => {
    expect(normalizeSessionID({ type: 'session.idle', properties: { sessionID: 'ses_b' } })).toBe('ses_b');
  });
  it('форма properties: {id}', () => {
    expect(normalizeSessionID({ type: 'session.idle', properties: { id: 'ses_c' } })).toBe('ses_c');
  });
  it('properties — строка', () => {
    expect(normalizeSessionID({ type: 'session.idle', properties: 'ses_d' })).toBe('ses_d');
  });
  it('properties несёт объект сессии целиком ({info:{id}})', () => {
    expect(normalizeSessionID({ type: 'session.idle', properties: { info: { id: 'ses_e', title: 'x' } } })).toBe('ses_e');
  });
  it('data несёт объект сессии ({data:{info:{id}}})', () => {
    expect(normalizeSessionID({ type: 'session.idle', data: { session: { id: 'ses_f' } } })).toBe('ses_f');
  });
  it('sessionID на верхнем уровне', () => {
    expect(normalizeSessionID({ sessionID: 'ses_g' })).toBe('ses_g');
  });
  it('event — просто строка', () => {
    expect(normalizeSessionID('ses_h')).toBe('ses_h');
  });
  it('data приоритетнее properties при обоих (реальная V2-форма)', () => {
    expect(normalizeSessionID({ data: { sessionID: 'ses_real' }, properties: { sessionID: 'ses_fake' } })).toBe('ses_real');
  });
  it('не опознано → undefined (id СОБЫТИЯ не принимается за id сессии)', () => {
    expect(normalizeSessionID({ id: 'evt_1', type: 'session.idle' })).toBeUndefined();
    expect(normalizeSessionID({})).toBeUndefined();
    expect(normalizeSessionID(null)).toBeUndefined();
    expect(normalizeSessionID(42)).toBeUndefined();
    expect(normalizeSessionID({ data: {} })).toBeUndefined();
    expect(normalizeSessionID({ sessionID: ' ' })).toBeUndefined();
  });
});

// ─── decide ──────────────────────────────────────────────────────────────────

function facts(over: Partial<IdleFacts> = {}): IdleFacts {
  return {
    parentID: false,
    replyFound: true,
    duplicate: false,
    agentExcluded: false,
    words: 200,
    minWords: 150,
    selfPushed: false,
    ...over,
  };
}

describe('decide', () => {
  it('полный набор пройденных проверок → capture', () => {
    expect(decide(facts())).toEqual({ action: 'capture' });
  });
  it('parentID → skip, приоритетнее прочих причин (context() не дёргается)', () => {
    expect(decide(facts({ parentID: true, replyFound: false, duplicate: true }))).toEqual({
      action: 'skip',
      reason: 'parentID',
    });
  });
  it('нет финального ответа → no-reply', () => {
    expect(decide(facts({ replyFound: false }))).toEqual({ action: 'skip', reason: 'no-reply' });
  });
  it('повтор messageID → dup-message (важнее excluded/min-words)', () => {
    expect(decide(facts({ duplicate: true, agentExcluded: true, words: 0 }))).toEqual({
      action: 'skip',
      reason: 'dup-message',
    });
  });
  it('агент в excludeAgents → excluded-agent', () => {
    expect(decide(facts({ agentExcluded: true }))).toEqual({ action: 'skip', reason: 'excluded-agent' });
  });
  it('слов меньше minWords → min-words; ровно minWords → capture', () => {
    expect(decide(facts({ words: 149 }))).toEqual({ action: 'skip', reason: 'min-words' });
    expect(decide(facts({ words: 150 }))).toEqual({ action: 'capture' });
  });
  it('агент сам запушил answer → self-pushed (последняя проверка)', () => {
    expect(decide(facts({ selfPushed: true }))).toEqual({ action: 'skip', reason: 'self-pushed' });
  });
  it('частичные факты (фаза 1, известен только parentID=false) → capture: продолжать сбор', () => {
    expect(decide({ parentID: false })).toEqual({ action: 'capture' });
    expect(decide({ parentID: true })).toEqual({ action: 'skip', reason: 'parentID' });
  });
  it('min-words не проверяется, пока words/minWords не собраны', () => {
    expect(decide({ parentID: false, replyFound: true })).toEqual({ action: 'capture' });
  });
});

// ─── probeLine ───────────────────────────────────────────────────────────────

describe('probeLine', () => {
  it('idle: одна JSONL-строка, t — первым и подставлен из now', () => {
    const line = probeLine({ ev: 'idle', sessionID: 'ses_1' }, 1700000000000);
    expect(line).toBe('{"t":1700000000000,"ev":"idle","sessionID":"ses_1"}');
    expect(line).not.toContain('\n');
  });
  it('явный t в событии важнее now', () => {
    expect(JSON.parse(probeLine({ t: 5, ev: 'idle', sessionID: 's' }, 9)).t).toBe(5);
  });
  it('skip: причина, sessionId и count-ы; undefined-полей в JSON нет', () => {
    const line = probeLine(
      { ev: 'skip', reason: 'min-words', sessionId: 'ses_1', words: 12, minWords: 150, messageID: undefined },
      7,
    );
    expect(JSON.parse(line)).toEqual({
      t: 7,
      ev: 'skip',
      reason: 'min-words',
      sessionId: 'ses_1',
      words: 12,
      minWords: 150,
    });
  });
  it('push ok → {ev,ok:true,file,id}; push err → {ev,ok:false,file,err}', () => {
    expect(JSON.parse(probeLine({ ev: 'push', ok: true, file: 'a.md', id: 'itm_1' }, 1))).toEqual({
      t: 1,
      ev: 'push',
      ok: true,
      file: 'a.md',
      id: 'itm_1',
    });
    expect(JSON.parse(probeLine({ ev: 'push', ok: false, file: 'a.md', err: 'ECONNREFUSED' }, 1))).toMatchObject({
      ev: 'push',
      ok: false,
      err: 'ECONNREFUSED',
    });
  });
});

// ─── push-ретраи: сайдкары, попытки, восстановление ─────────────────────────

describe('пути сайдкаров', () => {
  it('meta/pushed/failed выводятся из пути .md', () => {
    expect(metaFilePath('C:/h/inbox-auto/a.md')).toBe('C:/h/inbox-auto/a.md.meta.json');
    expect(pushedFilePath('C:/h/inbox-auto/a.md')).toBe('C:/h/inbox-auto/a.md.pushed');
    expect(failedFilePath('C:/h/inbox-auto/a.md')).toBe('C:/h/inbox-auto/a.failed.md');
  });
  it('isPendingMdFile: .md да; .failed.md, сайдкары, probe.log — нет', () => {
    expect(isPendingMdFile('2026-11-17-ses_1-m1.md')).toBe(true);
    expect(isPendingMdFile('2026-11-17-ses_1-m1.failed.md')).toBe(false);
    expect(isPendingMdFile('2026-11-17-ses_1-m1.md.meta.json')).toBe(false);
    expect(isPendingMdFile('2026-11-17-ses_1-m1.md.pushed')).toBe(false);
    expect(isPendingMdFile('probe.log')).toBe(false);
    expect(isPendingMdFile('probe.log.1')).toBe(false);
  });
});

describe('push meta', () => {
  it('newPushMeta/fallbackPushMeta: answer + adapt, attempts 0', () => {
    expect(newPushMeta('Т', 'proj')).toEqual({ title: 'Т', kind: 'answer', project: 'proj', adapt: true, attempts: 0 });
    expect(fallbackPushMeta('Т')).toEqual({ title: 'Т', kind: 'answer', project: 'opencode', adapt: true, attempts: 0 });
  });
  it('parsePushMeta: валидный JSON проходит, битый/чужой → null', () => {
    const good = { title: 'Т', kind: 'answer', project: 'p', adapt: true, attempts: 2 };
    expect(parsePushMeta(good)).toEqual(good);
    expect(parsePushMeta(null)).toBeNull();
    expect(parsePushMeta('строка')).toBeNull();
    expect(parsePushMeta({ ...good, attempts: -1 })).toBeNull();
    expect(parsePushMeta({ ...good, attempts: 1.5 })).toBeNull();
    expect(parsePushMeta({ ...good, adapt: 'yes' })).toBeNull();
    expect(parsePushMeta({ title: 'Т' })).toBeNull();
  });
  it('nextAttemptMeta инкрементит attempts, rest неизменен', () => {
    const m = newPushMeta('Т', 'p');
    expect(nextAttemptMeta(m)).toEqual({ ...m, attempts: 1 });
    expect(m.attempts).toBe(0);
  });
  it('shouldGiveUp: ровно MAX_PUSH_ATTEMPTS попыток → да', () => {
    expect(shouldGiveUp({ ...newPushMeta('Т', 'p'), attempts: MAX_PUSH_ATTEMPTS - 1 })).toBe(false);
    expect(shouldGiveUp({ ...newPushMeta('Т', 'p'), attempts: MAX_PUSH_ATTEMPTS })).toBe(true);
  });
  it('pushRequestBody: sourcePath + поля meta, без attempts', () => {
    expect(pushRequestBody('C:/h/inbox-auto/a.md', { ...newPushMeta('Т', 'p'), attempts: 3 })).toEqual({
      sourcePath: 'C:/h/inbox-auto/a.md',
      title: 'Т',
      kind: 'answer',
      project: 'p',
      adapt: true,
    });
  });
  it('titleFromMarkdown: # заголовок первой непустой строки, иначе fallback', () => {
    expect(titleFromMarkdown('\n# Заголовок\n\nтело\n', 'fb')).toBe('Заголовок');
    expect(titleFromMarkdown('без заголовка', 'fb')).toBe('fb');
    expect(titleFromMarkdown('#   \nтело', 'fb')).toBe('fb');
    expect(titleFromMarkdown('', 'fb')).toBe('fb');
  });
});
