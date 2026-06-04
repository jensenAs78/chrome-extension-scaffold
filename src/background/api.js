import { API_BASE_URL, API_APP_KEY, API_APP_SECRET, UPLOAD_CONFIG } from "../shared/constants.js";
import { loadConfig } from "./storage.js";

/**
 * 通用 API 请求封装
 *
 * 自动从 storage 配置中读取 APP_KEY / APP_SECRET 作为请求头鉴权，
 * 配置未设置时回退到 constants.js 中的默认值。
 *
 * @param {string}  endpoint - 接口路径（相对于 BASE_URL）
 * @param {object}  [options={}] - fetch 选项（method, body, headers 等）
 * @returns {Promise<any>} 解析后的响应数据
 */
export async function apiRequest(endpoint, options = {}) {
  const config = await loadApiConfig();
  const appKey = config.apiAppKey || API_APP_KEY;
  const appSecret = config.apiAppSecret || API_APP_SECRET;

  const url = `${API_BASE_URL}${endpoint}`;
  const headers = {
    "Content-Type": "application/json",
    "APP_KEY": appKey,
    "APP_SECRET": appSecret,
    ...options.headers
  };

  const fetchOptions = {
    ...options,
    headers
  };

  let response;
  try {
    response = await fetch(url, fetchOptions);
  } catch (networkError) {
    throw new Error(`网络请求失败: ${networkError.message}`);
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(`API 请求失败 [${response.status}]: ${errorText || response.statusText}`);
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return await response.json();
  }

  return await response.text();
}

/**
 * 获取马士基清关行待处理交付单提单号列表
 *
 * 返回结构: { code: "200", message: "处理成功", data: ["111", "222"] }
 *
 * @returns {Promise<string[]>} 提单号数组
 */
export async function getMaerskCustomsBrokerBillOfLadingCodeList() {
  const result = await apiRequest(
    "/zoy/internal/api/scm/product-purchases-delivery-order/maersk-customs-broker-bill-of-lading-code-list"
  );

  if (String(result.code) !== "200") {
    throw new Error(`API 业务异常 [${result.code}]: ${result.message || "未知错误"}`);
  }

  return Array.isArray(result.data) ? result.data : [];
}

/**
 * 获取 OSS 上传签名
 *
 * @param {File}   file - 要上传的文件对象
 * @param {object} [uploadConfig] - 上传配置，未传时使用 UPLOAD_CONFIG 默认值
 * @returns {Promise<object>} 签名响应数据（含 uploadUrl 等字段）
 */
export async function getOssUploadSignature(file, uploadConfig) {
  const cfg = { ...UPLOAD_CONFIG, ...uploadConfig };

  const result = await apiRequest("/zoy/anonymous/sts/oss", {
    method: "POST",
    body: JSON.stringify({
      durationSeconds: cfg.durationSeconds,
      roleArn: cfg.roleArn,
      roleSessionName: cfg.roleSessionName,
      businessType: cfg.businessType,
      originName: file.name,
      contentType: file.type,
      businessId: cfg.businessId,
      fixFileName: true
    })
  });

  if (String(result.code) !== "200") {
    throw new Error(`OSS 签名获取失败 [${result.code}]: ${result.message || "未知错误"}`);
  }

  return result.data;
}

/**
 * 上传文件到 OSS
 *
 * @param {string} signedUrl - getOssUploadSignature 返回的上传 URL
 * @param {File}   file - 要上传的文件对象
 * @returns {Promise<Response>} fetch 响应
 */
export async function uploadToOss(signedUrl, file) {
  const response = await fetch(signedUrl, {
    method: "PUT",
    headers: {
      "Content-Type": file.type || "application/octet-stream"
    },
    body: file
  });

  if (!response.ok) {
    throw new Error(`OSS 上传失败 [${response.status}]: ${response.statusText}`);
  }

  return response;
}

/**
 * 文件导入通知
 *
 * @param {object} params
 * @param {string} params.businessType - 业务类型
 * @param {string} params.fileName - 文件名
 * @param {string} params.filePath - OSS 签名接口返回的文件路径
 * @returns {Promise<object>} 响应数据
 */
export async function notifyDataImport({ businessType, fileName, filePath }) {
  const result = await apiRequest("/datahub/internal/api/functions/data-import-record", {
    method: "POST",
    body: JSON.stringify({
      businessType,
      sourceFile: {
        name: fileName,
        path: filePath
      }
    })
  });

  if (String(result.code) !== "200") {
    throw new Error(`文件导入通知失败 [${result.code}]: ${result.message || "未知错误"}`);
  }

  return result.data;
}

// ========== 内部工具 ==========

async function loadApiConfig() {
  try {
    return await loadConfig();
  } catch (_) {
    return {};
  }
}
