const WORKFLOW_NAME = "extension-scaffold";
const TAG = `[${WORKFLOW_NAME}]`;

function formatTime(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

console.log(`${TAG} Content script 已注入: ${location.href}`);

// ========== /login 页面选择器 ==========

const LOGIN_SELECTORS = {
  searchTypeSelect: 'select[name="f"]',
  trackingInput: 'input#v',
  searchButton: 'input[type="submit"][name="commit"].btn-primary',
  trackingSectionText: 'Public Shipment Tracking',
  masterBillsValue: 'ent_mbols',
};

// ========== /tracker 页面选择器 ==========

const TRACKER_SELECTORS = {
  resultHeadingText: 'Shipment Results',
  loadingIndicator: '.spinner, .loader, [class*="loading"], [class*="spinner"], .progress',
  noResultTexts: ['no result', 'no record', 'not found', 'no data', 'no shipment',
                  'no tracking', '0 result', '0 record', 'not available'],
  errorTexts: ['timeout', 'timed out', 'timed', 'out', 'server error', 'internal error',
               'service unavailable', 'connection refused', 'connection closed', 'connection reset',
               'reset by peer', 'try again later', 'gateway time-out', 'bad gateway', 'unavailable'],
};

// ========== 消息监听 ==========

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleBackgroundMessage(message, sender)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => sendResponse({
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    }));
  return true;
});

async function handleBackgroundMessage(message, sender) {
  console.log(`${TAG} 收到消息: type=${message?.type}, action=${message?.action}`);
  switch (message?.type) {
    case "DO_PAGE_ACTION":
      return await performPageAction(message.action, message.params);

    case "GET_PAGE_STATUS":
      return { url: location.href, title: document.title };

    default:
      return {};
  }
}

// ========== 进度上报 ==========

async function reportProgress(runId, step, status, message, data) {
  console.log(`${TAG} [上报] ${step}: ${message}`, data || '');
  await chrome.runtime.sendMessage({
    type: "CONTENT_EVENT", runId, step, status, message, data
  });
}

// ========== 取消检查 ==========

async function isCancelled() {
  const result = await chrome.runtime.sendMessage({ type: "CHECK_CANCEL" });
  return result?.cancelRequested === true;
}

// ==================== /login 页面逻辑 ====================

function findTrackingSection() {
  console.log(`${TAG} [login] 查找 "Public Shipment Tracking" 标题...`);
  const headings = document.querySelectorAll('h1, h2, h3, h4, h5, h6');
  for (const el of headings) {
    if (el.textContent?.trim() === LOGIN_SELECTORS.trackingSectionText) {
      const container = el.closest('.card') || el.closest('div');
      console.log(`${TAG} [login] 找到标题元素: <${el.tagName}>, 容器: ${container?.className || container?.tagName}`);
      return container;
    }
  }
  console.log(`${TAG} [login] 未找到 "Public Shipment Tracking" 标题`);
  return null;
}

async function waitForReady(timeoutMs = 15000) {
  console.log(`${TAG} [login] waitForReady 开始, timeout=${timeoutMs}ms`);
  const start = Date.now();
  let pollCount = 0;

  while (Date.now() - start < timeoutMs) {
    pollCount++;
    if (await isCancelled()) throw new Error("已取消");

    const section = findTrackingSection();
    if (section) {
      const selectEl = section.querySelector(LOGIN_SELECTORS.searchTypeSelect);
      const inputEl = section.querySelector(LOGIN_SELECTORS.trackingInput);
      console.log(`${TAG} [login] 轮询#${pollCount}: section找到, select=${!!selectEl}, input=${!!inputEl}`);
      if (selectEl && inputEl) {
        console.log(`${TAG} [login] ✅ Public Shipment Tracking 区域已就绪 (耗时 ${Date.now() - start}ms)`);
        console.log(`${TAG} ═══ 登录页就绪流程结束 — 状态: OK ═══`);
        return section;
      }
    } else {
      if (pollCount <= 3 || pollCount % 5 === 0) {
        console.log(`${TAG} [login] 轮询#${pollCount}: 等待中...`);
      }
    }
    await sleep(500);
  }
  throw new Error("等待页面就绪超时：未找到 Public Shipment Tracking 区域");
}

