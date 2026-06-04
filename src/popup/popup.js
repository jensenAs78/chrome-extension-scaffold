const statusEl = document.getElementById("status");
const messageEl = document.getElementById("message");
const runIdEl = document.getElementById("runId");
const updatedAtEl = document.getElementById("updatedAt");
const hintEl = document.getElementById("hint");

document.getElementById("runOnce").addEventListener("click", async () => {
  hintEl.textContent = "";
  hintEl.style.color = "";
  const result = await chrome.runtime.sendMessage({ type: "RUN_ONCE" });
  if (!result.ok) {
    hintEl.textContent = result.message || "运行失败";
  }
  await refresh();
});

document.getElementById("cancelRun").addEventListener("click", async () => {
  hintEl.textContent = "";
  hintEl.style.color = "";
  const result = await chrome.runtime.sendMessage({ type: "CANCEL_RUN" });
  if (!result.ok) {
    hintEl.textContent = result.message || "停止失败";
  }
  await refresh();
});

document.getElementById("exportData").addEventListener("click", async () => {
  hintEl.textContent = "";
  const result = await chrome.runtime.sendMessage({ type: "EXPORT_CACHED_DATA" });
  if (result.ok && result.exported) {
    hintEl.textContent = `已导出 ${result.count} 条记录`;
    hintEl.style.color = "#067647";
  } else {
    hintEl.textContent = result.message || "导出失败";
    hintEl.style.color = "#b42318";
  }
});

document.getElementById("openOptions").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

async function refresh() {
  const result = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  if (!result.ok) {
    hintEl.textContent = result.message || "读取状态失败";
    hintEl.style.color = "";
    return;
  }

  const state = result.state || {};
  statusEl.textContent = state.status || "-";
  messageEl.textContent = state.lastMessage || "-";
  runIdEl.textContent = state.lastRunId || "-";
  updatedAtEl.textContent = state.updatedAt || "-";
}

refresh();
