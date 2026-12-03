/**
 * AI Chat Overlay — Безопасный прокси-шлюз для тестового режима (Beta)
 * Платформа: Google Apps Script (Веб-приложение)
 *
 * КАК ЭТО РАБОТАЕТ:
 * API-ключи хранятся ТОЛЬКО в «Свойствах скрипта» (Script Properties) на сервере Google.
 * Программа НЕ получает ключи — она запрашивает список моделей (action: 'config')
 * и отправляет сообщения (action: 'chat'), а этот скрипт сам обращается к AI и возвращает ответ.
 *
 * НАСТРОЙКА:
 * 1. Отредактируйте список MODELS ниже (или оставьте стандартные — активны только те,
 *    для которых задан ключ в Свойствах скрипта).
 * 2. В Google Apps Script откройте: Настройки проекта (шестерёнка) → Свойства скрипта → Добавить:
 *      - OPENROUTER_API_KEY  (https://openrouter.ai/keys — есть бесплатные :free модели)
 *      - GROQ_API_KEY        (https://console.groq.com/keys — очень быстрый бесплатный тир)
 *      - GEMINI_API_KEY      (https://aistudio.google.com/apikey — поддержка фото и PDF)
 *      - BETA_ACCESS_CODE    (необязательно: секретный код, который нужно ввести в приложении)
 *      - DAILY_TOKEN_LIMIT   (необязательно: дневной лимит токенов на устройство, по умолч. 25000)
 * 3. Начать развёртывание → Новое развёртывание → Веб-приложение:
 *      - Выполнять от имени: Меня (Me)
 *      - У кого есть доступ: Все (Anyone)
 * 4. Скопируйте URL (заканчивается на /exec) и вставьте его в приложение:
 *      Профиль → Дополнительно → Адрес сервера (или в DEFAULT_BETA_GATEWAY_URL в main.js).
 */

const CONFIG = {
  title: 'Тестовый режим (Beta)',
  notice: 'Используются бесплатные модели из открытых источников. Не передавайте личные и секретные данные.',
  defaultDailyLimit: 25000,       // токенов в день на одно устройство (deviceId)
  globalDailyLimit: 500000,       // общий предохранитель на всех пользователей в сутки
  maxRequestsPerMinute: 12,       // антиспам на устройство
  maxMessages: 20,                // максимум сообщений истории в одном запросе
  maxTotalChars: 48000,           // ограничение длины текста запроса
  maxOutputTokens: 4096,
  systemInstruction:
    'Ты — полезный AI-помощник в оверлей-чате. Отвечай кратко и по делу. ' +
    'Если пользователь отправляет изображение или файл, анализируй его содержимое. ' +
    'Отвечай на том языке, на котором к тебе обращаются.',
};

/**
 * Список моделей тестового режима.
 * В приложении автоматически появятся те модели, чей keyProp задан в Script Properties.
 * Вы можете добавлять любые модели (OpenRouter, Groq, Cerebras, Mistral, Gemini и т.д.).
 */
const MODELS = [
  {
    id: 'deepseek-v4.1-flash-1017',
    label: 'DeepSeek v4.1 Flash (Beta)',
    description: 'Тестовая модель DeepSeek (через прокси-шлюз)',
    type: 'openai',
    endpoint: 'https://api.samp.team/v1/chat/completions',
    upstreamModel: 'deepseek-v4.1-flash-1017',
    keyProp: 'SAMP_API_KEY',
    vision: false, // поставь true, если модель поддерживает картинки
    files: false,
  },
  {
    id: 'openrouter-free',
    label: 'OpenRouter Free (Auto)',
    description: 'Автовыбор бесплатной open-source модели на OpenRouter',
    type: 'openai',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    upstreamModel: 'openrouter/free',
    keyProp: 'OPENROUTER_API_KEY',
    vision: false,
    files: false,
  },
  {
    id: 'llama-3.3-70b-groq',
    label: 'Llama 3.3 70B (Groq)',
    description: 'Быстрая open-source модель Meta Llama 3.3 70B',
    type: 'openai',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    upstreamModel: 'llama-3.3-70b-versatile',
    keyProp: 'GROQ_API_KEY',
    vision: false,
    files: false,
  },
  {
    id: 'gemini-2.0-flash-beta',
    label: 'Gemini 2.0 Flash (Beta)',
    description: 'Мультимодальная модель Google (поддержка фото и PDF)',
    type: 'gemini',
    upstreamModel: 'gemini-2.0-flash',
    keyProp: 'GEMINI_API_KEY',
    vision: true,
    files: true,
  },
];