async function executeSearch(trackingNumber, runId) {
  console.log(`${TAG} [login] ====== 开始执行搜索: ${trackingNumber} ======`);
  await reportProgress(runId, "SEARCH_START", "RUNNING", `开始搜索单号: ${trackingNumber}`);

  const section = await waitForReady();

  // 1. 选择 Master Bills
  const selectEl = section.querySelector(LOGIN_SELECTORS.searchTypeSelect);
  if (!selectEl) throw new Error('未找到下拉框 select[name="f"]');

  console.log(`${TAG} [login] 当前下拉值: "${selectEl.value}", 目标值: "${LOGIN_SELECTORS.masterBillsValue}"`);
  selectEl.value = LOGIN_SELECTORS.masterBillsValue;
  selectEl.dispatchEvent(new Event('change', { bubbles: true }));
  selectEl.dispatchEvent(new Event('input', { bubbles: true }));
  console.log(`${TAG} [login] ✅ 已选中 Master Bills (value=${selectEl.value})`);

  await sleep(300);
  if (await isCancelled()) throw new Error("已取消");

  // 2. 填入单号
  const inputEl = section.querySelector(LOGIN_SELECTORS.trackingInput);
  if (!inputEl) throw new Error('未找到输入框 input#v');

  inputEl.focus();
  inputEl.value = '';
  inputEl.value = trackingNumber;
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
  console.log(`${TAG} [login] ✅ 已填入单号: "${inputEl.value}"`);

  await sleep(300);
  if (await isCancelled()) throw new Error("已取消");

  // 3. 点击搜索
  const searchBtn = section.querySelector(LOGIN_SELECTORS.searchButton);
  if (!searchBtn) throw new Error('未找到搜索按钮');

  console.log(`${TAG} [login] 点击搜索按钮: ${searchBtn.tagName}.${searchBtn.className}`);
  searchBtn.click();
  console.log(`${TAG} [login] ✅ 搜索已提交，等待页面跳转...`);

  await reportProgress(runId, "SEARCH_CLICKED", "RUNNING", `已提交搜索: ${trackingNumber}`);

  console.log(`${TAG} ═══ 搜索流程结束: ${trackingNumber} — 状态: 已提交 ═══`);
  return { success: true, trackingNumber };
}

// ==================== /tracker 页面搜索逻辑 ====================

const TRACKER_SEARCH_SELECTORS = {
  input: [
    'input#v',
    'input[name="v"]',
    'input[name="tracking"]',
    'input[name="trackingNumber"]',
    'input[type="text"]:not([readonly])',
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"])',
  ],
  button: [
    'input[type="submit"][name="commit"]',
    'input[type="submit"].btn-primary',
    'input[type="submit"]',
    'button[type="submit"]',
    'button.btn-primary',
  ],
};

function findTrackerInput() {
  for (const sel of TRACKER_SEARCH_SELECTORS.input) {
    try {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) {
        console.log(`${TAG} [tracker-search] 找到输入框: ${sel}`);
        return el;
      }
    } catch (_) { /* skip */ }
  }
  return null;
}

function findTrackerSearchButton() {
  for (const sel of TRACKER_SEARCH_SELECTORS.button) {
    try {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) {
        console.log(`${TAG} [tracker-search] 找到搜索按钮: ${sel}`);
        return el;
      }
    } catch (_) { /* skip */ }
  }
  // 兜底：查找包含 Search 文本的按钮
  const allButtons = document.querySelectorAll('button, input[type="submit"], input[type="button"]');
  for (const btn of allButtons) {
    const text = (btn.value || btn.textContent || '').trim().toLowerCase();
    if ((text.includes('search') || text.includes('track')) && btn.offsetParent !== null) {
      console.log(`${TAG} [tracker-search] 兜底找到按钮: ${btn.tagName}.${btn.className} text="${text}"`);
      return btn;
    }
  }
  return null;
}

async function waitForTrackerReady(timeoutMs = 15000) {
  console.log(`${TAG} [tracker-search] waitForTrackerReady 开始, timeout=${timeoutMs}ms`);
  const start = Date.now();
  let pollCount = 0;

  while (Date.now() - start < timeoutMs) {
    pollCount++;
    if (await isCancelled()) throw new Error("已取消");

    const inputEl = findTrackerInput();
    const searchBtn = findTrackerSearchButton();
    if (inputEl && searchBtn) {
      console.log(`${TAG} [tracker-search] ✅ 搜索表单已就绪 (耗时 ${Date.now() - start}ms)`);
      return { inputEl, searchBtn };
    }
    if (pollCount <= 3 || pollCount % 5 === 0) {
      console.log(`${TAG} [tracker-search] 轮询#${pollCount}: input=${!!inputEl}, button=${!!searchBtn}`);
    }
    await sleep(500);
  }
  throw new Error("等待 tracker 页搜索表单就绪超时");
}

