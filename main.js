const {
  app,
  BrowserWindow,
  globalShortcut,
  Tray,
  Menu,
  ipcMain,
  desktopCapturer,
  nativeImage,
  shell,
  safeStorage,
  dialog,
  screen,
} = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

/* ══════════════════════════════════════════════════════════════
   ТЕСТОВЫЙ РЕЖИМ (BETA)
   Вставьте сюда URL вашего сервера тестового режима:
   Google Apps Script (…/exec) или Cloudflare Worker (…workers.dev).
   Его также можно указать в приложении: Профиль → Дополнительно.
   Инструкция: server/README.md
   ══════════════════════════════════════════════════════════════ */
const DEFAULT_BETA_GATEWAY_URL = 'https://script.google.com/macros/s/AKfycby0ONgGoHWxXCJerKDOONu4w5o-heCIRcZ9tqy8cVBJnB5PzpFQtU1xnMJpVkaD9ru0CQ/exec';

const SECRET_CONFIG_KEYS = ['apiKey', 'geminiKey', 'openaiKey', 'anthropicKey', 'deepseekKey', 'customKey', 'betaCode'];
const SECRET_MAP_KEYS = ['customKeys'];
const STREAM_IDLE_TIMEOUT_MS = 120000;
const MAX_OUTPUT_TOKENS = 8192;

const SYSTEM_INSTRUCTION =
  'Ты — полезный AI-помощник в оверлей-чате. Отвечай кратко и по делу. ' +
  'Если пользователь отправляет скриншот, изображение или файл, анализируй его содержимое. ' +
  'Отвечай на том языке, на котором к тебе обращаются.';

/* ── Force software rendering ──────────────────────────────── */
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('use-gl', 'swiftshader');
app.commandLine.appendSwitch('disable-software-rasterizer');

/* ── Portable vs Installed Data Directory ───────────────────────── */
const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR);
let customDataDir = null;

if (isPortable) {
  customDataDir = path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data');
} else if (!app.isPackaged) {
  customDataDir = path.join(__dirname, 'data');
}

if (customDataDir) {
  try {
    if (!fs.existsSync(customDataDir)) fs.mkdirSync(customDataDir, { recursive: true });
    app.setPath('userData', customDataDir);
  } catch (err) {
    console.warn('[DataDir] Could not set custom userData path:', err);
  }
}

/* ── Prevent multiple instances ────────────────────────────── */
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

/* ── Paths & State ─────────────────────────────────────────── */
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
let mainWindow = null;
let petWindow = null;
let petDragState = null;
let tray = null;
let isQuitting = false;

/* ── Config helpers (with safeStorage encryption) ──────────── */
function decryptSecret(val) {
  if (typeof val !== 'string' || !val.startsWith('enc:')) return val;
  try {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(val.slice(4), 'base64'));
    }
  } catch {}
  return '';
}

function encryptSecret(val) {
  if (typeof val !== 'string' || !val || val.startsWith('enc:')) return val;
  try {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(val).toString('base64');
    }
  } catch {}
  return val;
}

function mapValues(obj, fn) {
  const out = {};
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) out[k] = fn(v);
  }
  return out;
}

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      const fallback = path.join(app.getPath('appData'), 'ai-overlay', 'config.json');
      if (fs.existsSync(fallback) && fallback !== CONFIG_PATH) {
        fs.writeFileSync(CONFIG_PATH, fs.readFileSync(fallback, 'utf8'), 'utf8');
      }
    }
    if (!fs.existsSync(CONFIG_PATH)) return {};
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    for (const k of SECRET_CONFIG_KEYS) if (raw[k]) raw[k] = decryptSecret(raw[k]);
    for (const k of SECRET_MAP_KEYS) if (raw[k]) raw[k] = mapValues(raw[k], decryptSecret);
    return raw;
  } catch (err) {
    console.warn('[Config] load failed:', err.message);
    return {};
  }
}