/* ── Точки входа Web App ──────────────────────────────────── */

function doGet() {
  const props = PropertiesService.getScriptProperties();
  const active = getActiveModels(props);
  return jsonOut({
    ok: true,
    service: 'AI Chat Overlay Beta Gateway (GAS)',
    activeModels: active.length,
    requireCode: Boolean((props.getProperty('BETA_ACCESS_CODE') || '').trim()),
  });
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    let body;
    try {
      body = JSON.parse(raw);
    } catch (_) {
      return jsonOut({ ok: false, error: 'Некорректный JSON в запросе', code: 'bad_json' });
    }

    const props = PropertiesService.getScriptProperties();
    const deviceId = sanitizeDeviceId(body.deviceId);
    const rawCodes = (props.getProperty('BETA_ACCESS_CODE') || '').trim();
    const allowedCodes = rawCodes ? rawCodes.split(',').map(function (c) { return c.trim(); }).filter(Boolean) : [];
    const requireCode = allowedCodes.length > 0;

    if (requireCode) {
      const provided = String(body.code || '').trim();
      if (!provided) {
        return jsonOut({
          ok: false,
          code: 'code_required',
          requireCode: true,
          error: 'Для активации тестового режима нужен промокод.',
        });
      }
      const matched = allowedCodes.some(function (c) { return safeEqual(provided, c); });
      if (!matched) {
        return jsonOut({
          ok: false,
          code: 'bad_code',
          requireCode: true,
          error: 'Неверный промокод.',
        });
      }
    }

    const action = String(body.action || 'config');
    const dailyLimit = getDailyLimit(props);
    const activeModels = getActiveModels(props);

    if (action === 'config') {
      const quota = readQuota(props, deviceId, dailyLimit);
      return jsonOut({
        ok: true,
        title: CONFIG.title,
        notice: CONFIG.notice,
        requireCode: requireCode,
        models: activeModels.map(toPublicModel),
        quota: quota,
      });
    }

    if (action === 'chat') {
      if (!checkRateLimit(props, deviceId)) {
        return jsonOut({
          ok: false,
          code: 'rate_limit',
          error: 'Слишком много запросов. Подождите минуту и попробуйте снова.',
          quota: readQuota(props, deviceId, dailyLimit),
        });
      }

      const modelId = String(body.model || '');
      const model = activeModels.find(function (m) { return m.id === modelId; });
      if (!model) {
        return jsonOut({
          ok: false,
          code: 'unknown_model',
          error: 'Выбранная модель недоступна. Нажмите «Обновить» в профиле.',
        });
      }

      const messages = sanitizeMessages(body.messages, model);
      if (!messages.length) {
        return jsonOut({ ok: false, code: 'empty_messages', error: 'Пустое сообщение.' });
      }

      const quotaCheck = checkQuotaAvailable(props, deviceId, dailyLimit);
      if (!quotaCheck.allowed) {
        return jsonOut({
          ok: false,
          code: 'quota_exceeded',
          error: quotaCheck.error,
          quota: quotaCheck.quota,
        });
      }

      const apiKey = (props.getProperty(model.keyProp) || '').trim();
      if (!apiKey) {
        return jsonOut({ ok: false, code: 'misconfigured', error: 'Модель временно недоступна на сервере.' });
      }

      const result = model.type === 'gemini'
        ? callGemini(apiKey, model.upstreamModel, messages)
        : callOpenAiCompat(apiKey, model.endpoint, model.upstreamModel, messages);

      const usedTokens = result.tokens > 0
        ? result.tokens
        : estimateTokens(messages, result.text + result.thought);

      const updatedQuota = addQuotaUsage(props, deviceId, dailyLimit, usedTokens);

      return jsonOut({
        ok: true,
        text: result.text,
        thought: result.thought,
        quota: updatedQuota,
      });
    }

    return jsonOut({ ok: false, code: 'bad_action', error: 'Неизвестное действие.' });
  } catch (err) {
    return jsonOut({
      ok: false,
      code: 'server_error',
      error: (err && err.message) ? String(err.message).slice(0, 300) : 'Внутренняя ошибка сервера',
    });
  }
}

