import { DEFAULT_CONFIG } from "../shared/constants.js";

const enabledEl = document.getElementById("enabled");
const scheduleTimeEl = document.getElementById("scheduleTime");
const autoOpenTargetPageEl = document.getElementById("autoOpenTargetPage");
const targetUrlEl = document.getElementById("targetUrl");
const messageEl = document.getElementById("message");
const statusEl = document.getElementById("status");
const lastMessageEl = document.getElementById("lastMessage");
const updatedAtEl = document.getElementById("updatedAt");
const recentEventsEl = document.getElementById("recentEvents");

document.getElementById("save").addEventListener("click", save);

async function load() {
  const result = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  const config = {
    ...DEFAULT_CONFIG,
    ...(result.config || {})
  };
  const state = result.state || {};

  enabledEl.checked = Boolean(config.enabled);
  scheduleTimeEl.value = config.scheduleTime || "09:00";
  autoOpenTargetPageEl.checked = Boolean(config.autoOpenTargetPage);
  targetUrlEl.value = config.targetUrl;
  statusEl.textContent = state.status || "-";
  lastMessageEl.textContent = state.lastMessage || "-";
  updatedAtEl.textContent = state.updatedAt || "-";
  recentEventsEl.textContent = formatJson((result.events || []).slice(-20));
}

async function save() {
  const config = {
    enabled: enabledEl.checked,
    scheduleTime: scheduleTimeEl.value || "09:00",
    autoOpenTargetPage: autoOpenTargetPageEl.checked,
    targetUrl: targetUrlEl.value.trim() || DEFAULT_CONFIG.targetUrl
  };
  const result = await chrome.runtime.sendMessage({
    type: "SAVE_CONFIG",
    config
  });

  messageEl.textContent = result.ok ? "已保存" : result.message || "保存失败";
  await load();
}

function formatJson(value) {
  if (!value) return "-";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

load();
