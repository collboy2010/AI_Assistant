/* ══════════════════════════════════════════════════════════════
   AI Chat Overlay — Chat Logic
   ══════════════════════════════════════════════════════════════ */

/* ── State ────────────────────────────────────────────────── */
let providerKeys = { gemini: '', openai: '', anthropic: '', deepseek: '', custom: '' };
let customKeys = {};             // { [urlKey]: apiKey } — отдельный ключ для каждого кастомного сервера
let selectedKey = '';            // уникальный ключ выбранной модели (provider|url|id)
let opacity = 70;
let uiScale = 100;
let messages = [];
let pendingAttachments = [];     // вложения, ожидающие отправки
let isLoading = false;
let currentTheme = 'graphite';
let customAccentColor = null;    // { accent, accentHover, accentText }
let currentStreamId = null;
let currentAiMsgId = null;
let stickToBottom = true;

let betaState = {
  enabled: false,
  models: [],
  notice: '',
  quota: null,
  requireCode: false,
  connecting: false,
  error: '',
};

const PROVIDER_TITLES = {
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  deepseek: 'DeepSeek',
  custom: 'Кастомные',
  beta: 'Тестовый режим (Beta)',
};

const LIMITS = {
  count: 10,
  textBytes: 512 * 1024,
  imageBytes: 25 * 1024 * 1024,
  pdfBytes: 15 * 1024 * 1024,
  storedTextChars: 64000,
};

const TEXT_EXTS = new Set((
  'txt md markdown json jsonc json5 js mjs cjs ts tsx jsx py pyw java kt kts c h cpp hpp cc cxx cs go rs rb php swift ' +
  'scala lua r sql sh bash zsh fish bat cmd ps1 psm1 html htm css scss sass less xml yaml yml toml ini cfg conf env log ' +
  'csv tsv svg vue svelte dart gradle properties gitignore dockerfile makefile tex rst srt vtt asm s pl pm hs ex exs erl ' +
  'clj elm fs fsx groovy jl nim zig v sol proto graphql gql lock'
).split(' '));

/* ── Utils ────────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);

function uid(prefix = 'id') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeBase64(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    if (input === '(image)' || input.trim() === '') return null;
    return input.replace(/^data:[^;]+;base64,/, '').trim();
  }
  if (typeof input === 'object') {
    if (input.base64) return normalizeBase64(input.base64);
    if (input.dataUrl) return normalizeBase64(input.dataUrl);
    if (input.data) return normalizeBase64(input.data);
  }
  return null;
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} КБ`;
  return `${(n / 1024 / 1024).toFixed(1)} МБ`;
}

function urlKey(u) {
  return String(u || '').trim().replace(/\/+$/, '').toLowerCase();
}

function fileExt(name) {
  const n = String(name || '').toLowerCase();
  const i = n.lastIndexOf('.');
  return i >= 0 ? n.slice(i + 1) : n;
}

let toastTimer = null;
function showToast(text, type = 'info') {
  let el = $('app-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'app-toast';
    document.querySelector('.app-container').appendChild(el);
  }
  el.className = `app-toast ${type}`;
  el.textContent = text;
  clearTimeout(toastTimer);
  requestAnimationFrame(() => el.classList.add('visible'));
  toastTimer = setTimeout(() => el.classList.remove('visible'), type === 'error' ? 4200 : 2600);
}

/* ── Thoughts (<think>) ───────────────────────────────────── */
function extractThoughts(rawText) {
  if (!rawText) return { cleanText: '', thought: '', isThinking: false };
  let isThinking = false;
  const thoughts = [];
  let cleanText = rawText.replace(/<think>([\s\S]*?)<\/think>/gi, (_, th) => {
    if (th.trim()) thoughts.push(th.trim());
    return '';
  });
  const openMatch = cleanText.match(/<think>([\s\S]*)$/i);
  if (openMatch) {
    if (openMatch[1].trim()) thoughts.push(openMatch[1].trim());
    cleanText = cleanText.slice(0, openMatch.index);
    isThinking = true;
  }
  return { cleanText: cleanText.trim(), thought: thoughts.join('\n\n---\n\n').trim(), isThinking };
}

function updateAiMessageElement(div, rawText, isStreaming) {
  if (!div) return;
  const { cleanText, thought, isThinking } = extractThoughts(rawText);
  div.dataset.cleanText = cleanText;

  const textDiv = div.querySelector('.message-text');
  if (textDiv) {
    if (isStreaming) {
      if (cleanText) textDiv.innerHTML = renderMd(cleanText) + '<span class="streaming-cursor"></span>';
      else if (isThinking || thought) textDiv.innerHTML = '<span class="thinking-label">Модель думает...</span><span class="streaming-cursor"></span>';
      else textDiv.innerHTML = '<span class="streaming-cursor"></span>';
    } else if (cleanText) {
      textDiv.innerHTML = renderMd(cleanText);
    } else if (thought) {
      textDiv.innerHTML = '<span class="thinking-label" style="opacity:0.6;">(Ответ состоит только из размышлений)</span>';
    } else {
      textDiv.innerHTML = '';
    }
  }

  let thoughtBtn = div.querySelector('.msg-thought-btn');
  let popover = div.querySelector('.msg-thought-popover');

  if (thought || isThinking) {
    if (!thoughtBtn) {
      thoughtBtn = document.createElement('button');
      thoughtBtn.className = 'msg-thought-btn';
      thoughtBtn.textContent = '?';

      popover = document.createElement('div');
      popover.className = 'msg-thought-popover hidden';
      popover.innerHTML = `
        <div class="thought-popover-header">
          <span class="thought-popover-title">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
            <span class="thought-popover-title-text">Ход мыслей</span>
          </span>
          <button class="thought-popover-close" title="Закрыть">✕</button>
        </div>
        <div class="thought-popover-body"></div>`;

      thoughtBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = popover.classList.contains('hidden');
        document.querySelectorAll('.msg-thought-popover:not(.hidden)').forEach(p => {
          p.classList.add('hidden');
          p.parentElement?.querySelector('.msg-thought-btn')?.classList.remove('has-open-popover');
        });
        if (willOpen) {
          popover.classList.remove('hidden');
          thoughtBtn.classList.add('has-open-popover');
        }
      });
      popover.querySelector('.thought-popover-close')?.addEventListener('click', (e) => {
        e.stopPropagation();
        popover.classList.add('hidden');
        thoughtBtn.classList.remove('has-open-popover');
      });
      div.appendChild(thoughtBtn);
      div.appendChild(popover);
    }

    const titleText = popover.querySelector('.thought-popover-title-text');
    if (isThinking && isStreaming) {
      thoughtBtn.classList.add('is-thinking');
      thoughtBtn.title = 'Модель думает... (нажмите, чтобы посмотреть ход мыслей)';
      if (titleText) titleText.textContent = 'Модель размышляет...';
    } else {
      thoughtBtn.classList.remove('is-thinking');
      thoughtBtn.title = 'Ход мыслей модели';
      if (titleText) titleText.textContent = 'Ход мыслей';
    }
    const bodyEl = popover.querySelector('.thought-popover-body');
    if (bodyEl) {
      bodyEl.textContent = thought;
      if (isStreaming) bodyEl.scrollTop = bodyEl.scrollHeight;
    }
  } else {
    thoughtBtn?.remove();
    popover?.remove();
  }
}

/* ── Themes ───────────────────────────────────────────────── */
const THEMES = {
  graphite: {
    name: 'Графит', bg: [26,26,26], bgElevated: [34,34,34], bgHover: [42,42,42],
    border: '#3a3a3a', borderFocus: '#555555', text: '#e0e0e0', textDim: '#999999',
    textMuted: '#555555', accent: '#d4a017', accentHover: '#e0b030', accentText: '#111111',
    danger: '#cc3333', dangerHover: '#dd4444', logoBg: '#333333', strong: '#ffffff',
  },
  cobalt: {
    name: 'Кобальт', bg: [13,17,23], bgElevated: [22,27,34], bgHover: [30,37,48],
    border: '#30363d', borderFocus: '#484f58', text: '#d2d9e0', textDim: '#8b949e',
    textMuted: '#484f58', accent: '#58a6ff', accentHover: '#79b8ff', accentText: '#0d1117',
    danger: '#f85149', dangerHover: '#ff6a5f', logoBg: '#21262d', strong: '#ffffff',
  },
  ember: {
    name: 'Уголь', bg: [22,18,16], bgElevated: [32,26,22], bgHover: [44,36,30],
    border: '#3d3028', borderFocus: '#5a4a3c', text: '#e8ddd4', textDim: '#a0897a',
    textMuted: '#5a4a3c', accent: '#ef6040', accentHover: '#ff7855', accentText: '#1a1210',
    danger: '#ef4444', dangerHover: '#f87171', logoBg: '#2a2220', strong: '#ffffff',
  },
  'graphite-light': {
    name: 'Графит Light', bg: [245,245,245], bgElevated: [255,255,255], bgHover: [232,232,232],
    border: '#d0d0d0', borderFocus: '#aaaaaa', text: '#1a1a1a', textDim: '#666666',
    textMuted: '#aaaaaa', accent: '#c49010', accentHover: '#b08008', accentText: '#ffffff',
    danger: '#cc3333', dangerHover: '#bb2222', logoBg: '#f0f0f0', strong: '#000000',
  },
  'cobalt-light': {
    name: 'Кобальт Light', bg: [244,248,252], bgElevated: [255,255,255], bgHover: [228,238,248],
    border: '#c0d0e0', borderFocus: '#8ba5bd', text: '#0d1117', textDim: '#57606a',
    textMuted: '#8b949e', accent: '#0969da', accentHover: '#0757b5', accentText: '#ffffff',
    danger: '#cf222e', dangerHover: '#a40e26', logoBg: '#f0f5fa', strong: '#000000',
  },
  'ember-light': {
    name: 'Уголь Light', bg: [252,248,245], bgElevated: [255,255,255], bgHover: [242,234,228],
    border: '#d8ccc4', borderFocus: '#b09888', text: '#1a1210', textDim: '#6d5c50',
    textMuted: '#a09080', accent: '#d84828', accentHover: '#c03c20', accentText: '#ffffff',
    danger: '#cf222e', dangerHover: '#a40e26', logoBg: '#faf5f2', strong: '#000000',
  },
};

/* ── DOM refs ─────────────────────────────────────────────── */
const profileView = $('profile-view'), settingsView = $('settings-view'), chatView = $('chat-view'), modelsView = $('models-view');
const settingsBackBtn = $('settings-back-btn');
const sidebarToggleBtn = $('sidebar-toggle-btn'), chatSidebar = $('chat-sidebar');
const sidebarNewChatBtn = $('sidebar-new-chat-btn'), sidebarSearchInput = $('sidebar-search-input');
const sidebarChatsList = $('sidebar-chats-list');
const modelSelect = $('model-select'), chatArea = $('chat-area');
const messageInput = $('message-input'), sendBtn = $('send-btn');
const screenshotBtn = $('screenshot-btn');
const closeBtn = $('close-btn'), settingsBtn = $('settings-btn'), profileBtn = $('profile-btn');
const opacitySlider = $('opacity-slider'), opacityVal = $('opacity-val');
const scaleDown = $('scale-down'), scaleUp = $('scale-up'), scaleVal = $('scale-val');
const themePicker = $('theme-picker');

/* ── Chats storage ────────────────────────────────────────── */
let currentChatId = uid('chat');
let currentChatTitle = 'Новый чат';
let currentChatCreatedAt = new Date().toISOString();
let localChats = [];
try { localChats = JSON.parse(localStorage.getItem('overlay_saved_chats') || '[]'); } catch { localChats = []; }
if (!Array.isArray(localChats)) localChats = [];

function saveLocalChats() {
  try {
    localStorage.setItem('overlay_saved_chats', JSON.stringify(localChats));
  } catch (e) {
    if (e.name === 'QuotaExceededError' || e.code === 22) {
      // Освобождаем место: убираем содержимое файлов в старых диалогах
      localChats.slice(5).forEach(c => (c.messages || []).forEach(m => {
        (m.attachments || []).forEach(a => { if (a.text) { delete a.text; a.stripped = true; } });
      }));
      if (localChats.length > 50) localChats = localChats.slice(0, 50);
      try { localStorage.setItem('overlay_saved_chats', JSON.stringify(localChats)); }
      catch { showToast('Недостаточно места для сохранения истории', 'error'); }
    }
  }
}

