const state = {
  view: "constructor",
  devices: [],
  presets: [],
  catalogTree: [],
  selectedBrand: "",
  ctorModelKey: "",
  ctorCommandId: "",
  ctorCommands: [],
  ctorPortOverride: null,
  ctorPassOverride: null,
  ctorExtraVars: {},
  ctorCustomOpen: false,
  ctorCustomText: "",
  ctorCustomTitle: "",
  commandsBrandFilter: "",
  commandsConstructorFilter: "all",
  devicesConstructorFilter: "all",
  deviceSearch: "",
  activePresetId: "",
  databaseVersion: 1,
  portsCatalog: null,
  ctorSimSlot: null,
  gateway: null,
  gatewaySending: false,
  gatewayChecking: false,
  historySyncing: false,
  historyFilter: "all",
  historyGatewayFilter: "all",
  // Пользователь вручную нажал «Все телефоны» — тогда не переключаем на активный профиль.
  historyGatewayFilterAllPicked: false,
  gatewayStatus: { text: "", tone: "neutral" },
  // Статус фоновой синхронизации журнала — рисуется постоянной плашкой в шапке «Истории».
  historySyncStatus: { tone: "neutral", text: "" },
  inboxMessages: [],
  inboxPollTimer: null,
  inboxPollDeadline: 0,
  inboxPollBaselineIds: new Set(),
  inboxPollBaselineTime: 0,
  inboxPollPhoneDigits: "",
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const CUSTOM_OPTION = "__custom__";
const STORAGE_KEY = "tracker_hub_static_db_v1";
const SMS_GATEWAY_STORAGE_KEY = "tracker_hub_sms_gateway_v1";
const DELETED_MODELS_STORAGE_KEY = "tracker_hub_deleted_models_v2";
const LEGACY_DELETED_MODELS_STORAGE_KEY = "tracker_hub_deleted_models_v1";
// Прокси живёт на стандартном 443 через nginx stream (SNI-роутер): для 204-44-125-5.sslip.io
// идёт на Caddy, для остальных SNI — на xray/VLESS. Порт 8444 — временный резерв.
const DEFAULT_SMS_PROXY_URL = "https://204-44-125-5.sslip.io/sms-proxy";

// Приводим к каноническому адресу любые старые варианты: с :8444, :443, по http,
// по голому IP 204.44.125.5 или с лишними слешами на конце.
function migrateProxyUrl(url) {
  const value = String(url || "").trim().replace(/\/+$/, "");
  if (!value) return value;
  const legacyPattern = /^(?:https?:)?\/\/(?:204-44-125-5\.sslip\.io|204\.44\.125\.5)(?::\d+)?\/sms-proxy$/i;
  if (legacyPattern.test(value)) return DEFAULT_SMS_PROXY_URL;
  return value;
}
const CORE_VARS = new Set(["ip", "port", "pass", "pin"]);
let storageWarningShown = false;
const variableLabels = {
  ip: "IP сервера",
  port: "Порт",
  apn: "APN",
  apn_user: "Логин APN",
  apn_pass: "Пароль APN",
  pass: "Пароль устройства",
  pin: "PIN-код",
  phone: "Телефон владельца",
};

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function safeStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeStorageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function modelDeletedKey(brand, model) {
  return `${normalizeName(brand)}|${normalizeName(model)}`;
}

function parseDeletedModels(raw) {
  if (raw === null) return new Set();
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : null;
  } catch {
    return null;
  }
}

function loadDeletedModels() {
  const current = parseDeletedModels(safeStorageGet(DELETED_MODELS_STORAGE_KEY)) || new Set();
  const legacyRaw = safeStorageGet(LEGACY_DELETED_MODELS_STORAGE_KEY);
  if (legacyRaw === null) return current;

  const legacy = parseDeletedModels(legacyRaw);
  if (!legacy) return current;

  const merged = new Set([...legacy, ...current]);
  if (safeStorageSet(DELETED_MODELS_STORAGE_KEY, JSON.stringify([...merged]))) {
    safeStorageRemove(LEGACY_DELETED_MODELS_STORAGE_KEY);
  }
  return merged;
}

function saveDeletedModels(set) {
  if (!safeStorageSet(DELETED_MODELS_STORAGE_KEY, JSON.stringify([...set]))) return;
  if (parseDeletedModels(safeStorageGet(LEGACY_DELETED_MODELS_STORAGE_KEY))) {
    safeStorageRemove(LEGACY_DELETED_MODELS_STORAGE_KEY);
  }
}

function isModelDeleted(brand, model) {
  return loadDeletedModels().has(modelDeletedKey(brand, model));
}

function markModelDeleted(brand, model) {
  const set = loadDeletedModels();
  set.add(modelDeletedKey(brand, model));
  saveDeletedModels(set);
}

function unmarkModelDeleted(brand, model) {
  const set = loadDeletedModels();
  if (set.delete(modelDeletedKey(brand, model))) {
    saveDeletedModels(set);
  }
}

const SIM_OPERATOR_LABELS = {
  megafon: "МегаФон",
  beeline: "Билайн",
  yota: "Yota",
  mts: "МТС",
};

function resolveSimOperator(phone = "") {
  const raw = String(phone || "").trim().toLowerCase();
  if (!raw) return "default";
  if (/megafon|мегафон/.test(raw)) return "megafon";
  if (/beeline|билайн/.test(raw)) return "beeline";
  if (/yota|йота/.test(raw)) return "yota";
  if (/mts|мтс/.test(raw)) return "mts";

  const last10 = normalizePhoneLast10(raw);
  if (last10.length < 3) return "default";
  const def = last10.slice(0, 3);

  if (def === "999" || def === "996") return "yota";
  if (def.startsWith("92") || def.startsWith("93")) return "megafon";
  if (def === "903" || def === "905" || def === "906" || def === "909" || def.startsWith("96")) return "beeline";
  if (def.startsWith("91") || def.startsWith("98")) return "mts";
  return "default";
}

function createDefaultGatewayProfile(index = 1, overrides = {}) {
  return {
    id: String(overrides.id || `phone-${index}`),
    name: typeof overrides.name === "string" && overrides.name.trim() ? overrides.name.trim() : `Телефон ${index}`,
    proxyUrl: typeof overrides.proxyUrl === "string" && overrides.proxyUrl.trim()
      ? migrateProxyUrl(overrides.proxyUrl)
      : DEFAULT_SMS_PROXY_URL,
    username: typeof overrides.username === "string" ? overrides.username : "",
    password: typeof overrides.password === "string" ? overrides.password : "",
    simNumber: Number(overrides.simNumber) === 1 ? 1 : 2,
  };
}

function defaultGatewayState() {
  const first = createDefaultGatewayProfile(1);
  return {
    activeProfileId: first.id,
    profiles: [first],
    recentPhones: [],
    history: [],
  };
}

const HISTORY_LIMIT = 1000;
const KNOWN_GATEWAY_BINDINGS = [
  { login: "LPW4BS", deviceId: "3o9epWIh8yNSZOwBP1GfI", fallbackName: "Личный" },
  { login: "O8ZKHB", deviceId: "PlaLTTnUmoDCn4rc2I5jr", fallbackName: "Рабочий" },
];

function getDeviceIdForProfile(profile) {
  if (!profile) return "";
  const cachedEntry = Object.entries(state.gatewayDeviceMap || {}).find(([, pid]) => pid === profile.id);
  if (cachedEntry?.[0]) return cachedEntry[0];
  const loginLower = String(profile.username || profile.login || "").trim().toLowerCase();
  const known = loginLower
    ? KNOWN_GATEWAY_BINDINGS.find((b) => b.login.toLowerCase() === loginLower)
    : null;
  return known?.deviceId || "";
}

function resolveGatewayBinding(item = {}, fallbackProfile = null) {
  const profiles = state.gateway?.profiles || [];
  const rawLogin = String(item.gatewayLogin || item.login || "").trim();
  const rawDeviceId = String(item.deviceId || item.gatewayDeviceId || item.gatewayId || "").trim();
  const rawName = String(item.gatewayPhone || item.gatewayName || "").trim();

  const knownByDevice = rawDeviceId
    ? KNOWN_GATEWAY_BINDINGS.find((b) => b.deviceId === rawDeviceId)
    : null;
  const knownByLogin = rawLogin
    ? KNOWN_GATEWAY_BINDINGS.find((b) => b.login.toLowerCase() === rawLogin.toLowerCase())
    : null;
  const knownByName = rawName
    ? KNOWN_GATEWAY_BINDINGS.find((b) => b.fallbackName.toLowerCase() === rawName.toLowerCase())
    : null;

  const effectiveLogin = rawLogin || knownByDevice?.login || "";
  const effectiveDeviceId = rawDeviceId || knownByLogin?.deviceId || "";

  let matched = null;
  // 1. Сопоставление по login (основной идентификатор)
  if (effectiveLogin) {
    const loginLower = effectiveLogin.toLowerCase();
    matched = profiles.find((p) => String(p.username || p.login || "").trim().toLowerCase() === loginLower) || null;
  }
  // 2. Сопоставление по deviceId (динамическая карта и известные устройства)
  if (!matched && effectiveDeviceId) {
    const mappedId = state.gatewayDeviceMap?.[effectiveDeviceId];
    if (mappedId) {
      matched = profiles.find((p) => p.id === mappedId) || null;
    }
    if (!matched) {
      matched = profiles.find((p) => p.id === effectiveDeviceId) || null;
    }
  }
  // 3. Сопоставление через известную связку имени ("Рабочий"/"Личный") с login
  if (!matched && knownByName) {
    const knownLoginLower = knownByName.login.toLowerCase();
    matched = profiles.find((p) => String(p.username || p.login || "").trim().toLowerCase() === knownLoginLower) || null;
  }
  // 4. Сопоставление по сохранённому gatewayProfileId
  if (!matched && item.gatewayProfileId) {
    matched = profiles.find((p) => p.id === item.gatewayProfileId) || null;
  }
  // 5. Запасной вариант — по названию телефона (gatewayPhone / gatewayName)
  if (!matched && rawName) {
    const nameLower = rawName.toLowerCase();
    matched = profiles.find((p) => String(p.name || "").trim().toLowerCase() === nameLower) || null;
  }

  const resolvedFallbackName = rawName
    || knownByDevice?.fallbackName
    || knownByLogin?.fallbackName
    || fallbackProfile?.name
    || "";

  return {
    profile: matched || (!effectiveLogin && !effectiveDeviceId && !rawName ? fallbackProfile : null),
    gatewayProfileId: matched?.id || "",
    gatewayName: matched?.name || resolvedFallbackName,
    gatewayLogin: matched?.username || effectiveLogin || knownByName?.login || "",
    gatewayDeviceId: effectiveDeviceId || (matched ? getDeviceIdForProfile(matched) : "") || knownByName?.deviceId || "",
  };
}

function normalizeCtorContext(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const ctx = {
    brand: String(raw.brand || "").trim(),
    model: String(raw.model || "").trim(),
    modelKey: String(raw.modelKey || "").trim(),
    deviceId: raw.deviceId !== undefined && raw.deviceId !== null ? String(raw.deviceId).trim() : "",
    serverId: raw.serverId !== undefined && raw.serverId !== null ? String(raw.serverId).trim() : "",
    port: raw.port !== undefined && raw.port !== null ? String(raw.port) : "",
    password: raw.password !== undefined && raw.password !== null ? String(raw.password) : "",
    commandId: raw.commandId !== undefined && raw.commandId !== null ? String(raw.commandId).trim() : "",
    customText: raw.customText !== undefined && raw.customText !== null ? String(raw.customText) : "",
    simSlot: Number(raw.simSlot) === 1 ? 1 : (Number(raw.simSlot) === 2 ? 2 : null),
  };
  const hasAny = Boolean(ctx.brand || ctx.model || ctx.modelKey || ctx.deviceId || ctx.commandId || ctx.customText);
  return hasAny ? ctx : null;
}

function captureConstructorContext(simSlotOverride = null) {
  if (!state.selectedBrand) return null;
  const models = getModelsForBrand(state.selectedBrand);
  const activeModel = models.find((m) => m.key === state.ctorModelKey) || models[0] || null;
  const preset = selectedPreset();
  const portEl = $("#ctor-port-input");
  const passEl = $("#ctor-pass-input");
  const chosenSim = Number(simSlotOverride ?? $("#ctor-gateway-sim")?.value ?? state.ctorSimSlot ?? getActiveGatewayProfile().simNumber ?? 2) === 1 ? 1 : 2;
  const portVal = portEl ? portEl.value : (state.ctorPortOverride !== null ? state.ctorPortOverride : resolvePortForDevice(preset, activeModel));
  const passVal = passEl ? passEl.value : (state.ctorPassOverride !== null ? state.ctorPassOverride : resolvePasswordValue(preset?.variables?.pass || preset?.variables?.pin || "", activeModel, preset));
  return normalizeCtorContext({
    brand: state.selectedBrand || "",
    model: activeModel?.label || "",
    modelKey: activeModel?.key || state.ctorModelKey || "",
    deviceId: activeModel?.dbDeviceId || "",
    serverId: preset?.id !== undefined && preset?.id !== null ? String(preset.id) : String(state.activePresetId || ""),
    port: portVal ?? "",
    password: passVal ?? "",
    commandId: state.ctorCustomOpen ? "" : String(state.ctorCommandId || ""),
    customText: state.ctorCustomOpen ? String(state.ctorCustomText || "") : "",
    simSlot: chosenSim,
  });
}

function deduplicateGatewayHistory(history = []) {
  const toSec = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
  };
  const toMs = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : t;
  };
  const sorted = [...(Array.isArray(history) ? history : [])].sort((a, b) => toMs(b.timestamp) - toMs(a.timestamp));
  const result = [];
  const byIdKey = new Map();
  const byContentKey = new Map();

  const mergeMeta = (target, src) => {
    if (!target.gatewayName && src.gatewayName) target.gatewayName = src.gatewayName;
    if (!target.gatewayProfileId && src.gatewayProfileId) target.gatewayProfileId = src.gatewayProfileId;
    if (!target.gatewayLogin && src.gatewayLogin) target.gatewayLogin = src.gatewayLogin;
    if (!target.gatewayDeviceId && src.gatewayDeviceId) target.gatewayDeviceId = src.gatewayDeviceId;
    if (!target.gatewaySimPhone && src.gatewaySimPhone) target.gatewaySimPhone = src.gatewaySimPhone;
    if (!target.gatewaySimOperator && src.gatewaySimOperator) target.gatewaySimOperator = src.gatewaySimOperator;
    if (!target.messageId && src.messageId) target.messageId = src.messageId;
    if (!target.ctorContext && src.ctorContext) target.ctorContext = normalizeCtorContext(src.ctorContext);
  };

  sorted.forEach((rawItem) => {
    if (!rawItem || typeof rawItem !== "object") return;
    const item = { ...rawItem };
    const dir = item.direction === "out" ? "out" : "in";
    const entryId = String(item.messageId || item.id || "").trim();
    const idKey = entryId ? `${dir}|id|${entryId}` : "";
    const contentKey = `${dir}|${normalizePhoneLast10(item.phone)}|${toSec(item.timestamp)}|${String(item.text ?? "")}`;

    const existing = (idKey && byIdKey.get(idKey)) || byContentKey.get(contentKey);
    if (existing) {
      mergeMeta(existing, item);
      if (idKey && !byIdKey.has(idKey)) byIdKey.set(idKey, existing);
      if (!byContentKey.has(contentKey)) byContentKey.set(contentKey, existing);
      return;
    }

    result.push(item);
    if (idKey) byIdKey.set(idKey, item);
    byContentKey.set(contentKey, item);
  });

  return result.slice(0, HISTORY_LIMIT);
}

const HISTORY_RESET_FLAG_V33 = "tracker_hub_history_reset_v33";

function loadGatewaySettings() {
  const fallback = defaultGatewayState();
  const needsResetV33 = !safeStorageGet(HISTORY_RESET_FLAG_V33);
  const raw = safeStorageGet(SMS_GATEWAY_STORAGE_KEY);
  if (!raw) {
    if (needsResetV33) safeStorageSet(HISTORY_RESET_FLAG_V33, "1");
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw);
    let profiles = [];
    if (Array.isArray(parsed.profiles) && parsed.profiles.length) {
      profiles = parsed.profiles.map((item, idx) => createDefaultGatewayProfile(idx + 1, item || {}));
    } else {
      profiles = [createDefaultGatewayProfile(1, {
        proxyUrl: parsed.proxyUrl,
        username: parsed.username,
        password: parsed.password,
        simNumber: parsed.simNumber,
      })];
    }
    const activeProfileId = profiles.some((p) => p.id === parsed.activeProfileId)
      ? parsed.activeProfileId
      : profiles[0].id;
    const legacyUrlFixed = profiles.some((item, idx) => {
      const original = Array.isArray(parsed.profiles) && parsed.profiles.length
        ? (parsed.profiles[idx]?.proxyUrl || "")
        : (parsed.proxyUrl || "");
      return String(original).trim().replace(/\/+$/, "") !== String(item.proxyUrl || "");
    });
    const rawHistory = needsResetV33
      ? []
      : (Array.isArray(parsed.history) ? parsed.history.slice(0, HISTORY_LIMIT) : []);
    const dedupedHistory = deduplicateGatewayHistory(rawHistory);
    const nextState = {
      activeProfileId,
      profiles,
      recentPhones: Array.isArray(parsed.recentPhones) ? parsed.recentPhones.slice(0, 8) : [],
      history: dedupedHistory,
    };
    if (needsResetV33 || legacyUrlFixed || dedupedHistory.length !== rawHistory.length) {
      safeStorageSet(SMS_GATEWAY_STORAGE_KEY, JSON.stringify(nextState));
    }
    if (needsResetV33) {
      safeStorageSet(HISTORY_RESET_FLAG_V33, "1");
    }
    return nextState;
  } catch {
    return fallback;
  }
}

function getActiveGatewayProfile() {
  const gw = state.gateway || loadGatewaySettings();
  const profiles = Array.isArray(gw.profiles) && gw.profiles.length ? gw.profiles : [createDefaultGatewayProfile(1)];
  return profiles.find((p) => p.id === gw.activeProfileId) || profiles[0];
}

function saveGatewaySettings() {
  if (!state.gateway) state.gateway = loadGatewaySettings();
  const profiles = (state.gateway.profiles || []).map((p, idx) => {
    const next = createDefaultGatewayProfile(idx + 1, p);
    // Принудительно прогоняем адрес через миграцию — старые записи localStorage не должны остаться на порту 443.
    next.proxyUrl = migrateProxyUrl(next.proxyUrl);
    return next;
  });
  state.gateway.profiles = profiles;
  const activeProfileId = profiles.some((p) => p.id === state.gateway.activeProfileId)
    ? state.gateway.activeProfileId
    : (profiles[0]?.id || "phone-1");
  const toMs = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : t;
  };
  const sanitizedHistory = [...(state.gateway.history || [])]
    .sort((a, b) => toMs(b.timestamp) - toMs(a.timestamp))
    .slice(0, HISTORY_LIMIT)
    .map((item) => ({
      id: String(item.id || ""),
      messageId: String(item.messageId || ""),
      direction: item.direction === "in" ? "in" : "out",
      phone: String(item.phone || ""),
      text: String(item.text || ""),
      timestamp: String(item.timestamp || ""),
      simNumber: Number(item.simNumber) === 1 ? 1 : 2,
      status: String(item.status || ""),
      gatewayName: String(item.gatewayName || ""),
      gatewayProfileId: String(item.gatewayProfileId || ""),
      gatewayLogin: String(item.gatewayLogin || ""),
      gatewayDeviceId: String(item.gatewayDeviceId || ""),
      gatewaySimPhone: String(item.gatewaySimPhone || ""),
      ...(normalizeCtorContext(item.ctorContext) ? { ctorContext: normalizeCtorContext(item.ctorContext) } : {}),
    }));
  const saved = safeStorageSet(SMS_GATEWAY_STORAGE_KEY, JSON.stringify({
    activeProfileId,
    profiles,
    recentPhones: (state.gateway.recentPhones || []).slice(0, 8),
    history: sanitizedHistory,
  }));
  if (!saved && !storageWarningShown) {
    storageWarningShown = true;
    toast("Настройки шлюза действуют до закрытия страницы: localStorage недоступен.", true);
  }
  updateGatewayIndicator();
  return saved;
}

function isGatewayConfigured(profile = getActiveGatewayProfile()) {
  // Применяем миграцию адреса и при проверке: профиль мог быть загружен из старого localStorage.
  const proxyUrl = migrateProxyUrl(profile?.proxyUrl || "");
  return Boolean(proxyUrl && profile?.username?.trim() && profile?.password);
}

// Удаляем из локального журнала записи, которые не принадлежат ни одному
// настроенному в этом браузере профилю (например, личные SMS у диспетчеров
// с одним рабочим шлюзом — они не должны оставаться в localStorage).
function pruneHistoryToConfiguredProfiles() {
  const history = state.gateway?.history || [];
  const profiles = (state.gateway?.profiles || []);
  const configured = profiles.filter(isGatewayConfigured);
  const scope = configured.length ? configured : profiles;
  if (!scope.length) {
    state.gateway.history = [];
    return 0;
  }
  const before = history.length;
  state.gateway.history = history.filter((item) => {
    const resolved = resolveGatewayBinding(item);
    if (resolved.profile) return scope.some((p) => p.id === resolved.profile.id);
    if (item.gatewayProfileId) return scope.some((p) => p.id === item.gatewayProfileId);
    const rawName = String(item.gatewayName || item.gatewayPhone || "").trim().toLowerCase();
    return Boolean(rawName) && scope.some((p) => String(p.name || "").trim().toLowerCase() === rawName);
  });
  return before - state.gateway.history.length;
}

