import { ALARM_NAME, CHUNK_ALARM_NAME, TARGET_URL, UPLOAD_CONFIG, RunStatus, createRunId, formatTime } from "../shared/constants.js";
import { appendEvent, loadConfig, loadState, saveState } from "./storage.js";
import { getMaerskCustomsBrokerBillOfLadingCodeList, getOssUploadSignature, uploadToOss, notifyDataImport } from "./api.js";

const TRACKER_URL_PATTERN = 'https://www.vfitrack.net/tracker';
const CHUNK_SIZE = 5;
let chunkLoopActive = false;

/**
 * 核心任务编排器
 *
 * 业务流程：
 *   1. 通过 API 获取提单号列表
 *   2. 定位/打开目标页面（vfitrack.net/login）
 *   3. 首条单号：在 /login 的 Public Shipment Tracking 中选择 Master Bills，输入单号，点击 Search
 *   4. 等待页面跳转到 /tracker，采集数据
 *   5. 后续单号：直接在 /tracker 页的 Input 中输入单号搜索，采集数据（不再跳回 /login）
 * 
 */
// TODO: todo插件测试
export async function runOnce(trigger) {
  const runId = createRunId();
  const state = await loadState();

  if (state.status === RunStatus.RUNNING) {
    if (state.progress) {
      throw new Error("已有任务正在运行中");
    }
    // 旧版残留 RUNNING 状态（无 progress），自动恢复
    console.log("[Scheduler] 检测到残留 RUNNING 状态（无进度信息），自动恢复为 IDLE");
  }

  await chrome.alarms.clear(CHUNK_ALARM_NAME);

  // 通过 API 获取提单号列表
  const serialNo = await fetchBillOfLadingCodes(runId);
  const validNumbers = serialNo.filter(n => n && String(n).trim().length > 0);
  if (validNumbers.length === 0) {
    throw new Error("未获取到有效提单号数据");
  }

  await saveState({
    status: RunStatus.RUNNING,
    lastRunId: runId,
    lastMessage: `开始运行（${trigger}）`,
    cancelRequested: false,
    progress: { currentIndex: 0, totalCount: validNumbers.length }
  });

  await appendEvent({
    runId,
    step: "RUN_START",
    status: RunStatus.RUNNING,
    message: `触发运行，runId: ${runId}，触发方式: ${trigger}，共 ${validNumbers.length} 个提单号`
  });

  // 初始化采集结果缓存
  await chrome.storage.local.set({ [RESULTS_KEY]: { results: [], updatedAt: formatTime(new Date()) } });

  await startChunkLoop(runId, validNumbers);
}

// ==================== 分片执行 ====================

async function startChunkLoop(runId, validNumbers) {
  if (chunkLoopActive) {
    console.log("[Scheduler] 分片循环已在运行，跳过重复启动");
    return;
  }
  chunkLoopActive = true;
  try {
    await processChunkLoop(runId, validNumbers);
  } finally {
    chunkLoopActive = false;
  }
}

async function processChunkLoop(runId, validNumbers) {
  while (true) {
    const state = await loadState();

    // 检查取消
    if (state.cancelRequested) {
      await chrome.alarms.clear(CHUNK_ALARM_NAME);
      await saveState({
        status: RunStatus.CANCELLED,
        lastMessage: "已取消当前运行",
        progress: null
      });
      await appendEvent({
        runId,
        step: "RUN_CANCELLED",
        status: "CANCELLED",
        message: "运行已取消"
      });
      console.log("[Scheduler] 运行已取消");
      return;
    }

    // 检查完成
    if (state.progress.currentIndex >= state.progress.totalCount) {
      await chrome.alarms.clear(CHUNK_ALARM_NAME);
      await finalizeChunkedRun(runId);
      return;
    }

    // 创建 crash-recovery alarm（每次迭代覆盖，5 分钟足够处理 5 个单号） 核心恢复机制：SW
    await chrome.alarms.create(CHUNK_ALARM_NAME, { delayInMinutes: 5 });
    console.log(`[Scheduler] 已设置恢复 alarm（5 分钟），当前进度: ${state.progress.currentIndex}/${state.progress.totalCount}`);

    // 处理一个分片
    try {
      await processOneChunk(runId, validNumbers, state.progress);
    } catch (chunkError) {
      const msg = chunkError instanceof Error ? chunkError.message : String(chunkError);
      console.error(`[Scheduler] 分片处理出错: ${msg}`);

      const isFatal = msg.includes("originData") || msg.includes("无有效单号");
      if (isFatal) {
        await chrome.alarms.clear(CHUNK_ALARM_NAME);
        await saveState({
          status: RunStatus.FAILED,
          lastMessage: msg,
          progress: null
        });
        await appendEvent({
          runId,
          step: "RUN_FAILED",
          status: "FAILED",
          message: msg
        });
        return;
      }

      // 可恢复错误，继续下一轮
      console.log(`[Scheduler] 可恢复错误，继续下一轮循环...`);
    }
  }
}

