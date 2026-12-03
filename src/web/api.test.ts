import { describe, expect, it } from 'vitest';
import {
  fetchAdapted,
  fetchAdaptModels,
  fetchDoc,
  fetchLibrary,
  fetchRecent,
  fetchStat,
  removeLibraryItem,
  setAdaptModel,
} from './api.ts';

/**
 * API-клиенты поверх /api/doc и /api/recent (spec §2.2). fetch инжектируется —
 * моки без сети; Response строим нативным конструктором.
 */

const jsonResponse = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const DOC_OK = { path: 'C:\\r\\a.md', mtimeMs: 111.5, size: 42, content: '# hi' };

describe('fetchDoc', () => {
  it('200 → {ok:true,data} и запрос с encodeURIComponent(path)', async () => {
    let asked = '';
    const res = await fetchDoc('C:\\docs\\a b.md', async (url) => {
      asked = url;
      return jsonResponse(DOC_OK);
    });
    expect(res).toEqual({ ok: true, data: DOC_OK });
    expect(asked).toBe('/api/doc?path=' + encodeURIComponent('C:\\docs\\a b.md'));
  });

  it('404 {error:"missing"} → {ok:false,status:404,code:"missing"}', async () => {
    const res = await fetchDoc('x.md', async () => jsonResponse({ error: 'missing' }, 404));
    expect(res).toEqual({ ok: false, status: 404, code: 'missing' });
  });

  it('400 {error:"ext"} → код ошибки сервера', async () => {
    const res = await fetchDoc('x.txt', async () => jsonResponse({ error: 'ext' }, 400));
    expect(res).toEqual({ ok: false, status: 400, code: 'ext' });
  });

  it('сеть легла → status 0, code "network" (не throw)', async () => {
    const res = await fetchDoc('x.md', async () => {
      throw new TypeError('fetch failed');
    });
    expect(res).toEqual({ ok: false, status: 0, code: 'network' });
  });

  it('200, но тело не по схеме → code "bad_payload"', async () => {
    expect(await fetchDoc('x.md', async () => jsonResponse({ path: 1 }))).toEqual({
      ok: false,
      status: 200,
      code: 'bad_payload',
    });
    expect(await fetchDoc('x.md', async () => jsonResponse('<html>', 200))).toMatchObject({
      ok: false,
      code: 'bad_payload',
    });
  });

  it('ошибка без {error} (500 текст) → code "unknown"', async () => {
    const res = await fetchDoc('x.md', async () => jsonResponse('boom', 500));
    expect(res).toEqual({ ok: false, status: 500, code: 'unknown' });
  });
});

describe('fetchStat', () => {
  const STAT_OK = { mtimeMs: 111.5, size: 42 };

  it('200 → {ok:true,data} и запрос на /api/stat?path= (не /api/doc!)', async () => {
    let asked = '';
    const res = await fetchStat('C:\\docs\\a b.md', async (url) => {
      asked = url;
      return jsonResponse(STAT_OK);
    });
    expect(res).toEqual({ ok: true, data: STAT_OK });
    expect(asked).toBe('/api/stat?path=' + encodeURIComponent('C:\\docs\\a b.md'));
  });

  it('ошибки — та же схема, что у fetchDoc: 404 missing, 400 ext, сеть, 500 без {error}', async () => {
    expect(await fetchStat('x.md', async () => jsonResponse({ error: 'missing' }, 404))).toEqual({
      ok: false,
      status: 404,
      code: 'missing',
    });
    expect(await fetchStat('x.txt', async () => jsonResponse({ error: 'ext' }, 400))).toEqual({
      ok: false,
      status: 400,
      code: 'ext',
    });
    expect(
      await fetchStat('x.md', async () => {
        throw new TypeError('fetch failed');
      }),
    ).toEqual({ ok: false, status: 0, code: 'network' });
    expect(await fetchStat('x.md', async () => jsonResponse('boom', 500))).toEqual({
      ok: false,
      status: 500,
      code: 'unknown',
    });
  });

  it('200, но тело не {mtimeMs,size} → bad_payload (content там не нужен)', async () => {
    expect(await fetchStat('x.md', async () => jsonResponse({ mtimeMs: 1 }))).toMatchObject({
      ok: false,
      status: 200,
      code: 'bad_payload',
    });
    expect(await fetchStat('x.md', async () => jsonResponse({ mtimeMs: 'z', size: 1 }))).toMatchObject({
      ok: false,
      code: 'bad_payload',
    });
    // лишние поля не ломают разбор: маршрут может отдать и path (клиенту он не нужен)
    expect(
      await fetchStat('x.md', async () => jsonResponse({ ...STAT_OK, path: 'x.md' })),
    ).toMatchObject({ ok: true, data: STAT_OK });
  });
});