/* ── Работа с моделями и сообщениями ──────────────────────── */

function normalizeModelDef(m) {
  if (!m || typeof m !== 'object' || !m.id) return null;
  const id = String(m.id).trim();
  const keyProp = String(m.keyProp || 'SAMP_API_KEY').trim();
  const type = m.type === 'gemini' ? 'gemini' : 'openai';
  return {
    id: id,
    label: String(m.label || id).trim(),
    description: String(m.description || '').trim(),
    type: type,
    endpoint: String(m.endpoint || 'https://api.samp.team/v1/chat/completions').trim(),
    upstreamModel: String(m.upstreamModel || id).trim(),
    keyProp: keyProp,
    vision: Boolean(m.vision),
    files: Boolean(m.files),
  };
}

function getConfiguredModels(props) {
  const customJson = (props.getProperty('MODELS_JSON') || '').trim();
  if (customJson) {
    const parsed = parseJsonSafe(customJson);
    if (Array.isArray(parsed) && parsed.length) {
      return parsed.map(normalizeModelDef).filter(Boolean);
    }
  }
  const sampModel = (props.getProperty('SAMP_MODEL') || '').trim();
  const sampEndpoint = (props.getProperty('SAMP_ENDPOINT') || '').trim();
  return MODELS.map(function (m) {
    if (m.keyProp !== 'SAMP_API_KEY') return m;
    return {
      id: sampModel || m.id,
      label: sampModel ? (sampModel + ' (Beta)') : m.label,
      description: m.description,
      type: m.type,
      endpoint: sampEndpoint || m.endpoint,
      upstreamModel: sampModel || m.upstreamModel,
      keyProp: m.keyProp,
      vision: m.vision,
      files: m.files,
    };
  });
}

function getActiveModels(props) {
  return getConfiguredModels(props).filter(function (m) {
    return Boolean((props.getProperty(m.keyProp) || '').trim());
  });
}

function toPublicModel(m) {
  return {
    id: m.id,
    label: m.label,
    description: m.description || '',
    vision: Boolean(m.vision),
    files: Boolean(m.files),
  };
}

function sanitizeMessages(rawMessages, model) {
  if (!Array.isArray(rawMessages)) return [];
  const sliced = rawMessages.slice(-CONFIG.maxMessages);
  const out = [];
  let totalChars = 0;

  for (let i = 0; i < sliced.length; i++) {
    const m = sliced[i];
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    let text = String(m.text || '');
    if (totalChars + text.length > CONFIG.maxTotalChars) {
      const rest = Math.max(0, CONFIG.maxTotalChars - totalChars);
      text = text.slice(0, rest);
    }
    totalChars += text.length;

    const attachments = [];
    if (Array.isArray(m.attachments)) {
      for (let j = 0; j < m.attachments.length && j < 4; j++) {
        const a = m.attachments[j];
        if (!a || !a.data) continue;
        const mime = String(a.mime || 'application/octet-stream');
        const isImg = a.kind === 'image' || mime.indexOf('image/') === 0;
        if (isImg && !model.vision) continue;
        if (!isImg && !model.files) continue;
        if (String(a.data).length > 8 * 1024 * 1024) continue;
        attachments.push({
          kind: isImg ? 'image' : 'document',
          mime: mime,
          data: String(a.data),
          name: String(a.name || 'file'),
        });
      }
    }

    if (text || attachments.length) {
      out.push({ role: role, text: text || 'Проанализируй вложение.', attachments: attachments });
    }
  }
  return out;
}