async function processOneChunk(runId, validNumbers, progress) {
  const { currentIndex, totalCount } = progress;
  const endIndex = Math.min(currentIndex + CHUNK_SIZE, totalCount);

  console.log(`[Scheduler] 处理分片: ${currentIndex + 1}-${endIndex}/${totalCount}`);

  await saveState({
    lastMessage: `处理第 ${currentIndex + 1}-${endIndex} 个单号（共 ${totalCount} 个）`
  });

  const keepAlivePort = chrome.runtime.connect({ name: 'batch-keepalive' });
  let tabId = null;

  try {
    await assertNotCancelled();
    tabId = await ensureTargetTab();

    await appendEvent({
      runId,
      step: "TAB_READY",
      status: RunStatus.RUNNING,
      message: `目标页面已就绪，tabId: ${tabId}，处理第 ${currentIndex + 1}-${endIndex} 个单号`
    });

    for (let i = currentIndex; i < endIndex; i++) {
      const trackingNumber = validNumbers[i];

      console.log(`[Scheduler] ═══════════════════════════════════════`);
      console.log(`[Scheduler] 处理单号 (${i + 1}/${totalCount}): ${trackingNumber}`);
      console.log(`[Scheduler] ═══════════════════════════════════════`);

      await saveState({
        lastMessage: `正在搜索单号 (${i + 1}/${totalCount}): ${trackingNumber}`,
        progress: { currentIndex: i, totalCount }
      });

      // 单条容错
      try {
        await assertNotCancelled();

        tabId = await recoverTab(tabId);

        const tab = await chrome.tabs.get(tabId);
        const isOnTracker = tab.url && tab.url.includes(TRACKER_URL_PATTERN);

        if (isOnTracker) {
          // 已在 /tracker：直接输入搜索
          await saveState({ lastMessage: `在结果页搜索 (${i + 1}/${totalCount}): ${trackingNumber}` });
          await waitForContentScriptReady(tabId, runId);

          const trackerSearchResult = await safeSendMessage(tabId, {
            type: "DO_PAGE_ACTION",
            action: "SEARCH_ON_TRACKER",
            params: { trackingNumber, runId }
          });

          if (!trackerSearchResult?.ok) {
            throw new Error(`Tracker页搜索失败: ${trackerSearchResult?.message || '未知错误'}`);
          }

          await sleep(500);
          await waitForNavigationWithRetry(tabId, TRACKER_URL_PATTERN);

        } else {
          // 在 /login 或其他页面：从登录页搜索
          await navigateToLogin(tabId);
          await waitForContentScriptReady(tabId, runId);

          const searchResult = await safeSendMessage(tabId, {
            type: "DO_PAGE_ACTION",
            action: "SEARCH_TRACKING",
            params: { trackingNumber, runId }
          });

          if (!searchResult?.ok) {
            throw new Error(`搜索提交失败: ${searchResult?.message || '未知错误'}`);
          }

          await assertNotCancelled();
          await saveState({ lastMessage: `等待跳转到结果页 (${i + 1}/${totalCount}): ${trackingNumber}` });
          await waitForNavigationWithRetry(tabId, TRACKER_URL_PATTERN);
        }

        // 采集结果
        await assertNotCancelled();
        await saveState({ lastMessage: `正在采集结果 (${i + 1}/${totalCount}): ${trackingNumber}` });

        const scrapeResult = await waitForContentScriptReadyOnTracker(tabId, runId, 120000);
        if (!scrapeResult?.ok) {
          throw new Error(`采集失败: ${scrapeResult?.message || '未知错误'}`);
        }

        const { hasResults, data, error: scrapeError } = scrapeResult;

        if (hasResults && data) {
          await saveTrackingResult(trackingNumber, data);
          console.log(`[Scheduler] ✅ 有结果: ${data.fieldCount || 0} 条字段 → 已缓存`);

          await appendEvent({
            runId,
            step: "RESULT_SAVED",
            status: RunStatus.RUNNING,
            message: `单号 ${trackingNumber}: 采集到 ${data.fieldCount || 0} 条结果，已缓存`,
            data: { fieldCount: data.fieldCount }
          });
        } else {
          const errInfo = scrapeError ? ` (${scrapeError})` : '';
          const emptyData = { url: '', title: '', heading: '', scrapedAt: formatTime(new Date()), fields: [], fieldCount: 0, error: scrapeError || '' };
          await saveTrackingResult(trackingNumber, emptyData);
          console.log(`[Scheduler] ⚠️ 无结果${errInfo}，已存空数据`);

          await appendEvent({
            runId,
            step: "NO_RESULT",
            status: RunStatus.RUNNING,
            message: `单号 ${trackingNumber}: 无跟踪结果${errInfo}`
          });
        }

        // 成功后保存进度
        await saveState({
          lastMessage: `已完成 (${i + 1}/${totalCount}): ${trackingNumber}`,
          progress: { currentIndex: i + 1, totalCount }
        });

      } catch (perItemError) {
        const errMsg = perItemError instanceof Error ? perItemError.message : String(perItemError);
        const isCancel = errMsg.includes("已取消");

        console.error(`[Scheduler] ❌ 单号 ${trackingNumber} 处理失败: ${errMsg}`);

        await appendEvent({
          runId,
          step: "ITEM_FAILED",
          status: RunStatus.RUNNING,
          message: `单号 ${trackingNumber} 失败: ${errMsg}`
        });

        // 失败后也保存进度，避免重复处理
        await saveState({
          progress: { currentIndex: i + 1, totalCount }
        });

        if (isCancel) {
          throw perItemError;
        }

        // 尝试恢复 tab
        try {
          tabId = await recoverTab(tabId);
          await chrome.tabs.update(tabId, { url: TARGET_URL });
          await waitForTabLoad(tabId);
        } catch (_) {
          // 下一条还会再试
        }
      }
    }

    console.log(`[Scheduler] 分片完成: ${currentIndex + 1}-${endIndex}/${totalCount}`);

  } finally {
    keepAlivePort.disconnect();
  }
}

