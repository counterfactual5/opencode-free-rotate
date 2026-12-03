// 纯工具层：token 估算 / 附件与视觉判断 / Retry-After 解析 / 脱敏 / XDG 路径。
// 不持有任何运行时状态，方便单独测试；setup 相关代码在 index.js。

// 粗略 token 估算：中日韩字符约 1.5 字符/token，其余约 4 字符/token。
export function countTokens(text) {
  if (!text) return 0
  let cjk = 0
  for (const ch of text) {
    const c = ch.codePointAt(0)
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff)) cjk++
  }
  return Math.ceil(cjk / 1.5 + (text.length - cjk) / 4)
}

// 图片/附件按真实数量级估算：3000 字符（约 750 token）远低于实际值，会把
// 大图请求放过小上下文窗口。取保守上限，宁可提前过滤也不超限。
const IMAGE_TOKEN_ESTIMATE = 4_000
const IMAGE_INPUT_TYPES = new Set(["image", "image_url", "input_image", "input_image_url"])
const TEXT_INPUT_TYPES = new Set(["text", "input_text", "output_text", "tool_call", "tool_result"])

const partMime = (part) =>
  String(part?.mime ?? part?.mime_type ?? part?.mimeType ?? part?.media_type ?? part?.mediaType ?? "").toLowerCase()

const partIsImage = (part) => {
  const type = String(part?.type ?? "").toLowerCase()
  if (IMAGE_INPUT_TYPES.has(type)) return true
  if (part?.image_url || part?.input_image) return true
  return partMime(part).startsWith("image/")
}

// 无法确认是纯文本的附件一律按需要视觉/多模态处理（fail closed）：
// - type:"file" + image/* 或未知 mime；
// - 音频/视频/文件引用等已知二进制字段；
// - 未知 type 但带附件载荷。
const partNeedsVision = (part) => {
  if (partIsImage(part)) return true
  const type = String(part?.type ?? "").toLowerCase()
  const mime = partMime(part)
  if (mime && !mime.startsWith("text/")) return true
  // 文件/附件：只有明确 text/* 才当作纯文本，其余（含 mime 缺失）按需要视觉处理。
  if (type === "file" || type === "attachment" || type === "input_file") return !mime.startsWith("text/")
  if (part?.input_audio || part?.audio || part?.input_video || part?.video) return true
  if (part?.file || part?.file_id || part?.fileId) return true
  if (type && !TEXT_INPUT_TYPES.has(type) && (part?.url || part?.data || part?.filename || part?.name)) return true
  return false
}

export function estimateTokens(messages) {
  let text = ""
  let attachmentTokens = 0
  for (const msg of messages ?? []) {
    const parts = Array.isArray(msg?.content) ? msg.content : typeof msg?.content === "string" ? [{ type: "text", text: msg.content }] : []
    for (const p of parts) {
      if (typeof p === "string") text += p
      else if (p && typeof p === "object") {
        if (typeof p.text === "string") text += p.text
        if (partNeedsVision(p)) attachmentTokens += IMAGE_TOKEN_ESTIMATE
      }
    }
    if (typeof msg?.tool_calls === "string") text += msg.tool_calls
  }
  return countTokens(text) + attachmentTokens
}

export const messageHasImage = (messages) => {
  if (!Array.isArray(messages)) return false
  for (const msg of messages) {
    const parts = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [msg.content] : []
    for (const p of parts) {
      if (p && typeof p === "object" && partNeedsVision(p)) return true
    }
  }
  return false
}

export const nextUtcMidnight = (t = Date.now()) => {
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

export function parseRetryAfter(value) {
  if (!value) return undefined
  const secs = Number(value)
  if (Number.isFinite(secs) && secs > 0) return Date.now() + secs * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) && at > Date.now() ? at : undefined
}

// 重试事件里的 Retry-After 可能是数字、字符串、headers 对象或普通对象。
export function errorRetryAfter(error) {
  if (!error) return undefined
  const direct = error.retryAfter ?? error.retry_after
  if (direct !== undefined && direct !== null) return parseRetryAfter(direct)
  const headers = error.headers
  if (!headers) return undefined
  if (typeof headers.get === "function") return parseRetryAfter(headers.get("retry-after"))
  if (typeof headers["retry-after"] !== "undefined") return parseRetryAfter(headers["retry-after"])
  return undefined
}

import path from "path"

// XDG 目录必须是绝对路径；相对值按规范忽略，避免把状态写进当前工作目录。
export function resolveXdg(value, fallback) {
  return typeof value === "string" && path.isAbsolute(value) ? value : fallback
}

// 日志脱敏：错误信息可能带出 Authorization/key/token，写盘前统一替换并截断。
export function redactSecrets(value) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/\b(api[_-]?key|token|secret|password|authorization)(\s*[=:]\s*)[^\s,;"']+/gi, "$1$2[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .slice(0, 500)
}