/* ── Message helpers ──────────────────────────────────────── */
function getMsgText(m) {
  if (!m) return '';
  if (m.role === 'model') {
    if (Array.isArray(m.variants) && m.variants.length) return m.variants[m.activeVariant || 0] ?? '';
    return m.parts?.find(p => typeof p.text === 'string')?.text || m.text || m.content || '';
  }
  return m.parts?.find(p => typeof p.text === 'string')?.text || m.text || '';
}

function setAiText(m, text) {
  m.parts = [{ text }];
  if (!Array.isArray(m.variants) || !m.variants.length) { m.variants = [text]; m.activeVariant = 0; }
  else m.variants[m.activeVariant || 0] = text;
}

function getMsgAttachments(m) {
  if (Array.isArray(m.attachments)) return m.attachments;
  // Совместимость со старым форматом (m.image / parts.inlineData)
  const out = [];
  const inline = m.parts?.find(p => p && p.inlineData);
  const b64 = normalizeBase64(m.image) || normalizeBase64(inline?.inlineData?.data);
  if (b64) out.push({ kind: 'image', name: 'image.png', mime: inline?.inlineData?.mimeType || 'image/png', data: b64 });
  else if (inline) out.push({ kind: 'image', name: 'изображение', mime: 'image/png', data: null, stripped: true });
  return out;
}

function serializeMsg(m) {
  const out = { role: m.role, id: m.id, parts: [{ text: getMsgText(m) }] };
  if (m.role === 'model') { out.variants = m.variants; out.activeVariant = m.activeVariant; }
  const atts = getMsgAttachments(m);
  if (atts.length) {
    out.attachments = atts.map(a => {
      const s = { kind: a.kind, name: a.name, mime: a.mime, size: a.size, data: null };
      if (typeof a.text === 'string' && a.text.length <= LIMITS.storedTextChars) s.text = a.text;
      else s.stripped = true;
      return s;
    });
  }
  return out;
}

/* ── Init ─────────────────────────────────────────────────── */
async function init() {
  localStorage.removeItem('overlay_trial_tokens'); // старый фейковый счётчик

  const config = await window.api.getConfig();
  opacity = config.opacity ?? 70; applyOpacity(opacity);
  opacitySlider.value = opacity; opacityVal.textContent = opacity + '%';
  currentTheme = THEMES[config.theme] ? config.theme : 'graphite'; applyTheme(currentTheme, false);
  uiScale = config.uiScale ?? 100; applyScale(uiScale); scaleVal.textContent = uiScale + '%';

  providerKeys.gemini = config.geminiKey !== undefined ? (config.geminiKey || '') : (config.apiKey || '');
  providerKeys.openai = config.openaiKey ?? '';
  providerKeys.anthropic = config.anthropicKey ?? '';
  providerKeys.deepseek = config.deepseekKey ?? '';
  providerKeys.custom = config.customKey ?? '';
  customKeys = (config.customKeys && typeof config.customKeys === 'object') ? { ...config.customKeys } : {};

  // Beta
  betaState.enabled = Boolean(config.betaEnabled);
  betaState.models = Array.isArray(config.betaModels) ? config.betaModels : [];
  betaState.notice = config.betaNotice || '';
  if ($('beta-code-input')) $('beta-code-input').value = config.betaCode || '';
  if (config.betaCode) betaState.requireCode = true;

  if (localStorage.getItem('overlay_sidebar_collapsed') === 'true') chatSidebar?.classList.add('collapsed');
  if (config.customAccent) {
    customAccentColor = { accent: config.customAccent, accentHover: config.customAccentHover || config.customAccent, accentText: config.customAccentText || '#ffffff' };
    applyTheme(currentTheme, false);
  }
  initColorPicker();
  initMascot(config.mascotAnimation !== false, Boolean(config.desktopMascot), config.desktopMascotSize ?? 96);
  initAutoStart(config.autoStart !== false);
  renderSidebarHistory();
  initHotkeySettings(config.hotkey);

  // Миграция моделей из старого конфига
  const existingModels = getModels();
  if (existingModels.length === 0) {
    if (config.customModel) {
      existingModels.push({
        id: config.customModel, name: config.customModel, provider: 'custom',
        customProviderName: 'Custom', baseUrl: config.customUrl || 'http://localhost:11434/v1',
      });
    }
    if (config.model && config.model !== config.customModel && config.provider && config.provider !== 'custom' && config.provider !== 'beta') {
      existingModels.push({ id: config.model, name: config.model, provider: config.provider });
    }
    if (existingModels.length > 0) saveModels(existingModels);
  }

  let target = config.modelKey || '';
  if (!target && config.model) {
    const found = getAllModels().find(m => m.id === config.model && (!config.provider || m.provider === config.provider));
    if (found) target = modelKey(found);
  }
  populateModels(target);
  renderBetaUI();
  showChat();

  try {
    const info = await window.api.getAppInfo();
    if (info?.version) $('app-version-label').textContent = `AI Overlay v${info.version}`;
  } catch {}

  // Тихо обновляем список бета-моделей и лимиты
  if (betaState.enabled) connectBeta({ activate: false, silent: true });
}

/* ── Appearance ───────────────────────────────────────────── */
function applyOpacity(val) {
  const t = THEMES[currentTheme] || THEMES.graphite; const a = val / 100;
  const [r,g,b] = t.bg, [er,eg,eb] = t.bgElevated, [hr,hg,hb] = t.bgHover;
  const root = document.documentElement.style;
  root.setProperty('--bg', `rgba(${r},${g},${b},${a})`);
  root.setProperty('--bg-elevated', `rgba(${er},${eg},${eb},${Math.min(a+0.05,1)})`);
  root.setProperty('--bg-hover', `rgba(${hr},${hg},${hb},${Math.min(a+0.08,1)})`);
  root.setProperty('--bg-input', `rgba(${r},${g},${b},${a})`);
  root.setProperty('--bg-solid', `rgb(${er},${eg},${eb})`);
  root.setProperty('--bg-solid-header', `rgb(${hr},${hg},${hb})`);
}

function applyTheme(name, save = true) {
  const t = THEMES[name]; if (!t) return; currentTheme = name;
  const root = document.documentElement.style;
  root.setProperty('--border', t.border); root.setProperty('--border-focus', t.borderFocus);
  root.setProperty('--text', t.text); root.setProperty('--text-dim', t.textDim);
  root.setProperty('--text-muted', t.textMuted); root.setProperty('--accent', t.accent);
  root.setProperty('--accent-hover', t.accentHover); root.setProperty('--accent-text', t.accentText);
  root.setProperty('--danger', t.danger); root.setProperty('--danger-hover', t.dangerHover);
  root.setProperty('--logo-bg', t.logoBg); root.setProperty('--logo-border', t.border);
  root.setProperty('--text-strong', t.strong);
  document.documentElement.dataset.themeMode = name.endsWith('-light') ? 'light' : 'dark';
  applyOpacity(opacity);
  if (customAccentColor) {
    root.setProperty('--accent', customAccentColor.accent);
    root.setProperty('--accent-hover', customAccentColor.accentHover);
    root.setProperty('--accent-text', customAccentColor.accentText);
  }
  const ind = $('custom-color-indicator');
  if (ind) ind.style.background = customAccentColor?.accent || t.accent;
  document.querySelectorAll('.theme-section .theme-swatch').forEach(btn => btn.classList.toggle('active', btn.dataset.theme === name));
  if (save) window.api.saveConfig({ theme: name });
}
document.querySelector('.theme-section')?.addEventListener('click', (e) => {
  const s = e.target.closest('.theme-swatch'); if (s) applyTheme(s.dataset.theme);
});

function applyScale(val) { window.api.setZoomFactor(val / 100); window.api.setWindowScale(val); }
function changeScale(delta) {
  uiScale = Math.min(150, Math.max(70, uiScale + delta));
  scaleVal.textContent = uiScale + '%';
  applyScale(uiScale);
  window.api.saveConfig({ uiScale });
}
scaleDown.addEventListener('click', () => changeScale(-10));
scaleUp.addEventListener('click', () => changeScale(10));
opacitySlider.addEventListener('input', () => { opacity = parseInt(opacitySlider.value, 10); opacityVal.textContent = opacity + '%'; applyOpacity(opacity); });
opacitySlider.addEventListener('change', () => window.api.saveConfig({ opacity }));

/* ── Views ────────────────────────────────────────────────── */
function hideAllViews() {
  profileView.classList.add('hidden');
  settingsView.classList.add('hidden');
  chatView.classList.add('hidden');
  modelsView.classList.add('hidden');
}
function showProfile() { hideAllViews(); profileView.classList.remove('hidden'); renderBetaUI(); }
function showSettings() { hideAllViews(); settingsView.classList.remove('hidden'); }
function showModels() {
  hideAllViews();
  modelsView.classList.remove('hidden');
  cancelEditModel();
  renderModelsList();
}
function showChat() {
  hideAllViews();
  chatView.classList.remove('hidden');
  messageInput.focus();
}

/* ══════════════════════════════════════════════════════════════
   MODELS
   ══════════════════════════════════════════════════════════════ */
let editingModelKey = null;

function modelKey(m) {
  return [m.provider, m.provider === 'custom' ? urlKey(m.baseUrl) : '', m.id].join('|');
}

function getModels() {
  try {
    const l = JSON.parse(localStorage.getItem('overlay_models') || '[]');
    return Array.isArray(l) ? l.filter(m => m && m.id && m.provider && m.provider !== 'beta') : [];
  } catch {
    return [];
  }
}

function saveModels(list) {
  localStorage.setItem('overlay_models', JSON.stringify(list));
}

function getBetaModels() {
  if (!betaState.enabled) return [];
  return betaState.models.map(b => ({
    id: b.id, name: b.label || b.id, provider: 'beta', beta: true,
    vision: Boolean(b.vision), files: Boolean(b.files), description: b.description || '',
  }));
}

function getAllModels() {
  return [...getBetaModels(), ...getModels()];
}

function getSelectedModel() {
  return getAllModels().find(m => modelKey(m) === selectedKey) || null;
}

function providerLabel(m) {
  if (m.provider === 'custom') return (m.customProviderName || '').trim() || 'Кастомные';
  return PROVIDER_TITLES[m.provider] || m.provider;
}

function selectModel(key, save = true) {
  selectedKey = key;
  if (modelSelect.value !== key) modelSelect.value = key;
  updateBetaIndicators();
  if (save) {
    const m = getSelectedModel();
    window.api.saveConfig({ modelKey: key, model: m?.id || '', provider: m?.provider || '' });
  }
}

function populateModels(targetKey = null) {
  const prevKey = selectedKey;
  modelSelect.innerHTML = '';
  const all = getAllModels();
  if (all.length === 0) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'Нет моделей';
    modelSelect.appendChild(o);
    selectedKey = '';
    updateBetaIndicators();
    return;
  }

  const groups = new Map();
  for (const m of all) {
    const g = m.beta ? '🧪 Тестовый режим (Beta)' : providerLabel(m);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(m);
  }
  for (const [label, items] of groups) {
    const og = document.createElement('optgroup');
    og.label = label;
    for (const m of items) {
      const o = document.createElement('option');
      o.value = modelKey(m);
      o.textContent = m.beta ? m.name : m.id;
      if (m.description) o.title = m.description;
      og.appendChild(o);
    }
    modelSelect.appendChild(og);
  }

  const keys = all.map(modelKey);
  if (targetKey && keys.includes(targetKey)) selectedKey = targetKey;
  else if (!keys.includes(selectedKey)) selectedKey = keys[0];
  selectModel(selectedKey, selectedKey !== prevKey);
}

modelSelect.addEventListener('change', () => {
  selectModel(modelSelect.value);
  if (!modelsView.classList.contains('hidden')) renderModelsList();
});

function addModel(obj) {
  const list = getModels();
  const key = modelKey(obj);
  if (list.find(m => modelKey(m) === key)) { showToast('Такая модель уже есть в списке'); return; }
  list.push(obj);
  saveModels(list);
  populateModels(key);
  renderModelsList();
}

function removeModel(key) {
  const list = getModels().filter(m => modelKey(m) !== key);
  saveModels(list);
  populateModels(selectedKey === key ? null : selectedKey);
  renderModelsList();
  if (editingModelKey === key) cancelEditModel();
}

function getStoredKey(provider, baseUrl) {
  if (provider === 'custom') {
    const k = urlKey(baseUrl);
    if (k && Object.prototype.hasOwnProperty.call(customKeys, k)) return customKeys[k] || '';
    return providerKeys.custom || '';
  }
  return providerKeys[provider] || '';
}