export async function resumeRun() {
  if (chunkLoopActive) {
    // alarm 已触发但分片循环仍在运行（处理耗时超过 alarm 间隔），重新设置保护
    console.log("[Scheduler] resumeRun: 分片循环仍在运行，重新设置恢复 alarm");
    await chrome.alarms.create(CHUNK_ALARM_NAME, { delayInMinutes: 5 });
    return;
  }

  const state = await loadState();

  if (state.status !== RunStatus.RUNNING || !state.progress) { 
    console.log("[Scheduler] resumeRun: 无待恢复任务");
    return;
  }

  if (state.progress.currentIndex >= state.progress.totalCount) {
    console.log("[Scheduler] resumeRun: 任务已完成，执行收尾");
    await chrome.alarms.clear(CHUNK_ALARM_NAME);
    await finalizeChunkedRun(state.lastRunId);
    return;
  }

  console.log(`[Scheduler] resumeRun: 从索引 ${state.progress.currentIndex}/${state.progress.totalCount} 恢复`);

  const serialNo = await fetchBillOfLadingCodes(state.lastRunId);
  const validNumbers = serialNo.filter(n => n && String(n).trim().length > 0);

  await saveState({
    lastMessage: `从第 ${state.progress.currentIndex + 1} 个单号恢复运行`
  });

  await appendEvent({
    runId: state.lastRunId,
    step: "RUN_RESUME",
    status: RunStatus.RUNNING,
    message: `从第 ${state.progress.currentIndex + 1} 个单号恢复运行`
  });

  await startChunkLoop(state.lastRunId, validNumbers);
}