async function searchOnTracker(trackingNumber, runId) {
  console.log(`${TAG} [tracker-search] ====== 在 tracker 页搜索: ${trackingNumber} ======`);
  await reportProgress(runId, "TRACKER_SEARCH_START", "RUNNING", `在结果页搜索单号: ${trackingNumber}`);

  const { inputEl, searchBtn } = await waitForTrackerReady();

  // 填入单号
  inputEl.focus();
  inputEl.value = '';
  inputEl.value = trackingNumber;
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
  console.log(`${TAG} [tracker-search] ✅ 已填入单号: "${inputEl.value}"`);

  await sleep(300);
  if (await isCancelled()) throw new Error("已取消");

  // 点击搜索
  console.log(`${TAG} [tracker-search] 点击搜索按钮: ${searchBtn.tagName}.${searchBtn.className}`);
  searchBtn.click();
  console.log(`${TAG} [tracker-search] ✅ 搜索已提交`);

  await reportProgress(runId, "TRACKER_SEARCH_CLICKED", "RUNNING", `已提交搜索: ${trackingNumber}`);
  return { success: true, trackingNumber };
}

// ==================== /tracker 页面结果采集逻辑 ====================

function findResultHeading() {
  console.log(`${TAG} [tracker] 查找 "Shipment Results" 标题...`);
  const headings = document.querySelectorAll('h1, h2, h3, h4, h5, h6');
  for (const el of headings) {
    if (el.textContent?.trim() === TRACKER_SELECTORS.resultHeadingText) {
      console.log(`${TAG} [tracker] 找到标题: <${el.tagName}>Shipment Results</${el.tagName}>`);
      return el;
    }
  }
  return null;
}

function isPageLoading() {
  for (const sel of TRACKER_SELECTORS.loadingIndicator) {
    try {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) {
        console.log(`${TAG} [tracker] 页面仍在加载中 (匹配: ${sel})`);
        return true;
      }
    } catch (_) { /* skip */ }
  }
  return false;
}

function findResultTable(heading) {
  console.log(`${TAG} [tracker] 在 heading 后查找结果表格...`);
  const container = heading.closest('.container, .card, .row, div') || document;
  const tables = container.querySelectorAll('table');
  console.log(`${TAG} [tracker] 容器内找到 ${tables.length} 个 table`);

  for (let i = 0; i < tables.length; i++) {
    const table = tables[i];
    const rows = table.querySelectorAll('tbody tr, tr');
    for (const row of rows) {
      const cells = row.querySelectorAll('td');
      if (cells.length >= 2) {
        const text = row.textContent?.trim() || '';
        if (text.length > 5) {
          console.log(`${TAG} [tracker] ✅ 在 table#${i} 中找到数据行 (${rows.length} 行)`);
          return table;
        }
      }
    }
  }

  // 兜底
  const fallback = document.querySelector('table');
  if (fallback) {
    console.log(`${TAG} [tracker] 兜底: 使用页面上第一个 table`);
  }
  return fallback;
}

function scrapeResultTable(table) {
  console.log(`${TAG} [tracker] 开始抓取表格数据...`);
  const fields = [];
  const rows = table.querySelectorAll('tbody tr, tr');
  console.log(`${TAG} [tracker] 表格共 ${rows.length} 行`);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const cells = row.querySelectorAll('td');

    if (cells.length === 2) {
      const key = (cells[0].textContent || '').trim().replace(/[:\s]+$/, '');
      const value = (cells[1].textContent || '').trim();
      if (key && key.length < 200) {
        fields.push({ key, value });
        console.log(`${TAG} [tracker] 行#${i}: "${key}" = "${value}"`);
      }
    } else if (cells.length > 2) {
      const rowData = [];
      cells.forEach(cell => rowData.push((cell.textContent || '').trim()));
      if (rowData.some(c => c.length > 0)) {
        fields.push({ row: rowData });
        console.log(`${TAG} [tracker] 行#${i}: 多列数据 [${rowData.join(' | ')}]`);
      }
    }
  }

  console.log(`${TAG} [tracker] ✅ 抓取完成: ${fields.length} 个字段`);
  return {
    url: location.href,
    title: document.title,
    heading: TRACKER_SELECTORS.resultHeadingText,
    scrapedAt: formatTime(new Date()),
    fields,
    fieldCount: fields.length
  };
}