function hasKeyFor(m) {
  if (!m) return false;
  if (m.provider === 'beta' || m.provider === 'custom') return true;
  return Boolean(providerKeys[m.provider]);
}

function updateModelProviderFields(provider) {
  const links = {
    gemini: ['https://aistudio.google.com/apikey', 'Получить ключ Gemini →', 'AIzaSy...'],
    openai: ['https://platform.openai.com/api-keys', 'Получить ключ OpenAI →', 'sk-...'],
    anthropic: ['https://console.anthropic.com/', 'Получить ключ Anthropic →', 'sk-ant-...'],
    deepseek: ['https://platform.deepseek.com/', 'Получить ключ DeepSeek →', 'sk-...'],
  };
  const isCustom = provider === 'custom';
  $('om-custom-group-field')?.classList.toggle('hidden', !isCustom);
  $('om-url-field')?.classList.toggle('hidden', !isCustom);

  const keyInput = $('om-api-key');
  const link = $('om-get-key-link');
  if (!keyInput) return;
  if (isCustom) {
    keyInput.placeholder = 'API Ключ (необязательно)';
    keyInput.value = getStoredKey('custom', $('om-url')?.value || '');
    link?.classList.add('hidden');
  } else {
    const [href, text, ph] = links[provider] || links.gemini;
    keyInput.placeholder = ph;
    keyInput.value = providerKeys[provider] || '';
    if (link) {
      link.textContent = text;
      link.classList.remove('hidden');
      link.onclick = (e) => { e.preventDefault(); window.api.openExternal(href); };
    }
  }
}
$('om-provider')?.addEventListener('change', () => updateModelProviderFields($('om-provider').value));
$('om-url')?.addEventListener('change', () => {
  if ($('om-provider')?.value === 'custom') $('om-api-key').value = getStoredKey('custom', $('om-url').value);
});

function startEditModel(m) {
  editingModelKey = modelKey(m);
  $('models-form-title').textContent = 'Редактировать модель';
  $('om-id').value = m.id;
  $('om-provider').value = m.provider;
  $('om-custom-provider').value = m.customProviderName || '';
  $('om-url').value = m.baseUrl || '';
  updateModelProviderFields(m.provider);
  $('om-save-btn').textContent = 'Сохранить';
  $('om-cancel-edit-btn')?.classList.remove('hidden');
  $('om-id')?.focus();
}

function cancelEditModel() {
  editingModelKey = null;
  $('models-form-title').textContent = 'Добавить модель';
  $('om-id').value = ''; $('om-id').style.borderColor = '';
  $('om-custom-provider').value = '';
  $('om-url').value = '';
  $('om-save-btn').textContent = 'Добавить модель';
  $('om-cancel-edit-btn')?.classList.add('hidden');
  updateModelProviderFields($('om-provider')?.value || 'gemini');
}

function renderModelsList() {
  const container = $('models-list');
  if (!container) return;
  const models = getAllModels();
  if (models.length === 0) {
    container.innerHTML = '<div class="models-empty">Нет добавленных моделей.<br>Добавьте модель через форму слева<br>или включите тестовый режим в профиле.</div>';
    return;
  }

  const groups = new Map();
  for (const m of models) {
    const gk = m.beta ? 'beta' : (m.provider === 'custom' ? 'custom_' + providerLabel(m).toLowerCase() : m.provider);
    if (!groups.has(gk)) groups.set(gk, { title: m.beta ? PROVIDER_TITLES.beta : providerLabel(m), beta: !!m.beta, items: [] });
    groups.get(gk).items.push(m);
  }

  container.innerHTML = '';
  for (const group of groups.values()) {
    const section = document.createElement('div');
    section.className = 'models-group' + (group.beta ? ' is-beta' : '');
    section.innerHTML = `
      <div class="models-group-header">
        <span class="models-group-title">${esc(group.title)}</span>
        <span class="models-group-badge">${group.items.length}</span>
      </div>`;
    const items = document.createElement('div');
    items.className = 'models-group-items';

    for (const m of group.items) {
      const key = modelKey(m);
      const row = document.createElement('div');
      row.className = 'model-item' + (key === selectedKey ? ' active' : '');
      const meta = m.beta
        ? [m.vision ? 'фото' : '', m.files ? 'PDF' : '', 'только чтение'].filter(Boolean).join(' · ')
        : (m.baseUrl || (hasKeyFor(m) ? '' : 'нет API-ключа'));
      row.innerHTML = `
        <div class="model-item-info">
          <div class="model-item-name">${esc(m.beta ? m.name : m.id)}</div>
          ${meta ? `<div class="model-item-meta">${esc(meta)}</div>` : ''}
        </div>
        ${m.beta ? '' : `
        <div class="model-item-actions">
          <button class="model-item-btn model-item-edit" title="Редактировать">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
          </button>
          <button class="model-item-btn model-item-del" title="Удалить">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
          </button>
        </div>`}`;

      row.addEventListener('click', (e) => {
        if (e.target.closest('.model-item-actions')) return;
        selectModel(key);
        renderModelsList();
      });
      row.querySelector('.model-item-edit')?.addEventListener('click', (e) => { e.stopPropagation(); startEditModel(m); });
      row.querySelector('.model-item-del')?.addEventListener('click', (e) => { e.stopPropagation(); promptDeleteModel(m); });
      items.appendChild(row);
    }
    section.appendChild(items);
    container.appendChild(section);
  }
}

$('om-save-btn')?.addEventListener('click', async () => {
  const provider = $('om-provider')?.value || 'gemini';
  const id = $('om-id')?.value.trim();
  const key = $('om-api-key')?.value.trim() || '';
  const customProviderName = $('om-custom-provider')?.value.trim() || undefined;
  let url = $('om-url')?.value.trim() || undefined;

  if (!id) {
    $('om-id').style.borderColor = '#f87171';
    setTimeout(() => { if ($('om-id')) $('om-id').style.borderColor = ''; }, 1200);
    return;
  }
  if (provider === 'custom' && !url) url = 'http://localhost:11434/v1';

  if (provider === 'custom') {
    customKeys[urlKey(url)] = key;
    await window.api.saveConfig({ customKeys, customUrl: url });
  } else {
    providerKeys[provider] = key;
    await window.api.saveConfig({ [`${provider}Key`]: key });
  }

  const modelData = {
    id,
    name: id,
    provider,
    customProviderName: provider === 'custom' ? customProviderName : undefined,
    baseUrl: provider === 'custom' ? url : undefined,
  };
  const newKey = modelKey(modelData);

  if (editingModelKey) {
    const list = getModels();
    const idx = list.findIndex(m => modelKey(m) === editingModelKey);
    if (list.some((m, i) => i !== idx && modelKey(m) === newKey)) { showToast('Такая модель уже есть в списке'); return; }
    if (idx >= 0) list[idx] = modelData; else list.push(modelData);
    saveModels(list);
    const wasSelected = selectedKey === editingModelKey;
    cancelEditModel();
    populateModels(wasSelected ? newKey : selectedKey);
    renderModelsList();
  } else {
    addModel(modelData);
    cancelEditModel();
  }
});
$('om-cancel-edit-btn')?.addEventListener('click', cancelEditModel);
$('om-id')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('om-save-btn')?.click(); }
});
$('om-api-key')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && $('om-id')?.value.trim()) { e.preventDefault(); $('om-save-btn')?.click(); }
});

/* ══════════════════════════════════════════════════════════════
   BETA (ТЕСТОВЫЙ РЕЖИМ)
   ══════════════════════════════════════════════════════════════ */
function updateBetaIndicators() {
  const m = getSelectedModel();
  const isBeta = Boolean(m?.beta);
  $('header-beta-badge')?.classList.toggle('hidden', !isBeta);
  modelSelect.classList.toggle('is-beta', isBeta);
}

function applyBetaQuota(q) {
  if (!q || typeof q !== 'object') return;
  betaState.quota = q;
  renderBetaUI();
}