async function finalizeChunkedRun(runId) {
  const result = await chrome.storage.local.get(RESULTS_KEY);
  const container = result[RESULTS_KEY] || { results: [] };
  const records = container.results;

  const withResults = records.filter(r => r.data && r.data.fieldCount > 0).length;
  const noResults = records.length - withResults;
  const totalFields = records.reduce((s, r) => s + (r.data?.fieldCount || 0), 0);

  const summary = `${withResults}/${records.length} 有结果，共 ${totalFields} 条，${noResults} 条无结果`;

  await saveState({
    status: RunStatus.SUCCESS,
    lastMessage: `处理完成：${summary}`,
    progress: null
  });

  await appendEvent({
    runId,
    step: "RUN_COMPLETE",
    status: RunStatus.SUCCESS,
    message: `运行完成。${summary}`,
    data: { totalProcessed: records.length, withResults, totalFields, noResults }
  });

  // 导出 CSV
  try {
    await exportToCsv(runId);
  } catch (csvError) {
    console.error(`[Scheduler] CSV 导出失败: ${csvError.message}`);
    await appendEvent({
      runId,
      step: "CSV_EXPORT_FAILED",
      status: RunStatus.SUCCESS,
      message: `CSV 导出失败: ${csvError.message}`
    });
  }

  await appendEvent({
    runId,
    step: "END_RESULT",
    status: RunStatus.SUCCESS,
    message: "流程结束 — 状态: SUCCESS"
  });

  console.log(`[Scheduler] ═══════════════════════════════════════`);
  console.log(`[Scheduler] ██ 全流程结束 — runId: ${runId} — 状态: SUCCESS ██`);
  console.log(`[Scheduler] ═══════════════════════════════════════`);
}

// ==================== CSV 导出 ====================

const BATCH_UPLOAD_SIZE = 50; // 导出批次量设置

export async function exportToCsv(runId) {
  const result = await chrome.storage.local.get(RESULTS_KEY);
  const container = result[RESULTS_KEY];
  if (!container || !container.results || container.results.length === 0) {
    console.log(`[Scheduler] 无数据可导出`);
    return { exported: false, count: 0, message: '无缓存数据可导出' };
  }

  const records = container.results;

  // 收集所有唯一 key 和最大多列行数
  const allKeys = new Set();
  let maxRowCols = 0;

  for (const record of records) {
    const fields = record.data?.fields || [];
    for (const field of fields) {
      if (field.key) {
        allKeys.add(field.key);
      } else if (field.row) {
        maxRowCols = Math.max(maxRowCols, field.row.length);
      }
    }
  }

  const sortedKeys = Array.from(allKeys).sort();
  const rowHeaders = [];
  for (let i = 0; i < maxRowCols; i++) {
    rowHeaders.push(`col_${i + 1}`);
  }
  const csvHeaders = ['trackingNumber', ...sortedKeys, ...rowHeaders];

  // 按 100 条分批导出
  const totalBatches = Math.ceil(records.length / BATCH_UPLOAD_SIZE);
  const baseFilename = `tracking_results_${formatTime(new Date()).replace(/[: ]/g, '_')}`;

  console.log(`[Scheduler] 共 ${records.length} 条记录，分 ${totalBatches} 批上传`);

  for (let batch = 0; batch < totalBatches; batch++) {
    const batchRecords = records.slice(batch * BATCH_UPLOAD_SIZE, (batch + 1) * BATCH_UPLOAD_SIZE);
    const csvContent = buildCsvContent(batchRecords, sortedKeys, maxRowCols, csvHeaders);
    const suffix = totalBatches > 1 ? `_batch${batch + 1}` : '';
    const filename = `${baseFilename}${suffix}.csv`;

    // 下载
    const dataUrl = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csvContent);
    await chrome.downloads.download({ url: dataUrl, filename, saveAs: false });
    console.log(`[Scheduler] CSV 已导出 (${batch + 1}/${totalBatches}): ${filename}, ${batchRecords.length} 条记录`);

    // 上传 OSS + 通知
    await uploadBatchToOss(runId, csvContent, filename);
  }

  if (runId) {
    await appendEvent({
      runId,
      step: "CSV_EXPORTED",
      status: RunStatus.SUCCESS,
      message: `CSV 已导出: ${records.length} 条记录，分 ${totalBatches} 批上传`
    });
  }

  return { exported: true, count: records.length, batches: totalBatches };
}