/* ── Запросы к AI-провайдерам ─────────────────────────────── */

function callOpenAiCompat(apiKey, endpoint, upstreamModel, messages) {
  const formatted = [{ role: 'system', content: CONFIG.systemInstruction }];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m.attachments.length) {
      formatted.push({ role: m.role, content: m.text });
    } else {
      const content = [{ type: 'text', text: m.text }];
      for (let j = 0; j < m.attachments.length; j++) {
        const a = m.attachments[j];
        if (a.kind === 'image') {
          content.push({ type: 'image_url', image_url: { url: 'data:' + a.mime + ';base64,' + a.data } });
        }
      }
      formatted.push({ role: m.role, content: content });
    }
  }

  const headers = {
    'Authorization': 'Bearer ' + apiKey,
    'Content-Type': 'application/json',
  };
  if (endpoint.indexOf('openrouter.ai') !== -1) {
    headers['HTTP-Referer'] = 'https://ai-overlay.local';
    headers['X-Title'] = 'AI Chat Overlay Beta';
  }

  const url = /\/chat\/completions\/?$/i.test(endpoint)
    ? endpoint
    : endpoint.replace(/\/+$/, '') + '/chat/completions';

  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: headers,
    contentType: 'application/json',
    payload: JSON.stringify({
      model: upstreamModel,
      messages: formatted,
      temperature: 0.7,
      max_tokens: CONFIG.maxOutputTokens,
    }),
    muteHttpExceptions: true,
  });

  const code = resp.getResponseCode();
  const data = parseJsonSafe(resp.getContentText());
  if (code < 200 || code >= 300) {
    const errMsg = (data && data.error && data.error.message) ? data.error.message : ('HTTP ' + code);
    throw new Error('Ошибка модели: ' + scrubSecrets(errMsg, apiKey));
  }

  const msg = (data && data.choices && data.choices[0] && data.choices[0].message) || {};
  const thought = String(msg.reasoning_content || msg.reasoning || '');
  const text = typeof msg.content === 'string' ? msg.content : '';
  const tokens = Number(data && data.usage && data.usage.total_tokens) || 0;
  return { text: text, thought: thought, tokens: tokens };
}

function callGemini(apiKey, upstreamModel, messages) {
  const contents = messages.map(function (m) {
    const parts = m.attachments.map(function (a) {
      return { inlineData: { mimeType: a.mime, data: a.data } };
    });
    parts.push({ text: m.text });
    return { role: m.role === 'assistant' ? 'model' : 'user', parts: parts };
  });

  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(upstreamModel) + ':generateContent';

  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: { 'x-goog-api-key': apiKey },
    contentType: 'application/json',
    payload: JSON.stringify({
      contents: contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: CONFIG.maxOutputTokens },
      systemInstruction: { parts: [{ text: CONFIG.systemInstruction }] },
    }),
    muteHttpExceptions: true,
  });

  const code = resp.getResponseCode();
  const data = parseJsonSafe(resp.getContentText());
  if (code < 200 || code >= 300) {
    const errMsg = (data && data.error && data.error.message) ? data.error.message : ('HTTP ' + code);
    throw new Error('Ошибка Gemini: ' + scrubSecrets(errMsg, apiKey));
  }

  const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  let thought = '';
  let text = '';
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].thought) thought += (parts[i].text || '');
    else if (parts[i].text) text += parts[i].text;
  }
  const tokens = Number(data && data.usageMetadata && data.usageMetadata.totalTokenCount) || 0;
  return { text: text, thought: thought, tokens: tokens };
}

