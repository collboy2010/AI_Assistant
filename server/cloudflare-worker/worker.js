/**
 * AI Chat Overlay — Прокси-шлюз тестового режима (Beta) на Cloudflare Workers
 *
 * ПРЕИМУЩЕСТВА ПЕРЕД GOOGLE APPS SCRIPT:
 * - Настоящий SSE-стриминг в реальном времени (ответ печатается мгновенно, без ожидания)
 * - Бесплатный тир: 100 000 запросов в день, без холодных стартов
 * - Ключи хранятся в зашифрованных Secrets Cloudflare (недоступны клиенту)
 * - Поддержка KV-хранилища (необязательно) для строгих дневных лимитов на устройство
 *
 * Секреты (env / wrangler secret put):
 *   OPENROUTER_API_KEY, GROQ_API_KEY, GEMINI_API_KEY, BETA_ACCESS_CODE (опц.)
 * Переменные (wrangler.toml / Dashboard):
 *   DAILY_TOKEN_LIMIT (по умолч. 25000)
 * KV binding (опц.):
 *   QUOTA_KV
 */

const SYSTEM_INSTRUCTION =
  'Ты — полезный AI-помощник в оверлей-чате. Отвечай кратко и по делу. ' +
  'Если пользователь отправляет изображение или файл, анализируй его содержимое. ' +
  'Отвечай на том языке, на котором к тебе обращаются.';

const NOTICE = 'Используются бесплатные модели из открытых источников. Не передавайте личные и секретные данные.';
const DEFAULT_DAILY_LIMIT = 25000;
const MAX_MESSAGES = 20;
const MAX_TOTAL_CHARS = 48000;
const MAX_OUTPUT_TOKENS = 4096;

/** Список моделей: активны только те, для которых задан секрет keyProp */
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

// Лёгкий per-isolate кэш, если KV не подключён
const memQuota = new Map();
const memRate = new Map();

export default {
  async fetch(request, env) {
    if (request.method === 'GET') {
      const active = getActiveModels(env);
      return json({
        ok: true,
        service: 'AI Chat Overlay Beta Gateway (Cloudflare Worker)',
        streaming: true,
        activeModels: active.length,
        requireCode: Boolean((env.BETA_ACCESS_CODE || '').trim()),
      });
    }

    if (request.method !== 'POST') {
      return json({ ok: false, error: 'Method Not Allowed' }, 405);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, code: 'bad_json', error: 'Некорректный JSON' }, 400);
    }

    const requiredCode = String(env.BETA_ACCESS_CODE || '').trim();
    const requireCode = Boolean(requiredCode);
    if (requireCode) {
      const provided = String(body.code || '').trim();
      if (!provided) {
        return json({ ok: false, code: 'code_required', requireCode: true, error: 'Для активации тестового режима нужен код доступа.' }, 401);
      }
      if (!safeEqual(provided, requiredCode)) {
        return json({ ok: false, code: 'bad_code', requireCode: true, error: 'Неверный код доступа.' }, 403);
      }
    }

    const ip = request.headers.get('CF-Connecting-IP') || '';
    const deviceId = sanitizeId(body.deviceId || ip || 'anon');
    const limit = getDailyLimit(env);
    const activeModels = getActiveModels(env);
    const action = String(body.action || 'config');

    if (action === 'config') {
      const quota = await readQuota(env, deviceId, limit);
      return json({
        ok: true,
        title: 'Тестовый режим (Beta)',
        notice: NOTICE,
        requireCode,
        models: activeModels.map(toPublicModel),
        quota,
      });
    }

    if (action === 'chat') {
      if (!checkRate(deviceId)) {
        return json({ ok: false, code: 'rate_limit', error: 'Слишком много запросов. Подождите немного.' }, 429);
      }

      const model = activeModels.find(m => m.id === String(body.model || ''));
      if (!model) {
        return json({ ok: false, code: 'unknown_model', error: 'Модель недоступна. Нажмите «Обновить» в профиле.' }, 404);
      }

      const messages = sanitizeMessages(body.messages, model);
      if (!messages.length) {
        return json({ ok: false, code: 'empty_messages', error: 'Пустое сообщение.' }, 400);
      }

      const quota = await readQuota(env, deviceId, limit);
      if (quota.used >= limit) {
        return json({
          ok: false,
          code: 'quota_exceeded',
          error: 'Дневной лимит токенов для вашего устройства исчерпан. Попробуйте завтра.',
          quota,
        }, 429);
      }

      const apiKey = String(env[model.keyProp] || '').trim();
      if (!apiKey) {
        return json({ ok: false, code: 'misconfigured', error: 'Модель временно недоступна на сервере.' }, 503);
      }

      return handleStreamChat({ env, apiKey, model, messages, deviceId, limit });
    }

    return json({ ok: false, code: 'bad_action', error: 'Неизвестное действие' }, 400);
  },
};