function saveConfig(data) {
  const current = loadConfig();
  const cleanedData = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (v !== undefined) cleanedData[k] = v;
  }
  const merged = { ...current, ...cleanedData };
  if (Object.prototype.hasOwnProperty.call(cleanedData, 'geminiKey')) {
    delete merged.apiKey;
  }
  const toDisk = { ...merged };
  for (const k of SECRET_CONFIG_KEYS) if (toDisk[k]) toDisk[k] = encryptSecret(toDisk[k]);
  for (const k of SECRET_MAP_KEYS) if (toDisk[k]) toDisk[k] = mapValues(toDisk[k], encryptSecret);
  const dir = path.dirname(CONFIG_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(toDisk, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
  return merged;
}

function ensureDeviceId() {
  const conf = loadConfig();
  if (conf.deviceId && /^[0-9a-f-]{36}$/i.test(conf.deviceId)) return conf.deviceId;
  const id = crypto.randomUUID();
  saveConfig({ deviceId: id });
  return id;
}

const IS_AUTOSTART_LAUNCH = process.argv.includes('--autostart');

/* ── Auto-start (Windows Login Item: works for Installed & Portable) ── */
function getAutoStartExePath() {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

function getAutoStartEnabled() {
  const conf = loadConfig();
  if (app.isPackaged) {
    try {
      const s = app.getLoginItemSettings({ path: getAutoStartExePath(), args: ['--autostart'] });
      if (typeof s.openAtLogin === 'boolean') return s.openAtLogin;
    } catch {}
  }
  return conf.autoStart !== undefined ? Boolean(conf.autoStart) : true;
}

function setAutoStart(enabled) {
  const on = Boolean(enabled);
  saveConfig({ autoStart: on });
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({
        openAtLogin: on,
        path: getAutoStartExePath(),
        args: ['--autostart'],
      });
    } catch (err) {
      console.warn('[AutoStart] setLoginItemSettings failed:', err);
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('autostart-changed', on);
  }
  updateTrayMenu();
  return on;
}

/* ── Window ────────────────────────────────────────────────── */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 750,
    height: 460,
    x: 24,
    y: 24,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    frame: false,
    transparent: true,
    resizable: true,
    minWidth: 400,
    minHeight: 250,
    maxWidth: 1200,
    maxHeight: 800,
    skipTaskbar: false,
    show: !IS_AUTOSTART_LAUNCH,
    alwaysOnTop: true,
    fullscreenable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  mainWindow.webContents.on('console-message', (_, level, message, line, sourceId) => {
    console.log(`[Renderer ${level}] ${message} (${sourceId}:${line})`);
  });

  // Безопасность: окно не должно никуда навигироваться (например, при drop файла)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== mainWindow.webContents.getURL()) e.preventDefault();
  });

  mainWindow.setAlwaysOnTop(true, 'screen-saver', 1);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (!IS_AUTOSTART_LAUNCH) {
    mainWindow.show();
    mainWindow.focus();
  }

  mainWindow.webContents.on('context-menu', (e, params) => {
    const items = [];
    if (params.isEditable) {
      items.push({ label: 'Вырезать', role: 'cut', enabled: params.editFlags.canCut });
      items.push({ label: 'Копировать', role: 'copy', enabled: params.editFlags.canCopy });
      items.push({ label: 'Вставить', role: 'paste', enabled: params.editFlags.canPaste });
      items.push({ type: 'separator' });
      items.push({ label: 'Выделить всё', role: 'selectAll' });
    } else if (params.selectionText && params.selectionText.trim() !== '') {
      items.push({ label: 'Копировать', role: 'copy' });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: mainWindow });
  });

  mainWindow.on('hide', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window-visibility', false);
  });
  mainWindow.on('show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window-visibility', true);
  });
  mainWindow.on('minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window-visibility', false);
  });
  mainWindow.on('restore', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window-visibility', true);
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function showWindow() {
  if (!mainWindow) return;
  mainWindow.show();
  mainWindow.focus();
}

function toggleWindow() {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) mainWindow.hide();
  else showWindow();
}

/* ── Desktop Mascot Widget ─────────────────────────────────── */
const PET_MIN_SIZE = 60;
const PET_MAX_SIZE = 160;
const PET_DEFAULT_SIZE = 96;
const PET_PAD = 24;

function getPetWindowSize(conf = null) {
  const c = conf || loadConfig();
  const planet = clampNumber(c.desktopMascotSize, PET_MIN_SIZE, PET_MAX_SIZE, PET_DEFAULT_SIZE);
  return planet + PET_PAD;
}

function clampPetPosition(x, y, winSize) {
  const s = winSize || getPetWindowSize();
  const displays = screen.getAllDisplays();
  const target = displays.find(d => {
    const wa = d.workArea;
    return x + s / 2 >= wa.x && x + s / 2 <= wa.x + wa.width &&
           y + s / 2 >= wa.y && y + s / 2 <= wa.y + wa.height;
  }) || screen.getPrimaryDisplay();
  const wa = target.workArea;
  return {
    x: Math.round(Math.max(wa.x, Math.min(wa.x + wa.width - s, x))),
    y: Math.round(Math.max(wa.y, Math.min(wa.y + wa.height - s, y))),
  };
}

function stopPetDrag() {
  if (!petDragState) return { moved: false };
  const moved = petDragState.moved;
  clearInterval(petDragState.timer);
  petDragState = null;
  if (petWindow && !petWindow.isDestroyed()) {
    const b = petWindow.getBounds();
    const clamped = clampPetPosition(b.x, b.y, b.width);
    petWindow.setBounds({ x: clamped.x, y: clamped.y, width: b.width, height: b.height });
    if (moved) saveConfig({ mascotPos: clamped });
  }
  return { moved };
}

function resizeMascotWindow(rawPlanetSize) {
  const planet = Math.round(clampNumber(rawPlanetSize, PET_MIN_SIZE, PET_MAX_SIZE, PET_DEFAULT_SIZE));
  const newSize = planet + PET_PAD;
  if (!petWindow || petWindow.isDestroyed()) return planet;
  const b = petWindow.getBounds();
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  const clamped = clampPetPosition(cx - newSize / 2, cy - newSize / 2, newSize);
  petWindow.setResizable(true);
  petWindow.setMinimumSize(newSize, newSize);
  petWindow.setMaximumSize(newSize, newSize);
  petWindow.setBounds({ x: clamped.x, y: clamped.y, width: newSize, height: newSize });
  petWindow.setResizable(false);
  return planet;
}

function createMascotWindow() {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.show();
    return;
  }
  const conf = loadConfig();
  const winSize = getPetWindowSize(conf);
  const wa = screen.getPrimaryDisplay().workArea;
  const defX = wa.x + wa.width - winSize - 20;
  const defY = wa.y + wa.height - winSize - 20;
  const saved = conf.mascotPos && Number.isFinite(conf.mascotPos.x) && Number.isFinite(conf.mascotPos.y)
    ? clampPetPosition(conf.mascotPos.x, conf.mascotPos.y, winSize)
    : { x: defX, y: defY };

  petWindow = new BrowserWindow({
    width: winSize,
    height: winSize,
    minWidth: winSize,
    minHeight: winSize,
    maxWidth: winSize,
    maxHeight: winSize,
    x: saved.x,
    y: saved.y,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-mascot.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  petWindow.setAlwaysOnTop(true, 'screen-saver', 1);
  petWindow.loadFile(path.join(__dirname, 'renderer', 'mascot.html'));
  petWindow.on('closed', () => {
    if (petDragState) { clearInterval(petDragState.timer); petDragState = null; }
    petWindow = null;
  });
}

function destroyMascotWindow() {
  if (petDragState) { clearInterval(petDragState.timer); petDragState = null; }
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.destroy();
  }
  petWindow = null;
}

