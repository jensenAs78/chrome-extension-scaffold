import { DEFAULT_CONFIG, RunStatus, formatTime } from "../shared/constants.js";

const CONFIG_KEY = "extensionScaffoldConfig";
const STATE_KEY = "extensionScaffoldState";
const EVENTS_KEY = "extensionScaffoldEvents";

// ========== 配置 ==========

export async function loadConfig() {
  const result = await chrome.storage.local.get(CONFIG_KEY);
  return {
    ...DEFAULT_CONFIG,
    ...(result[CONFIG_KEY] || {})
  };
}

export async function saveConfig(config) {
  await chrome.storage.local.set({
    [CONFIG_KEY]: {
      ...DEFAULT_CONFIG,
      ...config
    }
  });
}

// ========== 运行状态 ==========

export async function loadState() {
  const result = await chrome.storage.local.get(STATE_KEY);
  return result[STATE_KEY] || {
    status: RunStatus.IDLE,
    lastRunId: "",
    lastMessage: "",
    cancelRequested: false,
    updatedAt: "",
    progress: null
  };
}

export async function saveState(partialState) {
  const current = await loadState();
  const next = {
    ...current,
    ...partialState,
    updatedAt: formatTime(new Date())
  };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  return next;
}

// ========== 事件日志（环形缓冲，保留最近 200 条）==========

export async function appendEvent(event) {
  const result = await chrome.storage.local.get(EVENTS_KEY);
  const events = result[EVENTS_KEY] || [];
  const nextEvents = [
    ...events,
    {
      ...event,
      time: formatTime(new Date())
    }
  ].slice(-200);
  await chrome.storage.local.set({ [EVENTS_KEY]: nextEvents });
}

export async function loadEvents() {
  const result = await chrome.storage.local.get(EVENTS_KEY);
  return result[EVENTS_KEY] || [];
}