function buildCsvContent(batchRecords, sortedKeys, maxRowCols, csvHeaders) {
  const csvRows = [csvHeaders.map(escapeCsvField).join(',')];

  for (const record of batchRecords) {
    const fields = record.data?.fields || [];
    const valueMap = {};
    const rowData = [];

    for (const field of fields) {
      if (field.key) {
        valueMap[field.key] = field.value || '';
      } else if (field.row) {
        for (let i = 0; i < field.row.length; i++) {
          rowData[i] = field.row[i];
        }
      }
    }

    const row = [record.trackingNumber];
    for (const key of sortedKeys) {
      row.push(valueMap[key] || '');
    }
    for (let i = 0; i < maxRowCols; i++) {
      row.push(rowData[i] || '');
    }
    csvRows.push(row.map(escapeCsvField).join(','));
  }

  return csvRows.join('\n');
}

async function uploadBatchToOss(runId, csvContent, filename) {
  try {
    const file = new File([csvContent], filename, { type: "text/csv" });

    console.log(`[Scheduler] 开始获取 OSS 上传签名...`);
    const signature = await getOssUploadSignature(file);
    console.log(`[Scheduler] OSS 签名获取成功，uploadUrl: ${signature.tempUploadUrl}`);

    if (runId) {
      await appendEvent({
        runId,
        step: "OSS_SIGNATURE_READY",
        status: RunStatus.RUNNING,
        message: `OSS 上传签名获取成功: ${filename}`
      });
    }

    console.log(`[Scheduler] 开始上传文件到 OSS: ${filename}`);
    await uploadToOss(signature.tempUploadUrl, file);
    console.log(`[Scheduler] CSV 已上传 OSS: ${filename}`);

    if (runId) {
      await appendEvent({
        runId,
        step: "OSS_UPLOADED",
        status: RunStatus.RUNNING,
        message: `CSV 文件已上传 OSS: ${filename}`
      });
    }

    // 通知数据导入
    console.log(`[Scheduler] 开始通知数据导入: ${filename}`);
    await notifyDataImport({
      businessType: UPLOAD_CONFIG.businessType,
      fileName: file.name,
      filePath: signature.path
    });
    console.log(`[Scheduler] 数据导入通知成功: ${filename}`);

    if (runId) {
      await appendEvent({
        runId,
        step: "DATA_IMPORT_NOTIFIED",
        status: RunStatus.RUNNING,
        message: `数据导入通知成功: ${filename}`
      });
    }
  } catch (ossError) {
    console.error(`[Scheduler] OSS 上传/通知失败 (${filename}): ${ossError.message}`);
    if (runId) {
      await appendEvent({
        runId,
        step: "OSS_UPLOAD_FAILED",
        status: RunStatus.RUNNING,
        message: `OSS 上传/通知失败 (${filename}): ${ossError.message}`
      });
    }
  }
}