function setDesktopMascot(enabled) {
  const on = Boolean(enabled);
  saveConfig({ desktopMascot: on });
  if (on) createMascotWindow();
  else destroyMascotWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop-mascot-changed', on);
  }
  updateTrayMenu();
}

/* ── Tray ──────────────────────────────────────────────────── */
function updateTrayMenu() {
  if (!tray) return;
  const conf = loadConfig();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть чат', click: showWindow },
    {
      label: 'Планетка на экране',
      type: 'checkbox',
      checked: Boolean(conf.desktopMascot),
      click: (item) => setDesktopMascot(item.checked),
    },
    {
      label: 'Запуск вместе с Windows',
      type: 'checkbox',
      checked: getAutoStartEnabled(),
      click: (item) => setAutoStart(item.checked),
    },
    { type: 'separator' },
    { label: 'Выход', click: () => { isQuitting = true; app.quit(); } },
  ]));
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon-tray.png');
  let icon;
  try {
    icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  } catch {
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip('AI Chat Overlay');
  updateTrayMenu();
  tray.on('click', toggleWindow);
}

/* ══════════════════════════════════════════════════════════════
   CONVERSATION HELPERS
   Формат сообщений от renderer:
   { role: 'user'|'assistant', text: string,
     attachments: [{ kind: 'image'|'file', name, mime, data?(base64), text? }] }
   ══════════════════════════════════════════════════════════════ */
function stripDataUrl(val) {
  if (typeof val !== 'string') return '';
  if (val === '(image)') return '';
  return val.replace(/^data:[^;]+;base64,/, '').trim();
}

function legacyText(m) {
  if (typeof m.text === 'string') return m.text;
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.parts)) return m.parts.filter(p => p && p.text).map(p => p.text).join('\n');
  return '';
}

function legacyBinaries(m) {
  const out = [];
  if (m.image) {
    const data = stripDataUrl(typeof m.image === 'object' ? (m.image.base64 || m.image.dataUrl || m.image.data) : m.image);
    if (data) out.push({ kind: 'image', mime: (typeof m.image === 'object' && m.image.mimeType) || 'image/png', data, name: 'image.png' });
  }
  if (!out.length && Array.isArray(m.parts)) {
    for (const p of m.parts) {
      if (p && p.inlineData) {
        const data = stripDataUrl(p.inlineData.data);
        if (data) out.push({ kind: 'image', mime: p.inlineData.mimeType || 'image/png', data, name: 'image.png' });
      }
    }
  }
  return out;
}

function formatFileBlock(a) {
  const name = a.name || 'file.txt';
  return `--- Файл: ${name} ---\n${a.text}\n--- Конец файла: ${name} ---`;
}

/**
 * Нормализует диалог: роли, чередование user/assistant, текстовые файлы
 * встраиваются в текст, бинарные вложения (картинки/PDF) остаются только
 * в последних сообщениях (экономия трафика и токенов).
 */
function prepareConversation(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m) continue;
    const role = (m.role === 'assistant' || m.role === 'model' || m.role === 'ai') ? 'assistant' : 'user';
    let text = legacyText(m) || '';
    let binaries = [];

    if (Array.isArray(m.attachments)) {
      const fileBlocks = [];
      for (const a of m.attachments) {
        if (!a) continue;
        if (typeof a.text === 'string') {
          fileBlocks.push(formatFileBlock(a));
        } else {
          const data = stripDataUrl(a.data);
          if (!data) continue;
          const mime = a.mime || 'application/octet-stream';
          binaries.push({ kind: a.kind === 'image' || mime.startsWith('image/') ? 'image' : 'document', mime, data, name: a.name || 'file' });
        }
      }
      if (fileBlocks.length) text = [fileBlocks.join('\n\n'), text].filter(Boolean).join('\n\n');
    } else {
      binaries = legacyBinaries(m);
    }

    if (out.length === 0 && role === 'assistant') continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      if (text) prev.text = prev.text ? `${prev.text}\n\n${text}` : text;
      prev.binaries.push(...binaries);
    } else {
      out.push({ role, text, binaries });
    }
  }

  if (out.length === 0) out.push({ role: 'user', text: 'Привет', binaries: [] });

  // Бинарные вложения передаём только для последних 6 сообщений
  const keepFrom = Math.max(0, out.length - 6);
  out.forEach((m, i) => {
    if (m.binaries.length && i < keepFrom) {
      const names = m.binaries.map(b => (b.kind === 'image' ? '[изображение]' : `[файл: ${b.name}]`)).join(' ');
      m.text = m.text ? `${names} ${m.text}` : names;
      m.binaries = [];
    }
    if (!m.text) m.text = m.binaries.length ? 'Проанализируй вложение.' : '...';
  });
  return out;
}

function toGeminiContents(conv) {
  return conv.map(m => {
    const parts = m.binaries.map(b => ({ inlineData: { mimeType: b.mime, data: b.data } }));
    parts.push({ text: m.text });
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });
}

function toOpenAiMessages(conv) {
  return conv.map(m => {
    if (!m.binaries.length) return { role: m.role, content: m.text };
    const content = [{ type: 'text', text: m.text }];
    for (const b of m.binaries) {
      if (b.kind === 'image') {
        content.push({ type: 'image_url', image_url: { url: `data:${b.mime};base64,${b.data}` } });
      } else {
        content.push({ type: 'file', file: { filename: b.name, file_data: `data:${b.mime};base64,${b.data}` } });
      }
    }
    return { role: m.role, content };
  });
}