function updateGatewayIndicator() {
  const dot = $("#gateway-status-dot");
  const btn = $("#sms-gateway-button");
  const profile = getActiveGatewayProfile();
  const configured = isGatewayConfigured(profile);
  if (dot) dot.classList.toggle("is-ready", configured);
  if (btn) {
    btn.title = configured
      ? `SMS-шлюз: ${profile.name} (настроен)`
      : `Настройки SMS-шлюза (${profile.name}: не настроен)`;
    btn.setAttribute("aria-label", btn.title);
  }
}

function normalizePhoneInput(raw = "") {
  const value = String(raw).trim();
  if (!value) return "";
  const cleaned = value.replace(/[^\d+]/g, "");
  const hasPlus = cleaned.startsWith("+");
  const digits = cleaned.replace(/\D/g, "");
  if (!digits) return hasPlus ? "+" : "";
  if (digits.length === 11 && digits.startsWith("8")) {
    return `+7${digits.slice(1)}`;
  }
  if (digits.length === 10 && digits.startsWith("9")) {
    return `+7${digits}`;
  }
  if (!hasPlus) {
    if (digits.length === 11 && digits.startsWith("7")) return `+${digits}`;
    if (digits.length >= 10 && digits.length <= 15) return `+${digits}`;
    return digits;
  }
  return `+${digits}`;
}

function normalizePhoneForSend(raw = "") {
  const normalized = normalizePhoneInput(raw);
  if (!normalized) return "";
  const candidate = normalized.startsWith("+") ? normalized : `+${normalized}`;
  return /^\+\d{10,15}$/.test(candidate) ? candidate : "";
}

function normalizePhoneDigits(raw = "") {
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) return `7${digits.slice(1)}`;
  if (digits.length === 10 && digits.startsWith("9")) return `7${digits}`;
  return digits;
}

function encodeBasicAuth(username, password) {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  bytes.forEach((b) => { binary += String.fromCharCode(b); });
  return `Basic ${btoa(binary)}`;
}

function formatGatewayTime(isoOrDate) {
  if (!isoOrDate) return "—";
  const date = new Date(isoOrDate);
  if (Number.isNaN(date.getTime())) return String(isoOrDate);
  return date.toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function addRecentPhone(normalizedPhone) {
  if (!normalizedPhone) return;
  const list = (state.gateway.recentPhones || []).filter(
    (item) => normalizePhoneDigits(item) !== normalizePhoneDigits(normalizedPhone),
  );
  list.unshift(normalizedPhone);
  state.gateway.recentPhones = list.slice(0, 8);
  saveGatewaySettings();
}

function appendGatewayHistory(entry, { persist = true } = {}) {
  const current = state.gateway.history || [];
  const toSec = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : Math.floor(t / 1000);
  };
  const entryLast10 = normalizePhoneLast10(entry.phone);
  const entrySec = toSec(entry.timestamp);
  const entryText = String(entry.text ?? "");
  const entryId = String(entry.messageId || entry.id || "").trim();

  const existing = current.find((item) => {
    if (item.direction !== entry.direction) return false;
    const itemId = String(item.messageId || item.id || "").trim();
    if (entryId && itemId && entryId === itemId) {
      return true;
    }
    return normalizePhoneLast10(item.phone) === entryLast10
      && toSec(item.timestamp) === entrySec
      && String(item.text ?? "") === entryText;
  });

  if (existing) {
    let updated = false;
    if (!existing.gatewayName && entry.gatewayName) {
      existing.gatewayName = entry.gatewayName;
      updated = true;
    }
    if (!existing.gatewayProfileId && entry.gatewayProfileId) {
      existing.gatewayProfileId = entry.gatewayProfileId;
      updated = true;
    }
    if (!existing.gatewayLogin && entry.gatewayLogin) {
      existing.gatewayLogin = entry.gatewayLogin;
      updated = true;
    }
    if (!existing.gatewayDeviceId && entry.gatewayDeviceId) {
      existing.gatewayDeviceId = entry.gatewayDeviceId;
      updated = true;
    }
    if (!existing.gatewaySimPhone && entry.gatewaySimPhone) {
      existing.gatewaySimPhone = entry.gatewaySimPhone;
      updated = true;
    }
    if (!existing.gatewaySimOperator && entry.gatewaySimOperator) {
      existing.gatewaySimOperator = entry.gatewaySimOperator;
      updated = true;
    }
    if (!existing.messageId && entry.messageId) {
      existing.messageId = entry.messageId;
      updated = true;
    }
    if (!existing.ctorContext && entry.ctorContext) {
      const normalizedCtx = normalizeCtorContext(entry.ctorContext);
      if (normalizedCtx) {
        existing.ctorContext = normalizedCtx;
        updated = true;
      }
    }
    if (entry.direction === "out" && entry.status) {
      const nextIsFinal = /delivered|failed|ошиб/i.test(String(entry.status));
      const curIsFinal = /delivered|failed|ошиб/i.test(String(existing.status || ""));
      if (!existing.status || (nextIsFinal && String(existing.status) !== String(entry.status)) || (!curIsFinal && String(existing.status) !== String(entry.status))) {
        existing.status = entry.status;
        updated = true;
      }
    }
    if (updated && persist) saveGatewaySettings();
    return false;
  }

  const toMs = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : t;
  };
  state.gateway.history = [entry, ...current]
    .sort((a, b) => toMs(b.timestamp) - toMs(a.timestamp))
    .slice(0, HISTORY_LIMIT);
  if (persist) saveGatewaySettings();
  return true;
}

function normalizeCommandSortOrders(commands = []) {
  return commands
    .map((cmd, idx) => ({
      ...cmd,
      sort_order: typeof cmd?.sort_order === "number" && Number.isFinite(cmd.sort_order) ? cmd.sort_order : idx,
    }))
    .sort((a, b) => a.sort_order - b.sort_order);
}

function normalizeDatabase(database) {
  if (!database || !Array.isArray(database.devices) || !Array.isArray(database.commands) || !Array.isArray(database.presets)) {
    throw new Error("Файл базы должен содержать массивы devices, commands и presets.");
  }
  return {
    version: Number(database.version) || 1,
    devices: database.devices,
    commands: normalizeCommandSortOrders(database.commands),
    presets: database.presets.map((preset) => ({
      ...preset,
      variables: preset.variables && typeof preset.variables === "object" && !Array.isArray(preset.variables)
        ? preset.variables
        : {},
    })),
  };
}

function persistDatabase(dirty = true) {
  const sortedCommands = [...(state.commands || [])].sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0),
  );
  const saved = safeStorageSet(STORAGE_KEY, JSON.stringify({
    database: {
      version: state.databaseVersion,
      devices: state.devices,
      commands: sortedCommands,
      presets: state.presets,
    },
    portsCatalog: state.portsCatalog,
    constructor: {
      selectedBrand: state.selectedBrand,
      ctorModelKey: state.ctorModelKey,
      ctorCommandId: state.ctorCommandId,
      ctorPortOverride: state.ctorPortOverride,
      ctorPassOverride: state.ctorPassOverride,
      ctorExtraVars: state.ctorExtraVars,
      activePresetId: state.activePresetId,
      simNumber: safeStorageGet("tracker-hub-sim") || "",
    },
    dirty,
  }));
  if (!saved && !storageWarningShown) {
    storageWarningShown = true;
    toast("Изменения действуют до закрытия страницы: localStorage недоступен или переполнен.", true);
  }
  return saved;
}

function applyDefaultDevicePasswords(devices = []) {
  devices.forEach((device) => {
    if (normalizeName(device?.brand) === "teltonika") {
      if (device.wialon_pass === undefined || device.wialon_pass === null || device.wialon_pass === "") {
        device.wialon_pass = "0 0";
      }
      if (device.galaktika_pass === undefined || device.galaktika_pass === null || device.galaktika_pass === "") {
        device.galaktika_pass = "  ";
      }
    }
  });
  return devices;
}

function setDatabase(database, portsCatalog = state.portsCatalog) {
  const normalized = normalizeDatabase(database);
  state.databaseVersion = normalized.version;
  state.devices = applyDefaultDevicePasswords(normalized.devices);
  state.commands = normalized.commands;
  state.presets = normalized.presets;
  state.portsCatalog = portsCatalog;
  state.catalogTree = convertPortsCatalog(portsCatalog, state.devices).brands;
}

async function fetchJsonAsset(path) {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error(`Не удалось загрузить ${path}: HTTP ${response.status}`);
  return response.json();
}

function convertPortsCatalog(catalog, devices = state.devices) {
  if (!catalog || typeof catalog !== "object") return { brands: [] };
  const portTypes = {
    wialon: "wialon_port",
    galaktika: "galaktika_port",
    trackring: "trackring_port",
  };
  const brands = new Map();
  const dbBrands = [...new Set(devices.map((device) => device.brand).filter(Boolean))]
    .sort((a, b) => normalizeName(b).length - normalizeName(a).length);
  const normalize = normalizeName;
  const ensureBrand = (brand) => {
    const key = normalize(brand);
    if (!brands.has(key)) brands.set(key, { brand, models: [] });
    return brands.get(key);
  };

  const models = new Map();
  Object.entries(portTypes).forEach(([server, portKey]) => {
    const entries = catalog[server];
    if (!entries || typeof entries !== "object") return;
    Object.entries(entries).forEach(([entryName, port]) => {
      const entryNormalized = normalize(entryName);
      let brand = dbBrands.find((candidate) => entryNormalized.startsWith(normalize(candidate)));
      if (!brand) {
        brand = entryName.trim().split(/\s+/)[0] || entryName.trim();
      }
      const brandNormalized = normalize(brand);
      const modelName = entryNormalized.startsWith(brandNormalized)
        ? entryName.trim().slice(brand.length).trim() || brand
        : entryName.trim();
      const identity = `${brandNormalized}|${normalize(modelName)}`;
      if (!models.has(identity)) {
        models.set(identity, { brand, model: modelName });
      }
      const model = models.get(identity);
      model[portKey] = String(port ?? "");
    });
  });

  models.forEach((model) => {
    const brandEntry = ensureBrand(model.brand);
    const existing = brandEntry.models.find((item) => normalize(item.model) === normalize(model.model));
    if (existing) Object.assign(existing, model);
    else brandEntry.models.push(model);
  });

  return {
    brands: [...brands.values()]
      .map((entry) => ({
        ...entry,
        models: entry.models.sort((a, b) => a.model.localeCompare(b.model, "ru")),
      }))
      .sort((a, b) => a.brand.localeCompare(b.brand, "ru")),
  };
}

function normalizeName(value) {
  return String(value || "").toLocaleLowerCase("ru").replace(/[^\p{L}\p{N}]/gu, "");
}

function getLocalCommands({ status = "active", brand = "", deviceId = null, query = "" } = {}) {
  const normalizedQuery = query.trim().toLocaleLowerCase("ru");
  return state.commands
    .filter((command) => status === "all" || command.status === status)
    .filter((command) => !brand || state.devices.find((device) => device.id === command.device_id)?.brand === brand)
    .filter((command) => deviceId === null || command.device_id === Number(deviceId))
    .filter((command) => {
      if (!normalizedQuery) return true;
      const device = state.devices.find((entry) => entry.id === command.device_id);
      return [
        command.title, command.tags, command.description, command.template,
        device?.brand, device?.model,
      ].some((value) => String(value || "").toLocaleLowerCase("ru").includes(normalizedQuery));
    })
    .map((command) => {
      const device = state.devices.find((entry) => entry.id === command.device_id);
      return {
        ...command,
        brand: device?.brand || "",
        model: device?.model || "",
        device_type: device?.device_type || "tracker",
        device_in_constructor: Boolean(device?.in_constructor),
        default_password: device?.default_password || "",
      };
    })
    .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
}

function nextId(items) {
  return items.reduce((largest, item) => Math.max(largest, Number(item.id) || 0), 0) + 1;
}

function addOrUpdateCommand(command, id = null) {
  const commandId = id ? Number(id) : nextId(state.commands);
  const existing = id ? state.commands.find((entry) => entry.id === commandId) : null;
  const maxOrder = state.commands.reduce((max, item) => Math.max(max, Number(item.sort_order) || 0), -1);
  const normalized = {
    ...command,
    id: commandId,
    device_id: Number(command.device_id),
    transport: command.transport || existing?.transport || "SMS",
    tags: command.tags ?? existing?.tags ?? "",
    sort_order: typeof command.sort_order === "number" && Number.isFinite(command.sort_order)
      ? command.sort_order
      : (existing && typeof existing.sort_order === "number" ? existing.sort_order : maxOrder + 1),
    created_at: existing?.created_at || new Date().toISOString(),
    status: command.status || "active",
  };
  const index = state.commands.findIndex((entry) => entry.id === commandId);
  if (index >= 0) state.commands[index] = normalized;
  else state.commands.push(normalized);
  state.commands.sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
  persistDatabase();
  return normalized;
}

function addOrUpdateDevice(device, id = null) {
  const deviceId = id ? Number(id) : nextId(state.devices);
  const existing = id ? state.devices.find((entry) => entry.id === deviceId) : null;
  const normalized = {
    ...device,
    id: deviceId,
    default_password: device.default_password ?? existing?.default_password ?? "",
    wialon_port: device.wialon_port || "",
    galaktika_port: device.galaktika_port || "",
    trackring_port: device.trackring_port || "",
    wialon_pass: String(device.wialon_pass ?? ""),
    galaktika_pass: String(device.galaktika_pass ?? ""),
    trackring_pass: String(device.trackring_pass ?? ""),
  };
  const index = state.devices.findIndex((entry) => entry.id === deviceId);
  if (index >= 0) state.devices[index] = normalized;
  else state.devices.push(normalized);
  state.catalogTree = convertPortsCatalog(state.portsCatalog, state.devices).brands;
  persistDatabase();
  return normalized;
}

function addOrUpdatePreset(preset, id = null) {
  const presetId = id ? Number(id) : nextId(state.presets);
  const normalized = { ...preset, id: presetId, variables: preset.variables || {} };
  const index = state.presets.findIndex((entry) => entry.id === presetId);
  if (index >= 0) state.presets[index] = normalized;
  else state.presets.push(normalized);
  state.activePresetId = String(presetId);
  safeStorageSet("tracker-hub-preset", state.activePresetId);
  persistDatabase();
  return normalized;
}

function findPortSuggestions(query) {
  const normalizedQuery = normalizeName(query);
  if (!normalizedQuery || !state.portsCatalog) return {};
  const keyMap = { wialon: "wialon_port", galaktika: "galaktika_port", trackring: "trackring_port" };
  const result = {};
  Object.entries(keyMap).forEach(([server, portKey]) => {
    const entries = Object.entries(state.portsCatalog[server] || {});
    const exact = entries.find(([name]) => normalizeName(name) === normalizedQuery);
    const prefix = exact || entries
      .filter(([name]) => normalizedQuery.includes(normalizeName(name)) || normalizeName(name).includes(normalizedQuery))
      .sort((a, b) => normalizeName(b[0]).length - normalizeName(a[0]).length)[0];
    if (prefix) result[portKey] = String(prefix[1] ?? "");
  });
  return result;
}

function toast(message, error = false) {
  const element = $("#toast");
  element.textContent = message;
  element.classList.toggle("error", error);
  element.classList.add("visible");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove("visible"), 3000);
}

function selectedPreset() {
  return state.presets.find((preset) => String(preset.id) === String(state.activePresetId))
    || state.presets[0]
    || { variables: {} };
}

function showError(error) {
  toast(error.message || "Не удалось выполнить запрос.", true);
}

async function loadData({ forceDatabase = false } = {}) {
  loadDeletedModels();
  state.gateway = loadGatewaySettings();
  updateGatewayIndicator();
  const cachedRaw = safeStorageGet(STORAGE_KEY);
  let cached = null;
  try {
    cached = cachedRaw ? JSON.parse(cachedRaw) : null;
  } catch {
    cached = null;
  }
  const [networkDatabase, networkCatalog] = await Promise.allSettled([
    fetchJsonAsset("./database.json"),
    fetchJsonAsset("./server_ports_catalog.json"),
  ]);
  let hasNetworkDatabase = networkDatabase.status === "fulfilled";
  const hasNetworkCatalog = networkCatalog.status === "fulfilled";
  const useCachedDatabase = !forceDatabase && Boolean(cached?.dirty) && cached.database;
  const resolvedCatalog = hasNetworkCatalog ? networkCatalog.value : cached?.portsCatalog || null;

  if (hasNetworkDatabase && (forceDatabase || !useCachedDatabase)) {
    try {
      setDatabase(networkDatabase.value, resolvedCatalog);
      persistDatabase(false);
    } catch (error) {
      hasNetworkDatabase = false;
      if (!cached?.database) throw error;
    }
  }
  if (!hasNetworkDatabase || useCachedDatabase) {
    if (!cached?.database) {
      throw new Error("Не удалось загрузить базу. Подключитесь к сети и обновите страницу.");
    }
    setDatabase(cached.database, resolvedCatalog);
    if (hasNetworkCatalog) persistDatabase(Boolean(cached.dirty));
  }

  const savedPreset = safeStorageGet("tracker-hub-preset");
  const savedConstructor = cached?.constructor || {};
  state.selectedBrand = state.devices.some((device) => device.brand === savedConstructor.selectedBrand)
    ? savedConstructor.selectedBrand
    : "";
  state.ctorModelKey = savedConstructor.ctorModelKey || "";
  state.ctorCommandId = savedConstructor.ctorCommandId || "";
  state.ctorPortOverride = savedConstructor.ctorPortOverride ?? null;
  state.ctorPassOverride = savedConstructor.ctorPassOverride ?? null;
  state.ctorExtraVars = savedConstructor.ctorExtraVars && typeof savedConstructor.ctorExtraVars === "object"
    ? savedConstructor.ctorExtraVars
    : {};
  state.activePresetId = state.presets.some((preset) => String(preset.id) === (savedConstructor.activePresetId || savedPreset))
    ? String(savedConstructor.activePresetId || savedPreset)
    : String(state.presets[0]?.id || "");
  safeStorageSet("tracker-hub-preset", state.activePresetId);
  if (savedConstructor.simNumber) safeStorageSet("tracker-hub-sim", savedConstructor.simNumber);
  persistDatabase(Boolean(cached?.dirty && useCachedDatabase));
  renderHeader();
  render();
  if ((state.gateway?.profiles || []).some(isGatewayConfigured)) {
    syncHistoryFromGateways({ silent: true });
  }
}

function renderHeader() {
  $$('[name="device_id"]', $("#command-form")).forEach((select) => {
    const selected = select.value;
    select.innerHTML = state.devices.map((device) =>
      `<option value="${escapeHtml(device.id)}">${escapeHtml(device.brand)} ${escapeHtml(device.model)}</option>`,
    ).join("");
    if (state.devices.some((device) => String(device.id) === selected)) select.value = selected;
  });
}

function tokensIn(template) {
  return [...new Set([...template.matchAll(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g)].map((match) => match[1]))];
}

function assemble(template, values, { preserveLeadingSpaces = false } = {}) {
  let prepared = template;
  if (!preserveLeadingSpaces && prepared.startsWith("  ")) {
    const smsPass = String(values.pass ?? "");
    if (/\S/.test(smsPass) && smsPass !== "0000") {
      prepared = `${smsPass} ${prepared.slice(2)}`;
    }
  }
  return prepared.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (match, key) =>
    Object.hasOwn(values, key) && values[key] !== "" ? values[key] : match,
  );
}

function resolvePortForDevice(preset, device) {
  const presetName = (preset?.name || "").toLowerCase();
  if (presetName.includes("trackring") && device?.trackring_port) return device.trackring_port;
  if ((presetName.includes("галактик") || presetName.includes("galaktika")) && device?.galaktika_port) return device.galaktika_port;
  if (presetName.includes("wialon") && device?.wialon_port) return device.wialon_port;
  return preset?.variables?.port ?? "";
}

function resolveDeviceServerPassword(device, preset) {
  const presetName = (preset?.name || "").toLowerCase();
  const isTeltonika = normalizeName(device?.brand || state.selectedBrand) === "teltonika";
  if (presetName.includes("trackring")) {
    if (device?.trackring_pass !== undefined && device?.trackring_pass !== null && device.trackring_pass !== "") {
      return String(device.trackring_pass);
    }
    return "";
  }
  if (presetName.includes("галактик") || presetName.includes("galaktika")) {
    if (device?.galaktika_pass !== undefined && device?.galaktika_pass !== null && device.galaktika_pass !== "") {
      return String(device.galaktika_pass);
    }
    return isTeltonika ? "  " : "";
  }
  if (presetName.includes("wialon")) {
    if (device?.wialon_pass !== undefined && device?.wialon_pass !== null && device.wialon_pass !== "") {
      return String(device.wialon_pass);
    }
    return isTeltonika ? "0 0" : "";
  }
  return "";
}

function resolvePasswordValue(presetValue, device, preset = null, manualOverride = state.ctorPassOverride) {
  if (manualOverride !== null) return manualOverride;
  const deviceServerPass = resolveDeviceServerPassword(device, preset);
  if (deviceServerPass !== "") return deviceServerPass;
  const serverPass = presetValue !== undefined && presetValue !== null ? String(presetValue) : "";
  return serverPass !== "" ? serverPass : (device?.default_password || "");
}

function getBrandsList(constructorOnly = false) {
  const deleted = loadDeletedModels();
  const source = state.devices
    .filter((device) => !deleted.has(modelDeletedKey(device.brand, device.model)))
    .filter((device) => !constructorOnly || Boolean(device.in_constructor));
  return [...new Set(source.map((device) => device.brand))].sort((a, b) => a.localeCompare(b, "ru"));
}