/**
 * fetchAdapted — GET /api/adapted (план 4 T5, контракт сервера — app.ts handleAdapted):
 * типизированный union по HTTP-статусу + телу, без throw'ов.
 */
describe('fetchAdapted', () => {
  it('200 {content} → {kind:"ready",content}; URL /api/adapted?path= (encodeURIComponent)', async () => {
    let asked = '';
    const res = await fetchAdapted('C:\\docs\\a b.md', async (url) => {
      asked = url;
      return jsonResponse({ content: '# пересказ' });
    });
    expect(res).toEqual({ kind: 'ready', content: '# пересказ' });
    expect(asked).toBe('/api/adapted?path=' + encodeURIComponent('C:\\docs\\a b.md'));
  });

  it('200 {content:""} (пустой документ — сервер кэширует как есть) → ready', async () => {
    expect(await fetchAdapted('x.md', async () => jsonResponse({ content: '' }))).toEqual({
      kind: 'ready',
      content: '',
    });
  });

  it('202 → {kind:"adapting",done,total}', async () => {
    const res = await fetchAdapted(
      'x.md',
      async () =>
        jsonResponse({ jobId: 'adapt-1', status: 'adapting', doneSections: 3, totalSections: 12 }, 202),
    );
    expect(res).toEqual({ kind: 'adapting', done: 3, total: 12 });
  });

  it('500 {error:"adapt_failed",detail} → error с detail', async () => {
    const res = await fetchAdapted(
      'x.md',
      async () => jsonResponse({ error: 'adapt_failed', detail: 'timeout' }, 500),
    );
    expect(res).toEqual({ kind: 'error', code: 'adapt_failed', detail: 'timeout' });
  });

  it('503 {error:"no_llm_config"} → error no_llm_config без detail', async () => {
    expect(
      await fetchAdapted('x.md', async () => jsonResponse({ error: 'no_llm_config' }, 503)),
    ).toEqual({ kind: 'error', code: 'no_llm_config' });
  });

  it('400/404/413 — коды как у /api/doc', async () => {
    for (const [status, code] of [
      [400, 'ext'],
      [404, 'missing'],
      [413, 'size'],
    ] as const) {
      expect(
        await fetchAdapted('x.md', async () => jsonResponse({ error: code }, status)),
      ).toEqual({ kind: 'error', code });
    }
  });

  it('сеть легла → error network; тело не по схеме → error bad_payload', async () => {
    expect(
      await fetchAdapted('x.md', async () => {
        throw new TypeError('fetch failed');
      }),
    ).toEqual({ kind: 'error', code: 'network' });
    // 200 без content / 202 без чисел — контракт сломан, это error, а не зависание UI
    expect(await fetchAdapted('x.md', async () => jsonResponse({ nope: 1 }))).toEqual({
      kind: 'error',
      code: 'bad_payload',
    });
    expect(
      await fetchAdapted('x.md', async () => jsonResponse({ status: 'adapting' }, 202)),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
    // 202 с не-числовыми счётчиками
    expect(
      await fetchAdapted(
        'x.md',
        async () => jsonResponse({ status: 'adapting', doneSections: 'x', totalSections: 2 }, 202),
      ),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
  });

  it('ошибка без {error} (500 текст) → code "unknown"', async () => {
    expect(await fetchAdapted('x.md', async () => jsonResponse('boom', 500))).toEqual({
      kind: 'error',
      code: 'unknown',
    });
  });
});

describe('fetchRecent', () => {
  const ROWS = [{ path: 'a.md', mtimeMs: 1, lastOpened: 2 }];
  it('200 → {ok:true,data:[…]}', async () => {
    let asked = '';
    const res = await fetchRecent(async (url) => {
      asked = url;
      return jsonResponse(ROWS);
    });
    expect(res).toEqual({ ok: true, data: ROWS });
    expect(asked).toBe('/api/recent');
  });

  it('битая схема списка → bad_payload; сеть → network', async () => {
    expect(await fetchRecent(async () => jsonResponse({ nope: true }))).toMatchObject({
      ok: false,
      code: 'bad_payload',
    });
    expect(await fetchRecent(async () => {
      throw new Error('down');
    })).toEqual({ ok: false, status: 0, code: 'network' });
  });
});

/**
 * fetchAdaptModels / setAdaptModel — панель ⚙ «Модель ИИ-адаптации» (контракт v2):
 * GET /api/adapt/models → {profiles:[{id,name?,style,host,model,listPathAvailable}],
 * active, models:string[]|null, current} — модельный список проксируется ТОЛЬКО
 * активного профиля; POST /api/adapt/model {model, profile?} → {ok,model}.
 * profile опущен — сервер правит активный; 404 unknown_profile → false.
 * Контракт сервера: 503 {error:'no_llm_config'} когда gateway не настроен.
 * Union-результат без throw — по образцу fetchAdapted/fetchRecent.
 */
const PROFILE_SAMPLE = {
  id: 'sample',
  name: 'Sample',
  style: 'openai',
  host: 'llm.corp.example',
  model: 'qwen-max',
  listPathAvailable: true,
};
const PROFILE_OLLAMA = {
  id: 'ollama',
  style: 'openai',
  host: '127.0.0.1:11434',
  model: 'llama3',
  listPathAvailable: false,
};

describe('fetchAdaptModels', () => {
  it('200 v2 → {kind:"ok",profiles,active,models,current}; URL /api/adapt/models', async () => {
    let asked = '';
    const res = await fetchAdaptModels(async (url) => {
      asked = url;
      return jsonResponse({
        profiles: [PROFILE_SAMPLE, PROFILE_OLLAMA],
        active: 'sample',
        models: ['glm-4.7', 'qwen-max'],
        current: 'qwen-max',
      });
    });
    expect(res).toEqual({
      kind: 'ok',
      profiles: [PROFILE_SAMPLE, PROFILE_OLLAMA],
      active: 'sample',
      models: ['glm-4.7', 'qwen-max'],
      current: 'qwen-max',
    });
    expect(asked).toBe('/api/adapt/models');
  });

  it('models:null (active listPath недоступен) → ok с models === null; name опционален', async () => {
    const res = await fetchAdaptModels(
      async () =>
        jsonResponse({ profiles: [PROFILE_OLLAMA], active: 'ollama', models: null, current: 'llama3' }),
    );
    expect(res).toEqual({ kind: 'ok', profiles: [PROFILE_OLLAMA], active: 'ollama', models: null, current: 'llama3' });
  });

  it('профили нормализуются: неизвестные поля (ключи, baseUrl целиком, headers) вычищаются', async () => {
    const res = await fetchAdaptModels(
      async () =>
        jsonResponse({
          profiles: [{ ...PROFILE_SAMPLE, key: 'sk-leak', baseUrl: 'https://x/prefix-secret/v1', headers: { a: 'b' } }],
          active: 'sample',
          models: ['qwen-max'],
          current: 'qwen-max',
        }),
    );
    expect(res).toEqual({
      kind: 'ok',
      profiles: [{ id: 'sample', name: 'Sample', style: 'openai', host: 'llm.corp.example', model: 'qwen-max', listPathAvailable: true }],
      active: 'sample',
      models: ['qwen-max'],
      current: 'qwen-max',
    });
  });

  it('profiles:[] (200) → bad_payload: пустой список ломает выбор активного профиля в Chrome', async () => {
    expect(
      await fetchAdaptModels(
        async () => jsonResponse({ profiles: [], active: 'sample', models: null, current: 'qwen-max' }),
      ),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
  });

  it('503 {error:"no_llm_config"} → {kind:"error",code:"no_llm_config"}', async () => {
    expect(await fetchAdaptModels(async () => jsonResponse({ error: 'no_llm_config' }, 503))).toEqual({
      kind: 'error',
      code: 'no_llm_config',
    });
  });

  it('сеть легла → error network; тело не по схеме → bad_payload; ошибка без {error} → unknown', async () => {
    expect(
      await fetchAdaptModels(async () => {
        throw new TypeError('fetch failed');
      }),
    ).toEqual({ kind: 'error', code: 'network' });
    expect(await fetchAdaptModels(async () => jsonResponse({ nope: 1 }))).toEqual({
      kind: 'error',
      code: 'bad_payload',
    });
    // контракты v2: profiles обязателен и валиден, active/current — строки,
    // models — массив строк ИЛИ null (1 — не null и не массив → bad_payload)
    expect(
      await fetchAdaptModels(async () => jsonResponse({ models: ['a'], active: 'a', current: 'a' })),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
    expect(
      await fetchAdaptModels(
        async () => jsonResponse({ profiles: [{ id: 'a' }], active: 'a', models: null, current: 'a' }),
      ),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
    expect(
      await fetchAdaptModels(
        async () => jsonResponse({ profiles: [PROFILE_SAMPLE], models: [1], current: 'a' }),
      ),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
    expect(
      await fetchAdaptModels(
        async () => jsonResponse({ profiles: [PROFILE_SAMPLE], active: 'sample', current: 'a', models: 7 }),
      ),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
    expect(await fetchAdaptModels(async () => jsonResponse('boom', 500))).toEqual({
      kind: 'error',
      code: 'unknown',
    });
  });
});

describe('setAdaptModel', () => {
  it('200 {ok:true,model} → true; POST /api/adapt/model с телом {model} (profile опущен → активный)', async () => {
    let url = '';
    let init: RequestInit | undefined;
    const ok = await setAdaptModel('qwen-max', undefined, async (u, i) => {
      url = u;
      init = i;
      return jsonResponse({ ok: true, model: 'qwen-max' });
    });
    expect(ok).toBe(true);
    expect(url).toBe('/api/adapt/model');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'qwen-max' });
  });

  it('profile задан → тело {model, profile} (правка модели неактивного профиля)', async () => {
    let init: RequestInit | undefined;
    const ok = await setAdaptModel('llama3.1-70b', 'ollama', async (_u, i) => {
      init = i;
      return jsonResponse({ ok: true, model: 'llama3.1-70b', profile: 'ollama' });
    });
    expect(ok).toBe(true);
    expect(JSON.parse(String(init?.body))).toEqual({ model: 'llama3.1-70b', profile: 'ollama' });
  });

  it('404 unknown_profile / 503 no_llm_config / сеть / тело без ok:true → false (не throw)', async () => {
    expect(await setAdaptModel('m', 'ghost', async () => jsonResponse({ error: 'unknown_profile' }, 404))).toBe(false);
    expect(
      await setAdaptModel('m', undefined, async () => jsonResponse({ error: 'no_llm_config' }, 503)),
    ).toBe(false);
    expect(
      await setAdaptModel('m', undefined, async () => {
        throw new TypeError('fetch failed');
      }),
    ).toBe(false);
    expect(await setAdaptModel('m', undefined, async () => jsonResponse({ ok: false }, 200))).toBe(false);
    expect(await setAdaptModel('m', undefined, async () => new Response('<html>', { status: 200 }))).toBe(false);
  });
});

/**
 * fetchLibrary / removeLibraryItem — GET /api/library и DELETE /api/library/<id>
 * (контракт «Библиотека для быстрого чтения»). Union без throw — тот же стиль,
 * что у fetchAdapted: {kind:'ok',items} | {kind:'error',code}; DELETE → boolean.
 */
describe('fetchLibrary', () => {
  const ITEM = {
    id: 'a1',
    title: 'Ответ про ORP',
    kind: 'answer',
    project: 'speed-read',
    path: 'C:\\inbox\\orp.md',
    addedAt: '2026-11-17T09:05:00.000Z',
  };

  it('200 {items:[…]} → {kind:"ok",items}; запрос GET /api/library', async () => {
    let asked = '';
    const r = await fetchLibrary(async (url) => {
      asked = url;
      return jsonResponse({ items: [ITEM] });
    });
    expect(r).toEqual({ kind: 'ok', items: [ITEM] });
    expect(asked).toBe('/api/library');
  });

  it('items:[] — штатная пустота (не ошибка)', async () => {
    expect(await fetchLibrary(async () => jsonResponse({ items: [] }))).toEqual({ kind: 'ok', items: [] });
  });

  it('легаси: element без поля adapt НЕ отбраковывается → items как есть', async () => {
    // ITEM выше поля adapt не имеет — старый сервер; test round-trip уже покрывает,
    // здесь фиксируем, что это именно легаси-поддержка, а не случайность
    const r = await fetchLibrary(async () => jsonResponse({ items: [ITEM] }));
    expect(r).toEqual({ kind: 'ok', items: [ITEM] });
  });

  it('adapt:false pass-through; adapt не-boolean → bad_payload', async () => {
    const r = await fetchLibrary(async () => jsonResponse({ items: [{ ...ITEM, adapt: false }] }));
    expect(r).toEqual({ kind: 'ok', items: [{ ...ITEM, adapt: false }] });
    expect(
      await fetchLibrary(async () => jsonResponse({ items: [{ ...ITEM, adapt: 'yes' }] })),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
    expect(
      await fetchLibrary(async () => jsonResponse({ items: [{ ...ITEM, adapt: null }] })),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
  });

  it('битый элемент (нет id / неизвестный kind) → bad_payload', async () => {
    expect(await fetchLibrary(async () => jsonResponse({ items: [{ ...ITEM, id: 1 }] }))).toEqual({
      kind: 'error',
      code: 'bad_payload',
    });
    expect(
      await fetchLibrary(async () => jsonResponse({ items: [{ ...ITEM, kind: 'memo' }] })),
    ).toEqual({ kind: 'error', code: 'bad_payload' });
    expect(await fetchLibrary(async () => jsonResponse({ items: 'x' }))).toEqual({
      kind: 'error',
      code: 'bad_payload',
    });
  });

  it('404 {error} → код из тела; 500 без {error} → unknown; сеть → network (без throw)', async () => {
    expect(await fetchLibrary(async () => jsonResponse({ error: 'no_library' }, 404))).toEqual({
      kind: 'error',
      code: 'no_library',
    });
    expect(await fetchLibrary(async () => jsonResponse('boom', 500))).toEqual({
      kind: 'error',
      code: 'unknown',
    });
    expect(
      await fetchLibrary(async () => {
        throw new TypeError('fetch failed');
      }),
    ).toEqual({ kind: 'error', code: 'network' });
  });
});

describe('removeLibraryItem', () => {
  it('200 {ok:true} → true; DELETE /api/library/<id> (idpercent-кодируется)', async () => {
    let url = '';
    let init: RequestInit | undefined;
    const ok = await removeLibraryItem('a 1/б', async (u, i) => {
      url = u;
      init = i;
      return jsonResponse({ ok: true });
    });
    expect(ok).toBe(true);
    expect(url).toBe('/api/library/' + encodeURIComponent('a 1/б'));
    expect(init?.method).toBe('DELETE');
  });

  it('404 / сеть / тело без ok:true → false (без throw)', async () => {
    expect(await removeLibraryItem('x', async () => jsonResponse({ error: 'not_found' }, 404))).toBe(false);
    expect(
      await removeLibraryItem('x', async () => {
        throw new TypeError('fetch failed');
      }),
    ).toBe(false);
    expect(await removeLibraryItem('x', async () => jsonResponse({ ok: false }, 200))).toBe(false);
    expect(await removeLibraryItem('x', async () => new Response('', { status: 200 }))).toBe(false);
  });
});