function toAnthropicMessages(conv) {
  return conv.map(m => {
    if (!m.binaries.length) return { role: m.role, content: m.text };
    const content = [];
    for (const b of m.binaries) {
      if (b.kind === 'image') content.push({ type: 'image', source: { type: 'base64', media_type: b.mime, data: b.data } });
      else content.push({ type: 'document', source: { type: 'base64', media_type: b.mime, data: b.data } });
    }
    content.push({ type: 'text', text: m.text });
    return { role: m.role, content };
  });
}

/* ══════════════════════════════════════════════════════════════
   STREAMING INFRASTRUCTURE
   ══════════════════════════════════════════════════════════════ */

/**
 * Собирает токены и отправляет их в renderer пачками (~30 мс).
 * Каждое событие несёт полный текст (fullText), а финальное событие
 * done всегда отправляется ПОСЛЕ всех токенов — текст не теряется,
 * даже если модель пишет очень быстро.
 */
class StreamEmitter {
  constructor(win, streamId) {
    this.win = win;
    this.streamId = streamId;
    this.fullText = '';
    this.pending = '';
    this.timer = null;
    this.inThinking = false;
    this.finished = false;
  }
  send(payload) {
    const w = this.win;
    if (w && !w.isDestroyed()) w.webContents.send('stream-token', { streamId: this.streamId, ...payload });
  }
  push(token) {
    if (!token || this.finished) return;
    this.fullText += token;
    this.pending += token;
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 30);
  }
  thought(t) {
    if (!t) return;
    if (!this.inThinking) { this.inThinking = true; this.push('<think>'); }
    this.push(t);
  }
  content(t) {
    if (!t) return;
    this.closeThinking();
    this.push(t);
  }
  closeThinking() {
    if (this.inThinking) { this.inThinking = false; this.push('</think>\n\n'); }
  }
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.pending) return;
    const token = this.pending;
    this.pending = '';
    this.send({ token, fullText: this.fullText, done: false });
  }
  finish(extra = {}) {
    if (this.finished) return;
    this.flush();
    this.finished = true;
    this.send({ fullText: this.fullText, done: true, ...extra });
  }
}

function createIdleWatchdog(onTimeout, ms) {
  let timer = setTimeout(onTimeout, ms);
  return {
    touch() { clearTimeout(timer); timer = setTimeout(onTimeout, ms); },
    stop() { clearTimeout(timer); },
  };
}

function tryParseJson(s) {
  try { return JSON.parse(s); } catch { return undefined; }
}

/**
 * Надёжный SSE-парсер: поддерживает \r\n, многострочные data:, отсутствие
 * пустых строк между событиями, и не глотает ошибки из обработчика.
 */
async function parseSseStream(res, onData, onActivity) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    onActivity?.();
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      const j = tryParseJson(payload);
      if (j !== undefined) onData(j);
    }
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let pending = [];

  const flushPending = () => {
    if (!pending.length) return false;
    const joined = pending.join('\n');
    pending = [];
    if (joined.trim() === '[DONE]') return true;
    const j = tryParseJson(joined);
    if (j !== undefined) onData(j);
    return false;
  };

  const processLine = (raw) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line === '') return flushPending();
    if (line.startsWith(':') || !line.startsWith('data:')) return false;
    const payload = line.slice(5).replace(/^ /, '');
    if (!pending.length) {
      if (payload.trim() === '[DONE]') return true;
      const j = tryParseJson(payload);
      if (j !== undefined) { onData(j); return false; }
    }
    pending.push(payload);
    const j2 = tryParseJson(pending.join('\n'));
    if (j2 !== undefined) { pending = []; onData(j2); }
    return false;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onActivity?.();
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (processLine(line)) return;
      }
    }
    buffer += decoder.decode();
    if (buffer) processLine(buffer);
    flushPending();
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

async function readErrorMessage(res, label) {
  let raw = '';
  try { raw = await res.text(); } catch {}
  let msg = '';
  const d = tryParseJson(raw);
  if (d !== undefined) {
    const e = Array.isArray(d) ? d[0]?.error : d.error;
    if (e && typeof e === 'object' && e.message) msg = e.message;
    else if (typeof e === 'string') msg = e;
    else if (d.message) msg = d.message;
    else if (d.detail) msg = typeof d.detail === 'string' ? d.detail : JSON.stringify(d.detail);
  }
  if (!msg) msg = raw ? raw.replace(/\s+/g, ' ').slice(0, 220) : (res.statusText || 'Error');

  let hint = '';
  if (res.status === 401 || res.status === 403) hint = ' Проверьте API-ключ.';
  else if (res.status === 404) hint = ' Проверьте ID модели и адрес сервера.';
  else if (res.status === 429) hint = ' Превышен лимит запросов, попробуйте позже.';
  return `${label} (HTTP ${res.status}): ${msg}${hint}`;
}

function humanizeError(err) {
  if (!err) return 'Неизвестная ошибка';
  const code = err.cause?.code || err.code;
  if (code === 'ECONNREFUSED') return 'Не удалось подключиться к серверу модели (соединение отклонено). Проверьте адрес и что сервер запущен.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'Сервер не найден. Проверьте адрес и подключение к интернету.';
  if (code === 'ECONNRESET') return 'Соединение с сервером было сброшено.';
  if (code === 'CERT_HAS_EXPIRED' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') return 'Ошибка SSL-сертификата сервера.';
  if (err.name === 'AbortError') return 'Запрос прерван.';
  if (err.message === 'fetch failed') return 'Сетевая ошибка: ' + (err.cause?.message || 'нет соединения');
  return err.message || String(err);
}

/* ══════════════════════════════════════════════════════════════
   PROVIDERS
   ══════════════════════════════════════════════════════════════ */
function normalizeBaseUrl(rawUrl, provider) {
  if (provider === 'deepseek') return 'https://api.deepseek.com';
  if (provider === 'openai' && (!rawUrl || !rawUrl.trim())) return 'https://api.openai.com/v1';
  if (!rawUrl || !rawUrl.trim()) return 'http://localhost:11434/v1';
  let u = rawUrl.trim().replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/, '');
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  try {
    const parsed = new URL(u);
    if (!parsed.pathname || parsed.pathname === '/') u = parsed.origin + '/v1';
  } catch {}
  return u;
}