function renderBetaUI() {
  const s = betaState;
  const status = $('beta-status');
  if (status) {
    let text = 'Выключен', cls = 'off';
    if (s.connecting) { text = 'Подключение…'; cls = 'pending'; }
    else if (s.enabled && s.error) { text = 'Ошибка'; cls = 'error'; }
    else if (s.enabled) { text = 'Активен'; cls = 'on'; }
    status.textContent = text;
    status.className = `beta-status ${cls}`;
  }

  $('beta-code-row')?.classList.toggle('hidden', s.enabled && !s.error);

  const activateBtn = $('beta-activate-btn');
  if (activateBtn) {
    activateBtn.classList.toggle('hidden', s.enabled);
    activateBtn.classList.toggle('loading', s.connecting);
    activateBtn.textContent = s.connecting && !s.enabled ? 'Подключение…' : 'Активировать тестовый режим';
  }
  $('beta-refresh-btn')?.classList.toggle('hidden', !s.enabled);
  $('beta-refresh-btn')?.classList.toggle('loading', s.connecting);
  $('beta-disable-btn')?.classList.toggle('hidden', !s.enabled);

  const err = $('beta-error');
  if (err) { err.textContent = s.error || ''; err.classList.toggle('hidden', !s.error); }

  const notice = $('beta-notice');
  if (notice) { notice.textContent = s.enabled ? (s.notice || '') : ''; notice.classList.toggle('hidden', !(s.enabled && s.notice)); }

  const list = $('beta-models');
  if (list) {
    if (s.enabled && s.models.length) {
      list.innerHTML = '<div class="beta-models-title">Доступные модели</div>' + s.models.map(m => `
        <div class="beta-model-chip" title="${esc(m.description || '')}">
          <span>${esc(m.label || m.id)}</span>
          ${m.vision ? '<span class="beta-cap">фото</span>' : ''}${m.files ? '<span class="beta-cap">PDF</span>' : ''}
        </div>`).join('');
      list.classList.remove('hidden');
    } else {
      list.classList.add('hidden');
    }
  }

  const q = s.quota;
  const quotaBox = $('beta-quota');
  if (quotaBox) {
    const show = s.enabled && q && Number(q.limit) > 0;
    quotaBox.classList.toggle('hidden', !show);
    if (show) {
      const used = Math.max(0, Number(q.used) || 0);
      const limit = Number(q.limit);
      const left = Math.max(0, limit - used);
      const pct = Math.max(0, Math.min(100, (left / limit) * 100));
      const color = pct > 40 ? '#22c55e' : pct > 10 ? '#eab308' : '#ef4444';
      $('beta-quota-text').textContent = `${used.toLocaleString('ru-RU')} / ${limit.toLocaleString('ru-RU')}`;
      const bar = $('beta-quota-bar');
      bar.style.width = pct + '%';
      bar.style.background = color;
      let hint = `Осталось ${left.toLocaleString('ru-RU')} токенов`;
      if (q.resetAt) {
        const d = new Date(q.resetAt);
        if (!isNaN(d)) hint += ` · сброс ${d.toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
      }
      $('beta-quota-hint').textContent = hint;
    }
  }
}

async function connectBeta({ activate = false, silent = false } = {}) {
  if (betaState.connecting) return;
  betaState.connecting = true;
  if (!silent) betaState.error = '';
  renderBetaUI();

  let res;
  try {
    res = await window.api.betaConnect({
      code: $('beta-code-input')?.value ?? '',
    });
  } catch (e) {
    res = { success: false, error: e.message };
  }
  betaState.connecting = false;

  if (res.success) {
    betaState.error = '';
    betaState.models = res.models || [];
    betaState.notice = res.notice || '';
    betaState.requireCode = Boolean(res.requireCode);
    if (res.quota) betaState.quota = res.quota;

    if (activate) {
      if (!betaState.models.length) {
        betaState.error = 'На сервере нет доступных моделей.';
      } else {
        betaState.enabled = true;
        await window.api.saveConfig({ betaEnabled: true });
        populateModels(modelKey({ provider: 'beta', id: betaState.models[0].id }));
        showToast('Тестовый режим активирован', 'ok');
      }
    } else {
      populateModels(selectedKey);
    }
  } else {
    betaState.error = res.error || 'Не удалось подключиться к серверу тестового режима';
    if (res.requireCode) betaState.requireCode = true;
    if (res.quota) betaState.quota = res.quota;
    if (!silent && activate) showToast(betaState.error, 'error');
  }
  renderBetaUI();
  if (!modelsView.classList.contains('hidden')) renderModelsList();
}

let betaDisclaimerAck = false;

async function disableBeta() {
  betaState.enabled = false;
  betaState.error = '';
  betaDisclaimerAck = false;
  await window.api.saveConfig({ betaEnabled: false });
  populateModels(selectedKey);
  renderBetaUI();
  showToast('Тестовый режим отключён');
}

function openBetaDisclaimer() {
  const check = $('beta-disclaimer-check');
  if (check) check.checked = false;
  $('beta-disclaimer-accept').disabled = true;
  $('beta-disclaimer-modal')?.classList.remove('hidden');
}
function closeBetaDisclaimer() { $('beta-disclaimer-modal')?.classList.add('hidden'); }

function requestBetaActivation() {
  if (betaDisclaimerAck && betaState.requireCode) {
    connectBeta({ activate: true });
    return;
  }
  openBetaDisclaimer();
}

$('beta-activate-btn')?.addEventListener('click', requestBetaActivation);
$('beta-refresh-btn')?.addEventListener('click', () => connectBeta({ activate: false }));
$('beta-disable-btn')?.addEventListener('click', disableBeta);
$('beta-disclaimer-check')?.addEventListener('change', (e) => { $('beta-disclaimer-accept').disabled = !e.target.checked; });
$('beta-disclaimer-cancel')?.addEventListener('click', closeBetaDisclaimer);
$('beta-disclaimer-close')?.addEventListener('click', closeBetaDisclaimer);
$('beta-disclaimer-accept')?.addEventListener('click', async () => {
  if (!$('beta-disclaimer-check')?.checked) return;
  closeBetaDisclaimer();
  betaDisclaimerAck = true;
  await window.api.saveConfig({ betaAccepted: new Date().toISOString() });
  connectBeta({ activate: true });
});
$('beta-code-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); betaState.enabled ? connectBeta() : requestBetaActivation(); }
});

/* ══════════════════════════════════════════════════════════════
   ATTACHMENTS (фото, файлы, скриншоты)
   ══════════════════════════════════════════════════════════════ */
function classifyFile(file) {
  const mime = (file.type || '').toLowerCase();
  const ext = fileExt(file.name);
  if (mime === 'image/svg+xml' || ext === 'svg') return 'text';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) return 'image';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (mime.startsWith('text/') || TEXT_EXTS.has(ext) ||
      ['application/json', 'application/xml', 'application/javascript', 'application/x-sh', 'application/sql'].includes(mime)) return 'text';
  return 'unknown';
}

function readAs(file, method) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error(`Не удалось прочитать «${file.name}»`));
    r[method](file);
  });
}

function looksBinary(text) {
  if (text.includes('\u0000')) return true;
  const sample = text.slice(0, 4000);
  const bad = (sample.match(/\uFFFD/g) || []).length;
  return sample.length > 0 && bad / sample.length > 0.05;
}

async function prepareImage(blob) {
  const okMime = ['image/png', 'image/jpeg', 'image/webp'].includes(blob.type);
  let bitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { throw new Error('Не удалось открыть изображение: формат не поддерживается'); }

  const maxDim = 2048;
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && okMime && blob.size <= 1.5 * 1024 * 1024) {
    bitmap.close?.();
    const dataUrl = await readAs(blob, 'readAsDataURL');
    return { mime: blob.type, data: normalizeBase64(dataUrl), size: blob.size };
  }

  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
  const data = normalizeBase64(dataUrl);
  return { mime: 'image/jpeg', data, size: Math.round(data.length * 0.75) };
}

async function addFiles(fileList, { forceImage = false } = {}) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let added = 0;
  for (const file of files) {
    if (pendingAttachments.length >= LIMITS.count) {
      showToast(`Можно прикрепить не более ${LIMITS.count} вложений`, 'error');
      break;
    }
    try {
      const kind = classifyFile(file);
      if (forceImage && kind !== 'image') throw new Error(`«${file.name}» не является изображением`);

      if (kind === 'image') {
        if (file.size > LIMITS.imageBytes) throw new Error(`Изображение «${file.name}» слишком большое (макс. 25 МБ)`);
        const img = await prepareImage(file);
        let name = file.name || 'image';
        if (img.mime === 'image/jpeg' && !/\.jpe?g$/i.test(name)) name = name.replace(/\.[^.]+$/, '') + '.jpg';
        pendingAttachments.push({ id: uid('att'), kind: 'image', name, ...img });
      } else if (kind === 'pdf') {
        if (file.size > LIMITS.pdfBytes) throw new Error(`PDF «${file.name}» слишком большой (макс. 15 МБ)`);
        const dataUrl = await readAs(file, 'readAsDataURL');
        pendingAttachments.push({ id: uid('att'), kind: 'file', name: file.name, mime: 'application/pdf', data: normalizeBase64(dataUrl), size: file.size });
      } else {
        if (file.size > LIMITS.textBytes) {
          throw new Error(kind === 'text'
            ? `Файл «${file.name}» слишком большой (макс. 512 КБ для текстовых файлов)`
            : `Формат «${file.name}» не поддерживается`);
        }
        const text = await readAs(file, 'readAsText');
        if (looksBinary(text)) {
          throw new Error(`Формат «${file.name}» не поддерживается. Можно прикрепить изображения, PDF и текстовые файлы (код, txt, md, json, csv…)`);
        }
        pendingAttachments.push({ id: uid('att'), kind: 'file', name: file.name, mime: file.type || 'text/plain', text, size: file.size });
      }
      added++;
    } catch (e) {
      showToast(e.message, 'error');
    }
  }
  renderAttachmentsBar();
  if (added) messageInput.focus();
}

function attachmentIconLabel(a) {
  if (a.kind === 'image') return 'IMG';
  const ext = fileExt(a.name);
  return (ext && ext.length <= 4 ? ext : 'FILE').toUpperCase();
}

function renderAttachmentsBar() {
  const bar = $('attachments-bar');
  if (!bar) return;
  if (!pendingAttachments.length) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = '';
  for (const a of pendingAttachments) {
    const chip = document.createElement('div');
    chip.className = 'att-chip';
    if (a.kind === 'image' && a.data) {
      const img = document.createElement('img');
      img.className = 'att-thumb';
      img.src = `data:${a.mime};base64,${a.data}`;
      img.alt = '';
      chip.appendChild(img);
    } else {
      const ic = document.createElement('span');
      ic.className = 'att-icon';
      ic.textContent = attachmentIconLabel(a);
      chip.appendChild(ic);
    }
    const info = document.createElement('div');
    info.className = 'att-info';
    info.innerHTML = `<span class="att-name">${esc(a.name)}</span><span class="att-size">${esc(formatBytes(a.size))}</span>`;
    chip.title = a.name;
    chip.appendChild(info);
    const rm = document.createElement('button');
    rm.className = 'att-remove';
    rm.title = 'Убрать';
    rm.textContent = '✕';
    rm.addEventListener('click', () => {
      pendingAttachments = pendingAttachments.filter(x => x.id !== a.id);
      renderAttachmentsBar();
    });
    chip.appendChild(rm);
    bar.appendChild(chip);
  }
  const count = document.createElement('span');
  count.className = 'att-count';
  count.textContent = `${pendingAttachments.length}/${LIMITS.count}`;
  bar.appendChild(count);
}

$('attach-photo-btn')?.addEventListener('click', () => $('photo-input').click());
$('attach-file-btn')?.addEventListener('click', () => $('file-input').click());
$('photo-input')?.addEventListener('change', async (e) => { await addFiles(e.target.files, { forceImage: true }); e.target.value = ''; });
$('file-input')?.addEventListener('change', async (e) => { await addFiles(e.target.files); e.target.value = ''; });

// Вставка изображений/файлов из буфера обмена
messageInput.addEventListener('paste', (e) => {
  const files = Array.from(e.clipboardData?.files || []);
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});

// Drag & drop
let dragDepth = 0;
function hasFiles(e) { return Array.from(e.dataTransfer?.types || []).includes('Files'); }
document.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  if (!chatView.classList.contains('hidden')) {
    $('drop-overlay')?.classList.remove('hidden');
    setMascotMood('surprised');
  }
});
document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
document.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) {
    $('drop-overlay')?.classList.add('hidden');
    setMascotMood('idle');
  }
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-overlay')?.classList.add('hidden');
  setMascotMood('idle');
  if (!chatView.classList.contains('hidden') && e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

let isTakingScreenshot = false;
screenshotBtn.addEventListener('click', async () => {
  if (isTakingScreenshot) return;
  if (pendingAttachments.length >= LIMITS.count) { showToast(`Можно прикрепить не более ${LIMITS.count} вложений`, 'error'); return; }
  isTakingScreenshot = true;
  try {
    const res = await window.api.takeScreenshot();
    if (!res?.success) { showToast('Не удалось сделать скриншот: ' + (res?.error || 'ошибка'), 'error'); return; }
    const data = normalizeBase64(res.base64);
    if (!data) return;
    pendingAttachments.push({
      id: uid('att'), kind: 'image', name: `screenshot_${new Date().toLocaleTimeString('ru-RU').replace(/:/g, '-')}.jpg`,
      mime: res.mime || 'image/png', data, size: Math.round(data.length * 0.75),
    });
    renderAttachmentsBar();
    messageInput.focus();
  } finally {
    isTakingScreenshot = false;
  }
});

/* ══════════════════════════════════════════════════════════════
   SCROLL
   ══════════════════════════════════════════════════════════════ */
// «Липкий» автоскролл: следуем за текстом, пока пользователь сам не прокрутит вверх.
// Раньше проверка делалась ПОСЛЕ добавления текста, и при быстрой генерации
// большой кусок текста «отрывал» скролл — конец ответа оказывался за краем окна.
chatArea.addEventListener('scroll', () => {
  stickToBottom = chatArea.scrollHeight - chatArea.scrollTop - chatArea.clientHeight < 48;
});
function scrollToBottom() { chatArea.scrollTop = chatArea.scrollHeight; stickToBottom = true; }
function followIfSticky() { if (stickToBottom) chatArea.scrollTop = chatArea.scrollHeight; }

/* ══════════════════════════════════════════════════════════════
   SENDING & STREAMING
   ══════════════════════════════════════════════════════════════ */
function setStreamingState(active, streamId = null, msgId = null) {
  isLoading = active;
  currentStreamId = active ? streamId : null;
  currentAiMsgId = active ? msgId : null;
  sendBtn.classList.toggle('is-streaming', active);
  setMascotMood(active ? 'thinking' : 'idle');
  if (active) {
    sendBtn.title = 'Остановить генерацию';
    sendBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>';
  } else {
    sendBtn.title = 'Отправить (Enter)';
    sendBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>';
  }
}

function validateModelForSend(model, attachments) {
  if (!model) return 'Не выбрана модель. Добавьте модель в менеджере моделей или включите тестовый режим в профиле.';
  if (model.beta) {
    if (!betaState.enabled) return 'Тестовый режим отключён. Включите его в профиле.';
    const hasImg = attachments.some(a => a.kind === 'image' && a.data);
    const hasPdf = attachments.some(a => a.kind === 'file' && a.data);
    if (hasImg && !model.vision) return `Модель «${model.name}» не поддерживает изображения. Выберите другую модель тестового режима.`;
    if (hasPdf && !model.files) return `Модель «${model.name}» не поддерживает PDF. Выберите другую модель или прикрепите текстовый файл.`;
    return null;
  }
  if (!hasKeyFor(model)) {
    return `Нет API-ключа для ${PROVIDER_TITLES[model.provider] || model.provider}. Добавьте ключ в менеджере моделей или включите тестовый режим (Beta) в профиле.`;
  }
  return null;
}

function toApiMessages(history) {
  const out = [];
  for (const m of history) {
    if (m.role !== 'user' && m.role !== 'model') continue;
    const isAi = m.role === 'model';
    const text = isAi ? extractThoughts(getMsgText(m)).cleanText : getMsgText(m);
    const atts = isAi ? [] : getMsgAttachments(m)
      .filter(a => a.data || typeof a.text === 'string')
      .map(a => ({ kind: a.kind, name: a.name, mime: a.mime, data: a.data || undefined, text: typeof a.text === 'string' ? a.text : undefined }));
    if (!text && !atts.length) continue;
    out.push({ role: isAi ? 'assistant' : 'user', text, attachments: atts });
  }
  return out;
}

async function sendMessage() {
  if (isLoading) return;
  const text = messageInput.value.trim();
  if (!text && !pendingAttachments.length) return;

  const model = getSelectedModel();
  const err = validateModelForSend(model, pendingAttachments);
  if (err) { addErrorMsg(err); return; }

  const userMsg = {
    role: 'user',
    id: uid('msg'),
    parts: [{ text }],
    attachments: pendingAttachments.map(({ id, ...a }) => a),
  };
  messages.push(userMsg);
  messageInput.value = '';
  messageInput.style.height = 'auto';
  pendingAttachments = [];
  renderAttachmentsBar();

  const aiMsg = { role: 'model', id: uid('msg'), parts: [{ text: '' }], variants: [''], activeVariant: 0 };
  messages.push(aiMsg);
  await runGeneration(aiMsg, messages.slice(0, -1));
}

let renderScheduled = false;
function scheduleStreamRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    if (!isLoading || !currentAiMsgId) return;
    const msg = messages.find(m => m.id === currentAiMsgId);
    const el = chatArea.querySelector(`[data-id="${currentAiMsgId}"]`);
    if (msg && el) {
      const wasSticky = stickToBottom;
      updateAiMessageElement(el, getMsgText(msg), true);
      if (wasSticky) {
        chatArea.scrollTop = chatArea.scrollHeight;
        stickToBottom = true;
      }
    }
  });
}

// Токены из main-процесса. Каждое событие содержит полный текст (fullText),
// поэтому даже если часть событий «склеилась», ничего не теряется.
window.api.onStreamToken((payload) => {
  if (!currentStreamId || payload.streamId !== currentStreamId) return;
  const msg = messages.find(m => m.id === currentAiMsgId);
  if (!msg) return;
  if (typeof payload.fullText === 'string' && payload.fullText.length >= getMsgText(msg).length) {
    setAiText(msg, payload.fullText);
  }
  if (payload.quota) applyBetaQuota(payload.quota);
  scheduleStreamRender();
});

async function runGeneration(aiMsg, history) {
  const model = getSelectedModel();
  const streamId = uid('stream');
  setStreamingState(true, streamId, aiMsg.id);
  renderCurrentMessages();
  scrollToBottom();

  let result;
  try {
    result = await window.api.streamMessage({
      provider: model.provider,
      model: model.id,
      baseUrl: model.baseUrl,
      messages: toApiMessages(history),
      streamId,
    });
  } catch (err) {
    result = { success: false, error: err.message || 'Сбой связи с main-процессом' };
  }

  // Итоговый текст из main — источник истины (защита от потери хвоста ответа)
  if (result && typeof result.text === 'string' && result.text.length >= getMsgText(aiMsg).length) {
    setAiText(aiMsg, result.text);
  }
  if (result?.quota) applyBetaQuota(result.quota);
  setStreamingState(false);

  // Пустой ответ (ошибка / остановка до первого токена) — убираем пустой пузырь
  if (!getMsgText(aiMsg).trim()) {
    if (aiMsg.variants && aiMsg.variants.length > 1) {
      aiMsg.variants.pop();
      aiMsg.activeVariant = aiMsg.variants.length - 1;
      aiMsg.parts = [{ text: aiMsg.variants[aiMsg.activeVariant] }];
    } else {
      messages = messages.filter(m => m !== aiMsg);
    }
  }

  renderCurrentMessages();
  if (result && !result.success && !result.stopped) {
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') { lastUserIdx = i; break; }
    }
    addErrorMsg(
      'Ошибка: ' + (result.error || 'Не удалось получить ответ от модели'),
      lastUserIdx >= 0 ? () => resendUserMessage(lastUserIdx) : null
    );
    triggerMascotReaction('error');
  } else if (result && result.success && !result.stopped) {
    triggerMascotReaction('happy');
  }
  followIfSticky();
  autoSaveCurrentChat();
}

function addErrorMsg(text, onRetry = null) {
  const div = document.createElement('div');
  div.className = 'message error';
  const span = document.createElement('span');
  span.textContent = text;
  div.appendChild(span);
  if (typeof onRetry === 'function') {
    const btn = document.createElement('button');
    btn.className = 'error-retry-btn';
    btn.type = 'button';
    btn.innerHTML = ICONS.regen + '<span>Повторить</span>';
    btn.addEventListener('click', () => {
      div.remove();
      onRetry();
    });
    div.appendChild(btn);
  }
  $('welcome-msg')?.classList.add('hidden');
  chatArea.appendChild(div);
  scrollToBottom();
}

/* ── Render Messages ──────────────────────────────────────── */
function renderCurrentMessages() {
  const welcome = $('welcome-msg');
  const prevTop = chatArea.scrollTop;
  chatArea.innerHTML = '';
  if (welcome) chatArea.appendChild(welcome);
  if (messages.length === 0) { welcome?.classList.remove('hidden'); return; }
  welcome?.classList.add('hidden');
  messages.forEach((m, idx) => addMessage(m, idx));
  if (stickToBottom) chatArea.scrollTop = chatArea.scrollHeight;
  else chatArea.scrollTop = prevTop;
}

function renderMsgAttachments(m, div) {
  const atts = getMsgAttachments(m);
  if (!atts.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'msg-attachments';
  for (const a of atts) {
    if (a.kind === 'image' && a.data) {
      const img = document.createElement('img');
      img.className = 'message-screenshot';
      img.src = `data:${a.mime || 'image/png'};base64,${a.data}`;
      img.alt = a.name || 'Изображение';
      img.title = 'Нажмите, чтобы развернуть/свернуть';
      img.addEventListener('click', () => img.classList.toggle('expanded'));
      img.addEventListener('load', followIfSticky, { once: true });
      wrap.appendChild(img);
    } else {
      const chip = document.createElement('div');
      chip.className = 'msg-file-chip' + (a.stripped || (!a.data && typeof a.text !== 'string') ? ' stripped' : '');
      chip.innerHTML = `<span class="att-icon">${esc(attachmentIconLabel(a))}</span><span class="msg-file-name">${esc(a.name || 'файл')}</span>${a.size ? `<span class="msg-file-size">${esc(formatBytes(a.size))}</span>` : ''}`;
      if (chip.classList.contains('stripped')) chip.title = 'Содержимое не сохраняется в истории после перезапуска';
      wrap.appendChild(chip);
    }
  }
  div.appendChild(wrap);
}

const ICONS = {
  edit: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
  del: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  copy: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  check: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="20 6 9 17 4 12"/></svg>',
  regen: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>',
};

function actionBtn(cls, title, icon, onClick) {
  const b = document.createElement('button');
  b.className = 'msg-action-btn ' + cls;
  b.title = title;
  b.innerHTML = icon;
  b.addEventListener('click', onClick);
  return b;
}

function addMessage(m, idx) {
  const div = document.createElement('div');
  const isUser = m.role === 'user';
  div.className = 'message ' + (isUser ? 'user' : 'ai');
  div.dataset.idx = idx;
  if (m.id) div.dataset.id = m.id;

  if (isUser) renderMsgAttachments(m, div);

  const rawText = getMsgText(m);
  const textDiv = document.createElement('div');
  textDiv.className = 'message-text';
  div.appendChild(textDiv);

  const isStreamingThis = isLoading && currentAiMsgId === m.id;
  if (isUser) {
    textDiv.textContent = rawText;
    if (!rawText) textDiv.classList.add('hidden');
  } else {
    updateAiMessageElement(div, rawText, isStreamingThis);
  }

  if (!isUser && Array.isArray(m.variants) && m.variants.length > 1 && !isStreamingThis) {
    const nav = document.createElement('div');
    nav.className = 'msg-variant-nav';
    const prev = document.createElement('button'); prev.textContent = '<'; prev.addEventListener('click', () => switchVariant(idx, -1));
    const label = document.createElement('span'); label.textContent = `${(m.activeVariant || 0) + 1}/${m.variants.length}`;
    const next = document.createElement('button'); next.textContent = '>'; next.addEventListener('click', () => switchVariant(idx, 1));
    nav.append(prev, label, next);
    div.appendChild(nav);
  }

  const bar = document.createElement('div');
  bar.className = 'msg-actions-bar';
  if (isUser) {
    bar.append(
      actionBtn('msg-regen-btn', 'Отправить повторно', ICONS.regen, () => resendUserMessage(idx)),
      actionBtn('', 'Изменить', ICONS.edit, () => startEditMessage(idx)),
      actionBtn('msg-delete-btn', 'Удалить', ICONS.del, () => promptDeleteMessage(idx)),
    );
  } else {
    const copyBtn = actionBtn('', 'Копировать', ICONS.copy, () => {
      navigator.clipboard.writeText(div.dataset.cleanText ?? rawText).catch(() => {});
      copyBtn.innerHTML = ICONS.check;
      copyBtn.title = 'Скопировано!';
      setTimeout(() => { copyBtn.innerHTML = ICONS.copy; copyBtn.title = 'Копировать'; }, 1200);
    });
    bar.append(
      copyBtn,
      actionBtn('msg-regen-btn', 'Повторить', ICONS.regen, () => regenerateResponse(idx)),
      actionBtn('msg-delete-btn', 'Удалить', ICONS.del, () => promptDeleteMessage(idx)),
    );
  }
  if (isStreamingThis) bar.style.display = 'none';
  div.appendChild(bar);
  chatArea.appendChild(div);
}

/* ── Edit / Delete / Regen / Variant ──────────────────────── */
function guardBusy() {
  if (isLoading) { showToast('Дождитесь окончания ответа или остановите генерацию'); return true; }
  return false;
}

function startEditMessage(idx) {
  if (guardBusy()) return;
  const m = messages[idx]; if (!m || m.role !== 'user') return;
  const div = chatArea.querySelector(`[data-idx="${idx}"]`); if (!div) return;
  const existing = div.querySelector('.msg-edit-box');
  if (existing) { existing.remove(); div.classList.remove('is-editing'); return; }

  const box = document.createElement('div'); box.className = 'msg-edit-box';
  div.classList.add('is-editing');
  const ta = document.createElement('textarea'); ta.className = 'msg-edit-textarea'; ta.value = getMsgText(m); ta.rows = 3;
  const btns = document.createElement('div'); btns.style.cssText = 'display:flex;gap:6px;margin-top:6px;';
  const saveBtn = document.createElement('button'); saveBtn.className = 'btn-accent'; saveBtn.style.cssText = 'max-width:none;padding:4px 12px;font-size:11px;margin-bottom:0;'; saveBtn.textContent = 'Отправить';
  const cancelBtn = document.createElement('button'); cancelBtn.className = 'btn-secondary'; cancelBtn.style.cssText = 'max-width:none;padding:4px 12px;font-size:11px;'; cancelBtn.textContent = 'Отмена';

  const submit = async () => {
    const newText = ta.value.trim();
    if (!newText && !getMsgAttachments(m).length) return;
    if (guardBusy()) return;
    m.parts = [{ text: newText }];
    messages = messages.slice(0, idx + 1);
    const model = getSelectedModel();
    const err = validateModelForSend(model, getMsgAttachments(m));
    renderCurrentMessages();
    if (err) { addErrorMsg(err); autoSaveCurrentChat(); return; }
    const aiMsg = { role: 'model', id: uid('msg'), parts: [{ text: '' }], variants: [''], activeVariant: 0 };
    messages.push(aiMsg);
    await runGeneration(aiMsg, messages.slice(0, -1));
  };
  saveBtn.addEventListener('click', submit);
  cancelBtn.addEventListener('click', () => { div.classList.remove('is-editing'); box.remove(); });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    if (e.key === 'Escape') { e.stopPropagation(); cancelBtn.click(); }
  });

  btns.append(saveBtn, cancelBtn);
  box.append(ta, btns);
  div.appendChild(box);
  ta.focus();
}

async function resendUserMessage(idx) {
  if (guardBusy()) return;
  const m = messages[idx];
  if (!m || m.role !== 'user') return;

  const model = getSelectedModel();
  const err = validateModelForSend(model, getMsgAttachments(m));
  if (err) { addErrorMsg(err); return; }

  // Если сразу после сообщения уже есть последний ответ AI — перегенерируем с сохранением варианта
  if (idx + 1 === messages.length - 1 && messages[idx + 1]?.role === 'model') {
    await regenerateResponse(idx + 1);
    return;
  }

  messages = messages.slice(0, idx + 1);
  const aiMsg = { role: 'model', id: uid('msg'), parts: [{ text: '' }], variants: [''], activeVariant: 0 };
  messages.push(aiMsg);
  await runGeneration(aiMsg, messages.slice(0, -1));
}

async function regenerateResponse(idx) {
  if (guardBusy()) return;
  const m = messages[idx]; if (!m || m.role !== 'model') return;
  const history = messages.slice(0, idx);
  if (!history.some(x => x.role === 'user')) { showToast('Нет запроса для повторной генерации'); return; }

  const model = getSelectedModel();
  const lastUser = [...history].reverse().find(x => x.role === 'user');
  const err = validateModelForSend(model, lastUser ? getMsgAttachments(lastUser) : []);
  if (err) { addErrorMsg(err); return; }

  if (!Array.isArray(m.variants) || !m.variants.length) m.variants = [getMsgText(m)];
  m.variants.push('');
  m.activeVariant = m.variants.length - 1;
  m.parts = [{ text: '' }];
  await runGeneration(m, history);
}

function switchVariant(idx, dir) {
  if (guardBusy()) return;
  const m = messages[idx]; if (!m || !m.variants) return;
  let v = (m.activeVariant || 0) + dir;
  if (v < 0) v = m.variants.length - 1;
  if (v >= m.variants.length) v = 0;
  m.activeVariant = v;
  m.parts = [{ text: m.variants[v] }];
  renderCurrentMessages(); autoSaveCurrentChat();
}

function deleteMessage(idx) {
  if (guardBusy()) return;
  messages.splice(idx, 1);
  renderCurrentMessages(); autoSaveCurrentChat();
}

/* ── Export ────────────────────────────────────────────────── */
async function exportChat(format) {
  if (messages.length === 0) return;
  const rows = messages.map(m => ({
    role: m.role === 'user' ? 'user' : 'assistant',
    text: m.role === 'model' ? extractThoughts(getMsgText(m)).cleanText : getMsgText(m),
    attachments: getMsgAttachments(m).map(a => a.name || a.kind),
  }));
  const attLine = (r) => (r.attachments.length ? `Вложения: ${r.attachments.join(', ')}\n\n` : '');

  let content, ext;
  if (format === 'json') {
    content = JSON.stringify({ title: currentChatTitle, exportedAt: new Date().toISOString(), messages: rows }, null, 2); ext = '.json';
  } else if (format === 'md') {
    content = `# ${currentChatTitle}\n\n` + rows.map(r => `## ${r.role === 'user' ? 'Пользователь' : 'AI'}\n\n${attLine(r)}${r.text}\n`).join('\n---\n\n');
    ext = '.md';
  } else {
    content = rows.map(r => `[${r.role === 'user' ? 'Вы' : 'AI'}]: ${attLine(r)}${r.text}`).join('\n\n');
    ext = '.txt';
  }

  $('export-overlay-modal')?.classList.add('hidden');
  const safeTitle = currentChatTitle.replace(/[\\/:*?"<>|\n\r]+/g, ' ').trim().slice(0, 40) || 'chat';
  try {
    const res = await window.api.exportChat({ content, filename: `${safeTitle}${ext}` });
    if (res?.success) showToast('Диалог сохранён', 'ok');
    else if (res && !res.canceled) showToast('Ошибка экспорта: ' + (res.error || ''), 'error');
  } catch (err) {
    showToast('Ошибка экспорта: ' + err.message, 'error');
  }
}

/* ── Chat Session Management ──────────────────────────────── */
function autoSaveCurrentChat() {
  if (messages.length > 0 && currentChatTitle === 'Новый чат') {
    const firstUser = messages.find(m => m.role === 'user');
    const t = firstUser ? (getMsgText(firstUser) || getMsgAttachments(firstUser)[0]?.name || '') : '';
    if (t) currentChatTitle = t.replace(/\s+/g, ' ').substring(0, 50);
  }
  const idx = localChats.findIndex(c => c.id === currentChatId);
  const data = {
    id: currentChatId,
    title: currentChatTitle,
    createdAt: currentChatCreatedAt,
    updatedAt: new Date().toISOString(),
    messages: messages.map(serializeMsg),
  };
  if (idx >= 0) {
    if (messages.length === 0) localChats.splice(idx, 1);
    else localChats[idx] = data;
  } else if (messages.length > 0) {
    localChats.unshift(data);
  }
  saveLocalChats();
  renderSidebarHistory();
}

function loadChatSession(id) {
  if (id === currentChatId) return;
  if (guardBusy()) return;
  autoSaveCurrentChat();
  const chat = localChats.find(c => c.id === id);
  if (!chat) return;
  currentChatId = chat.id;
  currentChatTitle = chat.title;
  currentChatCreatedAt = chat.createdAt;
  try { messages = JSON.parse(JSON.stringify(chat.messages || [])); } catch { messages = []; }
  stickToBottom = true;
  renderCurrentMessages(); scrollToBottom(); renderSidebarHistory();
}

let pendingDeleteAction = null;

function openConfirm(title, text, action) {
  pendingDeleteAction = action;
  $('confirm-delete-title').textContent = title;
  $('confirm-delete-text').textContent = text;
  $('confirm-delete-modal')?.classList.remove('hidden');
}
function promptDeleteChat(id) {
  const chat = localChats.find(c => c.id === id);
  openConfirm('Удалить диалог', `Удалить диалог «${chat?.title || 'Новый чат'}»? Это действие нельзя отменить.`, { type: 'chat', id });
}
function promptDeleteMessage(idx) {
  if (guardBusy()) return;
  openConfirm('Удалить сообщение', 'Удалить это сообщение из диалога?', { type: 'message', idx });
}
function promptDeleteModel(m) {
  openConfirm('Удалить модель', `Удалить модель «${m.id}» (${providerLabel(m)}) из списка?`, { type: 'model', key: modelKey(m) });
}
function closeDeleteModal() {
  pendingDeleteAction = null;
  $('confirm-delete-modal')?.classList.add('hidden');
}
function executeDelete() {
  const a = pendingDeleteAction;
  closeDeleteModal();
  if (!a) return;
  if (a.type === 'chat') deleteChatSession(a.id);
  else if (a.type === 'message') deleteMessage(a.idx);
  else if (a.type === 'model') removeModel(a.key);
}

function deleteChatSession(id) {
  if (id === currentChatId && guardBusy()) return;
  localChats = localChats.filter(c => c.id !== id);
  saveLocalChats();
  if (id === currentChatId) {
    currentChatId = uid('chat');
    currentChatTitle = 'Новый чат';
    currentChatCreatedAt = new Date().toISOString();
    messages = [];
    renderCurrentMessages();
    messageInput.focus();
  }
  renderSidebarHistory();
}

function startNewSession() {
  if (guardBusy()) return;
  if (messages.length > 0) autoSaveCurrentChat();
  currentChatId = uid('chat');
  currentChatTitle = 'Новый чат';
  currentChatCreatedAt = new Date().toISOString();
  messages = [];
  stickToBottom = true;
  renderCurrentMessages();
  renderSidebarHistory();
  messageInput.focus();
}

function startRenameChat(id) {
  const item = sidebarChatsList.querySelector(`[data-chat-id="${id}"]`);
  const titleEl = item?.querySelector('.sidebar-chat-item-title');
  const chat = localChats.find(c => c.id === id);
  if (!titleEl || !chat) return;

  const input = document.createElement('input');
  input.className = 'sidebar-rename-input';
  input.value = chat.title;
  titleEl.replaceWith(input);
  input.focus(); input.select();

  let done = false;
  const finish = (save) => {
    if (done) return; done = true;
    if (save) {
      const val = input.value.trim() || chat.title;
      chat.title = val;
      if (id === currentChatId) currentChatTitle = val;
      saveLocalChats();
    }
    renderSidebarHistory();
  };
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
}

function renderSidebarHistory() {
  if (!sidebarChatsList) return;
  const filter = (sidebarSearchInput?.value || '').toLowerCase();
  const list = localChats.filter(c => !filter || (c.title || '').toLowerCase().includes(filter));

  if (list.length === 0) { sidebarChatsList.innerHTML = '<div class="sidebar-empty-state">Нет диалогов</div>'; return; }
  sidebarChatsList.innerHTML = '';
  list.forEach(c => {
    const item = document.createElement('div');
    item.className = 'sidebar-chat-item' + (c.id === currentChatId ? ' active' : '');
    item.dataset.chatId = c.id;

    const main = document.createElement('div'); main.className = 'sidebar-chat-item-main';
    const title = document.createElement('div'); title.className = 'sidebar-chat-item-title'; title.textContent = c.title;
    const meta = document.createElement('div'); meta.className = 'sidebar-chat-item-meta';
    const d = new Date(c.updatedAt || c.createdAt);
    meta.textContent = isNaN(d) ? '' : d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
    main.append(title, meta);

    const editBtn = document.createElement('button'); editBtn.className = 'sidebar-chat-edit-btn'; editBtn.textContent = '✎'; editBtn.title = 'Переименовать';
    editBtn.addEventListener('click', (e) => { e.stopPropagation(); startRenameChat(c.id); });
    const delBtn = document.createElement('button'); delBtn.className = 'sidebar-chat-del-btn'; delBtn.textContent = '✕'; delBtn.title = 'Удалить';
    delBtn.addEventListener('click', (e) => { e.stopPropagation(); promptDeleteChat(c.id); });

    item.append(main, editBtn, delBtn);
    item.addEventListener('click', () => loadChatSession(c.id));
    sidebarChatsList.appendChild(item);
  });
}

/* ── Markdown Renderer ────────────────────────────────────── */
function renderInline(s) {
  return s
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+?)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*(?![\s*])([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+?)~~/g, '<del>$1</del>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="#" class="md-link" data-href="$2" title="$2">$1</a>');
}

function renderMd(text) {
  if (!text) return '';
  const clean = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/gi, '').trim();
  if (!clean) return '';

  // 1. Блоки кода (в т.ч. незакрытый блок во время стриминга)
  const codeBlocks = [];
  let src = clean.replace(/```([\w+#.\-]*)[^\n]*\n([\s\S]*?)(?:\n?```|$)/g, (_, lang, code) => {
    codeBlocks.push({ lang, code });
    return `\uE000CB${codeBlocks.length - 1}\uE001`;
  });

  // 2. Экранирование и инлайн-код
  let html = esc(src);
  const inlineCodes = [];
  html = html.replace(/`([^`\n]+)`/g, (_, c) => { inlineCodes.push(c); return `\uE000IN${inlineCodes.length - 1}\uE001`; });

  // 3. Построчная разметка: заголовки, цитаты, списки, разделители
  const lines = html.split('\n');
  const out = [];
  let listType = null;
  const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };
  for (const line of lines) {
    let mm;
    if ((mm = line.match(/^\s*[-*•+]\s+(.*)$/))) {
      if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; }
      out.push(`<li>${renderInline(mm[1])}</li>`);
      continue;
    }
    if ((mm = line.match(/^\s*(\d+)[.)]\s+(.*)$/))) {
      if (listType !== 'ol') { closeList(); out.push(`<ol start="${mm[1]}">`); listType = 'ol'; }
      out.push(`<li>${renderInline(mm[2])}</li>`);
      continue;
    }
    closeList();
    if ((mm = line.match(/^(#{1,6})\s+(.+)$/))) { out.push(`<div class="md-h md-h${mm[1].length}">${renderInline(mm[2])}</div>`); continue; }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); continue; }
    if ((mm = line.match(/^&gt;\s?(.*)$/))) { out.push(`<div class="md-quote">${renderInline(mm[1])}</div>`); continue; }
    out.push(renderInline(line) + '\n');
  }
  closeList();
  html = out.join('');

  // 4. Переносы строк
  html = html.replace(/\n+$/, '').replace(/\n/g, '<br>');
  html = html.replace(/<br>(?=\uE000CB)/g, '').replace(/(\uE000CB\d+\uE001)<br>/g, '$1');

  // 5. Возвращаем код
  html = html.replace(/\uE000IN(\d+)\uE001/g, (_, i) => `<code class="inline">${inlineCodes[Number(i)]}</code>`);
  html = html.replace(/\uE000CB(\d+)\uE001/g, (_, i) => {
    const b = codeBlocks[Number(i)];
    if (!b) return '';
    return `<div class="code-block"><div class="code-head"><span>${esc(b.lang || 'code')}</span><button class="code-copy" type="button">Копировать</button></div><pre><code>${esc(b.code)}</code></pre></div>`;
  });
  return html;
}

// Копирование кода и открытие ссылок
chatArea.addEventListener('click', (e) => {
  const copy = e.target.closest('.code-copy');
  if (copy) {
    const code = copy.closest('.code-block')?.querySelector('code')?.textContent || '';
    navigator.clipboard.writeText(code).then(() => {
      copy.textContent = 'Скопировано';
      setTimeout(() => { copy.textContent = 'Копировать'; }, 1200);
    }).catch(() => {});
    return;
  }
  const link = e.target.closest('.md-link');
  if (link) {
    e.preventDefault();
    window.api.openExternal(link.dataset.href).catch(() => {});
  }
});

/* ── Color Picker (HSV Wheel) ──────────────────────────────── */
let pickerHue = 40, pickerSat = 1, pickerBright = 0.82;
let pickerDragging = false;

function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360 / 360;
  const i = Math.floor(h * 6), f = h * 6 - i;
  const p = v*(1-s), q = v*(1-f*s), t = v*(1-(1-f)*s);
  let r, g, b;
  switch (i % 6) {
    case 0: r=v;g=t;b=p; break; case 1: r=q;g=v;b=p; break;
    case 2: r=p;g=v;b=t; break; case 3: r=p;g=q;b=v; break;
    case 4: r=t;g=p;b=v; break; default: r=v;g=p;b=q; break;
  }
  return [Math.round(r*255), Math.round(g*255), Math.round(b*255)];
}
function rgbToHex(r,g,b) { return '#'+[r,g,b].map(x=>x.toString(16).padStart(2,'0')).join(''); }
function luminance(r,g,b) { return (0.299*r + 0.587*g + 0.114*b) / 255; }
function hexToHsv(hex) {
  const m = String(hex || '').match(/^#?([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function drawColorWheel() {
  const canvas = $('color-wheel'); if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const size = canvas.width;
  const cx = size/2, cy = size/2, radius = size/2 - 2;
  const imageData = ctx.createImageData(size, size);
  const d = imageData.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x-cx, dy = y-cy, dist = Math.sqrt(dx*dx+dy*dy);
      const idx = (y*size+x)*4;
      if (dist <= radius) {
        const hue = (Math.atan2(dy,dx)*180/Math.PI+360)%360;
        const [r,g,b] = hsvToRgb(hue, dist/radius, pickerBright);
        d[idx]=r; d[idx+1]=g; d[idx+2]=b; d[idx+3]=255;
      }
    }
  }
  ctx.putImageData(imageData, 0, 0);
  const angle = pickerHue*Math.PI/180, dist2 = pickerSat*radius;
  const px = cx+dist2*Math.cos(angle), py = cy+dist2*Math.sin(angle);
  ctx.beginPath(); ctx.arc(px,py,5,0,Math.PI*2); ctx.strokeStyle='#fff'; ctx.lineWidth=2; ctx.stroke();
  ctx.beginPath(); ctx.arc(px,py,6,0,Math.PI*2); ctx.strokeStyle='#000'; ctx.lineWidth=1; ctx.stroke();
  updateColorPreview();
}

function updateColorPreview() {
  const hex = rgbToHex(...hsvToRgb(pickerHue, pickerSat, pickerBright));
  const prev = $('color-preview'); if (prev) prev.style.background = hex;
  const lbl = $('color-hex-val'); if (lbl) lbl.textContent = hex;
}

function handleWheelPick(e, clamp = false) {
  const canvas = $('color-wheel'); if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const x = (e.clientX-rect.left)*(canvas.width/rect.width);
  const y = (e.clientY-rect.top)*(canvas.height/rect.height);
  const cx = canvas.width/2, cy = canvas.height/2, radius = canvas.width/2-2;
  const dx = x-cx, dy = y-cy, dist = Math.sqrt(dx*dx+dy*dy);
  if (clamp || dist <= radius) {
    pickerHue = (Math.atan2(dy,dx)*180/Math.PI+360)%360;
    pickerSat = Math.min(dist/radius, 1);
    drawColorWheel();
  }
}

function applyCustomAccent() {
  const [r,g,b] = hsvToRgb(pickerHue, pickerSat, pickerBright);
  const hex = rgbToHex(r,g,b);
  const hoverHex = rgbToHex(...hsvToRgb(pickerHue, Math.max(pickerSat-0.1,0), Math.min(pickerBright+0.1,1)));
  const accentText = luminance(r,g,b) > 0.55 ? '#111111' : '#ffffff';
  customAccentColor = { accent: hex, accentHover: hoverHex, accentText };
  applyTheme(currentTheme, false);
  $('custom-color-modal')?.classList.add('hidden');
  window.api.saveConfig({ customAccent: hex, customAccentHover: hoverHex, customAccentText: accentText });
}

function resetAccent() {
  customAccentColor = null;
  applyTheme(currentTheme, false);
  $('custom-color-modal')?.classList.add('hidden');
  window.api.saveConfig({ customAccent: null, customAccentHover: null, customAccentText: null });
  drawColorWheel();
}

function syncPickerFromCurrentAccent() {
  const hex = customAccentColor?.accent || (THEMES[currentTheme] || THEMES.graphite).accent;
  const hsv = hexToHsv(hex);
  if (hsv) {
    pickerHue = hsv.h;
    pickerSat = hsv.s;
    pickerBright = Math.max(0.1, hsv.v);
    const bs = $('color-brightness');
    if (bs) bs.value = String(Math.round(pickerBright * 100));
  }
}

function initColorPicker() {
  const canvas = $('color-wheel'); if (!canvas) return;
  canvas.addEventListener('mousedown', (e) => { pickerDragging = true; handleWheelPick(e, true); });
  document.addEventListener('mousemove', (e) => { if (pickerDragging) handleWheelPick(e, true); });
  document.addEventListener('mouseup', () => { pickerDragging = false; });
  const bs = $('color-brightness');
  bs?.addEventListener('input', () => { pickerBright = parseInt(bs.value, 10)/100; drawColorWheel(); });
  $('color-apply-btn')?.addEventListener('click', applyCustomAccent);
  $('color-reset-btn')?.addEventListener('click', resetAccent);
  $('open-color-modal-btn')?.addEventListener('click', () => {
    syncPickerFromCurrentAccent();
    $('custom-color-modal')?.classList.remove('hidden');
    drawColorWheel();
  });
  $('custom-color-close-btn')?.addEventListener('click', () => $('custom-color-modal')?.classList.add('hidden'));
  drawColorWheel();
}

/* ── Hotkey Settings ──────────────────────────────────────── */
let currentHotkey = 'CommandOrControl+Shift+Space';

function formatHotkeyForDisplay(shortcut) {
  if (!shortcut) return 'Ctrl+Shift+Space';
  return shortcut.replace('CommandOrControl', 'Ctrl').replace('Control', 'Ctrl');
}

function initHotkeySettings(savedShortcut) {
  currentHotkey = savedShortcut || 'CommandOrControl+Shift+Space';
  const input = $('hotkey-input');
  if (!input) return;
  input.value = formatHotkeyForDisplay(currentHotkey);
  const tag = document.querySelector('.shortcut-tag');
  if (tag) tag.textContent = formatHotkeyForDisplay(currentHotkey);

  let isRecording = false;
  const stopRecording = () => {
    isRecording = false;
    input.classList.remove('recording');
    input.value = formatHotkeyForDisplay(currentHotkey);
  };

  input.addEventListener('click', () => {
    isRecording = true;
    input.classList.add('recording');
    input.value = 'Нажмите клавиши...';
  });

  input.addEventListener('keydown', async (e) => {
    if (!isRecording) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') { stopRecording(); return; }
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;

    const parts = [];
    if (e.ctrlKey || e.metaKey) parts.push('CommandOrControl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');

    const CODE_MAP = {
      Space: 'Space', Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
      Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
      Tab: 'Tab', Insert: 'Insert', Delete: 'Delete', Home: 'Home', End: 'End',
      PageUp: 'PageUp', PageDown: 'PageDown', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    };
    let keyName = '';
    if (CODE_MAP[e.code]) keyName = CODE_MAP[e.code];
    else if (e.code.startsWith('Key')) keyName = e.code.replace('Key', '');
    else if (e.code.startsWith('Digit')) keyName = e.code.replace('Digit', '');
    else if (/^F\d{1,2}$/.test(e.code)) keyName = e.code;
    else if (/^[A-Za-z0-9]$/.test(e.key)) keyName = e.key.toUpperCase();
    if (!keyName) return;

    if (parts.length === 0) {
      input.value = 'Нужен Ctrl / Alt / Shift!';
      setTimeout(() => { input.value = isRecording ? 'Нажмите клавиши...' : formatHotkeyForDisplay(currentHotkey); }, 1000);
      return;
    }

    parts.push(keyName);
    const newShortcut = parts.join('+');
    isRecording = false;
    input.classList.remove('recording');

    try {
      const res = await window.api.setHotkey(newShortcut);
      if (res && res.success) {
        currentHotkey = newShortcut;
        input.value = formatHotkeyForDisplay(currentHotkey);
        if (tag) tag.textContent = formatHotkeyForDisplay(currentHotkey);
      } else {
        input.value = 'Занято!';
        setTimeout(() => { input.value = formatHotkeyForDisplay(currentHotkey); }, 1200);
      }
    } catch {
      input.value = formatHotkeyForDisplay(currentHotkey);
    }
  });

  document.addEventListener('click', (e) => {
    if (isRecording && e.target !== input) stopRecording();
  });
}

/* ── Event Listeners ──────────────────────────────────────── */
sendBtn.addEventListener('click', () => {
  if (isLoading && currentStreamId) {
    window.api.stopStream(currentStreamId);
    return;
  }
  sendMessage();
});

messageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
});
messageInput.addEventListener('input', () => {
  messageInput.style.height = 'auto';
  messageInput.style.height = Math.min(messageInput.scrollHeight, 80) + 'px';
  mascotNoticeTyping();
});

closeBtn.addEventListener('click', () => window.api.hideWindow());
settingsBtn.addEventListener('click', showSettings);
profileBtn?.addEventListener('click', showProfile);

$('profile-close-btn')?.addEventListener('click', showChat);
$('settings-close-btn')?.addEventListener('click', showChat);
$('models-close-btn')?.addEventListener('click', showChat);

$('profile-back-btn')?.addEventListener('click', showChat);
settingsBackBtn.addEventListener('click', () => { window.api.saveConfig({ opacity }); showChat(); });
$('models-back-btn')?.addEventListener('click', showChat);
$('models-mgr-btn')?.addEventListener('click', showModels);

$('export-chat-btn')?.addEventListener('click', () => {
  if (messages.length > 0) $('export-overlay-modal')?.classList.remove('hidden');
  else showToast('Диалог пуст');
});
$('export-close-btn')?.addEventListener('click', () => $('export-overlay-modal')?.classList.add('hidden'));
$('export-overlay-md')?.addEventListener('click', () => exportChat('md'));
$('export-overlay-json')?.addEventListener('click', () => exportChat('json'));
$('export-overlay-txt')?.addEventListener('click', () => exportChat('txt'));

sidebarToggleBtn?.addEventListener('click', () => {
  chatSidebar?.classList.toggle('collapsed');
  localStorage.setItem('overlay_sidebar_collapsed', String(chatSidebar?.classList.contains('collapsed')));
});
sidebarNewChatBtn?.addEventListener('click', startNewSession);
sidebarSearchInput?.addEventListener('input', renderSidebarHistory);

$('confirm-delete-btn')?.addEventListener('click', executeDelete);
$('cancel-delete-btn')?.addEventListener('click', closeDeleteModal);
$('confirm-delete-close-btn')?.addEventListener('click', closeDeleteModal);

// Закрытие модалок по клику на затемнённый фон
for (const id of ['custom-color-modal', 'export-overlay-modal', 'beta-disclaimer-modal']) {
  $(id)?.addEventListener('click', (e) => { if (e.target === e.currentTarget) $(id).classList.add('hidden'); });
}
$('confirm-delete-modal')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeDeleteModal();
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.msg-thought-popover') && !e.target.closest('.msg-thought-btn')) {
    document.querySelectorAll('.msg-thought-popover:not(.hidden)').forEach(p => p.classList.add('hidden'));
    document.querySelectorAll('.msg-thought-btn.has-open-popover').forEach(b => b.classList.remove('has-open-popover'));
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const openPopover = document.querySelector('.msg-thought-popover:not(.hidden)');
  if (openPopover) {
    openPopover.classList.add('hidden');
    openPopover.parentElement?.querySelector('.msg-thought-btn')?.classList.remove('has-open-popover');
    return;
  }
  for (const id of ['beta-disclaimer-modal', 'custom-color-modal', 'export-overlay-modal']) {
    const el = $(id);
    if (el && !el.classList.contains('hidden')) { el.classList.add('hidden'); return; }
  }
  const deleteModal = $('confirm-delete-modal');
  if (deleteModal && !deleteModal.classList.contains('hidden')) { closeDeleteModal(); return; }
  if (!chatView.classList.contains('hidden')) { window.api.hideWindow(); return; }
  showChat();
});

/* ══════════════════════════════════════════════════════════════
   PLANET MASCOT (SVG + интерактивные реакции + 0% CPU в фоне)
   ══════════════════════════════════════════════════════════════ */
let mascotAnimEnabled = true;
let mascotWindowVisible = true;
let mascotBlinkTimer = null;
let mascotReactionTimer = null;
let mascotTypingTimer = null;
let mascotMouseRaf = 0;
let mascotLastMouse = null;

function createMascotSvg(idSuffix) {
  const pg = `planetGrad-${idSuffix}`;
  const rb = `ringBack-${idSuffix}`;
  const rf = `ringFront-${idSuffix}`;
  return `
    <svg viewBox="0 0 120 120" aria-hidden="true">
      <defs>
        <linearGradient id="${pg}" x1="18%" y1="12%" x2="86%" y2="88%">
          <stop offset="0%" stop-color="#ffb830"/>
          <stop offset="48%" stop-color="#ff6b08"/>
          <stop offset="100%" stop-color="#ef3c00"/>
        </linearGradient>
        <linearGradient id="${rb}" x1="0%" y1="50%" x2="100%" y2="50%">
          <stop offset="0%" stop-color="#ff9f50"/>
          <stop offset="100%" stop-color="#ffc38a"/>
        </linearGradient>
        <linearGradient id="${rf}" x1="0%" y1="50%" x2="100%" y2="50%">
          <stop offset="0%" stop-color="#ffaa5c"/>
          <stop offset="55%" stop-color="#ffcca0"/>
          <stop offset="100%" stop-color="#ffe5cc"/>
        </linearGradient>
      </defs>
      <g class="mascot-float">
        <g class="mascot-react">
          <g class="mascot-parallax">
            <g class="mascot-ring-anim">
              <g transform="rotate(-22 60 60)">
                <path d="M 7 60.5 A 53 17 0 0 1 113 60.5 L 103.5 60.5 A 43.5 9.5 0 0 0 16.5 60.5 Z" fill="url(#${rb})"/>
              </g>
            </g>
            <circle cx="60" cy="60" r="32" fill="url(#${pg})"/>
            <g class="mascot-eyes-track">
              <rect class="mascot-eye left" x="45.5" y="48.5" width="9.5" height="17" rx="4.75" fill="#ffffff"/>
              <rect class="mascot-eye right" x="65" y="48.5" width="9.5" height="17" rx="4.75" fill="#ffffff"/>
              <g class="mascot-happy-eyes">
                <path class="mascot-happy-eye" d="M 44 59.5 Q 50.25 51 56.5 59.5"/>
                <path class="mascot-happy-eye" d="M 63.5 59.5 Q 69.75 51 76 59.5"/>
              </g>
            </g>
            <g class="mascot-ring-anim">
              <g transform="rotate(-22 60 60)">
                <path d="M 7 59.5 A 53 17 0 0 0 113 59.5 L 103.5 59.5 A 43.5 9.5 0 0 1 16.5 59.5 Z" fill="url(#${rf})"/>
              </g>
            </g>
          </g>
        </g>
      </g>
    </svg>`;
}

function getMascots() {
  // Анимируем только большой маскот на стартовом экране — миниатюра в шапке статична
  return [$('welcome-mascot')].filter(Boolean);
}

function isMascotActive() {
  return mascotAnimEnabled && mascotWindowVisible && !document.hidden;
}

function resetMascotTracking() {
  for (const el of getMascots()) {
    const eyes = el.querySelector('.mascot-eyes-track');
    const body = el.querySelector('.mascot-parallax');
    if (eyes) eyes.style.transform = '';
    if (body) body.style.transform = '';
    el.classList.remove('is-squint');
  }
}

function setMascotMood(mood) {
  for (const el of getMascots()) {
    el.classList.toggle('is-thinking', mood === 'thinking');
    el.classList.toggle('is-surprised', mood === 'surprised');
    if (mood === 'thinking') {
      el.classList.remove('is-squint');
      const eyes = el.querySelector('.mascot-eyes-track');
      if (eyes) eyes.style.transform = '';
    }
  }
}

function spawnMascotSparkles(container) {
  if (!container || !isMascotActive()) return;
  const dirs = [
    { x: '-34px', y: '-32px' },
    { x: '36px', y: '-26px' },
    { x: '26px', y: '30px' },
    { x: '-30px', y: '24px' },
  ];
  for (const d of dirs) {
    const sp = document.createElement('span');
    sp.className = 'mascot-sparkle';
    sp.textContent = '✦';
    sp.style.setProperty('--sx', d.x);
    sp.style.setProperty('--sy', d.y);
    container.appendChild(sp);
    setTimeout(() => sp.remove(), 680);
  }
}

function triggerMascotReaction(type, clickedEl = null) {
  if (!isMascotActive()) return;
  clearTimeout(mascotReactionTimer);
  const targets = clickedEl ? [clickedEl] : getMascots();
  for (const el of targets) {
    el.classList.remove('is-happy', 'is-bouncing', 'is-error');
    // перезапуск CSS-анимации при повторном клике
    void el.offsetWidth;
    if (type === 'happy') {
      el.classList.add('is-happy', 'is-bouncing');
      if (el.classList.contains('mascot-lg')) spawnMascotSparkles(el);
    } else if (type === 'error') {
      el.classList.add('is-error');
    }
  }
  mascotReactionTimer = setTimeout(() => {
    for (const el of getMascots()) el.classList.remove('is-happy', 'is-bouncing', 'is-error');
  }, type === 'happy' ? 1100 : 850);
}

function mascotNoticeTyping() {
  if (!isMascotActive() || isLoading) return;
  const welcome = $('welcome-mascot');
  if (welcome && !$('welcome-msg')?.classList.contains('hidden')) {
    const eyes = welcome.querySelector('.mascot-eyes-track');
    const body = welcome.querySelector('.mascot-parallax');
    if (eyes) eyes.style.transform = 'translate(0px, 5px)';
    if (body) body.style.transform = 'translate(0px, 2px)';
    welcome.classList.add('is-squint');
    clearTimeout(mascotTypingTimer);
    mascotTypingTimer = setTimeout(() => {
      welcome.classList.remove('is-squint');
      if (eyes) eyes.style.transform = '';
      if (body) body.style.transform = '';
    }, 1200);
  }
}

function scheduleNextBlink() {
  clearTimeout(mascotBlinkTimer);
  if (!isMascotActive()) return;
  const delay = 3200 + Math.random() * 3400;
  mascotBlinkTimer = setTimeout(() => {
    if (!isMascotActive()) return;
    for (const el of getMascots()) {
      if (!el.classList.contains('is-happy') && !el.classList.contains('is-thinking')) {
        el.classList.add('is-blinking');
      }
    }
    setTimeout(() => {
      for (const el of getMascots()) el.classList.remove('is-blinking');
      scheduleNextBlink();
    }, 140);
  }, delay);
}

function updateMascotGaze() {
  mascotMouseRaf = 0;
  if (!mascotLastMouse || !isMascotActive()) return;
  const { x: mx, y: my } = mascotLastMouse;

  for (const el of getMascots()) {
    if (el.classList.contains('is-thinking')) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;

    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = mx - cx;
    const dy = my - cy;
    const dist = Math.hypot(dx, dy);
    const angle = Math.atan2(dy, dx);

    const maxEye = el.classList.contains('mascot-lg') ? 6.5 : 5;
    const maxBody = el.classList.contains('mascot-lg') ? 3.5 : 2;
    const factor = Math.min(1, dist / 160);

    const ex = Math.cos(angle) * maxEye * factor;
    const ey = Math.sin(angle) * maxEye * factor;
    const bx = Math.cos(angle) * maxBody * factor;
    const by = Math.sin(angle) * maxBody * factor;

    const eyes = el.querySelector('.mascot-eyes-track');
    const body = el.querySelector('.mascot-parallax');
    if (eyes) eyes.style.transform = `translate(${ex.toFixed(2)}px, ${ey.toFixed(2)}px)`;
    if (body) body.style.transform = `translate(${bx.toFixed(2)}px, ${by.toFixed(2)}px)`;

    // Прищур, когда курсор совсем рядом с планетой
    const nearRadius = rect.width * 0.85;
    el.classList.toggle('is-squint', dist < nearRadius && !el.classList.contains('is-happy'));
  }
}

function applyMascotAnimPreference(enabled, save = false) {
  mascotAnimEnabled = Boolean(enabled);
  document.documentElement.classList.toggle('mascot-static', !mascotAnimEnabled);
  const toggle = $('mascot-anim-toggle');
  if (toggle) toggle.checked = mascotAnimEnabled;
  if (!mascotAnimEnabled) {
    clearTimeout(mascotBlinkTimer);
    resetMascotTracking();
  } else {
    scheduleNextBlink();
  }
  if (save) window.api.saveConfig({ mascotAnimation: mascotAnimEnabled });
}

function initMascot(enabled = true, desktopMascotEnabled = false, desktopMascotSize = 96) {
  const hm = $('header-mascot');
  const wm = $('welcome-mascot');
  if (hm) hm.innerHTML = createMascotSvg('h');
  if (wm) wm.innerHTML = createMascotSvg('w');

  for (const el of getMascots()) {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerMascotReaction('happy', el);
    });
  }

  document.addEventListener('mousemove', (e) => {
    if (!isMascotActive() || chatView.classList.contains('hidden')) return;
    mascotLastMouse = { x: e.clientX, y: e.clientY };
    if (!mascotMouseRaf) mascotMouseRaf = requestAnimationFrame(updateMascotGaze);
  }, { passive: true });

  document.addEventListener('mouseleave', () => {
    mascotLastMouse = null;
    resetMascotTracking();
  });

  const syncVisibility = (visible) => {
    mascotWindowVisible = visible;
    document.documentElement.classList.toggle('animations-paused', !visible);
    if (visible) scheduleNextBlink();
    else { clearTimeout(mascotBlinkTimer); resetMascotTracking(); }
  };
  document.addEventListener('visibilitychange', () => syncVisibility(!document.hidden));
  window.api.onWindowVisibility?.((visible) => syncVisibility(visible));

  $('mascot-anim-toggle')?.addEventListener('change', (e) => {
    applyMascotAnimPreference(e.target.checked, true);
  });

  const desktopToggle = $('desktop-mascot-toggle');
  if (desktopToggle) {
    desktopToggle.checked = Boolean(desktopMascotEnabled);
    desktopToggle.addEventListener('change', (e) => {
      window.api.setDesktopMascot?.(e.target.checked);
    });
  }
  window.api.onDesktopMascotChanged?.((on) => {
    if (desktopToggle) desktopToggle.checked = Boolean(on);
  });

  const sizeSlider = $('desktop-mascot-size-slider');
  const sizeVal = $('desktop-mascot-size-val');
  const initSize = Math.min(160, Math.max(60, Number(desktopMascotSize) || 96));
  if (sizeSlider) {
    sizeSlider.value = String(initSize);
    if (sizeVal) sizeVal.textContent = initSize + 'px';
    sizeSlider.addEventListener('input', () => {
      const v = parseInt(sizeSlider.value, 10);
      if (sizeVal) sizeVal.textContent = v + 'px';
      window.api.setDesktopMascotSize?.(v, false);
    });
    sizeSlider.addEventListener('change', () => {
      const v = parseInt(sizeSlider.value, 10);
      window.api.setDesktopMascotSize?.(v, true);
    });
  }

  applyMascotAnimPreference(enabled, false);
}

function initAutoStart(enabled = true) {
  const toggle = $('autostart-toggle');
  if (!toggle) return;
  toggle.checked = Boolean(enabled);
  toggle.addEventListener('change', (e) => {
    window.api.setAutoStart?.(e.target.checked);
  });
  window.api.onAutoStartChanged?.((on) => {
    toggle.checked = Boolean(on);
  });
}

/* ── Start ────────────────────────────────────────────────── */
init().catch(err => {
  console.error('[Init] failed:', err);
  showChat();
});