async function waitAndScrapeResults(runId, timeoutMs = 120000) {
  console.log(`${TAG} [tracker] ====== 等待跟踪结果, timeout=${timeoutMs}ms ======`);
  await reportProgress(runId, "WAITING_RESULTS", "RUNNING", "等待跟踪结果加载...");

  const start = Date.now();
  let stableCount = 0;
  let headingNoDataCount = 0;  // 标题存在但无数据的连续次数
  let lastBodyLen = (document.body?.innerText || '').length;
  console.log(`${TAG} [tracker] 初始页面长度: ${lastBodyLen} 字符`);

  while (Date.now() - start < timeoutMs) {
    if (await isCancelled()) throw new Error("已取消");

    const elapsed = ((Date.now() - start) / 1000).toFixed(1);

    // 检查是否还在加载中
    if (isPageLoading()) {
      console.log(`${TAG} [tracker] [${elapsed}s] 页面加载中，等待...`);
      stableCount = 0;
      headingNoDataCount = 0;
      await sleep(1000);
      continue;
    }

    // 检测服务端错误页面（TIMEOUT / 500 / 503 等）
    const bodyText = (document.body?.innerText || '').toLowerCase();
    const matchedError = TRACKER_SELECTORS.errorTexts.find(t =>
      bodyText.includes(t.toLowerCase()));
    if (matchedError) {
      console.log(`${TAG} [tracker] ⚠️ 服务端错误: 页面包含 "${matchedError}"`);
      await reportProgress(runId, "SERVER_ERROR", "RUNNING",
        `服务端返回错误 (匹配: "${matchedError}")`);
      console.log(`${TAG} ═══ 采集流程结束 — 状态: 服务端错误 — "${matchedError}" ═══`);
      return { hasResults: false, error: `server_error: ${matchedError}` };
    }

    // 检测是否有结果
    const heading = findResultHeading();
    if (heading) {
      const table = findResultTable(heading);
      if (table) {
        console.log(`${TAG} [tracker] [${elapsed}s] 表格就绪，开始采集数据`);
        const data = scrapeResultTable(table);
        // 二次确认：真的有数据字段
        if (data.fieldCount > 0) {
          console.log(`${TAG} [tracker] ✅ 采集完成: ${data.fieldCount} 条字段 (总耗时 ${elapsed}s)`);
          await reportProgress(runId, "RESULTS_FOUND", "RUNNING",
            `采集到 ${data.fieldCount} 条字段`, { fieldCount: data.fieldCount });
          console.log(`${TAG} ═══ 采集流程结束 — 状态: 有结果 — ${data.fieldCount} 条字段 ═══`);
          return { hasResults: true, data };
        }
      }
      // 标题存在但没有数据表格或字段为空
      headingNoDataCount++;
      console.log(`${TAG} [tracker] [${elapsed}s] 标题存在但无数据 (连续${headingNoDataCount}次)`);
    } else {
      headingNoDataCount = 0;
    }

    // 检测页面内容是否稳定
    const currentLen = (document.body?.innerText || '').length;
    if (currentLen === lastBodyLen) {
      stableCount++;
      if (stableCount <= 3 || stableCount % 3 === 0) {
        console.log(`${TAG} [tracker] [${elapsed}s] 页面稳定 (stableCount=${stableCount}), 长度=${currentLen}`);
      }

      // 情况1：无标题 + 页面稳定 → 无结果
      if (!heading && stableCount >= 5) {
        console.log(`${TAG} [tracker] ⚠️ 无结果: 页面稳定 ${stableCount}s 且无 Shipment Results 标题`);
        await reportProgress(runId, "NO_RESULTS", "RUNNING", "无跟踪结果 (无标题)");
        console.log(`${TAG} ═══ 采集流程结束 — 状态: 无结果 (无标题) ═══`);
        return { hasResults: false };
      }

      // 情况2：有标题但连续无数据 → 无结果
      if (heading && headingNoDataCount >= 3) {
        const bodyText = (document.body?.innerText || '').toLowerCase();
        const matchedText = TRACKER_SELECTORS.noResultTexts.find(t =>
          bodyText.includes(t.toLowerCase()));
        if (matchedText) {
          console.log(`${TAG} [tracker] ⚠️ 无结果: 页面包含 "${matchedText}"`);
        } else {
          console.log(`${TAG} [tracker] ⚠️ 无结果: 标题存在但无数据表格 (无结果关键词也未匹配)`);
        }
        await reportProgress(runId, "NO_RESULTS", "RUNNING",
          matchedText ? `无跟踪结果 (匹配: "${matchedText}")` : "无跟踪结果 (无数据)");
        console.log(`${TAG} ═══ 采集流程结束 — 状态: 无结果 ${matchedText ? `(匹配: "${matchedText}")` : '(无数据)'} ═══`);
        return { hasResults: false };
      }
    } else {
      if (stableCount > 0) {
        console.log(`${TAG} [tracker] [${elapsed}s] 页面内容变化: ${lastBodyLen} → ${currentLen} (重置)`);
      }
      stableCount = 0;
      headingNoDataCount = 0;
      lastBodyLen = currentLen;
    }

    await sleep(1000);
  }

  console.error(`${TAG} [tracker] ❌ 等待跟踪结果超时 (${(timeoutMs / 1000).toFixed(0)}s)`);
  throw new Error("等待跟踪结果超时");
}

