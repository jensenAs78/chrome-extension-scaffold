// ========== OSS 上传配置 ==========
export const UPLOAD_CONFIG = {
  durationSeconds: 900,
  roleArn: "acs:ram::1782276990688252:role/ramoss",
  roleSessionName: "uploadFile",
  businessType: "MAERSK_CUSTOMS",
  businessId: 1
};

// ========== API 配置 ==========
export const API_BASE_URL = "https://daily-gateway.zoy-living.com";
export const API_APP_KEY = "83C346E04C214A7A9F1613A7EF3E2355";
export const API_APP_SECRET = "3391f6dd0e4f89be1b6596c4a3ff6a85";

export const WORKFLOW_NAME = "extension-scaffold";
export const TARGET_URL = "https://www.vfitrack.net/login";
export const ALARM_NAME = "extension-scaffold-schedule";
export const CHUNK_ALARM_NAME = "extension-scaffold-chunk";

export const DEFAULT_CONFIG = {
  enabled: false,
  scheduleTime: "09:00",
  autoOpenTargetPage: true,
  targetUrl: TARGET_URL,
  apiAppKey: API_APP_KEY,
  apiAppSecret: API_APP_SECRET,
  useLocalDataOnly: false // 是否启用本地数据
};

export const RunStatus = {
  IDLE: "IDLE",
  RUNNING: "RUNNING",
  DOWNLOADING: "DOWNLOADING",
  SUCCESS: "SUCCESS",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED"
};

export function formatTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function createRunId() {
  return `${WORKFLOW_NAME}-${Date.now()}`;
}