/* ── Реальный SSE-стриминг ────────────────────────────────── */

function handleStreamChat({ env, apiKey, model, messages, deviceId, limit }) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  const sendEvent = (obj) => writer.write(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));

  (async () => {
    let outChars = 0;
    try {
      let upstream;
      if (model.type === 'gemini') {
        upstream = await fetchGeminiStream(apiKey, model.upstreamModel, messages);
      } else {
        upstream = await fetchOpenAiStream(apiKey, model.endpoint, model.upstreamModel, messages);
      }

      if (!upstream.ok) {
        const rawErr = await upstream.text().catch(() => '');
        const msg = extractErr(rawErr, upstream.status, apiKey);
        await sendEvent({ error: msg, code: 'upstream_error' });
        await writer.write(encoder.encode('data: [DONE]\n\n'));
        return;
      }

      let reportedTokens = 0;
      await readSse(upstream.body, async (data) => {
        if (model.type === 'gemini') {
          if (data.error) throw new Error(data.error.message || 'Gemini error');
          if (data.usageMetadata?.totalTokenCount) reportedTokens = Number(data.usageMetadata.totalTokenCount);
          for (const p of data.candidates?.[0]?.content?.parts || []) {
            if (!p.text) continue;
            outChars += p.text.length;
            await sendEvent(p.thought ? { thought: p.text } : { token: p.text });
          }
        } else {
          if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
          if (data.usage?.total_tokens) reportedTokens = Number(data.usage.total_tokens);
          const delta = data.choices?.[0]?.delta || {};
          const reasoning = delta.reasoning_content || delta.reasoning || delta.thinking || '';
          if (reasoning) {
            outChars += reasoning.length;
            await sendEvent({ thought: reasoning });
          }
          if (delta.content) {
            outChars += delta.content.length;
            await sendEvent({ token: delta.content });
          }
        }
      });

      const inChars = messages.reduce((sum, m) => sum + m.text.length, 0);
      const tokens = reportedTokens > 0 ? reportedTokens : Math.max(1, Math.ceil((inChars + outChars) / 3.5));
      const updatedQuota = await addQuota(env, deviceId, limit, tokens);
      await sendEvent({ quota: updatedQuota });
      await writer.write(encoder.encode('data: [DONE]\n\n'));
    } catch (err) {
      await sendEvent({ error: scrub(err?.message || 'Ошибка сервера', apiKey), code: 'stream_error' });
      await writer.write(encoder.encode('data: [DONE]\n\n'));
    } finally {
      try { await writer.close(); } catch {}
    }
  })();

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    },
  });
}

async function fetchOpenAiStream(apiKey, endpoint, upstreamModel, messages) {
  const formatted = [{ role: 'system', content: SYSTEM_INSTRUCTION }];
  for (const m of messages) {
    if (!m.attachments.length) {
      formatted.push({ role: m.role, content: m.text });
    } else {
      const content = [{ type: 'text', text: m.text }];
      for (const a of m.attachments) {
        if (a.kind === 'image') content.push({ type: 'image_url', image_url: { url: `data:${a.mime};base64,${a.data}` } });
      }
      formatted.push({ role: m.role, content });
    }
  }
  const headers = {
    'Authorization': `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'Accept': 'text/event-stream',
  };
  if (endpoint.includes('openrouter.ai')) {
    headers['HTTP-Referer'] = 'https://ai-overlay.local';
    headers['X-Title'] = 'AI Chat Overlay Beta';
  }
  const url = /\/chat\/completions\/?$/i.test(endpoint)
    ? endpoint
    : endpoint.replace(/\/+$/, '') + '/chat/completions';
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: upstreamModel,
      messages: formatted,
      temperature: 0.7,
      max_tokens: MAX_OUTPUT_TOKENS,
      stream: true,
    }),
  });
}

async function fetchGeminiStream(apiKey, upstreamModel, messages) {
  const contents = messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [
      ...m.attachments.map(a => ({ inlineData: { mimeType: a.mime, data: a.data } })),
      { text: m.text },
    ],
  }));
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(upstreamModel)}:streamGenerateContent?alt=sse`;
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents,
      generationConfig: { temperature: 0.7, maxOutputTokens: MAX_OUTPUT_TOKENS },
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
    }),
  });
}

async function readSse(body, onJson) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let parsed;
        try { parsed = JSON.parse(payload); } catch { continue; }
        await onJson(parsed);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

/* ── Квоты, антиспам, валидация ───────────────────────────── */

