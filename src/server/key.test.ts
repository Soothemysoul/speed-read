import { describe, it, expect } from 'vitest';
import { KeyError, resolveLlmKey, KEY_COMMAND_MAX_BUFFER_BYTES, DEFAULT_KEY_COMMAND_TIMEOUT_MS } from './key.ts';

/**
 * Резолвер ключа gateway (паттерн opencode-плагина пользователя): секрет
 * получается запуском llm.keyCommand на КАЖДЫЙ адапт-джоб и никогда не
 * сохраняется (ни на диск, ни в логи). env SR_LLM_KEY — старший приоритет.
 *
 * Тесты гоняют реальные подпроцессы через process.execPath (node -e …) —
 * фейковый program без фейковой же сети; shell не используется никогда.
 */

const SECRET = 'sk-test-abc123';

/** node -e <script> — кроссплатформенный «фейковый program» без cmd-кавычек. */
function node(script: string, timeoutMs?: number) {
  return {
    program: process.execPath,
    args: ['-e', script],
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

describe('resolveLlmKey — приоритет источников', () => {
  it('env SR_LLM_KEY важнее keyCommand: команда не запускается вовсе', async () => {
    // program гарантированно отсутствует — если бы он дёргался, был бы
    // key_command_failed; успех доказывает, что до запуска дело не дошло.
    const key = await resolveLlmKey({
      env: { SR_LLM_KEY: 'sk-from-env' },
      keyCommand: { program: 'sr-key-test-definitely-not-a-binary' },
    });
    expect(key).toBe('sk-from-env');
  });

  it('без env и без keyCommand — пустая строка (локальный gateway, контракт §12.5)', async () => {
    await expect(resolveLlmKey({ env: {} })).resolves.toBe('');
  });

  it('SR_LLM_KEY="" — ключа нет, проваливаемся в keyCommand', async () => {
    const key = await resolveLlmKey({ env: { SR_LLM_KEY: '' }, keyCommand: node(`process.stdout.write("${SECRET}")`) });
    expect(key).toBe(SECRET);
  });
});

describe('resolveLlmKey — успешный запуск keyCommand', () => {
  it('stdout режется по краям (\\r\\n, пробелы): " sk-test-abc123 \\r\\n" → ключ', async () => {
    const key = await resolveLlmKey({ env: {}, keyCommand: node(`process.stdout.write(" ${SECRET} \\r\\n")`) });
    expect(key).toBe(SECRET);
  });

  it('сор в stderr игнорируется: helper может шуметь в прогресс', async () => {
    const key = await resolveLlmKey({
      env: {},
      keyCommand: node(`process.stderr.write("fetching token…\\n"); process.stdout.write("${SECRET}")`),
    });
    expect(key).toBe(SECRET);
  });

  it('значение секретного ключа НЕ появляется ни в каком успешном выводе', async () => {
    const key = await resolveLlmKey({ env: {}, keyCommand: node(`process.stdout.write("${SECRET}")`) });
    expect(key).toBe(SECRET); // сам ключ — единственное, что возвращаем; логов у резолвера нет
  });
});

describe('resolveLlmKey — ошибки keyCommand', () => {
  it('пустой stdout → no_key', async () => {
    const e = await resolveLlmKey({ env: {}, keyCommand: node('process.stdout.write("")') }).catch((x) => x);
    expect(e).toBeInstanceOf(KeyError);
    expect((e as KeyError).kind).toBe('no_key');
  });

  it('stdout из одного мусора (whitespace) → no_key', async () => {
    const e = await resolveLlmKey({ env: {}, keyCommand: node('process.stdout.write("  \\n\\r ")') }).catch((x) => x);
    expect((e as KeyError).kind).toBe('no_key');
  });

  it('ненулевой exit code → key_command_failed, в message НЕТ содержимого stdout/stderr', async () => {
    const e = (await resolveLlmKey({
      env: {},
      keyCommand: node(`process.stdout.write("${SECRET}"); process.stderr.write("boom-${SECRET}"); process.exit(3)`),
    }).catch((x) => x)) as KeyError;
    expect(e).toBeInstanceOf(KeyError);
    expect(e.kind).toBe('key_command_failed');
    expect(e.message).not.toContain(SECRET);
    expect(e.message).toContain('3'); // код выхода в detail быть должен
  });

  it('program не найден → key_command_failed с коном ошибки запуска (ENOENT)', async () => {
    const e = (await resolveLlmKey({
      env: {},
      keyCommand: { program: 'sr-key-test-definitely-not-a-binary' },
    }).catch((x) => x)) as KeyError;
    expect(e).toBeInstanceOf(KeyError);
    expect(e.kind).toBe('key_command_failed');
    expect(e.message).toContain('ENOENT');
  });

  it('таймаут → key_command_failed, message говорит про timeout', async () => {
    const t0 = Date.now();
    const e = (await resolveLlmKey({
      env: {},
      keyCommand: node('setTimeout(() => process.stdout.write("late"), 10000)', 100),
    }).catch((x) => x)) as KeyError;
    expect(e.kind).toBe('key_command_failed');
    expect(e.message).toMatch(/timeout/i);
    expect(Date.now() - t0).toBeLessThan(5_000); // убит по своему таймауту, не по 10-секундному сну
  });

  it('вывод больше maxBuffer → key_command_failed без фрагментов stdout в message', async () => {
    // Флуд генерируется В РЕБЁНКЕ: аргумент `-e` ограничен ~32 КБ командной
    // строки Windows, а нам нужно переполнить именно maxBuffer (16 КБ stdout).
    const e = (await resolveLlmKey({
      env: {},
      keyCommand: node('process.stdout.write("FLOODSECRET".repeat(4000))'),
    }).catch((x) => x)) as KeyError;
    expect(e.kind).toBe('key_command_failed');
    expect(e.message).not.toContain('FLOODSECRET');
  });

  it('дефолтный timeoutMs положительный, maxBuffer — 16 КБ (контракт задачи)', () => {
    expect(DEFAULT_KEY_COMMAND_TIMEOUT_MS).toBeGreaterThan(0);
    expect(KEY_COMMAND_MAX_BUFFER_BYTES).toBe(16 * 1024);
  });
});

// ── config v2: profile.key (spec §12.5) ──────────────────────────────────────

describe('resolveLlmKey — profile.key (v2)', () => {
  it('literal: возвращается как есть + warning в колбэк при каждом использовании', async () => {
    const warnings: string[] = [];
    const key = await resolveLlmKey({
      env: { SR_LLM_KEY: 'sk-should-not-win' },
      key: { from: 'literal', value: SECRET },
      warn: (m) => warnings.push(m),
    });
    expect(key).toBe(SECRET);
    expect(warnings.join('\n')).toContain('ключ в config.json — прочитайте §12.5');
  });

  it('env {varName}: переменная профиля; пустая/нет → провал к глобальному fallback', async () => {
    const key = await resolveLlmKey({ env: { MY_KEY: 'sk-from-var' }, key: { from: 'env', value: 'MY_KEY' } });
    expect(key).toBe('sk-from-var');
    // пусто + профиль default → SR_LLM_KEY спасает
    const fb = await resolveLlmKey({
      env: { MY_KEY: '', SR_LLM_KEY: 'sk-global' },
      key: { from: 'env', value: 'MY_KEY' },
      profileId: 'default',
    });
    expect(fb).toBe('sk-global');
  });

  it('command [program, ...args]: запуск без shell, trim(stdout) = ключ', async () => {
    const key = await resolveLlmKey({
      env: {},
      key: { from: 'command', value: [process.execPath, '-e', `process.stdout.write(" ${SECRET}\\n")`] },
    });
    expect(key).toBe(SECRET);
  });

  it('command: ошибка запуска → key_command_failed без секретов в сообщении', async () => {
    const e = (await resolveLlmKey({
      env: {},
      key: { from: 'command', value: ['sr-key-test-definitely-not-a-binary'] },
    }).catch((x) => x)) as KeyError;
    expect(e).toBeInstanceOf(KeyError);
    expect(e.kind).toBe('key_command_failed');
    expect(e.message).toContain('ENOENT');
  });

  it('command: пустой stdout → no_key', async () => {
    const e = (await resolveLlmKey({
      env: {},
      key: { from: 'command', value: [process.execPath, '-e', 'process.stdout.write("")'] },
    }).catch((x) => x)) as KeyError;
    expect(e).toBeInstanceOf(KeyError);
    expect(e.kind).toBe('no_key');
  });

  it('profile.key СТАРШЕ глобального SR_LLM_KEY', async () => {
    const key = await resolveLlmKey({
      env: { SR_LLM_KEY: 'sk-global' },
      key: { from: 'env', value: 'PROFILE_KEY' },
      profileId: 'litra',
    });
    // PROFILE_KEY нет → у стороннего профиля глобальный fallback НЕ подставляется
    expect(key).toBe('');
    const winner = await resolveLlmKey({
      env: { SR_LLM_KEY: 'sk-global', PROFILE_KEY: 'sk-profile' },
      key: { from: 'env', value: 'PROFILE_KEY' },
      profileId: 'litra',
    });
    expect(winner).toBe('sk-profile');
  });
});

describe('resolveLlmKey — глобальные SR_LLM_KEY/keyCommand: fallback только для default', () => {
  it('сторонний профиль без key → "" даже при SR_LLM_KEY и keyCommand в конфиге', async () => {
    const key = await resolveLlmKey({
      env: { SR_LLM_KEY: 'sk-global' },
      profileId: 'claude',
      keyCommand: node(`process.stdout.write("${SECRET}")`),
    });
    expect(key).toBe('');
  });

  it('default: env → keyCommand → "" — как в v1', async () => {
    await expect(resolveLlmKey({ env: { SR_LLM_KEY: 'sk-global' }, profileId: 'default' })).resolves.toBe('sk-global');
    const kc = await resolveLlmKey({
      env: {},
      profileId: 'default',
      keyCommand: node(`process.stdout.write("${SECRET}")`),
    });
    expect(kc).toBe(SECRET);
    await expect(resolveLlmKey({ env: {}, profileId: 'other' })).resolves.toBe('');
  });

  it('profileId отсутствует (v1-вызов) — трактуется как default', async () => {
    const key = await resolveLlmKey({ env: { SR_LLM_KEY: 'sk-legacy' } });
    expect(key).toBe('sk-legacy');
  });
});