function expandModelName(brand, modelName) {
  const raw = String(modelName || "").trim();
  if (!raw) return [];
  if (brand === "Протоколы Wialon" || !raw.includes("/")) return [raw];

  const parenMatch = raw.match(/^(.+?)\s*\(([^()]+)\)\s*$/);
  if (parenMatch) {
    const outerPrefix = parenMatch[1].trim();
    const innerParts = parenMatch[2].split("/").map((s) => s.trim()).filter(Boolean);
    if (innerParts.length > 1) {
      return innerParts.map((part) => (
        part.toLowerCase().startsWith(outerPrefix.toLowerCase()) ? part : `${outerPrefix} ${part}`
      ));
    }
  }

  const parts = raw.split("/").map((s) => s.trim()).filter(Boolean);
  if (parts.length <= 1) return [raw];

  const firstWords = parts[0].split(/\s+/);
  const hasPrefix = firstWords.length >= 2;
  const firstPrefix = hasPrefix ? firstWords[0] : "";
  const seriesToken = hasPrefix ? firstWords[1] : "";
  const seriesLetters = seriesToken.match(/^[A-Za-zА-Яа-яЁё-]+/)?.[0] || "";

  return parts.map((part, idx) => {
    if (idx === 0 || !hasPrefix) return part;
    if (part.toLowerCase().startsWith(firstPrefix.toLowerCase())) return part;
    if (/^\d+[a-zA-Zа-яА-Я-]*$/.test(part)) return `${firstPrefix} ${part}`;
    if (seriesLetters.length >= 2 && part.startsWith(seriesLetters)) return `${firstPrefix} ${part}`;
    return part;
  });
}

function getModelsForBrand(brand, constructorOnly = true) {
  const deleted = loadDeletedModels();
  const dbDevices = state.devices.filter(
    (d) => d.brand === brand
      && !deleted.has(modelDeletedKey(d.brand, d.model))
      && (!constructorOnly || Boolean(d.in_constructor)),
  );
  const baseDevice = dbDevices[0];
  if (!baseDevice) return [];

  const catalogBrand = state.catalogTree.find(
    (entry) => entry.brand.toLowerCase() === brand.toLowerCase(),
  );
  const catalogModels = Array.isArray(catalogBrand?.models) ? catalogBrand.models : [];
  const findCatalogModel = (label) => {
    const target = normalizeName(label);
    return catalogModels.find((item) => normalizeName(item.model) === target) || null;
  };

  const models = [];
  const seenNormalized = new Set();

  dbDevices.forEach((d) => {
    const expanded = expandModelName(brand, d.model);
    expanded.forEach((label) => {
      const norm = normalizeName(label);
      if (!norm || seenNormalized.has(norm) || deleted.has(modelDeletedKey(brand, label))) return;
      seenNormalized.add(norm);
      const catMatch = findCatalogModel(label);
      models.push({
        key: expanded.length > 1 ? `db:${d.id}:${norm}` : `db:${d.id}`,
        brand: d.brand,
        label,
        dbDeviceId: d.id,
        device_type: catMatch?.device_type || d.device_type,
        default_password: d.default_password || "",
        notes: d.notes || "",
        wialon_port: catMatch?.wialon_port || d.wialon_port || "",
        galaktika_port: catMatch?.galaktika_port || d.galaktika_port || "",
        trackring_port: catMatch?.trackring_port || d.trackring_port || "",
        wialon_pass: d.wialon_pass || "",
        galaktika_pass: d.galaktika_pass || "",
        trackring_pass: d.trackring_pass || "",
      });
    });
  });

  catalogModels.forEach((catModel) => {
    const label = String(catModel.model || "").trim();
    if (!label) return;
    const norm = normalizeName(label);
    if (!norm || seenNormalized.has(norm) || deleted.has(modelDeletedKey(brand, label))) return;
    if (norm === normalizeName(brand)) return;
    const isGenericPrefix = models.some((m) => m.label.toLowerCase().startsWith(`${label.toLowerCase()} `));
    if (isGenericPrefix) return;
    seenNormalized.add(norm);
    models.push({
      key: `cat:${brand}|${label}`,
      brand,
      label,
      dbDeviceId: baseDevice.id,
      device_type: catMatchOrBase(catModel.device_type, baseDevice.device_type),
      default_password: baseDevice.default_password || "",
      notes: baseDevice.notes || "",
      wialon_port: catModel.wialon_port || baseDevice.wialon_port || "",
      galaktika_port: catModel.galaktika_port || baseDevice.galaktika_port || "",
      trackring_port: catModel.trackring_port || baseDevice.trackring_port || "",
      wialon_pass: baseDevice.wialon_pass || "",
      galaktika_pass: baseDevice.galaktika_pass || "",
      trackring_pass: baseDevice.trackring_pass || "",
    });
  });

  return models;
}

function catMatchOrBase(val, fallback) {
  return val || fallback;
}

function renderBrandGrid(panel) {
  const brands = getBrandsList(true);
  if (!brands.length) {
    panel.innerHTML = `<div class="empty-state"><span class="empty-mark">＋</span><h2>Нет активных брендов в конструкторе</h2><p>Включите нужные бренды и модели во вкладке «Устройства».</p><button class="button button-primary" id="empty-device">Добавить устройство</button></div>`;
    $("#empty-device").addEventListener("click", () => openDeviceDialog());
    return;
  }
  panel.innerHTML = `<div class="brand-grid">${brands.map((brand) => `
    <button type="button" class="brand-card" data-action="select-brand" data-brand="${escapeHtml(brand)}">
      <h2>${escapeHtml(brand)}</h2>
      <span class="brand-arrow" aria-hidden="true">→</span>
    </button>`).join("")}</div>`;
}

function pickDefaultCommand(commands) {
  if (!commands.length) return null;
  return commands.find((c) => c.title.toLowerCase().includes("настройка сервера"))
    || commands.find((c) => c.title.toLowerCase().includes("сервер"))
    || commands[0];
}

function currentCtorValues(preset, modelObj) {
  const portVal = state.ctorPortOverride !== null
    ? state.ctorPortOverride
    : resolvePortForDevice(preset, modelObj);
  const presetPassword = preset.variables?.pass || preset.variables?.pin || "";
  return {
    ...preset.variables,
    ...state.ctorExtraVars,
    port: portVal,
    pass: resolvePasswordValue(presetPassword, modelObj, preset),
    pin: resolvePasswordValue(presetPassword, modelObj, preset),
  };
}

function updateConstructorOutput(modelObj, commandObj) {
  const preset = selectedPreset();
  const output = $("#ctor-result-text");
  const smsBtn = $("#ctor-sms-btn");
  const copyBtn = $("#ctor-copy-btn");
  const sendBtn = $("#ctor-send-gateway-btn");
  if (!output) return;

  const template = state.ctorCustomOpen ? state.ctorCustomText : (commandObj?.template || "");
  const hasTemplate = Boolean(String(template).trim());
  const assembled = hasTemplate
    ? assemble(template, currentCtorValues(preset, modelObj), { preserveLeadingSpaces: state.ctorCustomOpen })
    : "";

  output.textContent = assembled || (state.ctorCustomOpen ? "Введите текст команды" : "Выберите или добавьте команду");
  if (copyBtn) copyBtn.disabled = !hasTemplate;
  if (sendBtn) sendBtn.disabled = !hasTemplate || state.gatewaySending;
  if (smsBtn) {
    const number = ($("#ctor-sim-input")?.value || safeStorageGet("tracker-hub-sim") || "").trim();
    smsBtn.href = `sms:${number.replace(/[^\d+]/g, "")}?body=${encodeURIComponent(assembled)}`;
    if (hasTemplate) smsBtn.removeAttribute("aria-disabled");
    else smsBtn.setAttribute("aria-disabled", "true");
  }
}

function renderGatewayStatusHtml() {
  const isPolling = Boolean(state.inboxPollTimer);
  const text = state.gatewayStatus?.text || "";
  if (!text && !isPolling) return "";
  const toneClass = state.gatewayStatus?.tone === "success"
    ? " is-success"
    : state.gatewayStatus?.tone === "error"
      ? " is-error"
      : "";
  return `<div class="ctor-gateway-status${toneClass}" id="ctor-gateway-status">
    <span>${escapeHtml(text || "Ожидание ответа от трекера…")}</span>
    ${isPolling ? '<button type="button" class="text-button" id="ctor-stop-poll-btn">Остановить</button>' : ""}
  </div>`;
}

function getFilteredInboxMessages(phoneRaw) {
  const targetLast10 = normalizePhoneLast10(phoneRaw);
  const list = deduplicateInboxMessages(state.inboxMessages || []).filter((msg) => msg.direction !== "out");
  if (targetLast10.length < 10) return list;
  return list.filter((msg) => normalizePhoneLast10(msg.from) === targetLast10);
}

function renderInboxMessagesHtml(phoneRaw) {
  const targetDigits = normalizePhoneDigits(phoneRaw);
  const hasFullPhone = targetDigits.length >= 10;
  const filtered = getFilteredInboxMessages(phoneRaw);
  const itemsHtml = filtered.length
    ? filtered.map((msg) => `<article class="ctor-inbox-item">
        <div class="ctor-inbox-meta">
          <span>${escapeHtml(msg.from || "Неизвестный номер")} · SIM ${escapeHtml(String(msg.simNumber || "?"))} · ${escapeHtml(formatGatewayTime(msg.receivedAt))}</span>
          <button type="button" class="text-button" data-action="copy-inbox-text" data-text="${escapeHtml(msg.text || "")}">Копировать</button>
        </div>
        <p class="ctor-inbox-text">${escapeHtml(msg.text || "")}</p>
      </article>`).join("")
    : `<div class="empty-inline">${hasFullPhone ? "Входящих ответов от этого номера пока нет." : "Введите номер телефона или нажмите «Проверить ответ»."}</div>`;
  return `<div class="ctor-inbox-block" id="ctor-inbox-block">
    <div class="ctor-inbox-header">
      <span>Входящие ответы ${hasFullPhone ? `(${filtered.length})` : `(все: ${filtered.length})`}</span>
    </div>
    <div class="ctor-inbox-list">${itemsHtml}</div>
  </div>`;
}

function groupHistoryByPhone(history = [], query = "") {
  const groupsMap = new Map();
  history.forEach((item) => {
    const digits = normalizePhoneDigits(item.phone);
    const key = digits.length >= 10 ? digits.slice(-10) : (digits || String(item.phone || "").trim() || "unknown");
    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        key,
        digits: digits || key,
        phone: item.phone || (digits && digits !== "unknown" ? `+${digits}` : "Неизвестный номер"),
        items: [],
      });
    }
    const group = groupsMap.get(key);
    if (item.phone && String(item.phone).startsWith("+") && !String(group.phone).startsWith("+")) {
      group.phone = item.phone;
    }
    group.items.push(item);
  });

  const toMs = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : t;
  };

  let groups = [...groupsMap.values()].map((group) => {
    const sortedItems = [...group.items].sort((a, b) => toMs(b.timestamp) - toMs(a.timestamp));
    return {
      ...group,
      items: sortedItems,
      lastTimestamp: sortedItems[0]?.timestamp || "",
      lastMs: toMs(sortedItems[0]?.timestamp),
    };
  }).sort((a, b) => b.lastMs - a.lastMs);

  const q = String(query || "").trim();
  if (q) {
    const qLower = q.toLowerCase();
    const qRawDigits = q.replace(/\D/g, "");
    const qNormDigits = qRawDigits.startsWith("8") && qRawDigits.length >= 2
      ? `7${qRawDigits.slice(1)}`
      : qRawDigits;
    groups = groups.filter((group) => {
      const phoneMatch = group.phone.toLowerCase().includes(qLower)
        || (qNormDigits && group.digits.includes(qNormDigits));
      if (phoneMatch) return true;
      return group.items.some((item) => String(item.text || "").toLowerCase().includes(qLower));
    });
  }
  return groups;
}

function normalizePhoneLast10(phone = "") {
  const digits = String(phone).replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function annotateHistoryReplyStates(history = []) {
  const annotations = new Map();
  const byLast10 = new Map();

  history.forEach((item) => {
    const key = normalizePhoneLast10(item.phone);
    if (!byLast10.has(key)) byLast10.set(key, []);
    byLast10.get(key).push(item);
  });

  const toMs = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : t;
  };

  byLast10.forEach((items) => {
    const chrono = [...items].sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));
    const outs = chrono.filter((item) => item.direction === "out");
    const ins = chrono.filter((item) => item.direction === "in");

    outs.forEach((outItem, idx) => {
      const outMs = toMs(outItem.timestamp);
      const nextOutMs = idx + 1 < outs.length ? toMs(outs[idx + 1].timestamp) : Infinity;
      const statusText = String(outItem.status || "");

      if (/failed|ошиб/i.test(statusText)) {
        annotations.set(outItem, {
          replyState: "error",
          replyBadge: "Ошибка доставки",
          badgeClass: "reply-badge--error",
        });
        return;
      }

      const hasReply = ins.some((inItem) => {
        const inMs = toMs(inItem.timestamp);
        return inMs >= outMs && inMs < nextOutMs;
      });

      if (hasReply) {
        annotations.set(outItem, {
          replyState: "replied",
          replyBadge: "✓ Ответил",
          badgeClass: "reply-badge--replied",
        });
      } else if (/delivered|доставлено/i.test(statusText)) {
        annotations.set(outItem, {
          replyState: "delivered_no_reply",
          replyBadge: "✓✓ Доставлено · Нет ответа",
          badgeClass: "reply-badge--delivered-no-reply",
        });
      } else {
        annotations.set(outItem, {
          replyState: "no_reply",
          replyBadge: "⏳ Нет ответа",
          badgeClass: "reply-badge--no-reply",
        });
      }
    });
  });

  return annotations;
}

function getPhoneReplyHintMap(history = []) {
  const annotations = annotateHistoryReplyStates(history);
  const hints = new Map();
  const toMs = (ts) => {
    const t = ts ? new Date(ts).getTime() : 0;
    return Number.isNaN(t) ? 0 : t;
  };
  const sortedOut = history
    .filter((item) => item.direction === "out")
    .sort((a, b) => toMs(b.timestamp) - toMs(a.timestamp));

  sortedOut.forEach((outItem) => {
    const last10 = normalizePhoneLast10(outItem.phone);
    if (!last10 || hints.has(last10)) return;
    const info = annotations.get(outItem);
    if (!info) return;
    if (info.replyState === "delivered_no_reply") {
      hints.set(last10, " — доставлено, нет ответа");
    } else if (info.replyState === "no_reply") {
      hints.set(last10, " — нет ответа");
    } else {
      hints.set(last10, "");
    }
  });
  return hints;
}

function getGatewayVisualInfo(item) {
  const profiles = state.gateway?.profiles || [];
  const resolved = resolveGatewayBinding(item);
  if (resolved.profile) {
    const idx = profiles.findIndex((p) => p.id === resolved.profile.id);
    if (idx >= 0) {
      return {
        name: resolved.profile.name,
        colorIdx: idx % 4,
      };
    }
  }
  if (!resolved.gatewayName) return null;
  let hash = 0;
  for (let i = 0; i < resolved.gatewayName.length; i += 1) {
    hash = (hash * 31 + resolved.gatewayName.charCodeAt(i)) >>> 0;
  }
  return {
    name: resolved.gatewayName,
    colorIdx: (profiles.length + (hash % 3)) % 4,
  };
}

function renderHistoryView(panel, query = "") {
  const allHistory = state.gateway?.history || [];
  const profiles = state.gateway?.profiles || [];
  const annotations = annotateHistoryReplyStates(allHistory);

  const getGroupLatestOutState = (group) => {
    const latestOut = group.items.find((item) => item.direction === "out");
    return latestOut ? annotations.get(latestOut)?.replyState || "" : "";
  };

  if (state.historyFilter === "delivered_no_reply") {
    state.historyFilter = "no_reply";
  }

  // Фильтруем историю по профилям, настроенным именно в этом браузере:
  // записи чужих профилей (например, личные SMS у диспетчеров с одним рабочим шлюзом)
  // в журнал не показываем вообще.
  const configuredProfiles = profiles.filter(isGatewayConfigured);
  const profileScope = configuredProfiles.length ? configuredProfiles : profiles;
  const scopedHistory = profileScope.length
    ? allHistory.filter((item) => {
      const resolved = resolveGatewayBinding(item);
      if (resolved.profile) return profileScope.some((p) => p.id === resolved.profile.id);
      if (item.gatewayProfileId) return profileScope.some((p) => p.id === item.gatewayProfileId);
      // Старые записи без привязки: оставляем только если имя профиля совпадает с настроенным.
      const rawName = String(item.gatewayName || item.gatewayPhone || "").trim().toLowerCase();
      return Boolean(rawName) && profileScope.some((p) => String(p.name || "").trim().toLowerCase() === rawName);
    })
    : allHistory;
  const scopedGroups = groupHistoryByPhone(scopedHistory, query);
  const allGroups = scopedGroups;
  const noReplyCount = allGroups.filter((g) => {
    const st = getGroupLatestOutState(g);
    return st === "no_reply" || st === "delivered_no_reply";
  }).length;

  // По умолчанию в «Истории» показываем текущий активный профиль, а не «Все телефоны»:
  // при открытии вкладки на работе личные SMS не должны светиться сразу.
  // Если пользователь сам выбрал «Все телефоны» — уважаем этот выбор (state.historyGatewayFilterAllPicked).
  const activeProfileId = getActiveGatewayProfile()?.id || "all";
  if (profileScope.length >= 2) {
    if (state.historyGatewayFilter === "all" && !state.historyGatewayFilterAllPicked) {
      state.historyGatewayFilter = activeProfileId;
    }
  } else if (!state.historyGatewayFilter) {
    state.historyGatewayFilter = "all";
  }
  if (
    state.historyGatewayFilter
    && state.historyGatewayFilter !== "all"
    && !profiles.some((p) => p.id === state.historyGatewayFilter)
  ) {
    state.historyGatewayFilter = "all";
  }

  const groupMatchesGateway = (group, gwId) => {
    if (!gwId || gwId === "all") return true;
    return group.items.some((item) => {
      const resolved = resolveGatewayBinding(item);
      if (resolved.profile) return resolved.profile.id === gwId;
      return item.gatewayProfileId === gwId;
    });
  };

  const groupsByStatus = scopedGroups.filter((g) => {
    if (state.historyFilter === "no_reply") {
      const st = getGroupLatestOutState(g);
      return st === "no_reply" || st === "delivered_no_reply";
    }
    return true;
  });

  const groups = groupsByStatus.filter((g) => groupMatchesGateway(g, state.historyGatewayFilter));

  const autoOpenSingle = groups.length === 1;

  const gatewayFiltersHtml = profiles.length >= 2
    ? `<div class="history-gateway-filters" role="group" aria-label="Фильтр по телефону-шлюзу">
      <button type="button" class="button button-secondary history-gw-filter-btn ${state.historyGatewayFilter === "all" ? "active" : ""}" data-action="history-gw-filter" data-gw-id="all">Все телефоны (${groupsByStatus.length})</button>
      ${profiles.map((p, idx) => {
        const cnt = groupsByStatus.filter((g) => groupMatchesGateway(g, p.id)).length;
        const colorIdx = idx % 4;
        return `<button type="button" class="button button-secondary history-gw-filter-btn gw-color-${colorIdx} ${state.historyGatewayFilter === p.id ? "active" : ""}" data-action="history-gw-filter" data-gw-id="${escapeHtml(p.id)}">📱 ${escapeHtml(p.name)} (${cnt})</button>`;
      }).join("")}
    </div>`
    : "";

  const historySyncBannerHtml = (() => {
    const status = state.historySyncStatus || {};
    if (!status.text) return "";
    const tone = status.tone === "error" ? "error" : (status.tone === "warn" ? "warn" : "neutral");
    const icon = tone === "error" ? "⚠" : "ℹ";
    return `<p class="history-sync-banner history-sync-banner--${tone}" role="status" aria-live="polite">${icon} ${escapeHtml(status.text)}</p>`;
  })();

  panel.innerHTML = `<div class="section-heading">
      <div>
        <h2>История отправок и ответов</h2>
        <p>${scopedHistory.length ? `Номеров: ${allGroups.length} · Записей в журнале: ${scopedHistory.length}` : "Журнал отправок и ответов пока пуст."}</p>
        ${historySyncBannerHtml}
      </div>
      <div class="history-header-actions">
        <button type="button" id="history-refresh-btn" class="button button-secondary" data-action="refresh-history" ${state.historySyncing ? "disabled" : ""}>${state.historySyncing ? "Обновляю…" : "↻ Обновить журнал"}</button>
        <button type="button" class="button button-secondary danger-text" data-action="clear-history" ${scopedHistory.length ? "" : "disabled"}>Очистить журнал</button>
      </div>
    </div>
    ${scopedHistory.length ? `<div class="history-filters" role="group" aria-label="Фильтры по статусу ответа">
      <button type="button" class="button button-secondary history-filter-btn ${state.historyFilter === "all" ? "active" : ""}" data-action="history-filter" data-filter="all">Все (${allGroups.length})</button>
      <button type="button" class="button button-secondary history-filter-btn ${state.historyFilter === "no_reply" ? "active" : ""}" data-action="history-filter" data-filter="no_reply">Нет ответа (${noReplyCount})</button>
    </div>${gatewayFiltersHtml}` : ""}
    ${groups.length ? `<div class="history-list">${groups.map((group) => {
      const gwMap = new Map();
      group.items.forEach((item) => {
        const gwInfo = getGatewayVisualInfo(item);
        if (gwInfo && !gwMap.has(gwInfo.name)) gwMap.set(gwInfo.name, gwInfo);
      });
      const groupGateways = [...gwMap.values()];
      const cardGwClass = groupGateways.length ? ` history-msg-gw-${groupGateways[0].colorIdx}` : "";
      const groupGwBadgesHtml = groupGateways
        .map((gw) => `<span class="gw-badge gw-color-${gw.colorIdx}">📱 ${escapeHtml(gw.name)}</span>`)
        .join("");

      const trackerOp = resolveSimOperator(group.phone);
      const trackerOpLabel = SIM_OPERATOR_LABELS[trackerOp] || "";
      const trackerOpBadgeHtml = trackerOpLabel
        ? `<span class="gw-badge op-${trackerOp}">${escapeHtml(trackerOpLabel)}</span>`
        : "";

      const latestOut = group.items.find((item) => item.direction === "out");
      const latestOutInfo = latestOut ? annotations.get(latestOut) : null;
      const groupReplyBadgeHtml = latestOutInfo && ["no_reply", "delivered_no_reply", "error"].includes(latestOutInfo.replyState)
        ? `<span class="reply-badge ${latestOutInfo.badgeClass}">${escapeHtml(latestOutInfo.replyBadge)}</span>`
        : "";

      return `
      <details class="history-card${cardGwClass}" ${autoOpenSingle ? "open" : ""}>
        <summary class="history-summary">
          <div class="history-summary-info">
            <span class="history-summary-phone"><span>${escapeHtml(group.phone)}</span>${trackerOpBadgeHtml}${groupGwBadgesHtml}${groupReplyBadgeHtml}</span>
            <span class="history-summary-meta">Сообщений: ${group.items.length} · Последнее: ${escapeHtml(formatGatewayTime(group.lastTimestamp))}</span>
          </div>
          <div class="history-summary-actions">
            <button type="button" class="button button-secondary" data-action="history-to-constructor" data-phone="${escapeHtml(group.phone)}">В конструктор</button>
            <button type="button" class="text-button danger-text" data-action="delete-history-phone" data-phone-key="${escapeHtml(group.key)}">Удалить</button>
          </div>
        </summary>
        <div class="history-messages">
          ${group.items.map((item) => {
            const isIn = item.direction === "in";
            const info = !isIn ? annotations.get(item) : null;
            const isErr = info?.replyState === "error" || (!isIn && /ошиб|failed|err/i.test(String(item.status || "")));
            const dirClass = isIn ? "history-msg--in" : "history-msg--out";
            const errClass = isErr ? " history-msg--err" : "";
            const badgeClass = isIn ? "history-dir-badge--in" : "history-dir-badge--out";
            const badgeLabel = isIn ? "← Входящее" : "→ Исходящее";
            const replyHtml = info
              ? `<span class="reply-badge ${info.badgeClass}">${escapeHtml(info.replyBadge)}</span>`
              : "";
            const gwVisual = getGatewayVisualInfo(item);
            const gwClass = gwVisual ? ` history-msg-gw-${gwVisual.colorIdx}` : "";
            const gwBadgeHtml = gwVisual
              ? `<span class="gw-badge gw-color-${gwVisual.colorIdx}">📱 ${escapeHtml(gwVisual.name)}</span>`
              : "";
            return `<article class="ctor-history-item ${dirClass}${errClass}${gwClass}">
              <div class="ctor-history-meta">
                <span><span class="history-dir-badge ${badgeClass}">${badgeLabel}</span>${replyHtml}${gwBadgeHtml} · ${escapeHtml(formatGatewayTime(item.timestamp))} · SIM ${escapeHtml(String(item.simNumber || 2))}</span>
                <button type="button" class="text-button" data-action="copy-inbox-text" data-text="${escapeHtml(item.text || "")}">Копировать</button>
              </div>
              <p class="ctor-history-text">${escapeHtml(item.text || "")}</p>
            </article>`;
          }).join("")}
        </div>
      </details>`;
    }).join("")}</div>` : `<div class="empty-inline">${query || state.historyFilter !== "all" ? "По текущему фильтру записи в истории не найдены." : "Отправьте SMS или проверьте входящие в конструкторе — история появится здесь."}</div>`}`;
}