// ==================== 诊断 ====================

function dumpPageStructure() {
  const info = {
    url: location.href,
    title: document.title,
    bodyTextPreview: (document.body?.innerText || '').substring(0, 3000),
    selects: [],
    inputs: [],
    buttons: [],
    headings: [],
    tables: [],
  };

  document.querySelectorAll('select').forEach(el => {
    info.selects.push({
      id: el.id, name: el.name, className: el.className,
      visible: el.offsetParent !== null,
      options: Array.from(el.querySelectorAll('option')).map(o => ({
        text: o.textContent?.trim(), value: o.value
      }))
    });
  });

  document.querySelectorAll('input').forEach(el => {
    info.inputs.push({
      id: el.id, name: el.name, type: el.type,
      placeholder: el.placeholder, className: el.className,
      visible: el.offsetParent !== null
    });
  });

  document.querySelectorAll('button, input[type="submit"], input[type="button"]').forEach(el => {
    info.buttons.push({
      id: el.id, name: el.name,
      text: (el.textContent || el.value || '').trim().substring(0, 50),
      className: el.className, tag: el.tagName,
      visible: el.offsetParent !== null
    });
  });

  document.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(el => {
    info.headings.push({ tag: el.tagName, text: el.textContent?.trim().substring(0, 100) });
  });

  document.querySelectorAll('table').forEach(el => {
    const headerTexts = Array.from(el.querySelectorAll('thead th, thead td')).map(h => h.textContent?.trim());
    const rowCount = el.querySelectorAll('tbody tr, tr').length;
    info.tables.push({ headers: headerTexts, rowCount, className: el.className, visible: el.offsetParent !== null });
  });

  return info;
}

// 支持手动触发：document.dispatchEvent(new Event('dump-tracking-page'))
document.addEventListener('dump-tracking-page', () => {
  console.log(`${TAG} === 页面结构诊断 (手动) ===`);
  console.log(JSON.stringify(dumpPageStructure(), null, 2));
});

// ==================== 页面操作分发 ====================

async function performPageAction(action, params) {
  console.log(`${TAG} ── 执行操作: ${action} ──`, params || '');

  switch (action) {
    case "SEARCH_TRACKING":
      return await executeSearch(params.trackingNumber, params.runId);

    case "SEARCH_ON_TRACKER":
      return await searchOnTracker(params.trackingNumber, params.runId);

    case "WAIT_FOR_READY":
      if (location.href.includes('/tracker')) {
        await waitForTrackerReady();
      } else {
        await waitForReady();
      }
      console.log(`${TAG} ═══ WAIT_FOR_READY 流程结束 — 状态: OK ═══`);
      return { ready: true, url: location.href, title: document.title };

    case "WAIT_AND_SCRAPE":
      return await waitAndScrapeResults(params.runId, params.timeoutMs || 60000);

    case "DUMP_PAGE":
      console.log(`${TAG} ═══ DUMP_PAGE 流程结束 ═══`);
      return dumpPageStructure();

    default:
      console.warn(`${TAG} 未知操作: ${action}`);
      console.log(`${TAG} ═══ 未知操作流程结束: ${action} ═══`);
      return { action, result: "unknown_action" };
  }
}

// ==================== 工具函数 ====================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
