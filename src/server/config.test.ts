import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  configFilePath,
  loadLlmConfig,
  llmApiKey,
  resolveProfile,
  LEGACY_PROFILE_ID,
  type LlmConfig,
} from './config.ts';

/**
 * План 4 T1 + config v2 (multi-provider профили, spec §12.5): v1-конфиг
 * (плоский llm.baseUrl/model) через адаптер становится профилем 'default';
 * v2 — profiles[] + active, дроп кривых профилей с warning-строкой.
 */

let tmp: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-cfg-'));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeConfig(json: string): string {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  fs.writeFileSync(configFilePath(home), json);
  return home;
}

/** cfg без warning-шума (кроме тестов на warning). */
function load(home: string): LlmConfig | null {
  return loadLlmConfig(home, () => {});
}

/** дефолтный v1-профиль после адаптера. */
const legacy = (over: Partial<LlmConfig['profiles'][number]> = {}): LlmConfig['profiles'][number] => ({
  id: 'default',
  style: 'openai',
  baseUrl: 'https://x/v1',
  model: 'm',
  ...over,
});

describe('loadLlmConfig — v1 back-compat (адаптер в profiles=[default])', () => {
  it('полный валидный конфиг', () => {
    const home = writeConfig(
      JSON.stringify({ llm: { baseUrl: 'https://gateway.example.org/v1', model: 'qwen-max', timeoutMs: 30000 } }),
    );
    expect(load(home)).toEqual({
      active: 'default',
      profiles: [
        { id: 'default', style: 'openai', baseUrl: 'https://gateway.example.org/v1', model: 'qwen-max', timeoutMs: 30000 },
      ],
    });
  });

  it('timeoutMs опционален; битый (0/строка/отрицательный) — просто игнорируется', () => {
    for (const bad of [undefined, 0, -5, '30000', NaN, Infinity]) {
      const home = writeConfig(
        JSON.stringify({ llm: { baseUrl: 'http://x/v1', model: 'm', ...(bad !== undefined ? { timeoutMs: bad } : {}) } }),
      );
      const cfg = load(home);
      expect(cfg, String(bad)).not.toBeNull();
      expect('timeoutMs' in (cfg!.profiles[0] as object)).toBe(false);
    }
  });

  it('нет файла / битый json / не-объект → null (адаптация недоступна)', () => {
    expect(load(path.join(tmp, 'nope'))).toBeNull();
    expect(load(writeConfig('{'))).toBeNull();
    expect(load(writeConfig('[]'))).toBeNull();
    expect(load(writeConfig('"llm"'))).toBeNull();
  });

  it('нет секции llm / неполные поля → null', () => {
    expect(load(writeConfig(JSON.stringify({ theme: 'dark' })))).toBeNull();
    expect(load(writeConfig(JSON.stringify({ llm: { model: 'm' } })))).toBeNull(); // нет baseUrl
    expect(load(writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x' } })))).toBeNull(); // нет model
    expect(load(writeConfig(JSON.stringify({ llm: { baseUrl: 'ftp://x', model: 'm' } })))).toBeNull(); // не http(s)
    expect(load(writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x', model: '  ' } })))).toBeNull();
  });

  it('лишние поля (в т.ч. ключ в конфиге) не ломают чтение; ключ всё равно из env', () => {
    const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', key: 'sk-в-файле-не-храним' } }));
    expect(load(home)).toEqual({ active: 'default', profiles: [legacy()] });
  });

  it('ca: абсолютный путь проходит как есть', () => {
    const abs = path.resolve('C:/corp/ca-bundle.pem');
    const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', ca: abs } }));
    expect(load(home)).toEqual({ active: 'default', profiles: [legacy({ ca: abs })] });
  });

  it('ca: `~` развится в домашний каталог (~/, ~\\ и одиночная ~)', () => {
    for (const [raw, expectRel] of [['~/corp/ca.pem', 'corp/ca.pem'], ['~\\corp\\ca.pem', 'corp\\ca.pem'], ['~ca.pem', 'ca.pem']] as const) {
      const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', ca: raw } }));
      const cfg = load(home);
      expect(cfg?.profiles[0]?.ca, raw).toBe(path.join(os.homedir(), expectRel));
    }
  });

  it('ca: относительный путь разрешается от home конфига (рядом с config.json)', () => {
    const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', ca: 'certs/ca.pem' } }));
    expect(load(home)?.profiles[0]?.ca).toBe(path.resolve(home, 'certs/ca.pem'));
  });

  it('ca: битое значение (не строка / пробелы) — просто игнорируется, конфиг жив', () => {
    for (const bad of [42, null, {}, '', '   ']) {
      const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', ca: bad } }));
      const cfg = load(home);
      expect(cfg, JSON.stringify(bad)).not.toBeNull();
      expect('ca' in (cfg!.profiles[0] as object)).toBe(false);
    }
  });

  it('insecure: true сохраняется; false/мусор — поля нет (escape hatch только явный)', () => {
    const yes = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', insecure: true } }));
    expect(load(yes)).toEqual({ active: 'default', profiles: [legacy({ insecure: true })] });
    for (const bad of [false, 'yes', 1, null]) {
      const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', insecure: bad } }));
      expect('insecure' in (load(home)!.profiles[0] as object), JSON.stringify(bad)).toBe(false);
    }
  });

  it('keyCommand: полный валидный блок (program + args + timeoutMs)', () => {
    const home = writeConfig(
      JSON.stringify({
        llm: {
          baseUrl: 'https://x/v1',
          model: 'm',
          keyCommand: { program: 'C:\\Python314\\python.exe', args: ['credentials/gateway-key.py', '--key'], timeoutMs: 5000 },
        },
      }),
    );
    expect(load(home)).toEqual({
      active: 'default',
      profiles: [legacy()],
      keyCommand: { program: 'C:\\Python314\\python.exe', args: ['credentials/gateway-key.py', '--key'], timeoutMs: 5000 },
    });
  });

  it('keyCommand: program обязателен; args/timeoutMs опциональны', () => {
    const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', keyCommand: { program: 'get-key' } } }));
    expect(load(home)).toEqual({
      active: 'default',
      profiles: [legacy()],
      keyCommand: { program: 'get-key' },
    });
  });

  it('keyCommand: program битый (нет/не строка/пробелы) — поле игнорируется целиком, конфиг жив', () => {
    for (const kc of [undefined, {}, { args: ['--key'] }, { program: '' }, { program: '   ' }, { program: 42 }, { program: null }, 'get-key', 7]) {
      const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', ...(kc === undefined ? {} : { keyCommand: kc }) } }));
      const cfg = load(home);
      expect(cfg, JSON.stringify(kc)).not.toBeNull();
      expect('keyCommand' in (cfg as object), JSON.stringify(kc)).toBe(false);
    }
  });

  it('keyCommand: args не массив строк — блок игнорируется ЦЕЛИКОМ (молча запустить program без аргументов опаснее)', () => {
    for (const badArgs of [['--key', 5], 'x', 42, {}]) {
      const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', keyCommand: { program: 'get-key', args: badArgs } } }));
      expect('keyCommand' in (load(home) as object), JSON.stringify(badArgs)).toBe(false);
    }
  });

  it('keyCommand: args: [] проходит (program без аргументов — осознанный конфиг)', () => {
    const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', keyCommand: { program: 'get-key', args: [] } } }));
    expect(load(home)?.keyCommand).toEqual({ program: 'get-key', args: [] });
  });

  it('keyCommand.timeoutMs: битое значение игнорируется, program/args живы', () => {
    for (const bad of [0, -5, '5000', NaN, Infinity, null]) {
      const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm', keyCommand: { program: 'get-key', args: ['--key'], timeoutMs: bad } } }));
      expect(load(home)?.keyCommand, JSON.stringify(bad)).toEqual({ program: 'get-key', args: ['--key'] });
    }
  });
});

// ── v2: именованные профили ──────────────────────────────────────────────────

const openai = {
  id: 'litra',
  baseUrl: 'https://gw.example/v1',
  model: 'qwen-max',
};
const anthropic = {
  id: 'claude',
  style: 'anthropic',
  baseUrl: 'https://api.anthropic.com/v1',
  model: 'claude-sonnet-4-5',
};

describe('loadLlmConfig — v2 profiles', () => {
  it('валидные профили + active', () => {
    const home = writeConfig(JSON.stringify({ llm: { active: 'claude', profiles: [openai, anthropic] } }));
    const cfg = load(home);
    expect(cfg).not.toBeNull();
    expect(cfg!.active).toBe('claude');
    expect(cfg!.profiles.map((p) => p.id)).toEqual(['litra', 'claude']);
    expect(cfg!.profiles[1]).toEqual({ ...anthropic, style: 'anthropic' });
  });

  it('style по умолчанию — openai', () => {
    const home = writeConfig(JSON.stringify({ llm: { profiles: [openai] } }));
    expect(load(home)!.profiles[0].style).toBe('openai');
  });

  it('active отсутствует/кривой → первый профиль + warning', () => {
    const warnings: string[] = [];
    const home = writeConfig(JSON.stringify({ llm: { active: 'nope', profiles: [openai, anthropic] } }));
    const cfg = loadLlmConfig(home, (m) => warnings.push(m));
    expect(cfg!.active).toBe('litra'); // первый
    expect(warnings.join('\n')).toContain('nope');
  });

  it('кривой профиль дропается с warning-строкой, остальные живы', () => {
    const warnings: string[] = [];
    const home = writeConfig(
      JSON.stringify({
        llm: {
          active: 'litra',
          profiles: [
            openai,
            { id: 'BAD_ID', baseUrl: 'https://x/v1', model: 'm' }, // id не kebab
            { id: 'ok2', baseUrl: 'https://y/v1', model: 'm2', style: 'gemini' }, // unknown style
            { id: 'litra', baseUrl: 'https://dup/v1', model: 'dup' }, // дубликат id
            { id: 'nobase', model: 'm' }, // нет baseUrl
          ],
        },
      }),
    );
    const cfg = loadLlmConfig(home, (m) => warnings.push(m));
    expect(cfg).not.toBeNull();
    expect(cfg!.profiles.map((p) => p.id)).toEqual(['litra']);
    expect(warnings).toHaveLength(4);
    expect(warnings.join('\n')).toContain('profile');
  });

  it('все профили дропнуты → null (адаптация недоступна)', () => {
    const home = writeConfig(JSON.stringify({ llm: { profiles: [{ id: 'Bad Id' }, 'string'] } }));
    expect(load(home)).toBeNull();
  });

  it('profiles: [] → null', () => {
    const home = writeConfig(JSON.stringify({ llm: { profiles: [], baseUrl: 'https://x/v1', model: 'm' } }));
    expect(load(home)).toBeNull();
  });

  it('глобальные timeoutMs/ca/insecure — fallback профилей; профильные старшие', () => {
    const home = writeConfig(
      JSON.stringify({
        llm: {
          timeoutMs: 30000,
          ca: 'certs/ca.pem',
          insecure: true,
          profiles: [
            openai,
            { ...anthropic, timeoutMs: 5000, ca: '~/mine.pem', insecure: false },
          ],
        },
      }),
    );
    const cfg = load(home)!;
    expect(cfg.timeoutMs).toBe(30000);
    expect(cfg.ca).toBe(path.resolve(home, 'certs/ca.pem'));
    expect(cfg.insecure).toBe(true);
    // профиль без своих полей наследует глобальные (resolveProfile)
    const litra = resolveProfile(cfg, 'litra')!;
    expect(litra.timeoutMs).toBe(30000);
    expect(litra.ca).toBe(path.resolve(home, 'certs/ca.pem'));
    expect(litra.insecure).toBe(true);
    // профильные — старшие: timeout 5000; ca `~` развёрнут; insecure:false НЕ включает глобальный флаг
    const claude = resolveProfile(cfg, 'claude')!;
    expect(claude.timeoutMs).toBe(5000);
    expect(claude.ca).toBe(path.join(os.homedir(), 'mine.pem'));
    expect(claude.insecure).toBe(true); // глобальный escape hatch остаётся: false в профиле НЕ отключает global true
  });

  it('profile.key: env/command валидируются; битый — drop источника с warning, профиль жив', () => {
    const warnings: string[] = [];
    const home = writeConfig(
      JSON.stringify({
        llm: {
          profiles: [
            { ...openai, key: { from: 'env', value: 'LITRA_KEY' } },
            { ...anthropic, key: { from: 'command', value: ['C:\\tools\\key.exe', '--print'] } },
            { id: 'p3', baseUrl: 'https://p3/v1', model: 'm', key: { from: 'env', value: 'bad var!' } },
            { id: 'p4', baseUrl: 'https://p4/v1', model: 'm', key: { from: 'command', value: [] } },
            { id: 'p5', baseUrl: 'https://p5/v1', model: 'm', key: { from: 'wat', value: 'x' } },
          ],
        },
      }),
    );
    const cfg = loadLlmConfig(home, (m) => warnings.push(m))!;
    expect(cfg.profiles[0]!.key).toEqual({ from: 'env', value: 'LITRA_KEY' });
    expect(cfg.profiles[1]!.key).toEqual({ from: 'command', value: ['C:\\tools\\key.exe', '--print'] });
    expect(cfg.profiles[2]!.key).toBeUndefined();
    expect(cfg.profiles[3]!.key).toBeUndefined();
    expect(cfg.profiles[4]!.key).toBeUndefined();
    expect(warnings).toHaveLength(3);
  });

  it('profile.key literal: проходит, но loadLlmConfig даёт warning «прочитайте §12.5»', () => {
    const warnings: string[] = [];
    const home = writeConfig(
      JSON.stringify({ llm: { profiles: [{ ...openai, key: { from: 'literal', value: 'sk-plain' } }] } }),
    );
    const cfg = loadLlmConfig(home, (m) => warnings.push(m))!;
    expect(cfg.profiles[0]!.key).toEqual({ from: 'literal', value: 'sk-plain' });
    expect(warnings.join('\n')).toContain('ключ в config.json — прочитайте §12.5');
  });

  it('chatPath/listPath/headers/maxTokens: валидные проходят, битые — игнор (профиль жив)', () => {
    const home = writeConfig(
      JSON.stringify({
        llm: {
          profiles: [
            {
              ...openai,
              chatPath: '/api/chat',
              listPath: null,
              headers: { 'x-tenant': 'acme' },
              maxTokens: 4096,
              auth: 'x-api-key',
            },
            { ...anthropic, chatPath: 'no-slash', listPath: 'models', headers: { bad: 42 }, maxTokens: 0, auth: 'basic' },
          ],
        },
      }),
    );
    const cfg = load(home)!;
    const p1 = resolveProfile(cfg, 'litra')!;
    expect(p1.chatPath).toBe('/api/chat');
    expect(p1.listPath).toBeNull();
    expect(p1.headers).toEqual({ 'x-tenant': 'acme' });
    expect(p1.maxTokens).toBe(4096);
    expect(p1.auth).toBe('x-api-key');
    // второй профиль: битые подполя проигнорены, работают стилевые дефолты
    const p2 = resolveProfile(cfg, 'claude')!;
    expect(p2.chatPath).toBe('/messages');
    expect(p2.listPath).toBe('/models');
    expect(p2.headers).toEqual({});
    expect(p2.maxTokens).toBe(8192);
    expect(p2.auth).toBe('x-api-key');
  });
});

// ── resolveProfile: стилевые дефолты (фиксируют контракт anthropic URL) ──────

describe('resolveProfile', () => {
  it('openai: chatPath /chat/completions, listPath /models, auth bearer', () => {
    const home = writeConfig(JSON.stringify({ llm: { profiles: [openai] } }));
    const p = resolveProfile(load(home)!)!;
    expect(p.id).toBe('litra');
    expect(p.chatPath).toBe('/chat/completions');
    expect(p.listPath).toBe('/models');
    expect(p.auth).toBe('bearer');
  });

  it('anthropic: решение по URL — baseUrl включает /v1, endpoint = join(baseUrl, "/messages")', () => {
    const home = writeConfig(JSON.stringify({ llm: { profiles: [anthropic] } }));
    const p = resolveProfile(load(home)!)!;
    expect(p.chatPath).toBe('/messages');
    expect(p.auth).toBe('x-api-key'); // стилевой дефолт anthropic
    expect(p.listPath).toBe('/models'); // GET /v1/models
    expect(p.maxTokens).toBe(8192);
  });

  it('root keyCommand приклеивается ТОЛЬКО профилю default', () => {
    const kc = { program: 'get-key', args: ['--key'] };
    const home = writeConfig(
      JSON.stringify({ llm: { keyCommand: kc, profiles: [openai, { id: 'default', baseUrl: 'https://d/v1', model: 'm' }] } }),
    );
    const cfg = load(home)!;
    expect(resolveProfile(cfg, 'litra')!.rootKeyCommand).toBeUndefined();
    expect(resolveProfile(cfg, 'default')!.rootKeyCommand).toEqual(kc);
  });

  it('v1-конфиг: default + openai-дефолты', () => {
    const home = writeConfig(JSON.stringify({ llm: { baseUrl: 'https://x/v1', model: 'm' } }));
    const cfg = load(home)!;
    expect(cfg.active).toBe(LEGACY_PROFILE_ID);
    const p = resolveProfile(cfg)!;
    expect(p.id).toBe('default');
    expect(p.style).toBe('openai');
    expect(p.chatPath).toBe('/chat/completions');
    expect(p.listPath).toBe('/models');
    expect(p.auth).toBe('bearer');
  });

  it('несуществующий id → null; headers — копия (мутация не трогает конфиг)', () => {
    const home = writeConfig(JSON.stringify({ llm: { profiles: [{ ...openai, headers: { a: 'b' } }] } }));
    const cfg = load(home)!;
    expect(resolveProfile(cfg, 'ghost')).toBeNull();
    const p = resolveProfile(cfg)!;
    p.headers.a = 'mutated';
    expect(cfg.profiles[0]!.headers).toEqual({ a: 'b' });
  });
});

describe('llmApiKey', () => {
  it('SR_LLM_KEY из env, иначе пустая строка', () => {
    expect(llmApiKey({ SR_LLM_KEY: 'sk-abc' })).toBe('sk-abc');
    expect(llmApiKey({})).toBe('');
  });
});
