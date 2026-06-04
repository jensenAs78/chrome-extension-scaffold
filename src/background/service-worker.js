import { ALARM_NAME, CHUNK_ALARM_NAME, RunStatus } from "../shared/constants.js";
import { exportToCsv, resumeRun, runOnce, syncAlarm } from "./scheduler.js";
import { appendEvent, loadConfig, loadEvents, loadState, saveConfig, saveState } from "./storage.js";

/**
 * Service Worker 生命周期与消息总线
 *
 * 本文件是插件后台的入口，负责三件事：
 * 1. 生命周期事件（安装/启动）时同步 Chrome alarm 定时器
 * 2. 监听 alarm 触发，执行定时任务
 * 3. 监听跨进程消息（popup / options / content script），分发处理
 */

// ---------- 生命周期 ----------

chrome.runtime.onInstalled.addListener(async () => {
  await syncAlarm();
  await maybeResumeRun();
});

chrome.runtime.onStartup.addListener(async () => {
  await syncAlarm();
  await maybeResumeRun();
});

// ---------- 定时任务 ----------

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    try {
      await runOnce("SCHEDULED");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isCancel = isCancelMessage(message);
      await saveState({
        status: isCancel ? RunStatus.CANCELLED : RunStatus.FAILED,
        lastMessage: message
      });
      await appendEvent({
        step: isCancel ? "SCHEDULED_RUN_CANCELLED" : "SCHEDULED_RUN_FAILED",
        status: isCancel ? "CANCELLED" : "FAILED",
        message
      });
      console.log(`[ServiceWorker] ═══ 定时任务流程结束 — 状态: ${isCancel ? 'CANCELLED' : 'FAILED'} — ${message} ═══`);
    }
    // SW恢复机制
  } else if (alarm.name === CHUNK_ALARM_NAME) {
    console.log("[ServiceWorker] 收到分片恢复 alarm");
    try {
      await resumeRun();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ServiceWorker] 分片恢复失败: ${message}，60 秒后重试`);
      // 重试：重新创建 alarm，60 秒后再试
      await chrome.alarms.create(CHUNK_ALARM_NAME, { delayInMinutes: 1 });
    }
  }
});

async function maybeResumeRun() {
  const state = await loadState();
  if (state.status === RunStatus.RUNNING && state.progress) {
    console.log("[ServiceWorker] 检测到未完成的运行，调度恢复...");
    await chrome.alarms.create(CHUNK_ALARM_NAME, { delayInMinutes: 0.1 });
    await saveState({
      lastMessage: "Service Worker 已重启，正在恢复未完成的任务..."
    });
  }
}

// ---------- 消息总线 ----------

// 长连接保活：批次运行期间阻止 SW 被 Chrome 终止
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'batch-keepalive') {
    console.log('[ServiceWorker] 批次保活端口已连接');
    port.onDisconnect.addListener(() => {
      console.log('[ServiceWorker] 批次保活端口已断开');
    });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => sendResponse({
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    }));
  return true; // 异步响应
});

/**
 * 消息分发中心
 *
 * 支持的消息类型：
 * - GET_STATUS:     拉取当前配置、状态、最近事件
 * - SAVE_CONFIG:    保存配置并重新同步 alarm
 * - RUN_ONCE:       触发一次手动运行
 * - CANCEL_RUN:     设置取消标志位，中断当前运行
 * - CHECK_CANCEL:   供 content script 轮询是否被取消
 * - CONTENT_EVENT:  content script 上报执行步骤与状态
 */
async function handleMessage(message, sender) {
  switch (message?.type) {

    case "GET_STATUS":
      return {
        config: await loadConfig(),
        state: await loadState(),
        events: await loadEvents()
      };

    case "SAVE_CONFIG":
      await saveConfig(message.config || {});
      await syncAlarm();
      console.log(`[ServiceWorker] ═══ 保存配置流程结束 — 状态: OK ═══`);
      return { config: await loadConfig() };

    case "RUN_ONCE":
      try {
        return await runOnce("MANUAL");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);

        // "已有任务正在运行" 不是真正的失败，不覆盖当前状态
        if (msg.includes("已有任务正在运行中")) {
          console.log(`[ServiceWorker] 忽略重复运行请求: ${msg}`);
          throw error;
        }

        const endStatus = isCancelMessage(msg) ? RunStatus.CANCELLED : RunStatus.FAILED;
        await saveState({
          status: endStatus,
          lastMessage: msg
        });
        await appendEvent({
          step: isCancelMessage(msg) ? "MANUAL_RUN_CANCELLED" : "MANUAL_RUN_FAILED",
          status: isCancelMessage(msg) ? "CANCELLED" : "FAILED",
          message: msg
        });
        console.log(`[ServiceWorker] ═══ 手动运行流程结束 — 状态: ${endStatus} — ${msg} ═══`);
        throw error;
      }

    case "CANCEL_RUN": {
      const currentState = await loadState();
      if (currentState.status !== RunStatus.RUNNING) {
        console.log(`[ServiceWorker] 忽略取消请求: 当前状态为 ${currentState.status}，非 RUNNING`);
        return { ignored: true, currentStatus: currentState.status };
      }

      await chrome.alarms.clear(CHUNK_ALARM_NAME);

      await saveState({
        status: RunStatus.CANCELLED,
        cancelRequested: true,
        lastMessage: "已请求停止当前运行",
        progress: null
      });
      await appendEvent({
        step: "CANCEL_REQUESTED",
        status: "CANCELLED",
        message: "已请求停止当前运行"
      });
      console.log(`[ServiceWorker] ═══ 取消运行流程结束 — 状态: CANCELLED ═══`);
      return {};
    }

    case "CHECK_CANCEL":
      return {
        cancelRequested: Boolean((await loadState()).cancelRequested)
      };

    case "EXPORT_CACHED_DATA":
      return await exportToCsv(null);

    case "CONTENT_EVENT":
      await saveState({
        status: message.status,
        lastRunId: message.runId,
        lastMessage: message.message || ""
      });
      await appendEvent({
        runId: message.runId,
        step: message.step,
        status: message.status,
        message: message.message,
        data: message.data,
        tabId: sender.tab?.id,
        url: sender.tab?.url
      });
      return {};

    default:
      throw new Error(`未知消息类型：${message?.type}`);
  }
}

function isCancelMessage(message) {
  return /停止|取消|cancel/i.test(message);
}