function escapeCsvField(field) {
  if (field === null || field === undefined) return '';
  const str = String(field);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

// ==================== 提单号数据获取 ====================

/**
 * 获取提单号列表：API 优先，返回空数据时回退到 originData2.json
 */
async function fetchBillOfLadingCodes(runId) {
  const config = await loadConfig();

  // 开关打开：仅使用本地数据
  if (config.useLocalDataOnly) {
    console.log("[Scheduler] useLocalDataOnly 开关已开启，跳过 API，直接加载本地数据");
    const localCodes = await loadOriginData2();
    const codes = extractSerialNumbers(localCodes);
    if (codes.length === 0) {
      throw new Error("本地数据中无有效提单号");
    }
    console.log(`[Scheduler] 本地数据加载成功: ${codes.length} 条`);
    await appendEvent({
      runId,
      step: "DATA_LOADED",
      status: RunStatus.RUNNING,
      message: `本地模式，已加载 ${codes.length} 个提单号: ${codes.join(', ')}`
    });
    return codes;
  }

  // 开关关闭：API 优先，返回空数据时回退到 originData2.json
  try {
    const apiData = await getMaerskCustomsBrokerBillOfLadingCodeList();
    const codes = extractSerialNumbers(apiData);
    if (codes.length > 0) {
      console.log(`[Scheduler] API 获取提单号成功: ${codes.length} 条`);
      await appendEvent({
        runId,
        step: "DATA_LOADED",
        status: RunStatus.RUNNING,
        message: `通过 API 获取到 ${codes.length} 个提单号: ${codes.join(', ')}`
      });
      return codes;
    }
    console.log("[Scheduler] API 返回空数据，回退到 originData2.json");
  } catch (apiError) {
    console.warn(`[Scheduler] API 获取失败: ${apiError.message}，回退到 originData2.json`);
  }

  // 回退到本地文件
  const fallbackCodes = await loadOriginData2();
  const codes = extractSerialNumbers(fallbackCodes);
  if (codes.length === 0) {
    throw new Error("API 和本地数据均未获取到有效提单号");
  }

  console.log(`[Scheduler] 本地数据加载成功: ${codes.length} 条`);
  await appendEvent({
    runId,
    step: "DATA_LOADED",
    status: RunStatus.RUNNING,
    message: `回退到本地数据，已加载 ${codes.length} 个提单号: ${codes.join(', ')}`
  });

  return codes;
}

/**
 * 从 API 返回数据中提取提单号数组
 *
 * getMaerskCustomsBrokerBillOfLadingCodeList() 已做 code 校验并返回 data 数组，
 * 此处仅做标准化转换。
 */
function extractSerialNumbers(data) {
  if (!Array.isArray(data) || data.length === 0) {
    return [];
  }
  return data.map(item => (typeof item === "string" ? item : String(item))).filter(Boolean);
}

async function loadOriginData2() {
  const url = chrome.runtime.getURL("originData2.json");
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`加载 originData2.json 失败: HTTP ${response.status}`);
  }
  return await response.json();
}

// ==================== 结果存储 ====================

const RESULTS_KEY = 'trackingResults';

async function saveTrackingResult(trackingNumber, data) {
  const existing = await chrome.storage.local.get(RESULTS_KEY);
  const container = existing[RESULTS_KEY] || { results: [], updatedAt: '' };

  container.results.push({
    trackingNumber,
    scrapedAt: formatTime(new Date()),
    data
  });
  container.updatedAt = formatTime(new Date());

  await chrome.storage.local.set({ [RESULTS_KEY]: container });
}

// ==================== 标签页管理 ====================

async function ensureTargetTab() {
  const MAX_RETRIES = 3;
  let lastError = null;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const existingTabs = await chrome.tabs.query({ url: 'https://www.vfitrack.net/*' });

      if (existingTabs.length > 0) {
        const tab = existingTabs[0];
        await chrome.tabs.update(tab.id, { url: TARGET_URL, active: true });
        await waitForTabLoad(tab.id);
        return tab.id;
      }

      const tab = await chrome.tabs.create({ url: TARGET_URL, active: true });
      await waitForTabLoad(tab.id);
      return tab.id;
    } catch (error) {
      lastError = error;
      console.log(`[Scheduler] ensureTargetTab 第 ${attempt + 1}/${MAX_RETRIES} 次失败: ${error.message}`);

      if (attempt < MAX_RETRIES - 1) {
        // 关闭失败的标签页，等待后重试
        const tabs = await chrome.tabs.query({ url: 'https://www.vfitrack.net/*' });
        for (const t of tabs) {
          await closeTabSafely(t.id);
        }
        await sleep(3000);
      }
    }
  }

  throw new Error(`无法打开目标页面（${MAX_RETRIES} 次重试均失败）: ${lastError?.message}`);
}

/**
 * 检查 tab 是否存在，不存在则重建
 */
async function recoverTab(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return tabId;
  } catch (_) {
    console.log(`[Scheduler] tab ${tabId} 不存在，重建...`);
    return await ensureTargetTab();
  }
}

async function closeTabSafely(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch (_) {
    // tab 可能已不存在，忽略
  }
}