/* ── Квоты и антиспам ─────────────────────────────────────── */

function todayKey() {
  return Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
}

function nextResetIso() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  return next.toISOString();
}

function getDailyLimit(props) {
  const n = Number(props.getProperty('DAILY_TOKEN_LIMIT'));
  return (isFinite(n) && n > 0) ? Math.round(n) : CONFIG.defaultDailyLimit;
}

function getGlobalDailyLimit(props) {
  const n = Number(props.getProperty('GLOBAL_DAILY_TOKEN_LIMIT'));
  return (isFinite(n) && n > 0) ? Math.round(n) : CONFIG.globalDailyLimit;
}

function getMaxRpm(props) {
  const n = Number(props.getProperty('MAX_REQUESTS_PER_MINUTE'));
  return (isFinite(n) && n > 0) ? Math.round(n) : CONFIG.maxRequestsPerMinute;
}

function readQuota(props, deviceId, limit) {
  const key = 'q_' + todayKey() + '_' + deviceId;
  const used = Number(props.getProperty(key)) || 0;
  return { used: used, limit: limit, resetAt: nextResetIso() };
}

function checkQuotaAvailable(props, deviceId, limit) {
  const day = todayKey();
  const quota = readQuota(props, deviceId, limit);
  if (quota.used >= limit) {
    return { allowed: false, error: 'Дневной лимит токенов для вашего устройства исчерпан. Попробуйте завтра.', quota: quota };
  }
  const globalUsed = Number(props.getProperty('g_' + day)) || 0;
  if (globalUsed >= getGlobalDailyLimit(props)) {
    return { allowed: false, error: 'Общий дневной лимит тестового режима исчерпан. Попробуйте завтра.', quota: quota };
  }
  return { allowed: true, quota: quota };
}

function addQuotaUsage(props, deviceId, limit, tokens) {
  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    const day = todayKey();
    const uKey = 'q_' + day + '_' + deviceId;
    const gKey = 'g_' + day;
    const used = (Number(props.getProperty(uKey)) || 0) + Math.max(1, Math.round(tokens));
    const gUsed = (Number(props.getProperty(gKey)) || 0) + Math.max(1, Math.round(tokens));
    props.setProperties({ [uKey]: String(used), [gKey]: String(gUsed) });
    cleanupOldQuotas(props, day);
    return { used: used, limit: limit, resetAt: nextResetIso() };
  } finally {
    lock.releaseLock();
  }
}

function cleanupOldQuotas(props, currentDay) {
  const cache = CacheService.getScriptCache();
  if (cache.get('cleaned_' + currentDay)) return;
  cache.put('cleaned_' + currentDay, '1', 21600);
  const all = props.getProperties();
  const keys = Object.keys(all);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if ((k.indexOf('q_') === 0 || k.indexOf('g_') === 0) && k.indexOf(currentDay) === -1) {
      props.deleteProperty(k);
    }
  }
}

function checkRateLimit(props, deviceId) {
  const cache = CacheService.getScriptCache();
  const key = 'rl_' + deviceId;
  const count = (Number(cache.get(key)) || 0) + 1;
  cache.put(key, String(count), 60);
  return count <= getMaxRpm(props);
}

/* ── Утилиты ──────────────────────────────────────────────── */

function sanitizeDeviceId(raw) {
  const s = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return s || 'anon';
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function estimateTokens(messages, replyText) {
  let chars = String(replyText || '').length;
  for (let i = 0; i < messages.length; i++) chars += String(messages[i].text || '').length;
  return Math.max(1, Math.ceil(chars / 3.5));
}

function scrubSecrets(text, secret) {
  if (!secret || secret.length < 6) return text;
  return String(text || '').split(secret).join('[REDACTED]');
}

function parseJsonSafe(raw) {
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