function normalizeModelDef(m) {
  if (!m || typeof m !== 'object' || !m.id) return null;
  const id = String(m.id).trim();
  return {
    id,
    label: String(m.label || id).trim(),
    description: String(m.description || '').trim(),
    type: m.type === 'gemini' ? 'gemini' : 'openai',
    endpoint: String(m.endpoint || 'https://api.samp.team/v1/chat/completions').trim(),
    upstreamModel: String(m.upstreamModel || id).trim(),
    keyProp: String(m.keyProp || 'SAMP_API_KEY').trim(),
    vision: Boolean(m.vision),
    files: Boolean(m.files),
  };
}

function getActiveModels(env) {
  let list = MODELS;
  const customJson = String(env.MODELS_JSON || '').trim();
  if (customJson) {
    try {
      const parsed = JSON.parse(customJson);
      if (Array.isArray(parsed) && parsed.length) list = parsed.map(normalizeModelDef).filter(Boolean);
    } catch {}
  } else {
    const sampModel = String(env.SAMP_MODEL || '').trim();
    const sampEndpoint = String(env.SAMP_ENDPOINT || '').trim();
    if (sampModel || sampEndpoint) {
      list = MODELS.map(m => m.keyProp !== 'SAMP_API_KEY' ? m : {
        ...m,
        id: sampModel || m.id,
        label: sampModel ? `${sampModel} (Beta)` : m.label,
        endpoint: sampEndpoint || m.endpoint,
        upstreamModel: sampModel || m.upstreamModel,
      });
    }
  }
  return list.filter(m => Boolean(String(env[m.keyProp] || '').trim()));
}

function toPublicModel(m) {
  return { id: m.id, label: m.label, description: m.description || '', vision: Boolean(m.vision), files: Boolean(m.files) };
}

function sanitizeMessages(raw, model) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  let total = 0;
  for (const m of raw.slice(-MAX_MESSAGES)) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    let text = String(m.text || '');
    if (total + text.length > MAX_TOTAL_CHARS) text = text.slice(0, Math.max(0, MAX_TOTAL_CHARS - total));
    total += text.length;
    const attachments = [];
    for (const a of (Array.isArray(m.attachments) ? m.attachments : []).slice(0, 4)) {
      if (!a?.data) continue;
      const mime = String(a.mime || 'application/octet-stream');
      const isImg = a.kind === 'image' || mime.startsWith('image/');
      if (isImg && !model.vision) continue;
      if (!isImg && !model.files) continue;
      if (String(a.data).length > 8 * 1024 * 1024) continue;
      attachments.push({ kind: isImg ? 'image' : 'document', mime, data: String(a.data), name: String(a.name || 'file') });
    }
    if (text || attachments.length) out.push({ role, text: text || 'Проанализируй вложение.', attachments });
  }
  return out;
}

function todayUtc() { return new Date().toISOString().slice(0, 10); }
function nextResetIso() {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1)).toISOString();
}
function getDailyLimit(env) {
  const n = Number(env.DAILY_TOKEN_LIMIT);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : DEFAULT_DAILY_LIMIT;
}

async function readQuota(env, deviceId, limit) {
  const key = `q:${todayUtc()}:${deviceId}`;
  let used = 0;
  if (env.QUOTA_KV) {
    used = Number(await env.QUOTA_KV.get(key)) || 0;
  } else {
    used = memQuota.get(key) || 0;
  }
  return { used, limit, resetAt: nextResetIso() };
}

async function addQuota(env, deviceId, limit, tokens) {
  const key = `q:${todayUtc()}:${deviceId}`;
  const inc = Math.max(1, Math.round(tokens));
  let used;
  if (env.QUOTA_KV) {
    const prev = Number(await env.QUOTA_KV.get(key)) || 0;
    used = prev + inc;
    await env.QUOTA_KV.put(key, String(used), { expirationTtl: 90000 });
  } else {
    used = (memQuota.get(key) || 0) + inc;
    memQuota.set(key, used);
  }
  return { used, limit, resetAt: nextResetIso() };
}

function checkRate(deviceId) {
  const now = Date.now();
  const prev = memRate.get(deviceId) || [];
  const recent = prev.filter(t => now - t < 60000);
  recent.push(now);
  memRate.set(deviceId, recent);
  return recent.length <= 15;
}

function sanitizeId(s) { return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'anon'; }
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function scrub(text, secret) { return (secret && secret.length >= 6) ? String(text).split(secret).join('[REDACTED]') : String(text); }
function extractErr(raw, status, key) {
  try {
    const d = JSON.parse(raw);
    const m = d?.error?.message || d?.message;
    if (m) return `Ошибка модели (HTTP ${status}): ${scrub(m, key)}`;
  } catch {}
  return `Ошибка модели (HTTP ${status})`;
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}