async function navigateToLogin(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || tab.url.includes('/tracker') || !tab.url.includes('/login')) {
    await chrome.tabs.update(tabId, { url: TARGET_URL });
    await waitForTabLoad(tabId);
  }
}

const SERVER_ERROR_TEXTS = ['timeout', 'timed out', 'timed', 'out', 'server error', 'internal error',
  'service unavailable', 'connection refused', 'connection closed', 'connection reset',
  'reset by peer', 'try again later', 'gateway time-out', 'bad gateway', 'unavailable'];

async function checkPageForServerError(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (errorTexts) => {
        const body = document.body?.innerText?.toLowerCase() || '';
        for (const text of errorTexts) {
          if (body.includes(text)) {
            return text;
          }
        }
        return null;
      },
      args: [SERVER_ERROR_TEXTS]
    });
    return results?.[0]?.result || null;
  } catch (_) {
    // scripting 注入可能失败（例如 chrome:// 页面），忽略
    return null;
  }
}

async function waitForTabLoad(tabId, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`标签页 ${tabId} 加载超时`));
    }, timeoutMs);

    const listener = async (updatedTabId, changeInfo, tab) => {
      if (settled || updatedTabId !== tabId || changeInfo.status !== 'complete') return;
      settled = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      if (tab.url && tab.url.startsWith('chrome-error://')) {
        reject(new Error(`页面返回网络异常: ${tab.url}`));
        return;
      }
      try {
        const serverError = await checkPageForServerError(tabId);
        if (serverError) {
          reject(new Error(`页面返回服务端异常: 检测到 "${serverError}"`));
          return;
        }
      } catch (_) { /* 检测失败不影响正常流程 */ }
      resolve();
    };

    chrome.tabs.onUpdated.addListener(listener);

    // 注册监听后再读状态，避免竞态：update() 触发的 complete 事件在 addListener 和 get 之间到达
    chrome.tabs.get(tabId).then(tab => {
      if (settled) return;
      if (tab.status === 'complete') {
        if (tab.url && tab.url.startsWith('chrome-error://')) {
          clearTimeout(timeout);
          settled = true;
          chrome.tabs.onUpdated.removeListener(listener);
          reject(new Error(`页面返回网络异常: ${tab.url}`));
          return;
        }
        checkPageForServerError(tabId).then(serverError => {
          if (settled) return;
          if (serverError) {
            clearTimeout(timeout);
            settled = true;
            chrome.tabs.onUpdated.removeListener(listener);
            reject(new Error(`页面返回服务端异常: 检测到 "${serverError}"`));
            return;
          }
          clearTimeout(timeout);
          settled = true;
          chrome.tabs.onUpdated.removeListener(listener);
          console.log(`[Scheduler] tab ${tabId} 已加载完成，无需等待`);
          resolve();
        }).catch(() => {
          if (settled) return;
          clearTimeout(timeout);
          settled = true;
          chrome.tabs.onUpdated.removeListener(listener);
          console.log(`[Scheduler] tab ${tabId} 已加载完成，无需等待`);
          resolve();
        });
      }
    }).catch(() => {
      // chrome.tabs.get 失败（tab 不存在）, 交给 listener 或 timeout 处理
    });
  });
}

/**
 * 等待导航，失败时刷新重试一次
 */
async function waitForNavigationWithRetry(tabId, urlPattern) {
  try {
    await waitForNavigation(tabId, urlPattern);
  } catch (firstError) {
    // 网络异常（连接拒绝/DNS 失败等）重试无意义，直接抛出
    if (firstError.message.includes('网络异常')) {
      throw firstError;
    }
    console.log(`[Scheduler] 首次导航等待失败: ${firstError.message}，刷新重试...`);
    await chrome.tabs.reload(tabId);
    await waitForNavigation(tabId, urlPattern);
  }
}