function updateRecentPhonesSelect(currentValue = "") {
  const select = $("#ctor-phone-history-select");
  if (!select) return;
  const recentPhones = state.gateway?.recentPhones || [];
  const currentDigits = normalizePhoneDigits(currentValue);
  const hints = getPhoneReplyHintMap(state.gateway?.history || []);
  select.disabled = !recentPhones.length;
  select.innerHTML = `<option value="">${recentPhones.length ? "Выбрать номер…" : "История пуста"}</option>${recentPhones.map((p) => {
    const hint = hints.get(normalizePhoneLast10(p)) || "";
    return `<option value="${escapeHtml(p)}" ${currentDigits && normalizePhoneDigits(p) === currentDigits ? "selected" : ""}>${escapeHtml(p + hint)}</option>`;
  }).join("")}`;
}

function updateGatewayUi() {
  if (state.view === "history") {
    renderHistoryView($("#view-panel"), $("#search")?.value.trim() || "");
    return;
  }
  if (state.view !== "constructor") return;
  const phoneVal = ($("#ctor-sim-input")?.value || safeStorageGet("tracker-hub-sim") || "").trim();
  const statusHost = $("#ctor-gateway-status-host");
  const inboxHost = $("#ctor-inbox-host");
  const sendBtn = $("#ctor-send-gateway-btn");
  const checkBtn = $("#ctor-check-inbox-btn");
  if (sendBtn) {
    sendBtn.disabled = state.gatewaySending;
    sendBtn.textContent = state.gatewaySending ? "Отправка…" : "Отправить SMS";
  }
  if (checkBtn) {
    checkBtn.disabled = state.gatewayChecking;
    checkBtn.textContent = state.gatewayChecking ? "Проверка…" : "Проверить ответ";
  }
  updateRecentPhonesSelect(phoneVal);
  if (statusHost) statusHost.innerHTML = renderGatewayStatusHtml();
  if (inboxHost) inboxHost.innerHTML = renderInboxMessagesHtml(phoneVal);
}

function stopInboxPolling(reasonText = "", tone = "neutral") {
  if (state.inboxPollTimer) {
    clearTimeout(state.inboxPollTimer);
    state.inboxPollTimer = null;
  }
  if (reasonText) state.gatewayStatus = { text: reasonText, tone };
  updateGatewayUi();
}

function deduplicateInboxMessages(messages) {
  const seenIds = new Set();
  const seenKeys = new Set();
  const unique = [];
  for (const msg of messages) {
    const dir = msg.direction === "out" ? "out" : "in";
    const msgId = String(msg.messageId || msg.id || "").trim();
    const targetPhone = dir === "out" ? (msg.to || msg.from) : msg.from;
    const compositeKey = `${dir}|${normalizePhoneDigits(targetPhone)}|${String(msg.receivedAt || "").trim()}|${String(msg.text ?? "")}`;
    if (msgId && seenIds.has(`${dir}|${msgId}`)) continue;
    if (seenKeys.has(compositeKey)) continue;
    if (msgId) seenIds.add(`${dir}|${msgId}`);
    seenKeys.add(compositeKey);
    unique.push(msg);
  }
  return unique;
}

function normalizeInboxPayload(payload) {
  const rawList = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.messages) ? payload.messages : []);
  const mapped = rawList.map((item, idx) => {
    const rawSimNumber = String(item?.simNumber ?? "");
    const simAsPhone = rawSimNumber.replace(/\D/g, "").length >= 7 ? rawSimNumber : "";
    return {
      id: String(item?.messageId || item?.id || `${item?.from || item?.to || ""}_${item?.receivedAt || idx}`),
      messageId: item?.messageId ? String(item.messageId) : "",
      direction: item?.direction === "out" ? "out" : "in",
      from: String(item?.from || ""),
      text: String(item?.text || item?.message || ""),
      receivedAt: item?.receivedAt || item?.timestamp || "",
      simNumber: item?.simNumber ?? "",
      status: String(item?.status || ""),
      to: String(item?.to || item?.recipient || item?.phone_to || item?.sim_phone || item?.sim || simAsPhone || ""),
      gatewayPhone: String(item?.phone || "").trim(),
      login: String(item?.login || item?.username || ""),
      deviceId: String(item?.deviceId || item?.device_id || ""),
      gatewayId: String(item?.gatewayId || item?.deviceId || item?.device_id || ""),
      gatewayName: String(item?.gatewayName || item?.deviceName || item?.phone || "").trim(),
      ctorContext: normalizeCtorContext(item?.ctorContext),
    };
  });
  return deduplicateInboxMessages(mapped);
}

async function fetchInboxMessages({ phoneRaw = "", silent = false } = {}) {
  const activeProfile = getActiveGatewayProfile();
  const configuredProfiles = (state.gateway?.profiles || []).filter(isGatewayConfigured);
  const profile = isGatewayConfigured(activeProfile) ? activeProfile : configuredProfiles[0];
  if (!profile) {
    if (!silent) openGatewayDialog(`Заполните URL прокси, логин и пароль для профиля «${activeProfile.name}».`);
    return null;
  }
  const baseUrl = profile.proxyUrl.replace(/\/+$/, "");
  state.gatewayChecking = true;
  if (!silent) {
    state.gatewayStatus = { text: "Проверяем входящие сообщения…", tone: "neutral" };
  }
  updateGatewayUi();
  try {
    const response = await fetch(`${baseUrl}/inbox?limit=100`, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: encodeBasicAuth(profile.username, profile.password),
      },
    });
    if (response.status === 404) {
      stopInboxPolling("Приёмник входящих не настроен на сервере", "neutral");
      return null;
    }
    if (!response.ok) {
      throw new Error(`Ошибка проверки входящих: HTTP ${response.status}`);
    }
    const data = await response.json();
    const messages = normalizeInboxPayload(data);
    const inboundMessages = messages.filter((msg) => msg.direction !== "out");
    state.inboxMessages = inboundMessages;

    inboundMessages.forEach((msg) => {
      const resolved = resolveGatewayBinding(msg);
      appendGatewayHistory({
        id: msg.id,
        messageId: msg.messageId || "",
        direction: "in",
        phone: msg.from,
        text: msg.text,
        timestamp: msg.receivedAt || new Date().toISOString(),
        simNumber: Number(msg.simNumber) === 1 ? 1 : 2,
        status: "Получено",
        gatewayName: resolved.gatewayName || msg.gatewayName || "",
        gatewayProfileId: resolved.gatewayProfileId,
        gatewayLogin: resolved.gatewayLogin,
        gatewayDeviceId: resolved.gatewayDeviceId,
      }, { persist: false });
    });
    saveGatewaySettings();

    if (!silent) {
      const count = getFilteredInboxMessages(phoneRaw).length;
      const targetLast10 = normalizePhoneLast10(phoneRaw);
      const fifteenMinAgo = Date.now() - 15 * 60 * 1000;
      const otherRecent = targetLast10.length >= 10
        ? inboundMessages.filter((msg) => {
          const msgLast10 = normalizePhoneLast10(msg.from);
          if (msgLast10 === targetLast10) return false;
          const ts = msg.receivedAt ? new Date(msg.receivedAt).getTime() : 0;
          return !Number.isNaN(ts) && ts >= fifteenMinAgo;
        })
        : [];
      let statusText = count ? `Найдено входящих по номеру: ${count}` : "Новых ответов от трекера пока нет.";
      if (otherRecent.length > 0) {
        statusText = count
          ? `Найдено входящих по номеру: ${count}. Найдены входящие с других номеров (${otherRecent.length}) — см. вкладку «История»`
          : `Найдены входящие с других номеров (${otherRecent.length}) — см. вкладку «История»`;
      }
      state.gatewayStatus = {
        text: statusText,
        tone: "neutral",
      };
    }
    return inboundMessages;
  } catch (error) {
    if (!silent) {
      state.gatewayStatus = { text: error.message || "Не удалось проверить входящие.", tone: "error" };
      showError(error);
    }
    return null;
  } finally {
    state.gatewayChecking = false;
    updateGatewayUi();
  }
}

function startInboxPolling(normalizedPhone) {
  stopInboxPolling();
  const targetDigits = normalizePhoneDigits(normalizedPhone);
  state.inboxPollPhoneDigits = targetDigits;
  state.inboxPollDeadline = Date.now() + 60000;
  state.inboxPollBaselineTime = Date.now();
  state.inboxPollBaselineIds = new Set(
    (state.inboxMessages || [])
      .filter((msg) => normalizePhoneDigits(msg.from) === targetDigits)
      .map((msg) => msg.id),
  );

  const scheduleNext = () => {
    const remainingSec = Math.max(0, Math.ceil((state.inboxPollDeadline - Date.now()) / 1000));
    if (remainingSec <= 0) {
      stopInboxPolling("Автоопрос завершён (60 сек). Новых ответов пока нет.", "neutral");
      return;
    }
    state.gatewayStatus = {
      text: `SMS отправлено. Ждём ответ трекера (осталось ~${remainingSec} сек)…`,
      tone: "neutral",
    };
    updateGatewayUi();
    state.inboxPollTimer = setTimeout(async () => {
      if (!state.inboxPollTimer) return;
      const messages = await fetchInboxMessages({ phoneRaw: normalizedPhone, silent: true });
      if (messages === null && !state.inboxPollTimer) return;
      const matched = (messages || []).filter((msg) => normalizePhoneDigits(msg.from) === targetDigits);
      const hasNew = matched.some((msg) => {
        if (!state.inboxPollBaselineIds.has(msg.id)) return true;
        const msgTime = msg.receivedAt ? new Date(msg.receivedAt).getTime() : 0;
        return msgTime > state.inboxPollBaselineTime;
      });
      if (hasNew) {
        stopInboxPolling("Получен новый ответ от трекера!", "success");
        toast("Получен ответ от трекера.");
        return;
      }
      scheduleNext();
    }, 5000);
  };

  scheduleNext();
}

function normalizeGatewayDeliveryState(rawState = "") {
  const s = String(rawState || "").trim();
  if (!s) return "";
  if (/^failed$/i.test(s)) return "Ошибка доставки (Failed)";
  if (/^delivered$/i.test(s)) return "Delivered";
  return s;
}

function extractGatewayMessageMeta(data) {
  if (!data || typeof data !== "object") return { id: "", state: "" };
  const nested = data.message || data.data || {};
  const idRaw = data.id || data.messageId || nested.id || nested.messageId || "";
  const recipientState = Array.isArray(data.recipients) ? data.recipients[0]?.state : "";
  const stateRaw = recipientState
    || data.state
    || data.status
    || nested.state
    || nested.status
    || (data.states?.Delivered ? "Delivered" : "")
    || (data.states?.Failed ? "Failed" : "");
  return {
    id: idRaw ? String(idRaw).trim() : "",
    state: normalizeGatewayDeliveryState(stateRaw),
  };
}

async function checkSingleOutgoingDelivery(profile, entrySnapshot) {
  if (!isGatewayConfigured(profile) || !entrySnapshot) return false;
  const target = (state.gateway?.history || []).find(
    (item) => item.direction === "out" && (
      (entrySnapshot.messageId && item.messageId === entrySnapshot.messageId)
      || (entrySnapshot.id && item.id === entrySnapshot.id)
    ),
  ) || entrySnapshot;

  if (/delivered|failed|ошиб/i.test(String(target.status || ""))) {
    return true;
  }

  if (!target.messageId) {
    await syncHistoryFromGateways({ silent: true });
    return false;
  }

  const baseUrl = profile.proxyUrl.replace(/\/+$/, "");
  try {
    const stResp = await fetch(`${baseUrl}/3rdparty/v1/message/${encodeURIComponent(target.messageId)}`, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: encodeBasicAuth(profile.username, profile.password),
      },
    });
    if (!stResp.ok) return false;
    const stData = await stResp.json();
    const meta = extractGatewayMessageMeta(stData);
    if (meta.state && meta.state !== String(target.status || "")) {
      target.status = meta.state;
      saveGatewaySettings();
      if (/delivered|failed|ошиб/i.test(meta.state)) {
        pushOutboxToServer(profile, target);
      }
      if (state.view === "history") {
        renderHistoryView($("#view-panel"), $("#search")?.value.trim() || "");
      }
      return /delivered|failed|ошиб/i.test(meta.state);
    }
  } catch { /* ignore background status check errors */ }
  return false;
}

function scheduleOutgoingDeliveryChecks(profile, entrySnapshot) {
  [6000, 20000].forEach((delayMs) => {
    setTimeout(() => {
      checkSingleOutgoingDelivery(profile, entrySnapshot);
    }, delayMs);
  });
}