function urlKey(u) {
  return String(u || '').trim().replace(/\/+$/, '').toLowerCase();
}

function resolveApiKey(conf, provider, baseUrl) {
  if (provider === 'custom') {
    const map = conf.customKeys || {};
    const k = urlKey(baseUrl || conf.customUrl);
    if (k && Object.prototype.hasOwnProperty.call(map, k)) return map[k] || '';
    return conf.customKey || '';
  }
  if (provider === 'gemini') return conf.geminiKey !== undefined ? (conf.geminiKey || '') : (conf.apiKey || '');
  return conf[`${provider}Key`] || '';
}

async function streamGemini({ apiKey, model, conv, emitter, signal, touch }) {
  if (!apiKey) throw new Error('Не указан API-ключ Gemini. Добавьте его в менеджере моделей.');
  const cleanModel = (model || 'gemini-2.0-flash').trim().replace(/^models\//, '');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: toGeminiContents(conv),
      generationConfig: { temperature: 0.7, maxOutputTokens: MAX_OUTPUT_TOKENS },
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
    }),
    signal,
  });
  touch();
  if (!res.ok) throw new Error(await readErrorMessage(res, 'Gemini API'));

  let finishReason = '';
  let blockReason = '';
  await parseSseStream(res, (data) => {
    if (data.error) throw new Error(data.error.message || 'Gemini streaming error');
    if (data.promptFeedback?.blockReason) blockReason = data.promptFeedback.blockReason;
    const cand = data.candidates?.[0];
    if (cand?.finishReason) finishReason = cand.finishReason;
    for (const p of cand?.content?.parts || []) {
      if (!p.text) continue;
      if (p.thought) emitter.thought(p.text);
      else emitter.content(p.text);
    }
  }, touch);

  if (!emitter.fullText.trim()) {
    if (blockReason) throw new Error(`Запрос заблокирован фильтром Gemini: ${blockReason}`);
    if (finishReason && finishReason !== 'STOP') throw new Error(`Модель завершила ответ с кодом: ${finishReason}`);
  }
}