async function waitForNavigation(tabId, urlPattern, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`等待页面跳转到 ${urlPattern} 超时`));
    }, timeoutMs);

    const listener = (updatedTabId, changeInfo, tab) => {
      if (settled || updatedTabId !== tabId || !tab.url) return;

      if (tab.url.startsWith('chrome-error://')) {
        clearTimeout(timeout);
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        reject(new Error(`页面返回网络异常: ${tab.url}`));
        return;
      }

      if (tab.url.includes(urlPattern) && changeInfo.status === 'complete') {
        clearTimeout(timeout);
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    // 注册监听后再读状态，避免竞态
    chrome.tabs.get(tabId).then(tab => {
      if (settled) return;
      if (tab.url && tab.url.startsWith('chrome-error://')) {
        clearTimeout(timeout);
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        reject(new Error(`页面返回网络异常: ${tab.url}`));
        return;
      }
      if (tab.url && tab.url.includes(urlPattern) && tab.status === 'complete') {
        clearTimeout(timeout);
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        console.log(`[Scheduler] 已在目标页面，无需等待: ${tab.url}`);
        resolve();
      }
    }).catch(() => {
      // tab 不存在，交给 listener 或 timeout 处理
    });
  });
}

// ==================== Content Script 通信 ====================

async function sendMessageWithTimeout(tabId, message, timeoutMs = 30000) {
  return Promise.race([
    chrome.tabs.sendMessage(tabId, message),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`chrome.tabs.sendMessage 超时 (${timeoutMs}ms)`)), timeoutMs)
    )
  ]);
}

/**
 * 发送消息前检查 tab 是否存在
 */
async function safeSendMessage(tabId, message, timeoutMs = 30000) {
  tabId = await recoverTab(tabId);
  return await sendMessageWithTimeout(tabId, message, timeoutMs);
}

async function waitForContentScriptReady(tabId, runId, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await assertNotCancelled();

    try {
      tabId = await recoverTab(tabId);
      const result = await sendMessageWithTimeout(tabId, {
        type: "DO_PAGE_ACTION",
        action: "WAIT_FOR_READY",
        params: {}
      });
      if (result?.ok && result?.ready) return;
    } catch (_) {
      // error类型：Could not establish connection. Receiving end does not exist.
      // content script 可能尚未注入
    }

    await sleep(1000);
  }

  throw new Error("等待 content script 就绪超时");
}

async function waitForContentScriptReadyOnTracker(tabId, runId, timeoutMs = 120000) {
  const start = Date.now();

  // 先等待 content script 注入（轮询 ping）
  while (Date.now() - start < 20000) {
    await assertNotCancelled();
    try {
      tabId = await recoverTab(tabId);
      await sendMessageWithTimeout(tabId, { type: "GET_PAGE_STATUS" }, 10000);
      break;
    } catch (_) {
      await sleep(1000);
    }
  }

  const elapsed = Date.now() - start;
  const remaining = Math.max(timeoutMs - elapsed, 15000);

  tabId = await recoverTab(tabId);
  return await sendMessageWithTimeout(tabId, {
    type: "DO_PAGE_ACTION",
    action: "WAIT_AND_SCRAPE",
    params: { runId, timeoutMs: remaining }
  }, remaining + 5000);
}

// ==================== 取消检查 ====================

async function assertNotCancelled() {
  const state = await loadState();
  if (state.cancelRequested) {
    throw new Error("已取消当前运行");
  }
}

// ==================== Alarm 同步 ====================

export async function syncAlarm() {
  const config = await loadConfig();
  const existing = await chrome.alarms.get(ALARM_NAME);

  if (config.enabled) {
    // 解析每天执行时间（格式: "HH:MM"）
    const [hours, minutes] = (config.scheduleTime || "09:00").split(':').map(Number);
    const now = new Date();
    const next = new Date(now);
    next.setHours(hours, minutes, 0, 0);
    if (next <= now) {
      next.setDate(next.getDate() + 1); // 今天已过，推到明天
    }

    // 仅在 alarm 不存在或配置有变化时重新创建
    const needUpdate = !existing
      || existing.periodInMinutes !== 1440
      || Math.abs((existing.scheduledTime || 0) - next.getTime()) > 60000;

    if (needUpdate) {
      await chrome.alarms.clear(ALARM_NAME);
      await chrome.alarms.create(ALARM_NAME, {
        when: next.getTime(),
        periodInMinutes: 1440
      });
      console.log(`[Scheduler] 已设置每日定时: ${config.scheduleTime}, 下次触发: ${next.toLocaleString()}`);
    }
  } else {
    await chrome.alarms.clear(ALARM_NAME);
  }
}

// ==================== 工具 ====================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