async function sendSmsViaGateway(phoneRaw, messageText, simNumber) {
  const smsText = String(messageText ?? "");
  if (!/\S/.test(smsText)) {
    toast("Текст команды пуст.", true);
    return;
  }
  const normalizedPhone = normalizePhoneForSend(phoneRaw);
  if (!normalizedPhone) {
    toast("Укажите корректный номер телефона (10–15 цифр, например +79001234567).", true);
    $("#ctor-sim-input")?.focus();
    return;
  }
  const profile = getActiveGatewayProfile();
  if (!isGatewayConfigured(profile)) {
    openGatewayDialog(`Заполните URL прокси, логин и пароль для профиля «${profile.name}».`);
    return;
  }
  if (smsText.includes("{")) {
    const confirmed = confirm("В итоговом тексте команды остались незаполненные плейсхолдеры вида {...}. Всё равно отправить SMS?");
    if (!confirmed) return;
  }

  const baseUrl = profile.proxyUrl.replace(/\/+$/, "");
  const chosenSim = Number(simNumber) === 1 ? 1 : 2;
  state.gatewaySending = true;
  state.gatewayStatus = { text: `Отправка SMS (${profile.name}, SIM ${chosenSim}) на ${normalizedPhone}…`, tone: "neutral" };
  updateGatewayUi();

  try {
    const response = await fetch(`${baseUrl}/3rdparty/v1/message`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: encodeBasicAuth(profile.username, profile.password),
      },
      body: JSON.stringify({
        message: smsText,
        phoneNumbers: [normalizedPhone],
        simNumber: chosenSim,
      }),
    });
    if (response.status !== 200 && response.status !== 202) {
      let detail = `HTTP ${response.status}`;
      try {
        const errBody = await response.json();
        detail = errBody?.message || errBody?.detail || detail;
      } catch { /* ignore */ }
      throw new Error(`Ошибка отправки SMS: ${detail}`);
    }

    let sentMeta = null;
    try {
      sentMeta = await response.json();
    } catch { /* ignore */ }
    const parsedMeta = extractGatewayMessageMeta(sentMeta);

    safeStorageSet("tracker-hub-sim", normalizedPhone);
    if ($("#ctor-sim-input")) $("#ctor-sim-input").value = normalizedPhone;
    addRecentPhone(normalizedPhone);
    const ctorContext = captureConstructorContext(chosenSim);
    const outEntry = {
      id: parsedMeta.id ? `out_${parsedMeta.id}` : `out_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      messageId: parsedMeta.id,
      direction: "out",
      phone: normalizedPhone,
      text: smsText,
      timestamp: new Date().toISOString(),
      simNumber: chosenSim,
      status: parsedMeta.state || `Отправлено (HTTP ${response.status})`,
      gatewayName: profile.name,
      gatewayProfileId: profile.id,
      gatewayLogin: profile.username || "",
      gatewayDeviceId: getDeviceIdForProfile(profile),
      ...(ctorContext ? { ctorContext } : {}),
    };
    appendGatewayHistory(outEntry);
    pushOutboxToServer(profile, outEntry);
    scheduleOutgoingDeliveryChecks(profile, outEntry);
    state.gatewaySending = false;
    toast(`SMS отправлено (${profile.name}, SIM ${chosenSim}) на ${normalizedPhone}.`);
    startInboxPolling(normalizedPhone);
  } catch (error) {
    state.gatewaySending = false;
    state.gatewayStatus = { text: error.message || "Не удалось отправить SMS.", tone: "error" };
    updateGatewayUi();
    showError(error);
  }
}

async function pushOutboxToServer(profile, entry) {
  if (!isGatewayConfigured(profile) || !entry) return;
  const baseUrl = profile.proxyUrl.replace(/\/+$/, "");
  const outboxUrl = /\/sms-proxy$/i.test(baseUrl)
    ? baseUrl.replace(/\/sms-proxy$/i, "/sms-outbox")
    : `${baseUrl}/outbox`;
  const ctorContext = normalizeCtorContext(entry.ctorContext);
  try {
    await fetch(outboxUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: encodeBasicAuth(profile.username, profile.password),
      },
      body: JSON.stringify({
        id: entry.id || "",
        messageId: entry.messageId || "",
        to: entry.phone || "",
        text: entry.text ?? "",
        phone: entry.gatewayName || profile.name || "",
        login: entry.gatewayLogin || profile.username || "",
        deviceId: entry.gatewayDeviceId || getDeviceIdForProfile(profile),
        simNumber: Number(entry.simNumber) === 1 ? 1 : 2,
        status: entry.status || "Sent",
        receivedAt: entry.timestamp || new Date().toISOString(),
        ...(ctorContext ? { ctorContext } : {}),
      }),
    });
  } catch { /* фоновая отправка на сервер не должна блокировать UI */ }
}

async function syncHistoryFromGateways({ silent = false } = {}) {
  if (state.historySyncing) return;
  const profiles = (state.gateway?.profiles || []).filter(isGatewayConfigured);
  if (!profiles.length) {
    state.historySyncStatus = {
      tone: "warn",
      text: "SMS-шлюз не настроен: откройте ⚙ SMS-шлюз и укажите URL прокси, логин и пароль.",
    };
    if (!silent) {
      openGatewayDialog("Настройте хотя бы один профиль SMS-шлюза для синхронизации журнала.");
    } else if (state.view === "history") {
      renderHistoryView($("#view-panel"), $("#search")?.value.trim() || "");
    }
    return;
  }
  if (state.historySyncStatus.tone === "warn") {
    state.historySyncStatus = { tone: "neutral", text: "" };
  }

  state.historySyncing = true;
  if (state.view === "history") {
    renderHistoryView($("#view-panel"), $("#search")?.value.trim() || "");
  }

  let addedCount = 0;
  let updatedStatuses = 0;
  let hadInboxSuccess = false;
  let lastError = null;

  try {
    const fetchedAll = [];
    const profileErrors = [];
    if (!state.gatewayDeviceMap) state.gatewayDeviceMap = {};

    const resolveProfileDevices = async (profile) => {
      const hasCached = Object.values(state.gatewayDeviceMap).includes(profile.id);
      if (hasCached) return;
      const baseUrl = profile.proxyUrl.replace(/\/+$/, "");
      try {
        const devResp = await fetch(`${baseUrl}/3rdparty/v1/device`, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            Authorization: encodeBasicAuth(profile.username, profile.password),
          },
        });
        if (!devResp.ok) return;
        const devs = await devResp.json();
        if (Array.isArray(devs)) {
          devs.forEach((d) => {
            if (d?.id) state.gatewayDeviceMap[String(d.id)] = profile.id;
          });
        }
      } catch { /* ignore device lookup failures */ }
    };

    const fetchInboxUrl = async (profile, phoneFilter = "") => {
      const baseUrl = profile.proxyUrl.replace(/\/+$/, "");
      const phoneQuery = phoneFilter ? `phone=${encodeURIComponent(phoneFilter)}&` : "";
      const response = await fetch(`${baseUrl}/inbox?${phoneQuery}limit=${HISTORY_LIMIT}`, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          Authorization: encodeBasicAuth(profile.username, profile.password),
        },
      });
      if (response.status === 404) return [];
      if (!response.ok) throw new Error(`${profile.name}: HTTP ${response.status}`);
      const data = await response.json();
      hadInboxSuccess = true;
      return normalizeInboxPayload(data);
    };

    for (const profile of profiles) {
      await resolveProfileDevices(profile);
    }

    // Забираем /inbox ОТДЕЛЬНО для каждого настроенного в этом браузере профиля и под его
    // же credentials: сервер отфильтрует записи по владельцу (O8ZKHB / LPW4BS), так что
    // личные SMS не попадут в журнал рабочего профиля.
    for (const profile of profiles) {
      try {
        const msgs = await fetchInboxUrl(profile, "");
        msgs.forEach((msg) => {
          // Помечаем владельца записи — даже если сервер отдал запись без login/deviceId.
          msg.gatewayLogin = msg.login || msg.gatewayLogin || profile.username || "";
          msg.gatewayDeviceId = msg.deviceId || msg.gatewayDeviceId || getDeviceIdForProfile(profile) || "";
          msg.gatewayProfileId = profile.id;
          msg.gatewayName = msg.gatewayName || profile.name || "";
        });
        fetchedAll.push(...msgs);
      } catch (err) {
        lastError = err;
        profileErrors.push(err?.message || profile.name);
      }
    }

    fetchedAll.forEach((msg) => {
      const resolved = resolveGatewayBinding(msg);
      const isOut = msg.direction === "out";
      const targetPhone = isOut ? (msg.to || msg.from) : msg.from;

      const inserted = appendGatewayHistory({
        id: msg.id,
        messageId: msg.messageId || "",
        direction: isOut ? "out" : "in",
        phone: targetPhone,
        text: msg.text,
        timestamp: msg.receivedAt || new Date().toISOString(),
        simNumber: Number(msg.simNumber) === 1 ? 1 : 2,
        status: isOut ? (msg.status || "Отправлено") : "Получено",
        gatewayName: resolved.gatewayName,
        gatewayProfileId: resolved.gatewayProfileId,
        gatewayLogin: resolved.gatewayLogin,
        gatewayDeviceId: resolved.gatewayDeviceId,
        ...(msg.ctorContext ? { ctorContext: msg.ctorContext } : {}),
      }, { persist: false });
      if (inserted) addedCount += 1;
    });

    const fetchedInOnly = fetchedAll.filter((m) => m.direction !== "out");
    if (fetchedInOnly.length) {
      state.inboxMessages = deduplicateInboxMessages([...fetchedInOnly, ...(state.inboxMessages || [])]);
    }

    for (const profile of profiles) {
      const baseUrl = profile.proxyUrl.replace(/\/+$/, "");
      try {
        const listResp = await fetch(`${baseUrl}/3rdparty/v1/message`, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            Authorization: encodeBasicAuth(profile.username, profile.password),
          },
        });
        if (listResp.ok) {
          const listData = await listResp.json();
          const rawOut = Array.isArray(listData)
            ? listData
            : (Array.isArray(listData?.messages) ? listData.messages : []);
          rawOut.forEach((msg) => {
            const msgMeta = extractGatewayMessageMeta(msg);
            if (msgMeta.id && msgMeta.state) {
              const existingOut = (state.gateway?.history || []).find(
                (h) => h.direction === "out" && h.messageId === msgMeta.id,
              );
              if (existingOut && existingOut.status !== msgMeta.state && !/delivered|failed|ошиб/i.test(String(existingOut.status || ""))) {
                existingOut.status = msgMeta.state;
                updatedStatuses += 1;
                if (/delivered|failed|ошиб/i.test(existingOut.status)) {
                  pushOutboxToServer(profile, existingOut);
                }
              }
            }
            const phones = Array.isArray(msg?.phoneNumbers) ? msg.phoneNumbers : [msg?.phoneNumber || msg?.to || ""];
            phones.filter(Boolean).forEach((phone) => {
              const inserted = appendGatewayHistory({
                id: msgMeta.id ? `out_${msgMeta.id}` : `out_${phone}_${msg?.createdAt || ""}`,
                messageId: msgMeta.id,
                direction: "out",
                phone: String(phone),
                text: String(msg?.message || msg?.text || ""),
                timestamp: msg?.createdAt || msg?.sentAt || new Date().toISOString(),
                simNumber: Number(msg?.simNumber) === 1 ? 1 : 2,
                status: msgMeta.state || "Отправлено",
                gatewayName: profile.name,
                gatewayProfileId: profile.id,
                gatewayLogin: profile.username || "",
                gatewayDeviceId: getDeviceIdForProfile(profile),
              }, { persist: false });
              if (inserted) addedCount += 1;
            });
          });
        }
      } catch { /* API списка сообщений может отсутствовать — пропускаем без ошибки */ }
    }

    const maxStatusAgeMs = 48 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const outgoingWithId = (state.gateway?.history || []).filter((item) => {
      if (item.direction !== "out" || !item.messageId) return false;
      if (/delivered|failed|ошиб/i.test(String(item.status || ""))) return false;
      const ts = item.timestamp ? new Date(item.timestamp).getTime() : 0;
      return !ts || Number.isNaN(ts) || (nowMs - ts) <= maxStatusAgeMs;
    });
    for (const item of outgoingWithId) {
      const resolved = resolveGatewayBinding(item);
      const prof = resolved.profile;
      if (!prof || !isGatewayConfigured(prof)) continue;
      const baseUrl = prof.proxyUrl.replace(/\/+$/, "");
      try {
        const stResp = await fetch(`${baseUrl}/3rdparty/v1/message/${encodeURIComponent(item.messageId)}`, {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
            Authorization: encodeBasicAuth(prof.username, prof.password),
          },
        });
        if (stResp.ok) {
          const stData = await stResp.json();
          const meta = extractGatewayMessageMeta(stData);
          if (meta.state && meta.state !== String(item.status || "")) {
            item.status = meta.state;
            updatedStatuses += 1;
            if (/delivered|failed|ошиб/i.test(item.status)) {
              pushOutboxToServer(prof, item);
            }
          }
        }
      } catch { /* ignore individual status errors */ }
    }

    pruneHistoryToConfiguredProfiles();
    saveGatewaySettings();

    if (!hadInboxSuccess && lastError) {
      state.historySyncStatus = {
        tone: "error",
        text: `Синхронизация журнала не удалась: ${profileErrors.join(", ") || lastError.message || "нет связи со шлюзом"}. Проверьте интернет, логин и пароль SMS-шлюза.`,
      };
      if (!silent) throw lastError;
      return;
    }
    // Часть профилей могла не ответить, но данные с остальных получены — показываем предупреждение.
    if (profileErrors.length) {
      state.historySyncStatus = {
        tone: "warn",
        text: `Часть профилей не ответила: ${profileErrors.join(", ")}. Данные остальных шлюзов загружены.`,
      };
    } else {
      state.historySyncStatus = { tone: "neutral", text: "" };
    }
    if (!silent) {
      if (addedCount > 0) {
        toast(`Журнал обновлён: добавлено ${addedCount} сообщений.`);
      } else if (updatedStatuses > 0) {
        toast(`Журнал обновлён: статусов обновлено ${updatedStatuses}.`);
      } else if (profileErrors.length > 0) {
        toast(`Ошибка опроса (${profileErrors.join(", ")}). Проверьте логин/пароль шлюза.`, true);
      } else {
        toast("Новых сообщений нет.");
      }
    }
  } catch (error) {
    state.historySyncStatus = {
      tone: "error",
      text: `Синхронизация журнала не удалась: ${error?.message || "неизвестная ошибка"}.`,
    };
    if (!silent) showError(error);
  } finally {
    state.historySyncing = false;
    if (state.view === "history") {
      renderHistoryView($("#view-panel"), $("#search")?.value.trim() || "");
    } else if (state.view === "constructor" && (addedCount > 0 || updatedStatuses > 0)) {
      const simVal = $("#ctor-sim-input")?.value || safeStorageGet("tracker-hub-sim") || "";
      const inboxHost = $("#ctor-inbox-host");
      if (inboxHost) inboxHost.innerHTML = renderInboxMessagesHtml(simVal);
      if (typeof updateRecentPhonesSelect === "function") updateRecentPhonesSelect(simVal);
    }
  }
}

function renderConstructor(panel, models, activeModel, commands) {
  const brands = getBrandsList(true);
  const preset = selectedPreset();
  const ctorList = commands.filter((c) => Boolean(c.in_constructor));
  const selectedExplicit = commands.find((c) => String(c.id) === String(state.ctorCommandId));
  const visibleCommands = ctorList.length
    ? (selectedExplicit && !selectedExplicit.in_constructor ? [selectedExplicit, ...ctorList] : ctorList)
    : commands;
  const activeCommand = visibleCommands.find((c) => String(c.id) === String(state.ctorCommandId))
    || pickDefaultCommand(visibleCommands);
  state.ctorCommandId = activeCommand ? String(activeCommand.id) : "";

  const portValue = state.ctorPortOverride !== null
    ? state.ctorPortOverride
    : resolvePortForDevice(preset, activeModel);
  const passValue = state.ctorPassOverride !== null
    ? state.ctorPassOverride
    : resolvePasswordValue(preset.variables?.pass || preset.variables?.pin || "", activeModel, preset);
  const rawSim = safeStorageGet("tracker-hub-sim");
  const simValue = rawSim ? normalizePhoneInput(rawSim) : "+7";

  const extraKeys = activeCommand
    ? tokensIn(activeCommand.template).filter((key) => !CORE_VARS.has(key))
    : [];

  const extraFieldsHtml = extraKeys.length
    ? `<div class="ctor-extra-vars">${extraKeys.map((key) => {
        const val = Object.hasOwn(state.ctorExtraVars, key)
          ? state.ctorExtraVars[key]
          : (preset.variables?.[key] ?? "");
        return `<label class="ctor-field">${escapeHtml(variableLabels[key] || key)} ({${escapeHtml(key)}})
          <input data-ctor-extra="${escapeHtml(key)}" value="${escapeHtml(val)}">
        </label>`;
      }).join("")}</div>`
    : "";

  const activeTemplate = state.ctorCustomOpen ? state.ctorCustomText : (activeCommand?.template || "");
  const hasActiveTemplate = Boolean(String(activeTemplate).trim());
  const assembled = hasActiveTemplate
    ? assemble(activeTemplate, currentCtorValues(preset, activeModel), { preserveLeadingSpaces: state.ctorCustomOpen })
    : "";
  const smsHref = `sms:${simValue.replace(/[^\d+]/g, "")}?body=${encodeURIComponent(assembled)}`;
  const recentPhones = state.gateway?.recentPhones || [];
  const phoneHints = getPhoneReplyHintMap(state.gateway?.history || []);
  const gatewayProfiles = state.gateway?.profiles || [createDefaultGatewayProfile(1)];
  const activeGateway = getActiveGatewayProfile();
  const activeSimSlot = Number(state.ctorSimSlot ?? activeGateway.simNumber ?? 2) === 1 ? 1 : 2;

  panel.innerHTML = `<div class="ctor-shell">
    <div class="ctor-topbar">
      <button type="button" class="button button-secondary" data-action="clear-brand">← Назад к списку</button>
      ${activeModel.notes ? `<p class="brand-note">${escapeHtml(activeModel.notes)}</p>` : ""}
    </div>

    <section class="ctor-step">
      <div class="ctor-step-head">
        <span class="ctor-step-badge">1</span>
        <h2 class="ctor-step-title">Устройство</h2>
      </div>
      <div class="ctor-grid-2">
        <label class="ctor-field">Бренд
          <select id="ctor-brand-select">
            ${brands.map((b) => `<option value="${escapeHtml(b)}" ${b === state.selectedBrand ? "selected" : ""}>${escapeHtml(b)}</option>`).join("")}
          </select>
        </label>
        <label class="ctor-field">Модель
          <select id="ctor-model-select">
            ${models.map((m) => `<option value="${escapeHtml(m.key)}" ${m.key === activeModel.key ? "selected" : ""}>${escapeHtml(m.label)}</option>`).join("")}
          </select>
        </label>
      </div>
    </section>

    <section class="ctor-step">
      <div class="ctor-step-head">
        <span class="ctor-step-badge">2</span>
        <h2 class="ctor-step-title">Сервер и пароль</h2>
      </div>
      <div class="ctor-server-row">
        <label class="ctor-field">Сервер
          <select id="ctor-server-select">
            ${state.presets.map((p) => `<option value="${escapeHtml(p.id)}" ${String(p.id) === String(state.activePresetId) ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}
          </select>
        </label>
        <div class="ctor-field">Адрес сервера
          <div class="ctor-address-box" id="ctor-ip-display">${escapeHtml(preset.variables?.ip || "не задан")}</div>
        </div>
        <label class="ctor-field">Порт
          <input id="ctor-port-input" value="${escapeHtml(portValue)}" placeholder="Порт">
        </label>
      </div>
      <label class="ctor-field">Пароль / PIN устройства
        <input id="ctor-pass-input" value="${escapeHtml(passValue)}" placeholder="0000">
      </label>
    </section>

    <section class="ctor-step">
      <div class="ctor-step-head">
        <span class="ctor-step-badge">3</span>
        <h2 class="ctor-step-title">Команды</h2>
      </div>
      <div class="ctor-command-row">
        <label class="ctor-field">Команда из списка
          <select id="ctor-command-select">
            ${visibleCommands.length
              ? visibleCommands.map((c) => `<option value="${c.id}" ${String(c.id) === String(state.ctorCommandId) ? "selected" : ""}>${escapeHtml(c.title)}</option>`).join("")
              : '<option value="">Нет команд для этого устройства</option>'}
          </select>
        </label>
        <button type="button" class="button button-secondary ctor-custom-toggle" id="ctor-custom-cmd-toggle">${state.ctorCustomOpen ? "Отмена" : "+ Своя команда"}</button>
      </div>
      ${state.ctorCustomOpen ? `<div class="ctor-custom-cmd-box">
        <label class="ctor-field">Текст команды
          <textarea id="ctor-custom-cmd-text" rows="2" placeholder="Например: setparam 2004:{ip} или любой текст">${escapeHtml(state.ctorCustomText)}</textarea>
        </label>
        <div class="ctor-custom-save-row">
          <label class="ctor-field">Название для сохранения
            <input id="ctor-custom-cmd-title" maxlength="240" value="${escapeHtml(state.ctorCustomTitle)}" placeholder="Например: Запрос баланса">
          </label>
          <button type="button" class="button button-primary" id="ctor-custom-cmd-save">Сохранить в список</button>
        </div>
      </div>` : ""}
      ${!state.ctorCustomOpen ? extraFieldsHtml : ""}
    </section>

    <section class="ctor-step ctor-step-final">
      <div class="ctor-step-head">
        <span class="ctor-step-badge">4</span>
        <h2 class="ctor-step-title">Готовая SMS и отправка</h2>
      </div>
      <output class="ctor-result" id="ctor-result-text">${escapeHtml(assembled || (state.ctorCustomOpen ? "Введите текст команды" : "Выберите или добавьте команду"))}</output>
      <div class="ctor-send-groups">
        <div class="ctor-send-row">
          <span class="ctor-send-label">Кому</span>
          <div class="ctor-grid-2">
            <label class="ctor-field">SIM-номер трекера
              <input id="ctor-sim-input" type="tel" inputmode="tel" value="${escapeHtml(simValue)}" placeholder="+7 900 000-00-00">
            </label>
            <label class="ctor-field">Недавние номера
              <select id="ctor-phone-history-select" ${recentPhones.length ? "" : "disabled"}>
                <option value="">${recentPhones.length ? "Выбрать номер…" : "История пуста"}</option>
                ${recentPhones.map((p) => {
                  const hint = phoneHints.get(normalizePhoneLast10(p)) || "";
                  return `<option value="${escapeHtml(p)}" ${normalizePhoneDigits(p) && normalizePhoneDigits(p) === normalizePhoneDigits(simValue) ? "selected" : ""}>${escapeHtml(p + hint)}</option>`;
                }).join("")}
              </select>
            </label>
          </div>
        </div>
        <div class="ctor-send-row">
          <span class="ctor-send-label">Откуда</span>
          <div class="ctor-grid-2">
            <label class="ctor-field">Телефон (шлюз)
              <select id="ctor-gateway-profile">
                ${gatewayProfiles.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === activeGateway.id ? "selected" : ""}>${escapeHtml(p.name)}${isGatewayConfigured(p) ? "" : " (не настроен)"}</option>`).join("")}
              </select>
            </label>
            <label class="ctor-field">Слот SIM
              <select id="ctor-gateway-sim">
                <option value="1" ${activeSimSlot === 1 ? "selected" : ""}>SIM 1</option>
                <option value="2" ${activeSimSlot === 2 ? "selected" : ""}>SIM 2</option>
              </select>
            </label>
          </div>
        </div>
      </div>
      <div class="ctor-actions">
        <button type="button" class="button button-primary" id="ctor-send-gateway-btn" ${!hasActiveTemplate || state.gatewaySending ? "disabled" : ""}>${state.gatewaySending ? "Отправка…" : "Отправить SMS"}</button>
        <button type="button" class="button button-secondary" id="ctor-copy-btn" ${!hasActiveTemplate ? "disabled" : ""}>Копировать</button>
        <button type="button" class="button button-secondary" id="ctor-check-inbox-btn" ${state.gatewayChecking ? "disabled" : ""}>${state.gatewayChecking ? "Проверка…" : "Проверить ответ"}</button>
        <a class="button button-secondary" id="ctor-sms-btn" href="${escapeHtml(smsHref)}" ${!hasActiveTemplate ? 'aria-disabled="true"' : ""}>SMS ↗</a>
      </div>
      <div id="ctor-gateway-status-host">${renderGatewayStatusHtml()}</div>
      <div id="ctor-inbox-host">${renderInboxMessagesHtml(simValue)}</div>
      ${activeCommand && !state.ctorCustomOpen ? `<div class="ctor-manage">
        <button type="button" class="text-button" data-action="edit-command" data-id="${escapeHtml(activeCommand.id)}">✎ Изменить шаблон</button>
      </div>` : ""}
    </section>
  </div>`;

  $("#ctor-brand-select").addEventListener("change", (event) => {
    state.selectedBrand = event.target.value;
    state.ctorModelKey = "";
    state.ctorCommandId = "";
    state.ctorPortOverride = null;
    state.ctorPassOverride = null;
    state.ctorExtraVars = {};
    persistDatabase();
    render();
  });

  $("#ctor-model-select").addEventListener("change", (event) => {
    const prevDbId = activeModel.dbDeviceId;
    state.ctorModelKey = event.target.value;
    state.ctorPortOverride = null;
    state.ctorPassOverride = null;
    const nextModel = models.find((m) => m.key === state.ctorModelKey) || models[0];
    if (nextModel.dbDeviceId !== prevDbId) {
      state.ctorCommandId = "";
    }
    persistDatabase();
    render();
  });

  $("#ctor-server-select").addEventListener("change", (event) => {
    state.activePresetId = event.target.value;
    safeStorageSet("tracker-hub-preset", state.activePresetId);
    state.ctorPortOverride = null;
    state.ctorPassOverride = null;
    persistDatabase();
    render();
  });

  $("#ctor-port-input").addEventListener("input", (event) => {
    state.ctorPortOverride = event.target.value;
    persistDatabase();
    updateConstructorOutput(activeModel, activeCommand);
  });

  const passInput = $("#ctor-pass-input");
  const syncPassword = (event) => {
    state.ctorPassOverride = event.target.value;
    persistDatabase();
    updateConstructorOutput(activeModel, activeCommand);
  };
  passInput.addEventListener("input", syncPassword);
  passInput.addEventListener("change", syncPassword);

  const applyPhoneValue = (rawValue, { fallbackPlus7 = false } = {}) => {
    let normalized = normalizePhoneInput(rawValue);
    if (!normalized && fallbackPlus7) normalized = "+7";
    const simInput = $("#ctor-sim-input");
    if (simInput && simInput.value !== normalized) simInput.value = normalized;
    safeStorageSet("tracker-hub-sim", normalized);
    persistDatabase();
    updateConstructorOutput(activeModel, activeCommand);
    updateRecentPhonesSelect(normalized);
    const inboxHost = $("#ctor-inbox-host");
    if (inboxHost) inboxHost.innerHTML = renderInboxMessagesHtml(normalized);
  };

  const simInput = $("#ctor-sim-input");
  simInput.addEventListener("input", (event) => {
    applyPhoneValue(event.target.value);
  });
  simInput.addEventListener("change", (event) => {
    applyPhoneValue(event.target.value, { fallbackPlus7: true });
  });
  simInput.addEventListener("blur", (event) => {
    if (!event.target.value.trim()) applyPhoneValue("+7");
  });

  $("#ctor-phone-history-select").addEventListener("change", (event) => {
    if (!event.target.value) return;
    applyPhoneValue(event.target.value, { fallbackPlus7: true });
  });

  $("#ctor-gateway-profile").addEventListener("change", (event) => {
    state.gateway.activeProfileId = event.target.value;
    const chosen = getActiveGatewayProfile();
    state.ctorSimSlot = chosen.simNumber;
    if ($("#ctor-gateway-sim")) $("#ctor-gateway-sim").value = String(chosen.simNumber);
    saveGatewaySettings();
  });

  $("#ctor-gateway-sim").addEventListener("change", (event) => {
    state.ctorSimSlot = Number(event.target.value) === 1 ? 1 : 2;
  });

  $("#ctor-command-select").addEventListener("change", (event) => {
    state.ctorCommandId = event.target.value;
    state.ctorCustomOpen = false;
    persistDatabase();
    render();
  });

  $("#ctor-custom-cmd-toggle").addEventListener("click", () => {
    state.ctorCustomOpen = !state.ctorCustomOpen;
    render();
    if (state.ctorCustomOpen) {
      $("#ctor-custom-cmd-text")?.focus();
    }
  });

  const customCmdText = $("#ctor-custom-cmd-text");
  if (customCmdText) {
    customCmdText.addEventListener("input", (event) => {
      state.ctorCustomText = event.target.value;
      updateConstructorOutput(activeModel, activeCommand);
    });
  }

  const customCmdTitle = $("#ctor-custom-cmd-title");
  if (customCmdTitle) {
    customCmdTitle.addEventListener("input", (event) => {
      state.ctorCustomTitle = event.target.value;
    });
  }

  const customCmdSave = $("#ctor-custom-cmd-save");
  if (customCmdSave) {
    customCmdSave.addEventListener("click", () => {
      const template = String(state.ctorCustomText || "");
      if (!/\S/.test(template)) {
        toast("Введите текст команды.", true);
        $("#ctor-custom-cmd-text")?.focus();
        return;
      }
      const title = String(state.ctorCustomTitle || "").trim() || template.slice(0, 30);
      const savedCmd = addOrUpdateCommand({
        device_id: activeModel.dbDeviceId,
        title,
        template,
        transport: "SMS",
        tags: "",
        description: "",
        in_constructor: true,
      });
      state.ctorCommandId = String(savedCmd.id);
      state.ctorCustomOpen = false;
      state.ctorCustomText = "";
      state.ctorCustomTitle = "";
      persistDatabase();
      render();
      toast("Команда сохранена.");
    });
  }

  $$("[data-ctor-extra]", panel).forEach((input) => {
    input.addEventListener("input", () => {
      state.ctorExtraVars[input.dataset.ctorExtra] = input.value;
      persistDatabase();
      updateConstructorOutput(activeModel, activeCommand);
    });
  });

  $("#ctor-copy-btn").addEventListener("click", async () => {
    const hasTpl = state.ctorCustomOpen ? Boolean(state.ctorCustomText.trim()) : Boolean(activeCommand);
    const text = $("#ctor-result-text").textContent;
    if (!hasTpl || !text) return;
    await copyText(text);
    toast(text.includes("{") ? "Скопировано; проверьте незаполненные переменные." : "Скопировано.");
  });

  $("#ctor-send-gateway-btn").addEventListener("click", async () => {
    const hasTpl = state.ctorCustomOpen ? Boolean(state.ctorCustomText.trim()) : Boolean(activeCommand);
    if (!hasTpl || state.gatewaySending) return;
    const phone = ($("#ctor-sim-input")?.value || "").trim();
    const messageText = $("#ctor-result-text")?.textContent || "";
    const simSlot = Number($("#ctor-gateway-sim")?.value || getActiveGatewayProfile().simNumber || 2);
    await sendSmsViaGateway(phone, messageText, simSlot);
  });

  $("#ctor-check-inbox-btn").addEventListener("click", async () => {
    if (state.gatewayChecking) return;
    const phone = ($("#ctor-sim-input")?.value || "").trim();
    await fetchInboxMessages({ phoneRaw: phone, silent: false });
  });

  $("#ctor-sms-btn").addEventListener("click", (event) => {
    const hasTpl = state.ctorCustomOpen ? Boolean(state.ctorCustomText.trim()) : Boolean(activeCommand);
    if (!hasTpl) {
      event.preventDefault();
      return;
    }
    const text = $("#ctor-result-text").textContent;
    if (text.includes("{")) {
      event.preventDefault();
      toast("Заполните все переменные перед открытием SMS.", true);
    }
  });
}

function renderSearchResults(panel, query, commands) {
  const q = query.toLowerCase();
  const hits = [];
  const seen = new Set();
  const activeBrands = new Set(getBrandsList(true));

  state.devices.filter((d) => Boolean(d.in_constructor)).forEach((d) => {
    if (`${d.brand} ${d.model}`.toLowerCase().includes(q)) {
      const key = `db:${d.id}|`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push({
          brand: d.brand,
          modelKey: `db:${d.id}`,
          commandId: "",
          title: `${d.brand} — ${d.model}`,
          subtitle: "Открыть конструктор устройства",
        });
      }
    }
  });

  state.catalogTree.forEach((entry) => {
    const dbDevice = state.devices.find(
      (d) => Boolean(d.in_constructor) && d.brand.toLowerCase() === entry.brand.toLowerCase(),
    );
    if (!dbDevice) return;
    const dbBrand = dbDevice.brand;
    (entry.models || []).forEach((m) => {
      if (`${entry.brand} ${m.model}`.toLowerCase().includes(q)) {
        const key = `cat:${dbBrand}|${m.model}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({
            brand: dbBrand,
            modelKey: key,
            commandId: "",
            title: `${dbBrand} — ${m.model}`,
            subtitle: `Модель из справочника портов (Wialon: ${m.wialon_port || "—"})`,
          });
        }
      }
    });
  });

  commands.forEach((c) => {
    if (!activeBrands.has(c.brand)) return;
    const key = `cmd:${c.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      hits.push({
        brand: c.brand,
        modelKey: `db:${c.device_id}`,
        commandId: String(c.id),
        title: `${c.brand} (${c.model}) — ${c.title}`,
        subtitle: c.template,
      });
    }
  });

  if (!hits.length) {
    panel.innerHTML = `<div class="empty-state"><span class="empty-mark">⌕</span><h2>Ничего не найдено</h2><p>Попробуйте другой запрос или выберите раздел на главном экране.</p><button class="button button-secondary" data-action="clear-brand">Сбросить поиск</button></div>`;
    return;
  }

  panel.innerHTML = `<div class="results-heading"><h2>Результаты поиска</h2><span>${hits.length}</span></div>
    <div class="search-hit-list">${hits.slice(0, 40).map((hit) => `
      <button type="button" class="search-hit" data-action="open-hit" data-brand="${escapeHtml(hit.brand)}" data-model-key="${escapeHtml(hit.modelKey)}" data-command-id="${escapeHtml(hit.commandId)}">
        <div>
          <strong>${escapeHtml(hit.title)}</strong>
          <span>${escapeHtml(hit.subtitle)}</span>
        </div>
        <span class="brand-arrow" aria-hidden="true">→</span>
      </button>`).join("")}</div>`;
}

function reorderCommandsSubset(orderedIds) {
  const targetIds = orderedIds.map(Number);
  const slots = targetIds
    .map((cmdId) => state.commands.find((c) => c.id === cmdId))
    .filter(Boolean)
    .map((c) => Number(c.sort_order) || 0)
    .sort((a, b) => a - b);

  targetIds.forEach((cmdId, idx) => {
    const target = state.commands.find((c) => c.id === cmdId);
    if (target && idx < slots.length) {
      target.sort_order = slots[idx];
    }
  });

  state.commands.sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
  persistDatabase();
}

function renderCommandsDirectory(panel, commands) {
  const ctorBrandsList = getBrandsList(true);
  const ctorBrandsSet = new Set(ctorBrandsList);
  const allKnownBrands = new Set([
    ...getBrandsList(false),
    ...(state.catalogTree || []).map((entry) => entry.brand).filter(Boolean),
  ]);
  const otherBrandsList = [...allKnownBrands]
    .filter((b) => !ctorBrandsSet.has(b))
    .sort((a, b) => a.localeCompare(b, "ru"));

  const filtered = commands
    .filter((c) => {
      if (state.commandsBrandFilter && c.brand !== state.commandsBrandFilter) return false;
      if (state.commandsConstructorFilter === "in" && !c.in_constructor) return false;
      if (state.commandsConstructorFilter === "out" && c.in_constructor) return false;
      return true;
    })
    .sort((a, b) => {
      const aCtor = a.device_in_constructor ? 1 : 0;
      const bCtor = b.device_in_constructor ? 1 : 0;
      if (aCtor !== bCtor) return bCtor - aCtor;
      const brandCmp = String(a.brand || "").localeCompare(String(b.brand || ""), "ru");
      if (brandCmp !== 0) return brandCmp;
      const modelCmp = String(a.model || "").localeCompare(String(b.model || ""), "ru");
      if (modelCmp !== 0) return modelCmp;
      return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
    });

  const filteredIds = filtered.map((c) => c.id);

  panel.innerHTML = `<div class="commands-toolbar">
      <div class="commands-toolbar-left">
        <h2>Справочник команд</h2>
        <select id="commands-brand-filter" aria-label="Фильтр по бренду">
          <option value="">Все бренды (${commands.length})</option>
          ${ctorBrandsList.length ? `<optgroup label="В конструкторе">
            ${ctorBrandsList.map((b) => `<option value="${escapeHtml(b)}" ${b === state.commandsBrandFilter ? "selected" : ""}>${escapeHtml(b)}</option>`).join("")}
          </optgroup>` : ""}
          ${otherBrandsList.length ? `<optgroup label="Остальные в базе">
            ${otherBrandsList.map((b) => `<option value="${escapeHtml(b)}" ${b === state.commandsBrandFilter ? "selected" : ""}>${escapeHtml(b)}</option>`).join("")}
          </optgroup>` : ""}
        </select>
        <select id="commands-constructor-filter" aria-label="Фильтр по отображению в конструкторе">
          <option value="all" ${state.commandsConstructorFilter === "all" ? "selected" : ""}>Все</option>
          <option value="in" ${state.commandsConstructorFilter === "in" ? "selected" : ""}>В конструкторе</option>
          <option value="out" ${state.commandsConstructorFilter === "out" ? "selected" : ""}>Скрытые из конструктора</option>
        </select>
      </div>
      <button class="button button-primary" data-action="new-command">＋ Добавить команду</button>
    </div>
    ${filtered.length
      ? `<div class="data-list" id="commands-data-list">${filtered.map((cmd, idx) => `<article class="data-row cmd-row" draggable="true" data-cmd-id="${escapeHtml(cmd.id)}">
          <div>
            <span class="device-kind">${escapeHtml(cmd.brand)} · ${escapeHtml(cmd.model)}</span>
            <h3>${escapeHtml(cmd.title)}</h3>
            <code class="cmd-template-preview">${escapeHtml(cmd.template)}</code>
            ${cmd.description ? `<p style="margin-top: 6px;">${escapeHtml(cmd.description)}</p>` : ""}
          </div>
          <div class="row-actions">
            <div class="cmd-order-controls">
              <span class="drag-handle" title="Перетащить для изменения порядка" aria-hidden="true">⋮⋮</span>
              <button type="button" class="icon-button cmd-move-btn" data-action="move-up" data-id="${escapeHtml(cmd.id)}" title="Переместить выше" aria-label="Переместить выше" ${idx === 0 ? "disabled" : ""}>↑</button>
              <button type="button" class="icon-button cmd-move-btn" data-action="move-down" data-id="${escapeHtml(cmd.id)}" title="Переместить ниже" aria-label="Переместить ниже" ${idx === filtered.length - 1 ? "disabled" : ""}>↓</button>
            </div>
            <label class="constructor-toggle" title="Показывать эту команду в выпадающем списке конструктора">
              <input type="checkbox" data-action="toggle-constructor" data-id="${escapeHtml(cmd.id)}" ${cmd.in_constructor ? "checked" : ""}>
              <span>В конструкторе</span>
            </label>
            <button class="text-button" data-action="edit-command" data-id="${escapeHtml(cmd.id)}">✎ Изменить</button>
            <button class="text-button danger-text" data-action="delete-command" data-id="${escapeHtml(cmd.id)}">🗑 Удалить</button>
          </div>
        </article>`).join("")}</div>`
      : '<div class="empty-inline">Команды не найдены. Нажмите «＋ Добавить команду» или измените фильтр.</div>'}`;

  $("#commands-brand-filter", panel).addEventListener("change", (event) => {
    state.commandsBrandFilter = event.target.value;
    renderCommandsDirectory(panel, commands);
  });
  $("#commands-constructor-filter", panel).addEventListener("change", (event) => {
    state.commandsConstructorFilter = event.target.value;
    renderCommandsDirectory(panel, commands);
  });
  $$('[data-action="toggle-constructor"]', panel).forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const cmdId = Number(checkbox.dataset.id);
      const target = state.commands.find((c) => c.id === cmdId) || commands.find((c) => c.id === cmdId);
      if (!target) return;
      target.in_constructor = checkbox.checked;
      persistDatabase();
      toast(checkbox.checked ? "Команда добавлена в конструктор." : "Команда скрыта из конструктора.");
      renderCommandsDirectory(panel, getLocalCommands({ status: "active", query: $("#search")?.value.trim() || "" }));
    });
  });

  const handleMove = (cmdId, delta) => {
    const pos = filteredIds.indexOf(Number(cmdId));
    const nextPos = pos + delta;
    if (pos < 0 || nextPos < 0 || nextPos >= filteredIds.length) return;
    const reordered = [...filteredIds];
    [reordered[pos], reordered[nextPos]] = [reordered[nextPos], reordered[pos]];
    reorderCommandsSubset(reordered);
    renderCommandsDirectory(panel, getLocalCommands({ status: "active", query: $("#search")?.value.trim() || "" }));
  };

  $$('[data-action="move-up"]', panel).forEach((btn) => {
    btn.addEventListener("click", () => handleMove(btn.dataset.id, -1));
  });
  $$('[data-action="move-down"]', panel).forEach((btn) => {
    btn.addEventListener("click", () => handleMove(btn.dataset.id, 1));
  });

  let draggedCmdId = null;
  $$(".cmd-row", panel).forEach((row) => {
    row.addEventListener("dragstart", (event) => {
      draggedCmdId = Number(row.dataset.cmdId);
      row.classList.add("is-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", String(draggedCmdId));
      }
    });
    row.addEventListener("dragend", () => {
      draggedCmdId = null;
      row.classList.remove("is-dragging");
      $$(".cmd-row.is-drag-over", panel).forEach((el) => el.classList.remove("is-drag-over"));
    });
    row.addEventListener("dragover", (event) => {
      event.preventDefault();
      if (draggedCmdId === null || Number(row.dataset.cmdId) === draggedCmdId) return;
      row.classList.add("is-drag-over");
    });
    row.addEventListener("dragleave", () => {
      row.classList.remove("is-drag-over");
    });
    row.addEventListener("drop", (event) => {
      event.preventDefault();
      row.classList.remove("is-drag-over");
      const targetId = Number(row.dataset.cmdId);
      const sourceId = draggedCmdId ?? Number(event.dataTransfer?.getData("text/plain"));
      if (!sourceId || !targetId || sourceId === targetId) return;
      const fromIdx = filteredIds.indexOf(sourceId);
      const toIdx = filteredIds.indexOf(targetId);
      if (fromIdx < 0 || toIdx < 0) return;
      const reordered = [...filteredIds];
      const [moved] = reordered.splice(fromIdx, 1);
      reordered.splice(toIdx, 0, moved);
      reorderCommandsSubset(reordered);
      renderCommandsDirectory(panel, getLocalCommands({ status: "active", query: $("#search")?.value.trim() || "" }));
    });
  });
}

function mergeBrandCommands(commands) {
  const byKey = new Map();
  commands.forEach((cmd) => {
    const key = `${cmd.title.trim().toLowerCase()}|${cmd.template}`;
    const existing = byKey.get(key);
    if (!existing || (!existing.in_constructor && cmd.in_constructor)) {
      byKey.set(key, cmd);
    }
  });
  return [...byKey.values()].sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
}

function render() {
  $("#catalog-tools").hidden = !["constructor", "commands", "history"].includes(state.view);
  $$(".tab-nav").forEach((tab) => tab.classList.toggle("active", tab.dataset.view === state.view));
  const panel = $("#view-panel");
  panel.setAttribute("aria-busy", "true");
  const query = $("#search").value.trim();
  if (state.view === "constructor") {
    if (state.selectedBrand) {
      const models = getModelsForBrand(state.selectedBrand);
      if (!models.length) {
        state.selectedBrand = "";
        renderBrandGrid(panel);
        panel.setAttribute("aria-busy", "false");
        return;
      }
      const activeModel = models.find((m) => m.key === state.ctorModelKey)
        || (state.ctorModelKey.startsWith("db:") ? models.find((m) => `db:${m.dbDeviceId}` === state.ctorModelKey) : null)
        || models[0];
      state.ctorModelKey = activeModel.key;
      const splitModelsBrand = ["Маяки", "Протоколы Wialon"].includes(state.selectedBrand);
      const commands = (!splitModelsBrand || activeModel.key.startsWith("cat:"))
        ? mergeBrandCommands(getLocalCommands({ status: "active", brand: state.selectedBrand }))
        : getLocalCommands({ status: "active", deviceId: activeModel.dbDeviceId });
      state.ctorCommands = commands;
      renderConstructor(panel, models, activeModel, commands);
    } else if (query) {
      const commands = getLocalCommands({ status: "active", query });
      renderSearchResults(panel, query, commands);
    } else {
      renderBrandGrid(panel);
    }
  } else if (state.view === "commands") {
    const commands = getLocalCommands({ status: "active", query });
    renderCommandsDirectory(panel, commands);
  } else if (state.view === "devices") {
    renderDevices(panel);
  } else if (state.view === "history") {
    renderHistoryView(panel, query);
  } else {
    renderPresets(panel);
  }
  panel.setAttribute("aria-busy", "false");
}

function renderDevicesList(devices) {
  if (!devices.length) {
    return '<div class="empty-inline">Подходящие устройства не найдены.</div>';
  }
  const byBrand = new Map();
  devices.forEach((device) => {
    const list = byBrand.get(device.brand) || [];
    list.push(device);
    byBrand.set(device.brand, list);
  });
  const sortedBrands = [...byBrand.keys()].sort((a, b) => a.localeCompare(b, "ru"));

  return sortedBrands.map((brand) => {
    const brandDevices = byBrand.get(brand);
    const allBrandDevices = state.devices.filter((d) => d.brand === brand);
    const brandInCtor = allBrandDevices.some((d) => Boolean(d.in_constructor));
    return `<section class="brand-group">
      <div class="brand-group-header">
        <div class="brand-group-title">
          <h3>${escapeHtml(brand)}</h3>
          <span class="device-kind">${allBrandDevices.length} мод.</span>
        </div>
        <label class="constructor-toggle" title="Показывать этот бренд в конструкторе">
          <input type="checkbox" data-action="toggle-brand-constructor" data-brand="${escapeHtml(brand)}" ${brandInCtor ? "checked" : ""}>
          <span>Показывать в конструкторе</span>
        </label>
      </div>
      <div class="data-list">${brandDevices.map((device) => `<article class="data-row">
        <div>
          <span class="device-kind">${device.device_type === "beacon" ? "Маяк" : "Трекер"}</span>
          <h3><span>${escapeHtml(device.model)}</span></h3>
          <p>${device.wialon_port ? `Wialon: ${escapeHtml(device.wialon_port)}` : "Wialon: —"} · ${device.galaktika_port ? `Галактика: ${escapeHtml(device.galaktika_port)}` : "Галактика: —"} · ${device.trackring_port ? `TrackRing: ${escapeHtml(device.trackring_port)}` : "TrackRing: —"}${device.notes ? ` · ${escapeHtml(device.notes)}` : ""}</p>
        </div>
        <div class="row-actions">
          <label class="constructor-toggle" title="Показывать эту модель в конструкторе">
            <input type="checkbox" data-action="toggle-device-constructor" data-id="${escapeHtml(device.id)}" ${device.in_constructor ? "checked" : ""}>
            <span>В конструкторе</span>
          </label>
          <button class="text-button" data-action="edit-device" data-id="${escapeHtml(device.id)}">Изменить</button>
          <button class="text-button danger-text" data-action="delete-device" data-id="${escapeHtml(device.id)}">Удалить</button>
        </div>
      </article>`).join("")}</div>
    </section>`;
  }).join("");
}

function filterDevices(query, ctorFilter = state.devicesConstructorFilter) {
  const deleted = loadDeletedModels();
  const q = (query || "").trim().toLowerCase();
  return state.devices.filter((device) => {
    if (deleted.has(modelDeletedKey(device.brand, device.model))) return false;
    if (ctorFilter === "in" && !device.in_constructor) return false;
    if (ctorFilter === "out" && device.in_constructor) return false;
    if (!q) return true;
    return `${device.brand} ${device.model} ${device.wialon_port} ${device.galaktika_port} ${device.trackring_port}`.toLowerCase().includes(q);
  });
}

function bindDevicesToggleHandlers(panel) {
  $$('[data-action="toggle-device-constructor"]', panel).forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const devId = Number(checkbox.dataset.id);
      const target = state.devices.find((d) => d.id === devId);
      if (!target) return;
      target.in_constructor = checkbox.checked;
      persistDatabase();
      toast(target.in_constructor ? "Модель добавлена в конструктор." : "Модель скрыта из конструктора.");
      renderDevicesListInPlace(panel);
    });
  });

  $$('[data-action="toggle-brand-constructor"]', panel).forEach((checkbox) => {
    checkbox.addEventListener("change", () => {
      const brand = checkbox.dataset.brand;
      const brandDevices = state.devices.filter((d) => d.brand === brand);
      brandDevices.forEach((device) => { device.in_constructor = checkbox.checked; });
      persistDatabase();
      toast(checkbox.checked ? `Бренд «${brand}» добавлен в конструктор.` : `Бренд «${brand}» скрыт из конструктора.`);
      renderDevicesListInPlace(panel);
    });
  });
}

function renderDevicesListInPlace(panel) {
  const container = $("#devices-list-container", panel);
  if (!container) return;
  container.innerHTML = renderDevicesList(filterDevices(state.deviceSearch, state.devicesConstructorFilter));
  bindDevicesToggleHandlers(panel);
}

function renderDevices(panel) {
  const query = state.deviceSearch || "";
  const filtered = filterDevices(query, state.devicesConstructorFilter);
  panel.innerHTML = `<div class="section-heading"><div><h2>Устройства</h2><p>В базе: ${state.devices.length} моделей.</p></div><button class="button button-primary" data-action="new-device">＋ Новое устройство</button></div>
    ${state.devices.length ? `<div class="commands-toolbar" style="margin-top: 0;"><div class="commands-toolbar-left" style="flex: 1;"><label class="search-box" style="flex: 1; min-width: 220px;"><span aria-hidden="true">⌕</span><input id="device-search" type="search" value="${escapeHtml(query)}" placeholder="Поиск по бренду, модели или порту…" autocomplete="off"></label><select id="devices-constructor-filter" aria-label="Фильтр устройств в конструкторе"><option value="all" ${state.devicesConstructorFilter === "all" ? "selected" : ""}>Все устройства</option><option value="in" ${state.devicesConstructorFilter === "in" ? "selected" : ""}>В конструкторе</option><option value="out" ${state.devicesConstructorFilter === "out" ? "selected" : ""}>Скрытые из конструктора</option></select></div></div><div id="devices-list-container">${renderDevicesList(filtered)}</div>` : '<div class="empty-inline">Добавьте первое устройство.</div>'}`;
  bindDevicesToggleHandlers(panel);
  const searchInput = $("#device-search", panel);
  if (searchInput) {
    searchInput.addEventListener("input", (event) => {
      state.deviceSearch = event.target.value;
      renderDevicesListInPlace(panel);
    });
  }
  const ctorFilter = $("#devices-constructor-filter", panel);
  if (ctorFilter) {
    ctorFilter.addEventListener("change", (event) => {
      state.devicesConstructorFilter = event.target.value;
      renderDevicesListInPlace(panel);
    });
  }
}

function renderPresets(panel) {
  panel.innerHTML = `<div class="section-heading"><div><h2>Серверы и профили</h2><p>Профили подстановок, доступные в конструкторе команд.</p></div><button class="button button-primary" data-action="new-preset">＋ Новый сервер</button></div>
    ${state.presets.length ? `<div class="data-list">${state.presets.map((preset) => {
      const defaultPass = (preset.variables?.pass || preset.variables?.pin || "").trim();
      const varsHtml = Object.entries(preset.variables || {})
        .filter(([key]) => key !== "pass" && key !== "pin")
        .map(([key, value]) => `<span class="variable-summary"><b>{${escapeHtml(key)}}</b> ${escapeHtml(value || "не задано")}</span>`)
        .join("");
      const passHtml = defaultPass
        ? `<span class="variable-summary"><b>Пароль по умолчанию</b> ${escapeHtml(defaultPass)}</span>`
        : "";
      return `<article class="data-row"><div><span class="device-kind">${String(preset.id) === String(state.activePresetId) ? "Активный" : "Профиль"}</span><h3>${escapeHtml(preset.name)}</h3><p>${passHtml}${varsHtml}</p></div><div class="row-actions"><button class="text-button" data-action="edit-preset" data-id="${escapeHtml(preset.id)}">Изменить</button><button class="text-button danger-text" data-action="delete-preset" data-id="${escapeHtml(preset.id)}">Удалить</button></div></article>`;
    }).join("")}</div>` : '<div class="empty-inline">Пресетов нет. Создайте профиль сервера.</div>'}`;
}

function openCommandDialog(command = null, defaultDeviceId = null) {
  if (!state.devices.length) {
    toast("Сначала добавьте устройство.", true);
    openDeviceDialog();
    return;
  }
  const form = $("#command-form");
  form.reset();
  form.elements.id.value = command?.id || "";
  form.elements.device_id.value = command?.device_id || defaultDeviceId || state.devices[0].id;
  form.elements.title.value = command?.title || "";
  form.elements.template.value = command?.template || "";
  form.elements.description.value = command?.description || "";
  $("#command-in-constructor").checked = command ? Boolean(command.in_constructor) : true;
  $("#command-dialog-title").textContent = command ? "Изменить команду" : "Новая команда";
  $("#command-dialog").showModal();
}

function findBrandEntry(brandName) {
  const target = (brandName || "").trim().toLowerCase();
  return state.catalogTree.find((item) => item.brand.toLowerCase() === target) || null;
}

function populateBrandSelect(selectedBrand = "") {
  const select = $("#device-brand-select");
  const custom = $("#device-brand-custom");
  const options = state.catalogTree.map(
    (item) => `<option value="${escapeHtml(item.brand)}">${escapeHtml(item.brand)}</option>`,
  );
  options.push(`<option value="${CUSTOM_OPTION}">+ Ввести вручную...</option>`);
  select.innerHTML = options.join("");

  const match = findBrandEntry(selectedBrand);
  if (match) {
    select.value = match.brand;
    custom.hidden = true;
    custom.required = false;
    custom.value = "";
  } else if (selectedBrand || !state.catalogTree.length) {
    select.value = CUSTOM_OPTION;
    custom.hidden = false;
    custom.required = true;
    custom.value = selectedBrand;
  } else {
    select.value = state.catalogTree[0].brand;
    custom.hidden = true;
    custom.required = false;
    custom.value = "";
  }
  return findBrandEntry(select.value);
}

function getMergedDialogModels(brandEntry, selectedBrand = "") {
  const brandName = (brandEntry?.brand || selectedBrand || "").trim();
  if (!brandName) return [];
  const deleted = loadDeletedModels();
  const catalogModels = Array.isArray(brandEntry?.models) ? brandEntry.models : [];
  const findCatalogMatch = (label) => {
    const target = normalizeName(label);
    return catalogModels.find((item) => normalizeName(item.model) === target) || null;
  };

  const merged = [];
  const seen = new Set();

  state.devices
    .filter((d) => normalizeName(d.brand) === normalizeName(brandName) && !deleted.has(modelDeletedKey(d.brand, d.model)))
    .forEach((d) => {
      expandModelName(d.brand, d.model).forEach((label) => {
        const norm = normalizeName(label);
        if (!norm || seen.has(norm) || deleted.has(modelDeletedKey(brandName, label))) return;
        seen.add(norm);
        const cat = findCatalogMatch(label);
        merged.push({
          model: label,
          device_type: cat?.device_type || d.device_type || "tracker",
          wialon_port: cat?.wialon_port || d.wialon_port || "",
          galaktika_port: cat?.galaktika_port || d.galaktika_port || "",
          trackring_port: cat?.trackring_port || d.trackring_port || "",
        });
      });
    });

  catalogModels.forEach((catModel) => {
    expandModelName(brandName, catModel.model).forEach((label) => {
      const norm = normalizeName(label);
      if (!norm || seen.has(norm) || deleted.has(modelDeletedKey(brandName, label))) return;
      if (norm === normalizeName(brandName)) return;
      const isGenericPrefix = merged.some((m) => m.model.toLowerCase().startsWith(`${label.toLowerCase()} `));
      if (isGenericPrefix) return;
      seen.add(norm);
      merged.push({
        model: label,
        device_type: catModel.device_type || "tracker",
        wialon_port: catModel.wialon_port || "",
        galaktika_port: catModel.galaktika_port || "",
        trackring_port: catModel.trackring_port || "",
      });
    });
  });

  return merged;
}

function populateModelSelect(brandEntry, selectedModel = "") {
  const select = $("#device-model-select");
  const custom = $("#device-model-custom");
  const brandSelect = $("#device-brand-select");
  const selectedBrand = brandSelect && brandSelect.value !== CUSTOM_OPTION
    ? brandSelect.value
    : ($("#device-brand-custom")?.value || "");
  const models = getMergedDialogModels(brandEntry, selectedBrand);
  const options = models.map(
    (item) => `<option value="${escapeHtml(item.model)}">${escapeHtml(item.model)}</option>`,
  );
  options.push(`<option value="${CUSTOM_OPTION}">+ Ввести вручную...</option>`);
  select.innerHTML = options.join("");

  const target = (selectedModel || "").trim().toLowerCase();
  const match = models.find((item) => item.model.toLowerCase() === target) || null;
  if (match) {
    select.value = match.model;
    custom.hidden = true;
    custom.required = false;
    custom.value = "";
  } else if (selectedModel || !models.length) {
    select.value = CUSTOM_OPTION;
    custom.hidden = false;
    custom.required = true;
    custom.value = selectedModel;
  } else {
    select.value = models[0].model;
    custom.hidden = true;
    custom.required = false;
    custom.value = "";
  }
  return models.find((item) => item.model === select.value) || null;
}

function applyCatalogPorts(form, wialonPort, galaktikaPort, trackringPort = "", deviceType = "") {
  if (deviceType) form.elements.device_type.value = deviceType;
  form.elements.wialon_port.value = wialonPort || "";
  form.elements.galaktika_port.value = galaktikaPort || "";
  form.elements.trackring_port.value = trackringPort || "";
  form.elements.wialon_port.dataset.autofilled = wialonPort ? "true" : "";
  form.elements.galaktika_port.dataset.autofilled = galaktikaPort ? "true" : "";
  form.elements.trackring_port.dataset.autofilled = trackringPort ? "true" : "";
  const hints = [];
  if (wialonPort) hints.push(`Wialon: ${wialonPort}`);
  if (galaktikaPort) hints.push(`Галактика: ${galaktikaPort}`);
  if (trackringPort) hints.push(`TrackRing: ${trackringPort}`);
  $("#device-port-hint").textContent = hints.length ? `Подобрано из справочника — ${hints.join(", ")}` : "";
}

function openDeviceDialog(device = null) {
  const form = $("#device-form");
  form.reset();
  form.elements.id.value = device?.id || "";
  form.elements.wialon_pass.value = device?.wialon_pass || "";
  form.elements.galaktika_pass.value = device?.galaktika_pass || "";
  form.elements.trackring_pass.value = device?.trackring_pass || "";
  form.elements.notes.value = device?.notes || "";
  $("#device-in-constructor").checked = device ? Boolean(device.in_constructor) : true;

  const brandEntry = populateBrandSelect(device?.brand || "");
  const modelEntry = populateModelSelect(brandEntry, device?.model || "");

  if (device) {
    form.elements.device_type.value = device.device_type || "tracker";
    form.elements.wialon_port.value = device.wialon_port || "";
    form.elements.galaktika_port.value = device.galaktika_port || "";
    form.elements.trackring_port.value = device.trackring_port || "";
    form.elements.wialon_port.dataset.autofilled = "";
    form.elements.galaktika_port.dataset.autofilled = "";
    form.elements.trackring_port.dataset.autofilled = "";
    $("#device-port-hint").textContent = "";
  } else if (modelEntry) {
    applyCatalogPorts(form, modelEntry.wialon_port, modelEntry.galaktika_port, modelEntry.trackring_port, modelEntry.device_type);
  } else if (brandEntry) {
    applyCatalogPorts(form, brandEntry.wialon_port, brandEntry.galaktika_port, brandEntry.trackring_port);
  } else {
    applyCatalogPorts(form, "", "", "", "tracker");
  }

  $("#device-dialog-title").textContent = device ? "Изменить устройство" : "Новое устройство";
  const deleteBtn = $("#delete-device-from-dialog");
  if (deleteBtn) deleteBtn.hidden = !device;
  $("#device-dialog").showModal();
}

function renderVariableFields(variables = {}) {
  const entries = new Map(Object.entries(variables).filter(([key]) => key !== "pass" && key !== "pin"));
  ["ip", "port", "apn", "apn_user", "apn_pass"].forEach((key) => {
    if (!entries.has(key)) entries.set(key, "");
  });
  $("#preset-variables").innerHTML = [...entries].map(([key, value]) =>
    `<label class="variable-row"><span>{${escapeHtml(key)}}</span><input data-preset-key value="${escapeHtml(value)}" aria-label="Значение ${escapeHtml(key)}"><button type="button" class="icon-button" data-action="remove-variable" title="Удалить переменную" aria-label="Удалить переменную">×</button></label>`,
  ).join("") + '<button type="button" class="text-button add-variable" data-action="add-variable">＋ Добавить переменную</button>';
}

function openPresetDialog(preset = null) {
  const form = $("#preset-form");
  form.reset();
  form.elements.id.value = preset?.id || "";
  form.elements.name.value = preset?.name || "";
  const defaultPassInput = $("#preset-default-pass");
  if (defaultPassInput) {
    defaultPassInput.value = preset?.variables?.pass || preset?.variables?.pin || "";
  }
  renderVariableFields(preset?.variables || {});
  $("#preset-dialog-title").textContent = preset ? "Настроить сервер" : "Новый сервер";
  $("#preset-dialog").showModal();
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const helper = document.createElement("textarea");
  helper.value = text;
  helper.style.position = "fixed";
  helper.style.opacity = "0";
  document.body.append(helper);
  helper.select();
  const copied = document.execCommand("copy");
  helper.remove();
  if (!copied) throw new Error("Браузер не разрешил копирование.");
}

async function refreshDatabaseFromNetwork() {
  const [rawDatabase, portsCatalog] = await Promise.all([
    fetchJsonAsset("./database.json"),
    fetchJsonAsset("./server_ports_catalog.json"),
  ]);
  const database = normalizeDatabase(rawDatabase);
  setDatabase(database, portsCatalog);

  if (!state.devices.some((device) => device.brand === state.selectedBrand)) {
    state.selectedBrand = "";
    state.ctorModelKey = "";
    state.ctorCommandId = "";
    state.ctorPortOverride = null;
    state.ctorExtraVars = {};
  } else if (!state.commands.some((command) => String(command.id) === String(state.ctorCommandId))) {
    state.ctorCommandId = "";
  }

  if (!state.presets.some((preset) => String(preset.id) === String(state.activePresetId))) {
    state.activePresetId = String(state.presets[0]?.id || "");
    safeStorageSet("tracker-hub-preset", state.activePresetId);
  }

  persistDatabase(false);
  renderHeader();
  render();
  toast("База и каталог портов обновлены.");
}

async function submitCommand(form) {
  const data = Object.fromEntries(new FormData(form));
  const id = data.id;
  delete data.id;
  data.device_id = Number(data.device_id);
  data.in_constructor = $("#command-in-constructor").checked;
  const existing = id ? state.commands?.find((command) => command.id === Number(id)) : null;
  if (existing) data.source_doc = existing.source_doc;
  data.transport = existing?.transport || "SMS";
  data.tags = existing?.tags || "";
  const result = addOrUpdateCommand(data, id || null);
  $("#command-dialog").close();
  toast(id ? "Команда обновлена." : "Команда добавлена.");
  if (result?.id && state.view === "constructor") state.ctorCommandId = String(result.id);
  render();
  return result;
}

$("#command-form").addEventListener("submit", (event) => {
  event.preventDefault();
  submitCommand(event.currentTarget).catch(showError);
});

$("#device-brand-select").addEventListener("change", () => {
  const form = $("#device-form");
  const select = $("#device-brand-select");
  const custom = $("#device-brand-custom");
  const isCustom = select.value === CUSTOM_OPTION;
  custom.hidden = !isCustom;
  custom.required = isCustom;
  if (isCustom) {
    custom.focus();
    populateModelSelect(null, "");
    applyCatalogPorts(form, "", "", "", "tracker");
    return;
  }
  const brandEntry = findBrandEntry(select.value);
  const modelEntry = populateModelSelect(brandEntry, "");
  if (modelEntry) {
    applyCatalogPorts(form, modelEntry.wialon_port, modelEntry.galaktika_port, modelEntry.trackring_port, modelEntry.device_type);
  } else if (brandEntry) {
    applyCatalogPorts(form, brandEntry.wialon_port, brandEntry.galaktika_port, brandEntry.trackring_port);
  }
});

$("#device-model-select").addEventListener("change", () => {
  const form = $("#device-form");
  const select = $("#device-model-select");
  const custom = $("#device-model-custom");
  const isCustom = select.value === CUSTOM_OPTION;
  custom.hidden = !isCustom;
  custom.required = isCustom;
  const brandEntry = findBrandEntry($("#device-brand-select").value);
  if (isCustom) {
    custom.focus();
    if (brandEntry) applyCatalogPorts(form, brandEntry.wialon_port, brandEntry.galaktika_port, brandEntry.trackring_port);
    return;
  }
  const modelEntry = brandEntry?.models.find((item) => item.model === select.value);
  if (modelEntry) {
    applyCatalogPorts(form, modelEntry.wialon_port, modelEntry.galaktika_port, modelEntry.trackring_port, modelEntry.device_type);
  }
});

let deviceCatalogTimer;
$("#device-form").addEventListener("input", (event) => {
  const form = event.currentTarget;
  if (
    event.target === form.elements.wialon_port
    || event.target === form.elements.galaktika_port
    || event.target === form.elements.trackring_port
  ) {
    event.target.dataset.autofilled = "";
    return;
  }
  if (event.target.id !== "device-brand-custom" && event.target.id !== "device-model-custom") return;
  clearTimeout(deviceCatalogTimer);
  const brandVal = $("#device-brand-select").value === CUSTOM_OPTION
    ? $("#device-brand-custom").value.trim()
    : $("#device-brand-select").value;
  const modelVal = $("#device-model-select").value === CUSTOM_OPTION
    ? $("#device-model-custom").value.trim()
    : $("#device-model-select").value;
  const query = `${brandVal} ${modelVal}`.trim();
  if (!query) {
    $("#device-port-hint").textContent = "";
    return;
  }
  deviceCatalogTimer = setTimeout(async () => {
    const suggested = findPortSuggestions(query);
    const wialonInput = form.elements.wialon_port;
    const galaktikaInput = form.elements.galaktika_port;
    const trackringInput = form.elements.trackring_port;
    if (suggested.wialon_port && (!wialonInput.value || wialonInput.dataset.autofilled === "true")) {
      wialonInput.value = suggested.wialon_port;
      wialonInput.dataset.autofilled = "true";
    }
    if (suggested.galaktika_port && (!galaktikaInput.value || galaktikaInput.dataset.autofilled === "true")) {
      galaktikaInput.value = suggested.galaktika_port;
      galaktikaInput.dataset.autofilled = "true";
    }
    if (suggested.trackring_port && (!trackringInput.value || trackringInput.dataset.autofilled === "true")) {
      trackringInput.value = suggested.trackring_port;
      trackringInput.dataset.autofilled = "true";
    }
    const hints = [];
    if (suggested.wialon_port) hints.push(`Wialon: ${suggested.wialon_port}`);
    if (suggested.galaktika_port) hints.push(`Галактика: ${suggested.galaktika_port}`);
    if (suggested.trackring_port) hints.push(`TrackRing: ${suggested.trackring_port}`);
    $("#device-port-hint").textContent = hints.length ? `Подобрано из справочника — ${hints.join(", ")}` : "";
  }, 200);
});

$("#device-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const data = Object.fromEntries(new FormData(form));
  const id = data.id;
  delete data.id;
  data.in_constructor = $("#device-in-constructor").checked;
  data.brand = ($("#device-brand-select").value === CUSTOM_OPTION
    ? $("#device-brand-custom").value
    : $("#device-brand-select").value).trim();
  data.model = ($("#device-model-select").value === CUSTOM_OPTION
    ? $("#device-model-custom").value
    : $("#device-model-select").value).trim();
  if (!data.brand || !data.model) {
    toast("Укажите бренд и модель устройства.", true);
    return;
  }
  const duplicate = state.devices.find((device) =>
    device.id !== Number(id) && normalizeName(device.brand) === normalizeName(data.brand)
      && normalizeName(device.model) === normalizeName(data.model));
  if (duplicate) {
    toast("Такое устройство уже есть в базе.", true);
    return;
  }
  const existing = id ? state.devices.find((device) => device.id === Number(id)) : null;
  if (existing && normalizeName(existing.model) !== normalizeName(data.model)) {
    markModelDeleted(existing.brand, existing.model);
  }
  unmarkModelDeleted(data.brand, data.model);
  addOrUpdateDevice(data, id || null);
  state.catalogTree = convertPortsCatalog(state.portsCatalog, state.devices).brands;
  renderHeader();
  $("#device-dialog").close();
  toast(id ? "Устройство обновлено." : "Устройство добавлено.");
  render();
});

function deleteDeviceById(deviceId) {
  const target = state.devices.find((item) => item.id === Number(deviceId));
  if (!target) return false;
  if (!confirm(`Удалить ${target.brand} ${target.model} вместе со всеми командами?`)) return false;
  markModelDeleted(target.brand, target.model);
  state.devices = state.devices.filter((entry) => entry.id !== Number(deviceId));
  state.commands = state.commands.filter((entry) => entry.device_id !== Number(deviceId));
  if (state.selectedBrand === target.brand) {
    const remainingForBrand = getModelsForBrand(target.brand);
    if (!remainingForBrand.length) {
      state.selectedBrand = "";
      state.ctorModelKey = "";
      state.ctorCommandId = "";
    }
  }
  state.catalogTree = convertPortsCatalog(state.portsCatalog, state.devices).brands;
  persistDatabase();
  toast("Устройство и его команды удалены.");
  return true;
}

const editDeviceModelNameBtn = $("#edit-device-model-name");
if (editDeviceModelNameBtn) {
  editDeviceModelNameBtn.addEventListener("click", () => {
    const select = $("#device-model-select");
    const custom = $("#device-model-custom");
    if (!select || !custom) return;
    const currentLabel = select.value === CUSTOM_OPTION ? custom.value : select.value;
    select.value = CUSTOM_OPTION;
    custom.hidden = false;
    custom.required = true;
    custom.value = currentLabel || "";
    custom.focus();
    custom.select();
  });
}

const deleteDeviceFromDialogBtn = $("#delete-device-from-dialog");
if (deleteDeviceFromDialogBtn) {
  deleteDeviceFromDialogBtn.addEventListener("click", () => {
    const id = $("#device-form")?.elements.id.value;
    if (!id) return;
    if (deleteDeviceById(id)) {
      $("#device-dialog")?.close();
      render();
    }
  });
}

$("#preset-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = form.elements.id.value;
  const variables = {};
  $$("#preset-variables [data-preset-key]").forEach((input) => {
    const key = input.closest(".variable-row").querySelector("span").textContent.slice(1, -1).trim();
    variables[key] = input.value;
  });
  const defaultPass = ($("#preset-default-pass")?.value || "").trim();
  if (defaultPass) {
    variables.pass = defaultPass;
    variables.pin = defaultPass;
  } else {
    delete variables.pass;
    delete variables.pin;
  }
  const name = form.elements.name.value.trim();
  if (state.presets.some((preset) => preset.id !== Number(id) && normalizeName(preset.name) === normalizeName(name))) {
    toast("Сервер с таким названием уже есть.", true);
    return;
  }
  addOrUpdatePreset({ name, variables }, id || null);
  $("#preset-dialog").close();
  toast("Сервер сохранён.");
  render();
});

let searchTimer;
$("#search").addEventListener("input", () => {
  if (state.view === "constructor" && $("#search").value.trim()) state.selectedBrand = "";
  clearTimeout(searchTimer);
  searchTimer = setTimeout(render, 160);
});

$$(".tab-nav").forEach((tab) => tab.addEventListener("click", () => {
  if (tab.dataset.view === "constructor" && state.view === "constructor") {
    state.selectedBrand = "";
    state.ctorModelKey = "";
    state.ctorCommandId = "";
    $("#search").value = "";
    persistDatabase();
  }
  state.view = tab.dataset.view;
  render();
  if (state.view === "history" && (state.gateway?.profiles || []).some(isGatewayConfigured) && !state.historySyncing) {
    syncHistoryFromGateways({ silent: true });
  }
}));

document.addEventListener("click", async (event) => {
  const closeButton = event.target.closest(".close-dialog");
  if (closeButton) {
    closeButton.closest("dialog").close();
    return;
  }
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const { action, id } = button.dataset;
  const device = state.devices.find((item) => item.id === Number(id));
  const preset = state.presets.find((item) => item.id === Number(id));
  try {
    if (action === "reload") await loadData();
    if (action === "select-brand") {
      state.view = "constructor";
      state.selectedBrand = button.dataset.brand || "";
      state.ctorModelKey = "";
      state.ctorCommandId = "";
      state.ctorPortOverride = null;
      state.ctorPassOverride = null;
      state.ctorExtraVars = {};
      persistDatabase();
      render();
    }
    if (action === "open-hit") {
      state.view = "constructor";
      state.selectedBrand = button.dataset.brand || "";
      state.ctorModelKey = button.dataset.modelKey || "";
      state.ctorCommandId = button.dataset.commandId || "";
      state.ctorPortOverride = null;
      state.ctorPassOverride = null;
      state.ctorExtraVars = {};
      $("#search").value = "";
      persistDatabase();
      render();
    }
    if (action === "clear-brand") {
      state.selectedBrand = "";
      state.ctorModelKey = "";
      state.ctorCommandId = "";
      state.ctorPortOverride = null;
      state.ctorPassOverride = null;
      state.ctorExtraVars = {};
      $("#search").value = "";
      persistDatabase();
      render();
    }
    if (action === "new-command") openCommandDialog();
    if (action === "new-device") openDeviceDialog();
    if (action === "new-preset") openPresetDialog();
    if (action === "edit-device") openDeviceDialog(device);
    if (action === "edit-preset") openPresetDialog(preset);
    if (action === "delete-device") {
      if (deleteDeviceById(id)) render();
    }
    if (action === "delete-preset") {
      if (confirm(`Удалить сервер «${preset.name}»?`)) {
        state.presets = state.presets.filter((entry) => entry.id !== Number(id));
        if (state.activePresetId === String(id)) {
          state.activePresetId = String(state.presets[0]?.id || "");
          safeStorageSet("tracker-hub-preset", state.activePresetId);
        }
        persistDatabase();
        toast("Сервер удалён.");
        render();
      }
    }
    if (action === "edit-command") {
      openCommandDialog(getLocalCommands({ status: "all" }).find((item) => item.id === Number(id)));
    }
    if (action === "delete-command") {
      if (confirm("Удалить эту команду?")) {
        state.commands = state.commands.filter((entry) => entry.id !== Number(id));
        persistDatabase();
        toast("Команда удалена.");
        render();
      }
    }
    if (action === "add-variable") {
      const key = prompt("Имя переменной без фигурных скобок:");
      if (key && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) && !$$("#preset-variables [data-preset-key]").some((input) => input.closest(".variable-row").querySelector("span").textContent === `{${key}}`)) {
        const row = document.createElement("label");
        row.className = "variable-row";
        row.innerHTML = `<span>{${escapeHtml(key)}}</span><input data-preset-key value="" aria-label="Значение ${escapeHtml(key)}"><button type="button" class="icon-button" data-action="remove-variable" aria-label="Удалить переменную">×</button>`;
        $(".add-variable", $("#preset-variables")).before(row);
      } else if (key) toast("Имя должно начинаться с латинской буквы и содержать только буквы, цифры и _.", true);
    }
    if (action === "remove-variable") button.closest(".variable-row").remove();
    if (action === "copy-inbox-text") {
      const text = button.dataset.text || "";
      if (text) {
        await copyText(text);
        toast("Ответ скопирован.");
      }
    }
    if (action === "clear-history") {
      if ((state.gateway?.history?.length || 0) && confirm("Очистить историю только в этом браузере? Общий архив на сервере останется и вернётся после обновления журнала.")) {
        state.gateway.history = [];
        state.inboxMessages = [];
        saveGatewaySettings();
        toast("История очищена только в этом браузере.");
        render();
      }
    }
    if (action === "refresh-history") {
      await syncHistoryFromGateways();
    }
    if (action === "history-filter") {
      state.historyFilter = button.dataset.filter || "all";
      render();
    }
    if (action === "history-gw-filter") {
      state.historyGatewayFilter = button.dataset.gwId || "all";
      state.historyGatewayFilterAllPicked = state.historyGatewayFilter === "all";
      render();
    }
    if (action === "history-to-constructor") {
      event.preventDefault();
      event.stopPropagation();
      const phone = normalizePhoneForSend(button.dataset.phone || "") || button.dataset.phone || "";
      if (phone) safeStorageSet("tracker-hub-sim", phone);

      const targetLast10 = normalizePhoneLast10(phone);
      const toMs = (ts) => {
        const t = ts ? new Date(ts).getTime() : 0;
        return Number.isNaN(t) ? 0 : t;
      };
      const phoneItems = [...(state.gateway?.history || [])]
        .filter((item) => {
          if (targetLast10.length >= 10) return normalizePhoneLast10(item.phone) === targetLast10;
          return String(item.phone || "").trim() === String(button.dataset.phone || "").trim();
        })
        .sort((a, b) => toMs(b.timestamp) - toMs(a.timestamp));

      const latestOutWithCtx = phoneItems.find((item) => item.direction === "out" && normalizeCtorContext(item.ctorContext));
      const latestWithGateway = latestOutWithCtx
        || phoneItems.find((item) => {
          const b = resolveGatewayBinding(item);
          return Boolean(b.profile);
        })
        || phoneItems[0]
        || null;

      if (latestWithGateway) {
        const resolvedGw = resolveGatewayBinding(latestWithGateway);
        if (resolvedGw.profile && state.gateway) {
          state.gateway.activeProfileId = resolvedGw.profile.id;
          saveGatewaySettings();
        }
      }

      const ctx = latestOutWithCtx ? normalizeCtorContext(latestOutWithCtx.ctorContext) : null;
      const availableBrands = getBrandsList(true);
      let restoredFullContext = false;
      if (ctx) {
        const targetBrand = availableBrands.find((b) => b === ctx.brand) || "";
        const brandModels = targetBrand ? getModelsForBrand(targetBrand, true) : [];
        if (targetBrand && brandModels.length) {
          state.selectedBrand = targetBrand;
          const matchedModel = brandModels.find((m) => ctx.modelKey && m.key === ctx.modelKey)
            || brandModels.find((m) => ctx.deviceId && String(m.dbDeviceId) === String(ctx.deviceId))
            || brandModels.find((m) => ctx.model && m.label === ctx.model)
            || brandModels[0]
            || null;
          state.ctorModelKey = matchedModel ? matchedModel.key : "";

          if (ctx.serverId) {
            const matchedPreset = state.presets.find((p) => String(p.id) === String(ctx.serverId));
            if (matchedPreset) {
              state.activePresetId = String(matchedPreset.id);
              safeStorageSet("tracker-hub-preset", state.activePresetId);
            }
          }
          const activePresetObj = selectedPreset();
          const defaultPort = matchedModel ? resolvePortForDevice(activePresetObj, matchedModel) : "";
          state.ctorPortOverride = ctx.port !== "" && String(ctx.port) !== String(defaultPort)
            ? String(ctx.port)
            : null;

          const defaultPass = matchedModel
            ? resolvePasswordValue(activePresetObj?.variables?.pass || activePresetObj?.variables?.pin || "", matchedModel, activePresetObj, null)
            : "";
          state.ctorPassOverride = ctx.password !== "" && String(ctx.password) !== String(defaultPass)
            ? String(ctx.password)
            : null;

          if (ctx.customText) {
            state.ctorCustomOpen = true;
            state.ctorCustomText = ctx.customText;
            state.ctorCommandId = "";
          } else if (ctx.commandId) {
            state.ctorCustomOpen = false;
            state.ctorCommandId = String(ctx.commandId);
          }
          restoredFullContext = true;
        }
        if (ctx.simSlot === 1 || ctx.simSlot === 2) {
          state.ctorSimSlot = ctx.simSlot;
        }
      } else if (latestWithGateway && (Number(latestWithGateway.simNumber) === 1 || Number(latestWithGateway.simNumber) === 2)) {
        state.ctorSimSlot = Number(latestWithGateway.simNumber);
      }

      if (!restoredFullContext) {
        const currentValid = state.selectedBrand && getModelsForBrand(state.selectedBrand, true).length > 0;
        if (!currentValid) {
          const fallbackBrand = availableBrands[0] || "";
          state.selectedBrand = fallbackBrand;
          const fallbackModels = fallbackBrand ? getModelsForBrand(fallbackBrand, true) : [];
          state.ctorModelKey = fallbackModels[0]?.key || "";
          state.ctorCommandId = "";
          state.ctorPortOverride = null;
          state.ctorCustomOpen = false;
        }
      }

      state.view = "constructor";
      if ($("#search")) $("#search").value = "";
      persistDatabase();
      render();
      window.scrollTo({ top: 0, behavior: "smooth" });
      toast(restoredFullContext
        ? `Параметры и номер ${phone} восстановлены в конструкторе.`
        : `Номер ${phone} подставлен в конструктор.`);
    }
    if (action === "delete-history-phone") {
      event.preventDefault();
      event.stopPropagation();
      const phoneKey = button.dataset.phoneKey || "";
      if (confirm("Удалить всю историю сообщений для этого номера?")) {
        state.gateway.history = (state.gateway?.history || []).filter(
          (item) => (normalizePhoneDigits(item.phone) || String(item.phone || "").trim() || "unknown") !== phoneKey,
        );
        saveGatewaySettings();
        toast("История по номеру удалена.");
        render();
      }
    }
  } catch (error) { showError(error); }
});

document.addEventListener("click", (event) => {
  if (event.target?.id === "ctor-stop-poll-btn") {
    stopInboxPolling("Автоопрос остановлен.", "neutral");
  }
});

let editingGatewayProfileId = "";

function fillGatewayFormProfile(profileId) {
  const gw = state.gateway || loadGatewaySettings();
  const profiles = gw.profiles || [createDefaultGatewayProfile(1)];
  const profile = profiles.find((p) => p.id === profileId) || profiles[0];
  editingGatewayProfileId = profile.id;

  const form = $("#sms-gateway-form");
  const select = $("#gateway-profile-select");
  const deleteBtn = $("#delete-gateway-profile");
  const passInput = $("#gateway-password-input");
  const toggleBtn = $("#toggle-gateway-password");
  if (!form) return;

  if (select) {
    select.innerHTML = profiles.map((p) =>
      `<option value="${escapeHtml(p.id)}" ${p.id === profile.id ? "selected" : ""}>${escapeHtml(p.name)}${isGatewayConfigured(p) ? "" : " (не настроен)"}</option>`,
    ).join("");
  }
  if (deleteBtn) deleteBtn.disabled = profiles.length <= 1;

  form.elements.profileName.value = profile.name || "";
  form.elements.proxyUrl.value = profile.proxyUrl || DEFAULT_SMS_PROXY_URL;
  form.elements.username.value = profile.username || "";
  form.elements.password.value = profile.password || "";
  form.elements.simNumber.value = String(Number(profile.simNumber) === 1 ? 1 : 2);
  if (passInput) passInput.type = "password";
  if (toggleBtn) toggleBtn.textContent = "Показать";
}

function openGatewayDialog(hintMessage = "") {
  const gw = state.gateway || loadGatewaySettings();
  state.gateway = gw;
  const dialog = $("#sms-gateway-dialog");
  const hint = $("#sms-gateway-hint");
  if (!dialog) return;

  fillGatewayFormProfile(gw.activeProfileId);

  if (hint) {
    hint.textContent = hintMessage;
    hint.hidden = !hintMessage;
  }
  dialog.showModal();
}

const smsGatewayButton = $("#sms-gateway-button");
if (smsGatewayButton) {
  smsGatewayButton.addEventListener("click", () => openGatewayDialog());
}

const gatewayProfileSelect = $("#gateway-profile-select");
if (gatewayProfileSelect) {
  gatewayProfileSelect.addEventListener("change", (event) => {
    fillGatewayFormProfile(event.target.value);
  });
}

const addGatewayProfileBtn = $("#add-gateway-profile");
if (addGatewayProfileBtn) {
  addGatewayProfileBtn.addEventListener("click", () => {
    const gw = state.gateway || loadGatewaySettings();
    const nextIndex = (gw.profiles?.length || 0) + 1;
    const newProfile = createDefaultGatewayProfile(nextIndex, {
      id: `phone-${Date.now().toString(36)}`,
      name: `Телефон ${nextIndex}`,
    });
    gw.profiles = [...(gw.profiles || []), newProfile];
    state.gateway = gw;
    fillGatewayFormProfile(newProfile.id);
    $("#sms-gateway-form")?.elements.username?.focus();
  });
}

const deleteGatewayProfileBtn = $("#delete-gateway-profile");
if (deleteGatewayProfileBtn) {
  deleteGatewayProfileBtn.addEventListener("click", () => {
    const gw = state.gateway || loadGatewaySettings();
    if ((gw.profiles?.length || 0) <= 1) return;
    gw.profiles = gw.profiles.filter((p) => p.id !== editingGatewayProfileId);
    if (gw.activeProfileId === editingGatewayProfileId) {
      gw.activeProfileId = gw.profiles[0]?.id || "phone-1";
    }
    state.gateway = gw;
    saveGatewaySettings();
    fillGatewayFormProfile(gw.activeProfileId);
    toast("Профиль телефона удалён.");
    if (state.view === "constructor") render();
  });
}

const toggleGatewayPasswordBtn = $("#toggle-gateway-password");
if (toggleGatewayPasswordBtn) {
  toggleGatewayPasswordBtn.addEventListener("click", () => {
    const input = $("#gateway-password-input");
    if (!input) return;
    const nextVisible = input.type === "password";
    input.type = nextVisible ? "text" : "password";
    toggleGatewayPasswordBtn.textContent = nextVisible ? "Скрыть" : "Показать";
  });
}

const clearGatewayCredsBtn = $("#clear-gateway-creds");
if (clearGatewayCredsBtn) {
  clearGatewayCredsBtn.addEventListener("click", () => {
    stopInboxPolling();
    const gw = state.gateway || loadGatewaySettings();
    gw.profiles = (gw.profiles || [createDefaultGatewayProfile(1)]).map((p) =>
      p.id === editingGatewayProfileId
        ? { ...p, proxyUrl: DEFAULT_SMS_PROXY_URL, username: "", password: "", simNumber: 2 }
        : p,
    );
    state.gateway = gw;
    saveGatewaySettings();
    fillGatewayFormProfile(editingGatewayProfileId);
    const hint = $("#sms-gateway-hint");
    if (hint) hint.hidden = true;
    toast("Доступы выбранного профиля очищены.");
    if (state.view === "constructor") render();
  });
}

const smsGatewayForm = $("#sms-gateway-form");
if (smsGatewayForm) {
  smsGatewayForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(smsGatewayForm));
    const profileName = String(data.profileName || "").trim() || "Телефон";
    const proxyUrl = String(data.proxyUrl || DEFAULT_SMS_PROXY_URL).trim().replace(/\/+$/, "");
    const username = String(data.username || "").trim();
    const password = String(data.password || "");
    const simNumber = Number(data.simNumber) === 1 ? 1 : 2;
    if (!proxyUrl || !username || !password) {
      toast("Укажите логин, пароль и URL прокси.", true);
      return;
    }
    const gw = state.gateway || loadGatewaySettings();
    const updatedProfile = createDefaultGatewayProfile(1, {
      id: editingGatewayProfileId || gw.activeProfileId,
      name: profileName,
      proxyUrl,
      username,
      password,
      simNumber,
    });
    const exists = (gw.profiles || []).some((p) => p.id === updatedProfile.id);
    gw.profiles = exists
      ? gw.profiles.map((p) => (p.id === updatedProfile.id ? updatedProfile : p))
      : [...(gw.profiles || []), updatedProfile];
    gw.activeProfileId = updatedProfile.id;
    state.gateway = gw;
    state.ctorSimSlot = simNumber;
    saveGatewaySettings();
    $("#sms-gateway-dialog")?.close();
    toast(`Настройки «${updatedProfile.name}» сохранены.`);
    if (state.view === "constructor") render();
  });
}

const refreshDbButton = $("#refresh-db-button");
if (refreshDbButton) {
  refreshDbButton.addEventListener("click", async () => {
    if (refreshDbButton.disabled) return;
    refreshDbButton.disabled = true;
    refreshDbButton.classList.add("is-loading");
    try {
      await refreshDatabaseFromNetwork();
    } catch (error) {
      showError(error);
    } finally {
      refreshDbButton.disabled = false;
      refreshDbButton.classList.remove("is-loading");
    }
  });
}

const openGuideBtn = $("#open-guide-btn");
if (openGuideBtn) {
  openGuideBtn.addEventListener("click", () => {
    const dialog = $("#guide-dialog");
    const body = $("#guide-body");
    if (!dialog) return;
    dialog.showModal();
    if (body) body.scrollTop = 0;
  });
}

$$(".guide-toc-links a").forEach((link) => {
  link.addEventListener("click", (event) => {
    const targetId = link.getAttribute("href")?.slice(1);
    const targetEl = targetId ? document.getElementById(targetId) : null;
    if (!targetEl) return;
    event.preventDefault();
    targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
  });
});

document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    $("#search").focus();
  }
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}

setInterval(() => {
  if (document.visibilityState !== "visible") return;
  if (state.inboxPollTimer || state.historySyncing) return;
  if (!(state.gateway?.profiles || []).some(isGatewayConfigured)) return;
  syncHistoryFromGateways({ silent: true });
}, 30000);

loadData().catch(showError);