async function streamOpenAI({ apiKey, model, conv, baseUrl, provider, emitter, signal, touch }) {
  const messages = toOpenAiMessages(conv);
  messages.unshift({ role: 'system', content: SYSTEM_INSTRUCTION });

  const cleanBase = normalizeBaseUrl(baseUrl, provider);
  const targetUrl = `${cleanBase}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = { model: model || 'gpt-4o-mini', messages, stream: true };
  if (provider === 'openai') {
    // Новые модели OpenAI (o-series, gpt-5) не принимают max_tokens и temperature≠1
    body.max_completion_tokens = MAX_OUTPUT_TOKENS;
  } else {
    body.max_tokens = MAX_OUTPUT_TOKENS;
    body.temperature = 0.7;
  }
  const payload = JSON.stringify(body);

  let res = await fetch(targetUrl, { method: 'POST', headers, body: payload, signal });
  touch();

  if (res.status === 404) {
    const altUrl = targetUrl.includes('/v1/chat/completions')
      ? targetUrl.replace('/v1/chat/completions', '/chat/completions')
      : targetUrl.replace('/chat/completions', '/v1/chat/completions');
    if (altUrl !== targetUrl) {
      try {
        const altRes = await fetch(altUrl, { method: 'POST', headers, body: payload, signal });
        if (altRes.status !== 404) res = altRes;
      } catch (e) {
        if (signal.aborted) throw e;
      }
    }
  }

  if (!res.ok) throw new Error(await readErrorMessage(res, 'API'));

  // Некоторые прокси игнорируют stream:true и возвращают обычный JSON
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    const msg = data.choices?.[0]?.message || {};
    const reasoning = msg.reasoning_content || msg.reasoning || '';
    if (reasoning) emitter.thought(reasoning);
    const content = typeof msg.content === 'string' ? msg.content
      : Array.isArray(msg.content) ? msg.content.map(c => c.text || '').join('') : (msg.text || '');
    emitter.content(content);
    return;
  }

  await parseSseStream(res, (data) => {
    if (data.error) {
      throw new Error(data.error.message || (typeof data.error === 'string' ? data.error : JSON.stringify(data.error)));
    }
    const choice = data.choices?.[0];
    const delta = choice?.delta || choice?.message || {};
    const reasoning = delta.reasoning_content || delta.reasoning || delta.thinking || '';
    if (typeof reasoning === 'string' && reasoning) emitter.thought(reasoning);

    let content = delta.content;
    if (Array.isArray(content)) content = content.map(c => c.text || '').join('');
    if (typeof content !== 'string' || !content) content = typeof delta.text === 'string' ? delta.text : (choice?.text || '');
    if (content) emitter.content(content);
  }, touch);
}

async function streamAnthropic({ apiKey, model, conv, emitter, signal, touch }) {
  if (!apiKey) throw new Error('Не указан API-ключ Anthropic. Добавьте его в менеджере моделей.');
  const targetModel = model || 'claude-sonnet-4-5';
  const maxTokens = /^claude-3-(opus|haiku|sonnet)-2024/i.test(targetModel) ? 4096 : MAX_OUTPUT_TOKENS;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: targetModel,
      max_tokens: maxTokens,
      messages: toAnthropicMessages(conv),
      system: SYSTEM_INSTRUCTION,
      stream: true,
    }),
    signal,
  });
  touch();
  if (!res.ok) throw new Error(await readErrorMessage(res, 'Anthropic API'));

  await parseSseStream(res, (data) => {
    if (data.type === 'error') throw new Error(data.error?.message || 'Anthropic streaming error');
    if (data.type === 'content_block_delta') {
      if (data.delta?.type === 'thinking_delta' && data.delta.thinking) emitter.thought(data.delta.thinking);
      else if (data.delta?.text) emitter.content(data.delta.text);
    }
  }, touch);
}

/* ══════════════════════════════════════════════════════════════
   BETA GATEWAY (Google Apps Script / любой совместимый сервер)
   API-ключи хранятся ТОЛЬКО на сервере. Клиент получает лишь список
   моделей и готовые ответы — ключи невозможно вытащить из программы.
   ══════════════════════════════════════════════════════════════ */
function getBetaGatewayUrl() {
  return String(DEFAULT_BETA_GATEWAY_URL || '').trim();
}

function buildBetaGatewayRequest(payload) {
  const conf = loadConfig();
  const url = getBetaGatewayUrl();
  if (!url) {
    const e = new Error('Сервер тестового режима не настроен.');
    e.code = 'no_gateway';
    throw e;
  }
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Некорректный адрес сервера тестового режима'); }
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    throw new Error('Адрес сервера тестового режима должен начинаться с https://');
  }
  return {
    url,
    body: JSON.stringify({
      ...payload,
      deviceId: ensureDeviceId(),
      code: conf.betaCode || '',
      appVersion: app.getVersion(),
      client: 'ai-overlay',
    }),
  };
}

async function betaRequest(payload, { signal, timeoutMs = 150000 } = {}) {
  const { url, body } = buildBetaGatewayRequest(payload);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body,
      redirect: 'follow',
      signal: controller.signal,
    });
    const raw = await res.text();
    const data = tryParseJson(raw);
    if (!data || typeof data !== 'object') {
      if (!res.ok) throw new Error(`Сервер тестового режима недоступен (HTTP ${res.status})`);
      throw new Error('Сервер тестового режима вернул некорректный ответ. Проверьте, что веб-приложение развернуто с доступом «Все» (Anyone).');
    }
    if (!data.ok) {
      const e = new Error(data.error || 'Ошибка сервера тестового режима');
      e.code = data.code;
      e.quota = data.quota;
      e.requireCode = data.requireCode;
      throw e;
    }
    return data;
  } catch (err) {
    if (timedOut) throw new Error('Сервер тестового режима не ответил вовремя');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

function sanitizeBetaModels(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(m => m && typeof m.id === 'string' && /^[\w.\-:/@]{1,100}$/.test(m.id))
    .slice(0, 50)
    .map(m => ({
      id: m.id,
      label: String(m.label || m.id).slice(0, 80),
      description: m.description ? String(m.description).slice(0, 200) : '',
      vision: Boolean(m.vision),
      files: Boolean(m.files),
    }));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
  });
}

async function typewrite(emitter, text, kind, signal) {
  if (!text) return;
  const steps = Math.max(1, Math.min(60, Math.ceil(text.length / 14)));
  const size = Math.ceil(text.length / steps);
  for (let i = 0; i < text.length; i += size) {
    const piece = text.slice(i, i + size);
    if (kind === 'thought') emitter.thought(piece);
    else emitter.content(piece);
    await sleep(18, signal);
  }
}

async function streamBeta({ model, conv, emitter, signal, touch, ctx }) {
  const messages = conv.map(m => ({
    role: m.role,
    text: m.text,
    attachments: m.binaries.map(b => ({ kind: b.kind, mime: b.mime, data: b.data, name: b.name })),
  }));
  const { url, body } = buildBetaGatewayRequest({ action: 'chat', model, messages, stream: true });

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' },
    body,
    redirect: 'follow',
    signal,
  });
  touch();

  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    if (!res.ok) throw new Error(`Сервер тестового режима недоступен (HTTP ${res.status})`);
    await parseSseStream(res, (data) => {
      if (data.quota) ctx.quota = data.quota;
      if (data.error) {
        const e = new Error(data.error);
        e.code = data.code;
        e.quota = data.quota;
        throw e;
      }
      if (data.thought) emitter.thought(String(data.thought));
      if (data.token) emitter.content(String(data.token));
    }, touch);
    return;
  }

  const raw = await res.text();
  const data = tryParseJson(raw);
  if (!data || typeof data !== 'object') {
    if (!res.ok) throw new Error(`Сервер тестового режима недоступен (HTTP ${res.status})`);
    throw new Error('Сервер тестового режима вернул некорректный ответ. Проверьте, что веб-приложение развернуто с доступом «Все» (Anyone).');
  }
  if (!data.ok) {
    const e = new Error(data.error || 'Ошибка сервера тестового режима');
    e.code = data.code;
    e.quota = data.quota;
    e.requireCode = data.requireCode;
    throw e;
  }
  if (data.quota) ctx.quota = data.quota;
  const text = String(data.text || '');
  const thought = String(data.thought || '');
  if (!text && !thought) throw new Error('Модель вернула пустой ответ');
  // Google Apps Script отдаёт ответ целиком — показываем его с эффектом печати
  await typewrite(emitter, thought, 'thought', signal);
  emitter.closeThinking();
  await typewrite(emitter, text, 'content', signal);
}

/* ══════════════════════════════════════════════════════════════
   IPC
   ══════════════════════════════════════════════════════════════ */
const activeStreams = new Map();

function clampNumber(v, min, max, def) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function setupIPC() {
  ipcMain.handle('get-config', () => {
    const conf = loadConfig();
    return {
      ...conf,
      autoStart: getAutoStartEnabled(),
      betaGatewayUrl: conf.betaGatewayUrl || '',
      betaGatewayDefault: DEFAULT_BETA_GATEWAY_URL,
    };
  });
  ipcMain.handle('set-autostart', (_, enabled) => {
    const on = setAutoStart(enabled);
    return { success: true, enabled: on };
  });
  ipcMain.handle('save-config', (_, data) => {
    saveConfig(data);
    if (data && Object.prototype.hasOwnProperty.call(data, 'mascotAnimation') && petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('mascot-anim-changed', data.mascotAnimation !== false);
    }
    return true;
  });
  ipcMain.handle('get-app-info', () => ({ version: app.getVersion(), isPackaged: app.isPackaged }));

  /* ── Desktop Mascot IPC ── */
  ipcMain.handle('set-desktop-mascot', (_, enabled) => {
    setDesktopMascot(enabled);
    return { success: true, enabled: Boolean(enabled) };
  });
  ipcMain.handle('set-desktop-mascot-size', (_, size, persist = false) => {
    const clamped = resizeMascotWindow(size);
    if (persist) {
      const patch = { desktopMascotSize: clamped };
      if (petWindow && !petWindow.isDestroyed()) {
        const b = petWindow.getBounds();
        patch.mascotPos = { x: b.x, y: b.y };
      }
      saveConfig(patch);
    }
    return clamped;
  });
  ipcMain.handle('mascot-get-state', () => {
    const conf = loadConfig();
    return { mascotAnimation: conf.mascotAnimation !== false };
  });
  ipcMain.handle('mascot-toggle-chat', () => {
    toggleWindow();
    return true;
  });
  ipcMain.handle('mascot-disable', () => {
    setDesktopMascot(false);
    return true;
  });
  ipcMain.on('mascot-drag-start', () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    if (petDragState) { clearInterval(petDragState.timer); petDragState = null; }
    const pt = screen.getCursorScreenPoint();
    const b = petWindow.getBounds();
    const state = {
      cursorX: pt.x,
      cursorY: pt.y,
      winX: b.x,
      winY: b.y,
      width: b.width,
      height: b.height,
      lastX: b.x,
      lastY: b.y,
      moved: false,
      timer: null,
    };
    state.timer = setInterval(() => {
      if (!petWindow || petWindow.isDestroyed()) {
        clearInterval(state.timer);
        petDragState = null;
        return;
      }
      const cur = screen.getCursorScreenPoint();
      const dx = cur.x - state.cursorX;
      const dy = cur.y - state.cursorY;
      if (!state.moved && Math.hypot(dx, dy) > 4) state.moved = true;
      if (!state.moved) return;
      const nx = Math.round(state.winX + dx);
      const ny = Math.round(state.winY + dy);
      if (nx !== state.lastX || ny !== state.lastY) {
        state.lastX = nx;
        state.lastY = ny;
        petWindow.setBounds({ x: nx, y: ny, width: state.width, height: state.height });
      }
    }, 16);
    petDragState = state;
  });
  ipcMain.handle('mascot-drag-end', () => stopPetDrag());

  ipcMain.handle('stream-message', async (event, req = {}) => {
    const { provider = 'gemini', model, baseUrl, messages, streamId } = req;
    if (!streamId) return { success: false, error: 'streamId не задан' };

    const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const controller = new AbortController();
    const state = { userStopped: false, timedOut: false };
    activeStreams.set(streamId, { controller, state });

    const emitter = new StreamEmitter(win, streamId);
    const idle = createIdleWatchdog(() => { state.timedOut = true; controller.abort(); }, STREAM_IDLE_TIMEOUT_MS);
    const ctx = { quota: null };

    try {
      const conf = loadConfig();
      const conv = prepareConversation(messages);
      const args = {
        apiKey: resolveApiKey(conf, provider, baseUrl),
        model,
        conv,
        baseUrl,
        provider,
        emitter,
        signal: controller.signal,
        touch: idle.touch,
        ctx,
      };

      if (provider === 'gemini') await streamGemini(args);
      else if (provider === 'openai') await streamOpenAI({ ...args, baseUrl: 'https://api.openai.com/v1' });
      else if (provider === 'anthropic') await streamAnthropic(args);
      else if (provider === 'deepseek') await streamOpenAI(args);
      else if (provider === 'custom') await streamOpenAI({ ...args, baseUrl: baseUrl || conf.customUrl || 'http://localhost:11434/v1' });
      else if (provider === 'beta') await streamBeta(args);
      else throw new Error(`Неизвестный провайдер: ${provider}`);

      emitter.closeThinking();
      if (!emitter.fullText.trim()) throw new Error('Модель вернула пустой ответ');
      emitter.finish({ quota: ctx.quota });
      return { success: true, text: emitter.fullText, quota: ctx.quota };
    } catch (err) {
      emitter.closeThinking();
      if (state.userStopped) {
        emitter.finish({ stopped: true });
        return { success: true, stopped: true, text: emitter.fullText };
      }
      const msg = state.timedOut ? 'Превышено время ожидания ответа от модели' : humanizeError(err);
      const quota = err.quota || ctx.quota || null;
      emitter.finish({ error: msg, quota });
      return { success: false, error: msg, text: emitter.fullText, quota, code: err.code };
    } finally {
      idle.stop();
      activeStreams.delete(streamId);
    }
  });

  ipcMain.handle('stop-stream', (_, streamId) => {
    const entry = activeStreams.get(streamId);
    if (!entry) return { success: false };
    entry.state.userStopped = true;
    entry.controller.abort();
    return { success: true };
  });

  /* ── Beta ── */
  ipcMain.handle('beta-connect', async (_, opts = {}) => {
    const patch = {};
    if (typeof opts.gatewayUrl === 'string') patch.betaGatewayUrl = opts.gatewayUrl.trim();
    if (typeof opts.code === 'string') patch.betaCode = opts.code.trim();
    if (Object.keys(patch).length) saveConfig(patch);

    try {
      const data = await betaRequest({ action: 'config' }, { timeoutMs: 30000 });
      const models = sanitizeBetaModels(data.models);
      const notice = data.notice ? String(data.notice).slice(0, 500) : '';
      saveConfig({ betaModels: models, betaNotice: notice });
      return {
        success: true,
        models,
        notice,
        title: data.title ? String(data.title).slice(0, 80) : '',
        quota: data.quota || null,
        requireCode: Boolean(data.requireCode),
      };
    } catch (err) {
      return {
        success: false,
        error: humanizeError(err),
        code: err.code || '',
        requireCode: Boolean(err.requireCode) || err.code === 'code_required' || err.code === 'bad_code',
        quota: err.quota || null,
      };
    }
  });

  ipcMain.handle('set-hotkey', (_, newShortcut) => {
    try {
      if (typeof newShortcut !== 'string' || !newShortcut) return { success: false, error: 'Некорректное сочетание' };
      const config = loadConfig();
      const oldShortcut = config.hotkey || 'CommandOrControl+Shift+Space';
      if (newShortcut === oldShortcut) return { success: true };
      try { globalShortcut.unregister(oldShortcut); } catch {}

      let ok = false;
      try { ok = globalShortcut.register(newShortcut, toggleWindow); } catch { ok = false; }
      if (ok) {
        saveConfig({ hotkey: newShortcut });
        return { success: true };
      }
      try { globalShortcut.register(oldShortcut, toggleWindow); } catch {}
      return { success: false, error: 'Сочетание клавиш занято другой программой' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('take-screenshot', async () => {
    if (!mainWindow) return { success: false, error: 'Окно недоступно' };
    try {
      // Снимаем тот экран, на котором находится окно
      const display = screen.getDisplayMatching(mainWindow.getBounds()) || screen.getPrimaryDisplay();
      mainWindow.hide();
      await new Promise(r => setTimeout(r, 350));

      const sf = display.scaleFactor || 1;
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Math.round(display.size.width * sf), height: Math.round(display.size.height * sf) },
      });
      if (!sources.length) return { success: false, error: 'Экран не найден' };

      const src = sources.find(s => String(s.display_id) === String(display.id)) || sources[0];
      let img = src.thumbnail;
      if (img.isEmpty()) return { success: false, error: 'Не удалось получить снимок экрана' };
      const { width } = img.getSize();
      if (width > 2560) img = img.resize({ width: 2560, quality: 'good' });
      const jpeg = img.toJPEG(85);
      return { success: true, base64: jpeg.toString('base64'), mime: 'image/jpeg' };
    } catch (err) {
      return { success: false, error: err.message };
    } finally {
      showWindow();
    }
  });

  ipcMain.handle('export-chat', async (_, { content, filename } = {}) => {
    try {
      if (!mainWindow) return { success: false, error: 'Окно недоступно' };
      const ext = path.extname(filename || '').replace('.', '') || 'txt';
      const { filePath, canceled } = await dialog.showSaveDialog(mainWindow, {
        defaultPath: filename,
        title: 'Экспорт диалога',
        filters: [
          { name: ext.toUpperCase(), extensions: [ext] },
          { name: 'Все файлы', extensions: ['*'] },
        ],
      });
      if (canceled || !filePath) return { success: false, canceled: true };
      fs.writeFileSync(filePath, String(content ?? ''), 'utf8');
      return { success: true, filePath };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('hide-window', () => mainWindow?.hide());

  ipcMain.handle('open-external', (_, url) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return shell.openExternal(url);
    } catch {}
    return Promise.reject(new Error('Invalid URL'));
  });

  ipcMain.handle('set-window-scale', (_, rawScale) => {
    if (!mainWindow) return;
    const scale = clampNumber(rawScale, 50, 200, 100);
    const bounds = mainWindow.getBounds();
    const wa = (screen.getDisplayMatching(bounds) || screen.getPrimaryDisplay()).workArea;
    const W = Math.min(wa.width, Math.round(750 * (scale / 100)));
    const H = Math.min(wa.height, Math.round(460 * (scale / 100)));
    mainWindow.setMinimumSize(Math.min(W, Math.round(400 * (scale / 100))), Math.min(H, Math.round(250 * (scale / 100))));
    mainWindow.setMaximumSize(Math.round(1200 * (scale / 100)), Math.round(800 * (scale / 100)));
    const cx = bounds.x + Math.round(bounds.width / 2);
    const cy = bounds.y + Math.round(bounds.height / 2);
    const x = Math.max(wa.x, Math.min(wa.x + wa.width - W, cx - Math.round(W / 2)));
    const y = Math.max(wa.y, Math.min(wa.y + wa.height - H, cy - Math.round(H / 2)));
    mainWindow.setBounds({ x, y, width: W, height: H });
  });
}

/* ── Lifecycle ─────────────────────────────────────────────── */
app.whenReady().then(() => {
  console.log('[AI Overlay] Starting...');
  setupIPC();
  createWindow();
  createTray();
  const conf = loadConfig();
  // По умолчанию включаем автозагрузку при первом запуске собранного приложения (можно отключить в Параметрах)
  if (app.isPackaged && conf.autoStart === undefined) {
    setAutoStart(true);
  } else if (app.isPackaged && conf.autoStart === true) {
    // Обновляем путь в реестре на случай переноса портативного .exe в другую папку
    setAutoStart(true);
  }
  if (conf.desktopMascot) createMascotWindow();
  const hotkey = conf.hotkey || 'CommandOrControl+Shift+Space';
  try {
    if (!globalShortcut.register(hotkey, toggleWindow)) console.warn('[Hotkey] Shortcut is busy:', hotkey);
  } catch (err) {
    console.warn('[Hotkey] Registration failed:', err);
  }
  console.log('[AI Overlay] Ready!');
}).catch(err => {
  console.error('[AI Overlay] Fatal:', err);
});

app.on('second-instance', showWindow);

app.on('before-quit', () => {
  isQuitting = true;
  destroyMascotWindow();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {});
