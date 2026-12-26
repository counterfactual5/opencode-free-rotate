import fs from "fs"
import os from "os"
import path from "path"

// 极简免费轮换：免费池不再写死在配置里，运行时从 OpenCode 模型目录（ctx.model.list()）过滤。
// 保留：视觉过滤、上下文过滤、会话粘性、失败冷却 + 换模型、gzip 请求体解压。
// Responses 全量请求（input）同样计入视觉/上下文过滤；状态性请求
// （previous_response_id/conversation）一律显式短路：插件无法确认原始连接，
// 历史不可重建，绝不删 ID 发 delta，也绝不转发给未经确认的上游。
// 可选配置：项目 .opencode/free-rotate.json 或 ~/.config/opencode/free-rotate.json，
// 只读 autoModelID / shortCooldownMs / freeLimitCooldownMs / retryDelayMs /
// contextReserve / catalogTtlMs / exclude / unavailableCooldownMs；tiers 等旧字段忽略。
// 只有一种路由策略（健康感知轮询）；prefer 只是同健康档内的排序提示。
const DEFAULTS = {
  autoModelID: "free-rotate",
  // 可选：多个虚拟别名共享同一个免费池，各自声明不同的上下文/输出上限。
  // 每个条目：{ id: "free-rotate-200k", context: 200_000 }
  // 不填 aliases 时自动从 autoModelID 生成单条默认值。
  aliases: [],
  // 可选：虚拟模型所属的 provider 名（taskfit 同款模式）。
  // 空字符串 = 沿用旧行为（注册在 opencode provider 下）。
  // 非空 = 通过 ctx.provider.transform 创建独立 provider，请求在 hook 里
  // 拦截后重定向到 opencode 聚合器的 endpoint。
  providerID: "",
  shortCooldownMs: 5 * 60_000,
  freeLimitCooldownMs: 60 * 60_000,
  retryDelayMs: 300,
  contextReserve: 32_000,
  catalogTtlMs: 60_000,
  prefer: [],
  // 内部重试：可重试失败在 http.response 钩子内换下一个免费模型重发，
  // 宿主只看到最终结果（详见 README "Internal retry"）。
  internalRetry: true,
  exclude: [],
  unavailableCooldownMs: 30 * 60_000,
}

// 只有有证据支持的错误文本才被当作模型级故障：不从泛化状态码或
// 未文档化错误码推断；只对明确的 "Model is unavailable" 以及实测到的
// "Model <id> has been deprecated. Use <id> instead."（410）消息生效。
export function classifyProviderError(value) {
  if (typeof value === "string") {
    try {
      return classifyProviderError(JSON.parse(value))
    } catch {}
    const text = value.trim()
    const unavailable = /^(?:Upstream request failed:\s*)?Model is unavailable[.!]?$/i.test(text)
    const deprecated = /^(?:Upstream request failed:\s*)?Model\s+.+?\s+has been deprecated(?:\.\s*Use\s+.+?\s+instead)?\.?$/i.test(text)
    return unavailable || deprecated ? "model-unavailable" : "unknown"
  }
  if (!value || typeof value !== "object") return "unknown"
  for (const message of [value.error?.message, value.message]) {
    if (typeof message === "string" && classifyProviderError(message) === "model-unavailable") {
      return "model-unavailable"
    }
  }
  return "unknown"
}

// Recognize the provider's explicit "prompt is too long" family. The host's
// overflow recovery (compaction + one retry) keys off these messages, so they
// must not be treated as a broken model.
export function isContextOverflow(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "")
  return /context[_ ]length[_ ]exceeded|maximum context length|context length (?:is|exceeded)|input_too_large|prompt is too long|too many tokens|reduce the length of the messages|exceeds the context window|context window (?:is|exceeded)/i.test(
    text,
  )
}

const EFFORT_KEYS = ["reasoningEffort", "reasoning_effort"]
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
const UNSUPPORTED_STOPWORDS = new Set([
  "and", "are", "for", "is", "model", "not", "on", "or", "parameter", "parameters",
  "request", "supported", "the", "this", "to", "unsupported", "value", "with",
])

const requestParamName = (value) => {
  const name = String(value ?? "").trim().replace(/^[`'"“”‘’\s]+|[`'"“”‘’\s.:;,]+$/g, "")
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) ? name : ""
}

// 解析上游 400 响应里的 "Unsupported parameter(s)" 名单。名字可能被反引号
// 或单/双引号包裹，也可能直接以逗号分隔；只接受形如请求参数名的 token。
export function parseUnsupportedParams(value) {
  const texts = []
  const collect = (v) => {
    if (typeof v === "string") {
      try {
        const parsed = JSON.parse(v)
        if (parsed && typeof parsed === "object") return collect(parsed)
      } catch {}
      texts.push(v)
      return
    }
    if (!v || typeof v !== "object") return
    let found = false
    for (const message of [v.error?.message, v.message]) {
      if (typeof message === "string") {
        texts.push(message)
        found = true
      }
    }
    if (!found) texts.push(JSON.stringify(v))
  }
  collect(value)
  const params = new Set()
  const marker = /Unsupported parameter(?:\(s\)|s)?\s*:?\s*([^\n\r]*)/gi
  for (const text of texts) {
    for (const match of text.matchAll(marker)) {
      const segment = match[1] ?? ""
      const wrapped = /[`'"“”‘’]([^`'"“”‘’]+)[`'"“”‘’]/g
      for (const w of segment.matchAll(wrapped)) {
        for (const token of String(w[1]).split(/[,;]|\band\b/i)) {
          const name = requestParamName(token)
          if (name) params.add(name)
        }
      }
      const remaining = segment.replace(wrapped, ",")
      for (const part of remaining.split(/[,;]|\band\b/i)) {
        const token = part.trim().split(/\s+/)[0]
        const name = requestParamName(token)
        if (name && !UNSUPPORTED_STOPWORDS.has(name.toLowerCase())) params.add(name)
      }
    }
  }
  return [...params]
}

// 变体 id 不匹配时按强度就近查找：优先更强的级别，再退到更弱的级别。
// 对 none 而言，向上找到的第一个档位就是目标模型的最轻档（deepseek → low，
// muse-ember → minimal）；只有自身提供 none 的模型（hy4、nemotron-super-vl）
// 才会真正关掉思考。这是模型能力的边界，不是映射规则能改变的。
const nearestVariant = (ids, requested) => {
  const want = EFFORT_ORDER.indexOf(requested)
  if (want >= 0) {
    for (let d = 1; d < EFFORT_ORDER.length; d++) {
      const up = EFFORT_ORDER[want + d]
      const down = EFFORT_ORDER[want - d]
      if (up && ids.includes(up)) return up
      if (down && ids.includes(down)) return down
    }
  }
  return ids[0] ?? null
}

// 目标变体应写入的 effort 值：优先取变体 settings 里声明的值，否则用变体 id 本身。
const variantEffort = (settings, chosen) =>
  EFFORT_KEYS.map((k) => settings[k]).find((v) => typeof v === "string" && v)
  ?? (EFFORT_ORDER.includes(chosen) ? chosen : null)

// 只改写请求体里已经存在的 effort 槽位，绝不新增：
// - Chat Completions：reasoningEffort / reasoning_effort
// - Responses：reasoning.effort
// 其余变体 settings（reasoningSummary、include 等）一律不拷贝：它们是 provider 选项名，
// 不是线上字段，拷进请求体会被上游或协议直接拒绝。
const remapEffort = (body, value, rejected = new Set()) => {
  let touched = false
  for (const k of EFFORT_KEYS) {
    // A parameter this model already rejected must stay absent: remapping must
    // never silently reintroduce it on the next request.
    if (rejected.has(k) || typeof body[k] !== "string") continue
    body[k] = value
    touched = true
  }
  if (!rejected.has("reasoning") && !rejected.has("reasoning.effort")) {
    const reasoning = body.reasoning
    if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) && typeof reasoning.effort === "string") {
      reasoning.effort = value
      touched = true
    }
  }
  return touched
}

// 跨协议历史清洗：assistant 历史里顶层的 reasoning_details 是上一个模型/协议
// 签发的字段，换模型重发会被上游直接拒绝（实测：messages[N].reasoning_details:
// "cannot preserve this message field across protocols; stateful assistant
// history requires matching provider_metadata"）。宿主只看到虚拟模型名，真正的
// 换模型（含内部重试）只发生在插件里，宿主的换模型元数据清理不会触发，因此
// 必须在这里清。
// 规则刻意最小化（copy-on-write、幂等）：
// - 只处理 Chat Completions 形状（body.messages 为数组）；Responses 的
//   body.input（含其中的 reasoning 项）一律不碰；
// - 只动 role === "assistant" 的条目，且只删顶层 reasoning_details 一个键；
// - reasoning_content / reasoning_opaque / provider_metadata / content /
//   tool_calls 等其余字段、user/tool/system 消息、嵌套对象里的同名字段全部
//   原样保留（未被事故点名的一律不动）；
// - 没有该字段时完全 no-op（不新建数组、不换引用），重复调用稳定收敛。
// 返回被清洗的条目数（0 = 没有改动）。
export function sanitizeAssistantHistory(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return 0
  if (Array.isArray(body.input) || typeof body.input === "string") return 0
  if (!Array.isArray(body.messages)) return 0
  let cleaned = null
  let count = 0
  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i]
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.role !== "assistant") continue
    if (!Object.prototype.hasOwnProperty.call(msg, "reasoning_details")) continue
    if (!cleaned) cleaned = [...body.messages]
    const clone = { ...msg }
    delete clone.reasoning_details
    cleaned[i] = clone
    count++
  }
  if (cleaned) body.messages = cleaned
  return count
}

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
// 图片估算：宿主把图片规范到最大 2000×2000，最坏 ≈ 5333 token（像素/750）；
// 常数取略高于上界。媒体 token 的计费驱动是像素/页数/秒数，不是字节数。
const IMAGE_TOKEN_ESTIMATE = 5_500
const PDF_PAGE_TOKENS = 2_500
const MEDIA_MIN_TOKENS = 4_000
const BASE64_BYTES_PER_CHAR = 0.75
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

const partNeedsVision = (part) => {
  if (partIsImage(part)) return true
  const type = String(part?.type ?? "").toLowerCase()
  // 用完整解析的 mime（含嵌套 file 对象、data URL、扩展名推断）：文本附件不需要视觉，
  // 不能因为类型只写在 data URL 里就被当成未知二进制。
  const mime = partMimeOf(part)
  if (mime && !mime.startsWith("text/")) return true
  // 文件/附件：只有明确 text/* 才当作纯文本，其余（含 mime 缺失）按需要视觉处理。
  if (type === "file" || type === "attachment" || type === "input_file") return !mime.startsWith("text/")
  if (part?.input_audio || part?.audio || part?.input_video || part?.video) return true
  if (part?.file || part?.file_id || part?.fileId) return true
  if (type && !TEXT_INPUT_TYPES.has(type) && (part?.url || part?.data || part?.filename || part?.name)) return true
  return false
}

// data:image/png;base64,… → image/png
const dataUrlMime = (s) => {
  if (typeof s !== "string") return ""
  const m = /^data:([^;,]+)[;,]/i.exec(s)
  return m ? m[1].toLowerCase() : ""
}
// OpenAI 兼容形状：Chat 为 {type:"file", file:{filename, file_data}}，
// Responses 为 {type:"input_file", filename, file_data}；两者都归一到这里取载荷与文件名。
const partFile = (part) => (part && typeof part === "object" ? part.file ?? part.input_file ?? part.document ?? null : null)
const partName = (part) => {
  const f = partFile(part)
  const name = part?.filename ?? part?.name ?? f?.filename ?? f?.name
  if (typeof name === "string" && name) return name
  // URL 形式的来源先去掉查询串/片段，避免把 ?sig=…/abc 的最后一段当成文件名。
  const clean = String(f?.url ?? f?.file_id ?? part?.url ?? part?.file_id ?? "").split(/[?#]/)[0]
  const m = /([^/\\]+)$/.exec(clean)
  return m ? m[1] : ""
}
// 通用二进制 MIME 不携带类型信息：此时按扩展名推断，否则 x.pdf 会被当成未知二进制走视觉闸门。
const GENERIC_MIME = new Set(["", "application/octet-stream", "application/binary", "application/x-download", "application/download"])
const EXT_MIME = [
  [/\.pdf$/i, "application/pdf"],
  [/\.(mp3|wav|m4a|ogg|flac|aac|opus|weba)$/i, "audio/mpeg"],
  [/\.(mp4|mov|webm|mkv|avi|m4v)$/i, "video/mp4"],
]
const partMimeOf = (part) => {
  const f = partFile(part)
  const declared = partMime(part) || partMime(f) || dataUrlMime(f?.file_data ?? part?.file_data)
  if (declared && !GENERIC_MIME.has(declared.toLowerCase())) return declared
  const name = partName(part).toLowerCase()
  for (const [re, mime] of EXT_MIME) if (re.test(name)) return mime
  return declared
}
// 部件携带的媒体类型：image / pdf / audio / video；无法确认是纯文本的其它二进制一律
// 归为 document（按需要视觉处理，fail closed）；纯文本返回 null。
const partMedia = (part) => {
  if (!part || typeof part !== "object") return null
  if (partIsImage(part)) return "image"
  const type = String(part?.type ?? "").toLowerCase()
  const mime = partMimeOf(part)
  if (mime === "application/pdf" || type === "pdf") return "pdf"
  if (mime.startsWith("audio/") || type === "input_audio" || part?.input_audio || part?.audio) return "audio"
  if (mime.startsWith("video/") || type === "input_video" || part?.input_video || part?.video) return "video"
  return partNeedsVision(part) ? "document" : null
}
// 载荷的 base64 字符数（图片 data URL、文件 file_data、音频 data 等）。
const payloadChars = (part) => {
  const f = partFile(part)
  for (const v of [f?.file_data, part?.file_data, f?.data, part?.data, part?.input_audio?.data, part?.image_url?.url, part?.video?.url, f?.url]) {
    if (typeof v === "string" && v.length > 100) return v.length
  }
  return 0
}
// 尽力从 PDF 载荷里取页数。只认页树对象（/Type /Pages … /Count N）——书签 /Outlines
// 也有 /Count，不能当页数；再用未压缩的页对象数量（/Type /Page）作第二信号。
// 对象流被压缩时两者都取不到，按 ~20KB/页保守折算。最多按 1000 页计（每页 ≈ 2500 token）。
const pdfPages = (data) => {
  let buf
  try {
    buf = Buffer.from(String(data ?? "").replace(/^data:[^;,]*;base64,/, ""), "base64")
  } catch {
    return 0
  }
  if (!buf.length) return 0
  let pages = 0
  const scan = (text) => {
    const tree = /\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages\b/g
    let m
    while ((m = tree.exec(text))) pages = Math.max(pages, Number(m[1] ?? m[2]))
    const leaf = text.match(/\/Type\s*\/Page(?!s)\b/g)
    if (leaf) pages = Math.max(pages, leaf.length)
  }
  if (buf.length <= 262_144) scan(buf.toString("latin1"))
  else {
    scan(buf.subarray(0, 65536).toString("latin1"))
    scan(buf.subarray(buf.length - 65536).toString("latin1"))
  }
  if (pages > 0) return Math.min(pages, 1000)
  return Math.min(Math.ceil(buf.length / 20_000), 1000)
}
// 按类型估算一个附件的 token：图片/未知二进制按上界常数；PDF 按页数；
// 音频 ≈ bytes/512（128kbps × 32 token/秒），视频 ≈ bytes/3000（1.2MB/s × 300 token/秒），
// 高码率会被高估——方向安全。估算取向取"温和偏大"：估大只是绕开一个塞得下的模型，
// 估小才会触发供应商拒绝和压缩弯路。
const partTokens = (part, media, degradable = false) => {
  // degradable：该附件将被替换成一条说明（没有支持它的模型），窗口过滤按降级后的尺寸算。
  if (degradable && PREFERRED_MEDIA.includes(media)) return 0
  const bytes = payloadChars(part) * BASE64_BYTES_PER_CHAR
  switch (media) {
    case "image":
    case "document":
      return IMAGE_TOKEN_ESTIMATE
    case "pdf": {
      const f = partFile(part)
      return Math.max(IMAGE_TOKEN_ESTIMATE, pdfPages(f?.file_data ?? part?.file_data ?? f?.data ?? part?.data) * PDF_PAGE_TOKENS)
    }
    case "audio":
      return Math.max(MEDIA_MIN_TOKENS, Math.round(bytes / 512))
    case "video":
      return Math.max(MEDIA_MIN_TOKENS, Math.round(bytes / 3000))
    default:
      return 0
  }
}
// 请求的媒体摘要：image 是硬闸门；pdf/audio/video 是"能力优先"（有支持的模型就只在
// 它们里选，没有才降级）；document 按需要视觉处理。
const newMedia = () => ({ image: false, pdf: 0, audio: 0, video: 0, document: 0 })
const noteMedia = (summary, part) => {
  const m = partMedia(part)
  if (!m) return
  if (m === "image") summary.image = true
  else summary[m] = (summary[m] ?? 0) + 1
}
const PREFERRED_MEDIA = ["pdf", "audio", "video"]
const mediaLabel = (media) => {
  const labels = []
  if (media.image) labels.push("image")
  if (media.document > 0) labels.push("document")
  for (const t of PREFERRED_MEDIA) if (media[t] > 0) labels.push(t)
  return labels.length ? labels.join(",") : "text"
}
// 降级说明：目标模型不支持某类附件时，把该部件替换成一条可执行的说明——模型知道
// 有个文件读不了、该用工具去读；附件内容本身不进日志。
const mediaNote = (name, type) =>
  `NOTE: Attachment "${name || "attachment"}" was omitted because the selected model does not accept ${type} input. ` +
  `If its contents matter, open the file with the read tool or a shell command; otherwise tell the user it could not be read inline.`
// 把 body 里属于 missing 类型的附件部件替换成说明；返回被替换的 "type:name" 列表（只进日志）。
const degradeMedia = (body, missing, isResponses) => {
  const files = []
  const replace = (p) => {
    const type = partMedia(p)
    if (!missing.includes(type)) return p
    files.push(`${type}:${partName(p) || "?"}`)
    return isResponses ? { type: "input_text", text: mediaNote(partName(p), type) } : { type: "text", text: mediaNote(partName(p), type) }
  }
  const items = isResponses ? (Array.isArray(body.input) ? body.input : []) : Array.isArray(body.messages) ? body.messages : []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!item || typeof item !== "object") continue
    if (Array.isArray(item.content)) item.content = item.content.map((p) => (p && typeof p === "object" ? replace(p) : p))
    else if (isResponses && missing.includes(partMedia(item))) items[i] = replace(item) // Responses 的裸 content part
  }
  return files
}

export function estimateTokens(messages, { degradable = false } = {}) {
  let text = ""
  let attachmentTokens = 0
  for (const msg of messages ?? []) {
    const parts = Array.isArray(msg?.content) ? msg.content : msg?.content != null ? [msg.content] : []
    for (const p of parts) {
      if (typeof p === "string") text += p
      else if (p && typeof p === "object") {
        if (partNeedsVision(p)) {
          // Do not count encoded attachment data as text as well as an image.
          if (typeof p.text === "string") text += p.text
          attachmentTokens += partTokens(p, partMedia(p), degradable)
        } else if (p.type === "text" || p.type === "input_text" || p.type === "output_text") {
          if (typeof p.text === "string") text += p.text
        } else {
          // Tool calls/results may contain nested objects or JSON argument strings.
          // Serialize once, including structural overhead, rather than counting both
          // their text field and the enclosing object.
          text += JSON.stringify(p)
        }
      }
    }
    if (typeof msg?.tool_calls === "string") text += msg.tool_calls
    else if (msg?.tool_calls != null) text += JSON.stringify(msg.tool_calls)
    if (msg?.function_call != null) text += typeof msg.function_call === "string" ? msg.function_call : JSON.stringify(msg.function_call)
  }
  return countTokens(text) + attachmentTokens
}


// Responses 请求（OpenAIResponses.fromRequest）：{input[], previous_response_id?}，
// 不是 Chat 的 {messages[]}。input 项可为 message（content[]）、裸 content part、
// function_call / function_call_output / reasoning 等；统一展开 part 后复用同一套
// partNeedsVision / estimateTokens，避免两套口径漂移。
const responseParts = (input) => {
  const parts = []
  if (typeof input === "string") {
    parts.push({ type: "input_text", text: input })
    return parts
  }
  if (!Array.isArray(input)) return parts
  for (const item of input) {
    if (typeof item === "string") {
      parts.push({ type: "input_text", text: item })
      continue
    }
    if (!item || typeof item !== "object") continue
    if (Array.isArray(item.content)) {
      for (const p of item.content) parts.push(typeof p === "string" ? { type: "input_text", text: p } : p)
    } else if (typeof item.content === "string") {
      parts.push({ type: "input_text", text: item.content })
    } else if (Array.isArray(item.output)) {
      for (const p of item.output) parts.push(typeof p === "string" ? { type: "output_text", text: p } : p)
    } else if (typeof item.output === "string") {
      parts.push({ type: "output_text", text: item.output })
    } else if (typeof item.arguments === "string") {
      // function_call 的 arguments 是 JSON 字符串参数，也要计入上下文。
      parts.push({ type: "tool_call", text: item.arguments })
    } else if (typeof item.text === "string" || item.type) {
      // 裸 content part（{type:"input_text"|"input_image", ...}）或 reasoning 项。
      parts.push(item)
    }
    if (typeof item.summary === "string") parts.push({ type: "reasoning", text: item.summary })
    else if (Array.isArray(item.summary)) parts.push({ type: "reasoning", text: JSON.stringify(item.summary) })
    if (typeof item.encrypted_content === "string") parts.push({ type: "reasoning", text: item.encrypted_content })
  }
  return parts
}

export function estimateResponsesTokens(input, { degradable = false } = {}) {
  let text = ""
  let attachmentTokens = 0
  for (const p of responseParts(input)) {
    if (typeof p === "string") text += p
    else if (p && typeof p === "object") {
      if (typeof p.text === "string") text += p.text
      const media = partMedia(p)
      attachmentTokens += partTokens(p, media, degradable)
      // 非媒体的载荷型部件（如文本 input_file）：按解码后的字节折算，不能当 0。
      if (!media && payloadChars(p)) attachmentTokens += Math.ceil((payloadChars(p) * BASE64_BYTES_PER_CHAR) / 4)
    }
  }
  return countTokens(text) + attachmentTokens
}


const messageMedia = (messages) => {
  const summary = newMedia()
  if (!Array.isArray(messages)) return summary
  for (const msg of messages) {
    const parts = Array.isArray(msg.content) ? msg.content : typeof msg.content === "string" ? [msg.content] : []
    for (const p of parts) if (p && typeof p === "object") noteMedia(summary, p)
  }
  return summary
}
const responsesMedia = (input) => {
  const summary = newMedia()
  for (const p of responseParts(input)) if (p && typeof p === "object") noteMedia(summary, p)
  return summary
}

// 状态性 Responses 请求（previous_response_id / conversation）一律显式短路：
// 插件无法确认该状态串由哪条原始连接、哪个模型签发，历史也无法从 delta 重建。
// 因此不做任何签发绑定（不读响应体、不记 issued），直接合成 400 短路。
// 合成响应带标记头，http.response 入口先行排除，避免它流经归因链污染
// 同 session/kind 的在途 pending（误冷却）。不能改用 throw：宿主 trigger 无 catch。
const BLOCKED_HEADER = "x-free-rotate-blocked"
const BLOCKED_CODE = "free_rotate_continuation_blocked"
// 插件合成的失败消息统一带此前缀；retry hook 据此识别并否决重试（见下）。
const SYNTHETIC_PREFIX = "free-rotate: "
const isSyntheticFailure = (error) => {
  const text = typeof error === "string" ? error : (error?.message ?? error?.body)
  return typeof text === "string" && text.startsWith(SYNTHETIC_PREFIX)
}
const isSyntheticBlocked = (res) => {
  try {
    return !!res?.headers?.get?.(BLOCKED_HEADER)
  } catch {
    return false
  }
}
const blockedResponse = () =>
  new Response(
    JSON.stringify({
      error: {
        message:
          SYNTHETIC_PREFIX + "stateful Responses requests (previous_response_id/conversation) are not forwarded: the issuing connection cannot be verified and history cannot be reconstructed from the delta.",
        type: "invalid_request_error",
        code: BLOCKED_CODE,
      },
    }),
    { status: 400, headers: { "content-type": "application/json", [BLOCKED_HEADER]: "responses-continuation" } },
  )

// 没有可用免费模型时的明确失败。此前这里保持虚拟模型名不动，请求照样发往上游，
// 上游只会回 "Model is unavailable"——容易被误读成"模型下线"，而真实原因是
// 免费池全部在冷却（或没有能服务该请求的模型）。现在由插件直接合成 400 短路，
// 带上原因分类与最早可重试时间；同样打标记头，http.response 入口会跳过归因。
const NO_MODEL_CODE = "free_rotate_no_free_model"
const reasonClass = (reason) => {
  const r = String(reason ?? "")
  if (/unavailable/i.test(r)) return "unavailable"
  if (/FreeUsageLimit|rate-limit|429/i.test(r)) return "rate-limited"
  if (/timeout|408/i.test(r)) return "timed out"
  if (/^(http-5|retry-)/i.test(r) || /internal|overloaded/i.test(r)) return "server-error"
  return "other"
}
// 措辞注意：宿主按消息文本给错误分类，含 "rate limit" 字样的 400 会被归成
// provider.rate-limit 并默认退避重试（实测白等一分多钟）。这里刻意不写该词，
// 让默认分类就是不可重试；retry hook 另有一道显式否决。
const REASON_LABEL = {
  "rate-limited": "at usage limit",
  unavailable: "unavailable",
  "server-error": "server errors",
  "timed out": "timed out",
  other: "cooling down",
}

// 把时间戳格式化为带时差的本地时间；offsetMinutes 可注入以便测试。
export function formatLocal(ms, offsetMinutes = -new Date().getTimezoneOffset()) {
  const d = new Date(ms + offsetMinutes * 60_000)
  const pad = (n) => String(n).padStart(2, "0")
  const sign = offsetMinutes >= 0 ? "+" : "-"
  const abs = Math.abs(offsetMinutes)
  const tz = `GMT${sign}${Math.floor(abs / 60)}${abs % 60 ? `:${pad(abs % 60)}` : ""}`
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} ${tz}`
}

// 只统计当前目录内的模型：已下架模型的陈旧冷却不应影响"最早可重试时间"。
export function summarizePool(models, cooldown, now = Date.now()) {
  const cooling = []
  for (const m of models ?? []) {
    const rec = cooldown?.get?.(m.id)
    if (rec?.until > now) cooling.push({ id: m.id, until: rec.until, reason: reasonClass(rec.reason) })
  }
  const counts = {}
  for (const c of cooling) counts[c.reason] = (counts[c.reason] ?? 0) + 1
  return {
    total: models?.length ?? 0,
    cooling,
    counts,
    earliest: cooling.length ? Math.min(...cooling.map((c) => c.until)) : null,
  }
}

const describeCounts = (counts) =>
  Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([reason, n]) => `${n} ${REASON_LABEL[reason] ?? reason}`)
    .join(", ")

export function noFreeModelMessage(summary, { kind, now = Date.now() } = {}) {
  const request = kind ? `${kind} request` : "request"
  const retry =
    summary.earliest !== null
      ? ` Earliest retry: ${formatLocal(summary.earliest)} (in ${Math.max(1, Math.ceil((summary.earliest - now) / 60_000))} min).`
      : ""
  const tail =
    kind === "compaction"
      ? " Session compaction could not run: retry after the cooldown, or temporarily switch this session to another model and run /compact."
      : " Retry after the cooldown, or switch this session to another model."
  const { total, cooling, earliest, counts } = summary
  let head
  if (total === 0) {
    head = `${SYNTHETIC_PREFIX}the free model catalog is empty or unavailable right now, so this ${request} was not sent.`
  } else if (cooling.length === total) {
    head = `${SYNTHETIC_PREFIX}all ${total} free models are temporarily unavailable for this ${request} (${describeCounts(counts)}).`
  } else if (cooling.length === 0) {
    head = `${SYNTHETIC_PREFIX}none of the ${total} free models can serve this ${request} (required context window or image support not met).`
  } else {
    const other = total - cooling.length
    head = `${SYNTHETIC_PREFIX}no eligible free model for this ${request}: ${cooling.length} of ${total} are cooling down (${describeCounts(counts)}); the other ${other} cannot serve it (context window or image support).`
  }
  const hint = cooling.length === 0 ? " Reduce the request size, or switch this session to another model." : tail
  return `${head}${retry}${hint} free-rotate never falls back to a paid model.`
}

const noFreeModelResponse = (message, earliest) =>
  new Response(
    JSON.stringify({
      error: {
        message,
        type: "invalid_request_error",
        code: NO_MODEL_CODE,
        ...(earliest !== null && earliest !== undefined ? { retry_at: new Date(earliest).toISOString() } : {}),
      },
    }),
    { status: 400, headers: { "content-type": "application/json", [BLOCKED_HEADER]: "no-free-model" } },
  )

// 状态性游标：previous_response_id（非空字符串）或 conversation（非空）。
const statefulCursor = (body) => {
  if (typeof body?.previous_response_id === "string" && body.previous_response_id) return "previous_response_id"
  if (body?.conversation !== undefined && body?.conversation !== null && body?.conversation !== "") return "conversation"
  return null
}

const nextUtcMidnight = (t = Date.now()) => {
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

function parseRetryAfter(value) {
  if (!value) return undefined
  const secs = Number(value)
  if (Number.isFinite(secs) && secs > 0) return Date.now() + secs * 1000
  const at = Date.parse(value)
  return Number.isFinite(at) && at > Date.now() ? at : undefined
}

// 重试事件里的 Retry-After 可能是数字、字符串、headers 对象或普通对象。
function errorRetryAfter(error) {
  if (!error) return undefined
  const direct = error.retryAfter ?? error.retry_after
  if (direct !== undefined && direct !== null) return parseRetryAfter(direct)
  const headers = error.headers
  if (!headers) return undefined
  if (typeof headers.get === "function") return parseRetryAfter(headers.get("retry-after"))
  if (typeof headers["retry-after"] !== "undefined") return parseRetryAfter(headers["retry-after"])
  return undefined
}

// ---- 卫生层：冷却跨重启持久化 + 会话内存清理 ----
// 单独文件，绝不触碰用户既有的 free-rotate.state.json。
const COOLDOWN_FILE = "free-rotate.cooldowns.json"
const ROUND_ROBIN_FILE = "free-rotate.round-robin.json"
// 日志上限：超过 1MB 截断保留最近一半，避免只增不减。
const LOG_MAX_BYTES = 1024 * 1024
const COOLDOWN_REFRESH_MS = 5_000
const MAX_COOLDOWN_ENTRIES = 200
const MAX_HEALTH_ENTRIES = 200
const PENDING_TTL_MS = 60 * 60_000 // 超过 1 小时仍无响应的请求视为已死
const PENDING_OK_TTL_MS = 5 * 60_000 // 成功响应后留一小段窗口，供流内错误触发 retry 冷却
const STICKY_TTL_MS = 6 * 60 * 60_000
const ASSIGNED_TTL_MS = 24 * 60 * 60_000
const STRIPPED_TTL_MS = 6 * 60 * 60_000
// 最近失败记忆的垫底时效：超过 2 小时的失败不再压底，让可能已恢复额度的
// 模型回到正常轮询（探测到仍失败会重新垫底）。实测免费额度的 Retry-After
// 在 61–75 分钟之间，2 小时覆盖最大窗口并留余量；此前 6 小时会让额度已恢复
// 的模型多被压 5 小时。
export const FAIL_DEMOTE_MS = 2 * 60 * 60_000
const MAX_TRACKED_SESSIONS = 2_000

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v)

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

// 读取持久化冷却，丢弃过期/损坏项，按到期时间保留最近的若干条。永不抛错。
export function readCooldowns(file, now = Date.now()) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return new Map()
  }
  const src = isObject(raw?.cooldowns) ? raw.cooldowns : isObject(raw) ? raw : {}
  const live = []
  for (const [model, rec] of Object.entries(src)) {
    const until = typeof rec === "number" ? rec : Number(rec?.until)
    if (!Number.isFinite(until) || until <= now) continue // 过期项直接丢掉
    live.push([model, { until, reason: typeof rec?.reason === "string" ? rec.reason : "persisted" }])
  }
  live.sort((a, b) => b[1].until - a[1].until)
  return new Map(live.slice(0, MAX_COOLDOWN_ENTRIES))
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

// 多进程（Warp / 多窗口）共享冷却文件：用目录锁把 read→merge→rename 串行化，
// 避免两个进程交错读旧值导致丢条目。抢不到锁时限时等待并放弃写入；
// 过期锁按 mtime 清理以防崩溃残留。
const LOCK_TRIES = 20
const LOCK_WAIT_MS = 2
const LOCK_STALE_MS = 2_000
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {}
}
function acquireDirLock(dir) {
  for (let i = 0; i < LOCK_TRIES; i++) {
    try {
      fs.mkdirSync(dir)
      return true
    } catch (e) {
      if (e?.code !== "EEXIST") return false
    }
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs > LOCK_STALE_MS) {
        fs.rmdirSync(dir)
        continue
      }
    } catch {}
    sleepSync(LOCK_WAIT_MS)
  }
  return false
}

const MAX_UNAVAILABLE_MS = 24 * 60 * 60_000

// History survives expired cooldowns. Bound it separately so abandoned models cannot grow the file forever.
function readUnavailableHistory(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))
    const entries = Object.entries(isObject(raw?.unavailableHistory) ? raw.unavailableHistory : {})
      .filter(([, r]) => Number.isSafeInteger(r?.count) && r.count > 0 && Number.isFinite(r?.until) && Number.isFinite(r?.failedAt))
      .sort((a, b) => b[1].failedAt - a[1].failedAt).slice(0, MAX_COOLDOWN_ENTRIES)
    return new Map(entries)
  } catch { return new Map() }
}

// All updates, including success resets, share the same lock. Never write without it:
// an unlocked read-modify-write can resurrect history or lose another process's update.
function updateCooldownFile(file, now, update) {
  const lock = `${file}.lock`
  if (!acquireDirLock(lock)) throw new Error("cooldown lock unavailable")
  try {
    const cooldowns = readCooldowns(file, now)
    const history = readUnavailableHistory(file)
    const result = update(cooldowns, history)
    const entries = [...cooldowns].sort((a, b) => b[1].until - a[1].until).slice(0, MAX_COOLDOWN_ENTRIES)
    const histories = [...history].sort((a, b) => b[1].failedAt - a[1].failedAt).slice(0, MAX_COOLDOWN_ENTRIES)
    writeJsonAtomic(file, { version: 1, updatedAt: new Date(now).toISOString(), cooldowns: Object.fromEntries(entries), unavailableHistory: Object.fromEntries(histories) })
    return { cooldowns: new Map(entries), result }
  } finally {
    try { fs.rmdirSync(lock) } catch {}
  }
}

export function recordUnavailable(file, model, baseMs, now = Date.now(), requestStartedAt = now) {
  return updateCooldownFile(file, now, (cooldowns, history) => {
    const prev = history.get(model)
    // A failure already in flight during this cooling period belongs to that period.
    const samePeriod = prev && (prev.until > now || requestStartedAt < prev.until)
    const count = samePeriod ? prev.count : Math.min((prev?.count ?? 0) + 1, 53)
    const until = samePeriod ? prev.until : now + Math.min(MAX_UNAVAILABLE_MS, baseMs * 2 ** (count - 1))
    history.set(model, { count, until, failedAt: now })
    const current = cooldowns.get(model)
    if (!current || current.until < until) cooldowns.set(model, { until, reason: "model-unavailable" })
    return until
  })
}

export function clearUnavailableHistory(file, model, requestStartedAt, now = Date.now()) {
  return updateCooldownFile(file, now, (_cooldowns, history) => {
    const prev = history.get(model)
    // A response from an older concurrent request must not erase a newer failure.
    if (prev && prev.failedAt < requestStartedAt) history.delete(model)
  })
}

// 先读后合并再原子 rename：多进程各自只追加/延长自己的条目。
export function writeCooldown(file, model, until, reason, now = Date.now()) {
  return updateCooldownFile(file, now, (merged) => {
    const prev = merged.get(model)
    if (!prev || prev.until < until) merged.set(model, { until, reason })
  }).cooldowns
}

// 只清理已完成或明显超时的请求；新近仍进行中的请求保留。
export function sweepMemory({ pending, sticky, assigned, stripped, lastModel }, now = Date.now(), limits = {}) {
  const pendingTtlMs = limits.pendingTtlMs ?? PENDING_TTL_MS
  const pendingOkTtlMs = limits.pendingOkTtlMs ?? PENDING_OK_TTL_MS
  const stickyTtlMs = limits.stickyTtlMs ?? STICKY_TTL_MS
  const assignedTtlMs = limits.assignedTtlMs ?? ASSIGNED_TTL_MS
  const strippedTtlMs = limits.strippedTtlMs ?? STRIPPED_TTL_MS
  const maxSessions = limits.maxSessions ?? MAX_TRACKED_SESSIONS
  for (const [key, value] of pending) {
    const list = Array.isArray(value) ? value : [value]
    const live = list.filter((rec) => {
      const ttl = rec?.ok ? pendingOkTtlMs : pendingTtlMs
      return !(rec?.done || now - (rec?.at ?? 0) > ttl)
    })
    if (live.length) pending.set(key, live)
    else pending.delete(key)
  }
  for (const [key, rec] of sticky) {
    if (!rec || now - (rec.at ?? 0) > stickyTtlMs) sticky.delete(key)
  }
  for (const [key, at] of assigned) {
    if (now - (at ?? 0) > assignedTtlMs) assigned.delete(key)
  }
  while (sticky.size > maxSessions) sticky.delete(sticky.keys().next().value)
  while (assigned.size > maxSessions) assigned.delete(assigned.keys().next().value)
  if (stripped) {
    for (const [key, rec] of stripped) {
      if (!rec || now - (rec.at ?? 0) > strippedTtlMs) stripped.delete(key)
    }
    while (stripped.size > maxSessions) stripped.delete(stripped.keys().next().value)
  }
  // 轮询模式下记录会话上一次用的模型，失败后从它的下一个继续；与 assigned 同寿命。
  if (lastModel) {
    for (const [key, rec] of lastModel) {
      if (!rec || now - (rec.at ?? 0) > assignedTtlMs) lastModel.delete(key)
    }
    while (lastModel.size > maxSessions) lastModel.delete(lastModel.keys().next().value)
  }
}

// 轮询计数器：跨进程共享，保证多个项目、多个子代理是真正轮流，而不是各算各的。
// 读→递增→写在目录锁内完成；拿不到锁或读写失败时退回进程内计数，绝不阻塞请求。
export function bumpRoundRobinTurn(file, state, fallback = { next: () => Math.floor(Math.random() * 1e9) }) {
  const lock = `${file}.lock`
  let locked = false
  try {
    locked = acquireDirLock(lock)
  } catch {
    locked = false
  }
  if (!locked) return fallback.next()
  try {
    const disk = readRoundRobinState(file)
    const n = disk.n + 1
    writeJsonAtomic(file, {
      version: 1,
      n,
      okAt: Object.fromEntries(mergeTimestamps(disk.okAt, state.okAt)),
      failAt: Object.fromEntries(mergeTimestamps(disk.failAt, state.failAt)),
    })
    return disk.n
  } catch {
    return fallback.next()
  } finally {
    try {
      fs.rmdirSync(lock)
    } catch {}
  }
}

// 每个健康表最多保留 200 个模型；超出时留下时间戳最新的，避免废弃模型无限增长。
const capTimestamps = (map) => {
  if (map.size <= MAX_HEALTH_ENTRIES) return map
  const keep = [...map].sort((a, b) => b[1] - a[1]).slice(0, MAX_HEALTH_ENTRIES)
  map.clear()
  for (const [model, at] of keep) map.set(model, at)
  return map
}

// 只合并健康记忆，不推进轮询号（失败记录不应消耗会话的轮次）。
// drop 是本次已从目录里剔除的模型 id；合并时必须同时从磁盘快照里排除，
// 否则 prune 后下一次写入又会把幽灵条目带回来。
export function persistRoundRobinHealth(file, state, fallback = null, drop = null) {
  const lock = `${file}.lock`
  let locked = false
  try {
    locked = acquireDirLock(lock)
  } catch {
    locked = false
  }
  if (!locked) return fallback
  try {
    const disk = readRoundRobinState(file)
    const merge = (key) => mergeTimestamps(disk[key], state[key]).filter(([model]) => !drop?.has(model))
    writeJsonAtomic(file, {
      version: 1,
      n: disk.n,
      okAt: Object.fromEntries(merge("okAt")),
      failAt: Object.fromEntries(merge("failAt")),
    })
    return disk
  } catch {
    return fallback
  } finally {
    try {
      fs.rmdirSync(lock)
    } catch {}
  }
}

// 健康记忆：每个模型最近一次成功 / 失败的时间戳。
// 持久化在轮询文件里，重启不丢；多进程合并时按“更新者时间较新者胜”。
export function readRoundRobinState(file) {
  const state = { n: 0, okAt: new Map(), failAt: new Map() }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"))
    if (Number.isSafeInteger(raw?.n) && raw.n >= 0) state.n = raw.n
    for (const [key, map] of [["okAt", state.okAt], ["failAt", state.failAt]]) {
      const src = isObject(raw?.[key]) ? raw[key] : {}
      for (const [model, at] of Object.entries(src)) {
        if (Number.isFinite(at) && at > 0 && typeof model === "string" && model) map.set(model, at)
      }
      capTimestamps(map)
    }
  } catch {}
  return state
}

// 按每个条目的时间戳合并：谁的新就用谁的（多进程各持快照时不互相回退）。
const mergeTimestamps = (disk, mem) => {
  const merged = new Map(disk)
  for (const [model, at] of mem) {
    const prev = merged.get(model) ?? 0
    if (at > prev) merged.set(model, at)
  }
  return [...capTimestamps(merged)]
}

// 只接受 opencode 主目录里的明确零价模型：
// - providerID 必须精确等于 "opencode"（opencode-go 是订阅渠道，自动排除）
// - 价签必须同时给出 input/output/cache.read/cache.write，且全部为 0
// - 任一字段缺失、非数组、空数组或非零都拒绝（绝不当成免费）
// - 目录状态（active / alpha / beta / deprecated）不是过滤条件：beta 免费模型
//   同样可用（例如 subq 有独立的每日限额）；已下线模型返回 410 时按不可用
//   冷却并轮换。宿主层面禁用（enabled !== true）的仍然排除。
// isFreeModel(m, aliasIDs, exclude):
// aliasIDs 是 Set（所有虚拟别名 id 的集合），exclude 是真实模型 id 数组。
export const isFreeModel = (m, aliasIDs, exclude) =>
  m?.providerID === "opencode" &&
  typeof m.id === "string" &&
  m.id.length > 0 &&
  !(aliasIDs instanceof Set ? aliasIDs.has(m.id) : m.id === aliasIDs) &&
  m.enabled === true &&
  !exclude.includes(m.id) &&
  Array.isArray(m.cost) &&
  m.cost.length > 0 &&
  m.cost.every((c) => c?.input === 0 && c?.output === 0 && c?.cache?.read === 0 && c?.cache?.write === 0)

// 轮询环内组内排序按模型 id，顺序不随目录返回顺序漂移。
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export default {
  id: "local.free-rotate",
  async setup(ctx) {
    const projectDir = path.join(ctx.location.directory, ".opencode")
    const configHome = resolveXdg(process.env.XDG_CONFIG_HOME, path.join(os.homedir(), ".config"))
    const stateHome = resolveXdg(process.env.XDG_STATE_HOME, path.join(os.homedir(), ".local", "state"))
    const globalDir = path.join(configHome, "opencode")
    const projectCfg = path.join(projectDir, "free-rotate.json")
    const cfgFile = [projectCfg, path.join(globalDir, "free-rotate.json")].find((f) => fs.existsSync(f))
    // 日志与冷却始终写 XDG state（缺失时回退 ~/.local/state），绝不写进全局 config，
    // 也不写项目 .opencode，避免被误提交进用户仓库。
    const stateDir = path.join(stateHome, "opencode", "free-rotate")
    const dataDir = stateDir
    const logFile = path.join(dataDir, "free-rotate.log")
    const cooldownFile = path.join(dataDir, COOLDOWN_FILE)
    const roundRobinFile = path.join(dataDir, ROUND_ROBIN_FILE)
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      fs.chmodSync(dataDir, 0o700)
      for (const file of [logFile, cooldownFile, roundRobinFile]) if (fs.existsSync(file)) fs.chmodSync(file, 0o600)
    } catch {}

    let userCfg = {}
    if (cfgFile) {
      try {
        const v = JSON.parse(fs.readFileSync(cfgFile, "utf8"))
        if (v && typeof v === "object" && !Array.isArray(v)) userCfg = v
      } catch {}
    }
    const cfg = {
      autoModelID: userCfg.autoModelID ?? DEFAULTS.autoModelID,
      shortCooldownMs: userCfg.shortCooldownMs ?? DEFAULTS.shortCooldownMs,
      freeLimitCooldownMs: userCfg.freeLimitCooldownMs ?? DEFAULTS.freeLimitCooldownMs,
      retryDelayMs: userCfg.retryDelayMs ?? DEFAULTS.retryDelayMs,
      contextReserve: Number.isFinite(userCfg.contextReserve) && userCfg.contextReserve >= 0 ? userCfg.contextReserve : DEFAULTS.contextReserve,
      catalogTtlMs: userCfg.catalogTtlMs ?? DEFAULTS.catalogTtlMs,
      internalRetry: typeof userCfg.internalRetry === "boolean" ? userCfg.internalRetry : DEFAULTS.internalRetry,
      prefer: Array.isArray(userCfg.prefer) ? userCfg.prefer : DEFAULTS.prefer,
      exclude: Array.isArray(userCfg.exclude) ? userCfg.exclude : DEFAULTS.exclude,
      unavailableCooldownMs: typeof userCfg.unavailableCooldownMs === "number" &&
        Number.isFinite(userCfg.unavailableCooldownMs) &&
        userCfg.unavailableCooldownMs > 0
        ? userCfg.unavailableCooldownMs
        : DEFAULTS.unavailableCooldownMs,
    }

    // 多别名：aliases 数组里每条 { id, context?, output? }。
    // 未提供时退化为 [{ id: autoModelID }]；两个别名共享同一池（冷却、轮询、粘性），
    // 区别仅在目录里声明的 limit.context（决定宿主按多大上限压缩 prompt）。
    const aliases = Array.isArray(userCfg.aliases) && userCfg.aliases.length > 0
      ? userCfg.aliases
          .filter((a) => a && typeof a.id === "string" && a.id.length > 0)
          .map((a) => ({
            id: a.id,
            context: Number(a.context) > 0 ? Number(a.context) : null,
            output: Number(a.output) > 0 ? Number(a.output) : null,
          }))
      : [{ id: cfg.autoModelID, context: null, output: null }]
    const aliasIDs = new Set(aliases.map((a) => a.id))

    // 独立 provider：非空时走 taskfit 同款模式（ctx.provider.transform 创建，
    // 占位 baseURL，hook 拦截后重定向到 opencode 聚合器）。
    const providerID = typeof userCfg.providerID === "string" && userCfg.providerID.length > 0
      ? userCfg.providerID
      : DEFAULTS.providerID

    // 日志只增不减会拖累磁盘：超过 1MB 时截断，保留最近一半。
    const trimLog = () => {
      const size = fs.statSync(logFile).size
      if (size <= LOG_MAX_BYTES) return
      const keepFrom = Math.floor(size / 2)
      const buf = Buffer.alloc(size - keepFrom)
      const fd = fs.openSync(logFile, "r")
      try {
        fs.readSync(fd, buf, 0, buf.length, keepFrom)
      } finally {
        fs.closeSync(fd)
      }
      // 对齐到下一行行首，避免截出的半行没法读。
      const nl = buf.indexOf("\n")
      fs.writeFileSync(logFile, nl >= 0 ? buf.subarray(nl + 1) : buf, { mode: 0o600 })
    }
    const log = (msg) => {
      try {
        // 日志不含请求体、请求头、session ID 或用户配置值；错误信息先脱敏。
        fs.appendFileSync(logFile, `${new Date().toISOString()} pid=${process.pid} ${redactSecrets(msg)}\n`, { mode: 0o600 })
        trimLog()
      } catch {}
    }

    // ---- 免费池：运行时从 OpenCode 模型目录过滤，不再依赖每日同步 ----
    // 必须先于注册回调声明：回调里读取 catalog，宿主若在 transform() 内立即执行回调，
    // 晚声明会触发 TDZ ReferenceError。
    let catalog = null
    let catalogAt = 0

    // 独立 provider（taskfit 同款）：创建后请求在 hook 里拦截并重定向到 opencode 端点。
    const regProvider = providerID || "opencode"
    let targetSettings = null
    let targetHeaders = null
    if (providerID) {
      // 拿到 opencode 聚合器的 endpoint（baseURL/apiKey/认证头）用于重定向。
      let rawInfo = null
      try {
        rawInfo = await ctx.provider?.get?.({ providerID: "opencode" })
      } catch (e) {
        log(`SEPARATE_PROVIDER_PROBE get failed: ${e?.message ?? e}`)
      }
      // 兼容可能的多种返回形状：{settings} / {data:{settings}} / 直接 settings。
      const s1 = rawInfo?.settings ?? null
      const s2 = rawInfo?.data?.settings ?? null
      targetSettings = s1 ?? s2 ?? null
      // 网关认证头（如 x-opencode-org-id）可能挂在 provider 顶层或 settings 里。
      // 实测 opencode 网关只认这个头：带宿主 Bearer key 反而 401，所以重定向时
      // 必须原样带上目标 provider 的 headers。
      const h1 = rawInfo?.headers ?? null
      const h2 = rawInfo?.data?.headers ?? null
      const h3 = s1?.headers ?? null
      targetHeaders = h1 ?? h2 ?? h3
      // 网关认证头（x-opencode-org-id）不一定出现在每个服务实例的 provider.get 里
      // （实测：长驻实例带、部分新起实例不带）。把最近一次确认到的头持久化到
      // 本地状态目录：当前实例缺头时回退用缓存，避免重定向丢掉网关凭据 401。
      // 只存键名→值的小 JSON，0600 权限，与冷却/轮询状态文件同目录同策略。
      const targetHeadersFile = path.join(stateDir, "free-rotate.target-headers.json")
      try {
        if (targetHeaders && typeof targetHeaders === "object" && Object.keys(targetHeaders).length > 0) {
          fs.writeFileSync(targetHeadersFile, JSON.stringify({ headers: targetHeaders, at: new Date().toISOString() }), { mode: 0o600 })
        } else {
          let cached = null
          try { cached = JSON.parse(fs.readFileSync(targetHeadersFile, "utf8")).headers } catch {}
          if (cached && typeof cached === "object" && Object.keys(cached).length > 0) {
            targetHeaders = cached
            log(`SEPARATE_PROVIDER_HEADERS_CACHED providerID=${providerID}; current provider.get() has no auth headers — redirecting with cached gateway headers [${Object.keys(cached).join("|")}]`)
          }
        }
      } catch (e) {
        log(`TARGET_HEADERS_CACHE_ERROR ${e?.message ?? e}`)
      }
      // 诊断：把 get 的真实形状（脱敏）打出来，供判断重定向是否可行。
      // 只记结构键名与布尔/类型，绝不记录 apiKey 明文或任何敏感值。
      try {
        const describe = (o) => {
          if (o == null) return "null"
          if (typeof o !== "object") return String(typeof o)
          const keys = Object.keys(o)
          const summary = {}
          for (const k of keys) {
            const v = o[k]
            summary[k] = typeof v === "object" && v !== null
              ? `object{${Object.keys(v).join(",") || "∅"}}`
              : typeof v
          }
          return JSON.stringify(summary)
        }
        const hasBase = typeof targetSettings?.baseURL === "string" && targetSettings.baseURL.length > 0
        const hasKey = typeof targetSettings?.apiKey === "string" && targetSettings.apiKey.length > 0
        const headerKeys = targetHeaders && typeof targetHeaders === "object" ? Object.keys(targetHeaders).join("|") : ""
        log(`SEPARATE_PROVIDER_PROBE providerID=${providerID} getShape=${describe(rawInfo)} settingsShape={${describe(targetSettings)?.slice(1, -1)?.replace(/"(apiKey|token|authorization|cookie)":"string"/g, '"$1":"<redacted>"')}} hasBaseURL=${hasBase} hasAPIKey=${hasKey} headers=[${headerKeys}]`)
      } catch {}
      // 关键前置检查：独立 provider 依赖把请求重定向到 opencode 的真实 endpoint。
      // 若 opencode 未暴露可用的 baseURL（内置聚合器常以会话凭据传输，而非
      // 用户可见的 baseURL/apiKey），重定向无处可去——显式告警，绝不静默
      // 把请求发进不可达的占位 baseURL（那会被误读成"所有免费模型都挂"）。
      if (!targetSettings?.baseURL) {
        log(`SEPARATE_PROVIDER_NO_TARGET providerID=${providerID}; opencode aggregator exposes no reachable baseURL — requests to this provider will fail. Remove providerID (use legacy opencode registration) or point it at a real OpenAI-compatible endpoint.`)
      }
      if (typeof ctx.provider?.transform === "function") {
        await ctx.provider.transform((editor) => {
          if (typeof editor.get === "function" && editor.get(providerID)) return
          editor.add({
            info: {
              id: providerID,
              name: "Free Rotate",
              activation: "enabled",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "http://127.0.0.1:1/v1" },
              integrationID: providerID,
            },
            models: [],
          })
        })
      }
    }

    // Register all opt-in aliases only when the provider is available; never alter the default.
    if (typeof ctx.model?.transform === "function") {
      let skipped = null
      let ran = false
      try {
        await ctx.model.transform((editor) => {
          ran = true
          if (!editor.provider.get(regProvider)) {
            skipped = "provider-unavailable"
            return
          }
          for (const alias of aliases) {
            // 绝不把零价虚拟别名覆盖到已存在的真实模型上：否则 hook 失效时可能按真实价计费。
            if (editor.get(regProvider, alias.id)) continue
            editor.update(regProvider, alias.id, (model) => {
              // 写全 Model.Info 必填字段；价签显式列出全部已知计价字段，避免缺失被当成免费。
              model.id = alias.id
              model.modelID = alias.id
              model.providerID = regProvider
              model.name = alias.context ? `Free Rotate ${alias.context >= 1_000_000 ? "1M" : `${Math.round(alias.context / 1000)}K`}` : "Free Rotate"
              model.type = "chat"
              // 宿主按"选中模型"的能力决定附件能否随请求发送：别名必须声明全部类型，
              // 否则 pdf/音视频在插件看到之前就被宿主折成注记。插件自己负责按能力路由与降级。
              model.capabilities = { tools: true, input: ["text", "image", "pdf", "audio", "video"], output: ["text"] }
              // 虚拟别名只提供三档：none（尽量不思考）、medium、max。
              // 注意：实际暴露的档位以配置里的模型条目为准，这里与之保持一致。
              model.variants = [
                { id: "none", settings: { reasoningEffort: "none" } },
                { id: "medium", settings: { reasoningEffort: "medium" } },
                { id: "max", settings: { reasoningEffort: "max" } },
              ]
              model.time = { released: 0 }
              model.cost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]
              model.status = "active"
              model.enabled = true
              // 显式 context 上限的别名（如 200k）始终按该上限声明，宿主据此压缩 prompt；
              // 无显式上限的别名动态匹配免费池中最大可用上下文。
              const poolMax = (catalog || []).reduce((m, x) => Math.max(m, x.context ?? 0), 0)
              const poolOut = (catalog || []).reduce((m, x) => Math.max(m, x.output ?? 0), 0)
              model.limit = {
                context: alias.context ?? (poolMax > 0 ? poolMax : 1_048_576),
                output: alias.output ?? (poolOut > 0 ? poolOut : 131_072),
              }
            })
          }
        })
        // 回调可能被宿主延迟到目录构建时才执行：日志如实反映"已执行 / 已跳过 / 待执行"。
        const ids = aliases.map((a) => a.id).join(",")
        if (skipped) log(`REGISTER_SKIP ${skipped}`)
        else if (ran) log(`REGISTER_OK ${ids}`)
        else log(`REGISTER_PENDING ${ids}; alias(es) created when the host applies the transform`)
      } catch (e) {
        log(`REGISTER_ERROR ${e?.message ?? e}`)
      }
      // 宿主把 transform 回调延迟到目录构建时执行。冷启动时若宿主先解析 agent 的模型、
      // 后构建目录，agents.*.model = opencode/free-rotate 会因别名尚不存在而回退到父会话
      // 模型。这里主动触发一次目录构建，让别名尽早进入目录；拿不到就按原样等待宿主。
      const aliasIDsLog = aliases.map((a) => a.id).join(",")
      if (!ran && typeof ctx.model?.list === "function") {
        try {
          await ctx.model.list()
          if (ran && !skipped) log(`REGISTER_OK ${aliasIDsLog}; alias(es) created by an early catalog build`)
          else if (!ran) log(`REGISTER_PENDING ${aliasIDsLog}; early catalog build did not apply the transform`)
        } catch (e) {
          log(`REGISTER_PENDING ${aliasIDsLog}; early catalog build failed: ${e?.message ?? e}`)
        }
      }
    }

    const bustCatalog = () => {
      catalog = null
      catalogAt = 0
    }
    const getFreeModels = async () => {
      if (catalog && Date.now() - catalogAt < cfg.catalogTtlMs) return catalog
      let list
      try {
        const res = await ctx.model.list()
        list = Array.isArray(res) ? res : (res?.data ?? res?.models)
      } catch (e) {
        log(`CATALOG_ERROR ${e?.message ?? e}`)
        // 走到这里说明缓存已过期（新鲜缓存在函数开头就返回了）；未知价格的
        // 陈旧快照不能继续沿用，否则可能把请求发给已收费的模型。
        return []
      }
      if (!Array.isArray(list)) {
        log("CATALOG_ERROR non-array catalog; using no model")
        return []
      }
      catalog = list
        .filter((m) => isFreeModel(m, aliasIDs, cfg.exclude))
        .map((m) => ({
          id: m.id,
          context: Number(m.limit?.context) > 0 ? Number(m.limit.context) : null,
          output: Number(m.limit?.output) > 0 ? Number(m.limit.output) : null,
          variants: (m.variants ?? []).filter((v) => v && typeof v.id === "string").map((v) => ({ id: v.id, settings: v.settings ?? {} })),
          // 能力只认目录里的明确声明：image 是硬闸门；pdf/audio/video 是能力优先。
          ...(() => {
            const inputs = Array.isArray(m.capabilities?.input) ? m.capabilities.input.map((t) => String(t).toLowerCase()) : []
            const has = (name) => inputs.some((v) => v === name || v.startsWith(`${name}/`) || v === `application/${name}`)
            return { vision: has("image"), pdf: has("pdf"), audio: has("audio"), video: has("video") }
          })(),
        }))
      catalogAt = Date.now()
      // 非空目录才裁剪：目录拉取失败/为空时保留健康记忆，不能把未知状态当幽灵清掉。
      if (catalog.length) pruneHealth(catalog)
      log(`CATALOG free=${catalog.length} [${catalog.map((m) => m.id).join(",")}]`)
      return catalog
    }

    // 目录变更时失效缓存；订阅失败则退回 TTL。
    let controller
    try {
      controller = new AbortController()
      void (async () => {
        for await (const _ of ctx.event.subscribe({ types: ["model.updated"], signal: controller.signal })) bustCatalog()
      })().catch(() => {})
    } catch {}

    // ---- 状态：内存中的冷却 / 会话粘性 / 进行中的请求 ----
    // 冷却从独立文件恢复；多进程共享该文件，每次写入前重新读取并合并。
    const cooldown = readCooldowns(cooldownFile)
    let cooldownAt = Date.now()
    const healthOk = new Map()
    const healthFail = new Map()
    let healthDirty = false
    const prunedModels = new Set()
    const mergeHealth = (disk) => {
      if (!disk) return
      for (const [model, at] of disk.okAt) if ((healthOk.get(model) ?? 0) < at) healthOk.set(model, at)
      for (const [model, at] of disk.failAt) if ((healthFail.get(model) ?? 0) < at) healthFail.set(model, at)
      for (const model of prunedModels) {
        healthOk.delete(model)
        healthFail.delete(model)
      }
      capTimestamps(healthOk)
      capTimestamps(healthFail)
    }
    const flushHealth = (drop = null) => {
      // 合并写盘失败（锁争用/文件损坏）时保留 dirty，下一次刷新再试；永不抛错。
      try {
        const disk = persistRoundRobinHealth(roundRobinFile, { okAt: healthOk, failAt: healthFail }, null, drop)
        if (disk) healthDirty = false
      } catch {}
    }
    const refreshCooldowns = (now, force = false) => {
      if (!force && now - cooldownAt < COOLDOWN_REFRESH_MS) return
      cooldownAt = now
      for (const [model, rec] of readCooldowns(cooldownFile, now)) {
        const cur = cooldown.get(model)
        if (!cur || cur.until < rec.until) cooldown.set(model, rec)
      }
      for (const [model, rec] of cooldown) if (!(rec?.until > now)) cooldown.delete(model)
      // 同一 5s 闸门内双向同步健康记忆：别的进程写入的失败/成功在本进程生效；
      // 本进程记录的成功（之前只在轮次推进时才落盘）也在这时刷盘。
      let disk = null
      try {
        disk = readRoundRobinState(roundRobinFile)
      } catch {}
      mergeHealth(disk)
      if (healthDirty) flushHealth(prunedModels.size ? prunedModels : null)
    }
    const sticky = new Map() // sessionID -> { model, at }（仅路由粘性）
    const pending = new Map() // `${sessionID}:${kind}` -> [{ model, reqId, done, ok, at }]
    // 已分配过模型的会话：重试时不探索，确定性选下一个
    const assigned = new Map() // sessionID -> 最近一次分配时间
    // 轮询模式下会话上一次用的模型：失败后从它在环上的下一个继续。
    const lastModel = new Map() // sessionID -> { model, at }
    // 拿不到共享计数时的进程内兜底；各进程各算各的，但仍能分散负载。
    let roundRobinLocal = 0
    const noteSuccess = (model, at = Date.now()) => {
      const prev = healthOk.get(model) ?? 0
      if (at > prev) healthOk.set(model, at)
      capTimestamps(healthOk)
      healthDirty = true
    }
    const noteFailure = (model, at = Date.now(), reason) => {
      // 只有明确的持续性问题才压底 2 小时；普通 429/5xx/超时只冷却，不改健康环。
      if (reason !== "FreeUsageLimit" && reason !== "model-unavailable") return
      const prev = healthFail.get(model) ?? 0
      if (at > prev) healthFail.set(model, at)
      capTimestamps(healthFail)
      // 失败立刻落盘：服务重启或额度长期耗尽后，路由仍记得“它最近不行”。
      // 只持久化健康记忆，不推进轮询号。
      healthDirty = true
      flushHealth(prunedModels.size ? prunedModels : null)
    }
    const nextTurn = () => bumpRoundRobinTurn(roundRobinFile, { okAt: healthOk, failAt: healthFail }, { next: () => roundRobinLocal++ })
    // 初始化：从持久化状态恢复健康记忆，重启后仍然避开最近失败过的模型。
    try {
      mergeHealth(readRoundRobinState(roundRobinFile))
    } catch {}
    // 目录里已经不存在（或超过上限被裁掉）的模型不再参与健康排序；剔除后的
    // 状态必须立刻落盘，避免下一次 bump 又把磁盘上的旧条目合并回来。
    const pruneHealth = (models) => {
      if (!Array.isArray(models) || !models.length) return
      const ids = new Set(models.map((m) => m?.id))
      let removed = false
      // 回到目录里的模型必须重新参与健康跟踪：否则后续每次合并都会再把它清掉，
      // 并把别的进程刚写入的健康记录从共享文件里抹掉。
      for (const model of [...prunedModels]) {
        if (!ids.has(model)) continue
        prunedModels.delete(model)
        removed = true
      }
      for (const map of [healthOk, healthFail]) {
        for (const model of [...map.keys()]) {
          if (ids.has(model)) continue
          map.delete(model)
          prunedModels.add(model)
          removed = true
        }
      }
      if (removed) {
        healthDirty = true
        flushHealth(prunedModels)
      }
    }
    // 上游明确拒绝的请求参数：按 session/kind + model 记录，只有同一个模型
    // 才剥离自己的参数；换模型不会丢掉别的模型的请求字段。
    const stripped = new Map() // `${sessionID}:${kind}` -> { models: Map<model, Set>, at }
    const rememberStripped = (key, params, model) => {
      const names = (params ?? []).filter((name) => typeof name === "string" && name)
      if (!names.length || typeof model !== "string" || !model) return
      const rec = stripped.get(key) ?? { models: new Map(), at: Date.now() }
      const set = rec.models.get(model) ?? new Set()
      for (const name of names) set.add(name)
      rec.models.set(model, set)
      rec.at = Date.now()
      stripped.set(key, rec)
    }
    const rejectedFor = (key, model) => stripped.get(key)?.models.get(model) ?? null

    const pendingKey = (sessionID, kind) => `${sessionID}:${kind ?? "primary"}`
    const eventRequestID = (event) => {
      const id = event?.requestID ?? event?.requestId ?? event?.request_id ?? event?.request?.id
      return typeof id === "string" && id ? id : null
    }
    const removePending = (key, rec) => {
      const list = pending.get(key)
      if (!list) return
      const index = list.indexOf(rec)
      if (index >= 0) list.splice(index, 1)
      if (!list.length) pending.delete(key)
    }
    // 只有拿到可靠请求 id，或该 session/kind 恰好只有一个候选请求时才归因；
    // 多个候选又无关联 id 时保守返回 ambiguous，宁可不冷却也不误伤别的模型。
    // response 只匹配仍在等响应的请求；retry 还可匹配已返回成功头、正在流式
    // 传输中报错的请求（includeOk）。
    const findPending = (event, key, { includeOk = false } = {}) => {
      const list = pending.get(key)
      if (!list?.length) return { rec: null, ambiguous: false }
      const id = eventRequestID(event)
      if (id) {
        // 成功头之后保留的 ok 记录只供 retry 归因；响应失败不能命中它们，
        // 否则会把后来请求的失败算到已成功的模型上。
        const rec = list.find((r) => r.reqId === id && !r.done && (includeOk || !r.ok))
        return { rec: rec ?? null, ambiguous: false }
      }
      const live = list.filter((r) => !r.done && (includeOk || !r.ok))
      if (live.length === 1) return { rec: live[0], ambiguous: false }
      return { rec: null, ambiguous: live.length > 1 }
    }

    // 能力匹配度：请求需要的、模型没声明的"能力优先"媒体类型数；0 = 全部支持。
    const mediaFit = (m, media) => PREFERRED_MEDIA.filter((t) => media[t] > 0 && !m[t]).length
    // 视觉硬闸门：图片和无法确认的未知二进制（document）只发给声明了 image 的模型——
    // 纯文本模型会整单拒绝，宿主也不会替它们降级（fail closed）。
    const needsVision = (media) => media.image || media.document > 0
    // aliasCtx: 显式上下文上限（如 200k 别名 → 200_000）。阈值取 min(need+reserve, aliasCtx)，
    // 避免小窗别名对 200K 池子要求 232K 窗口导致全部 200K 模型被过滤。
    const eligible = (m, media, need, aliasCtx = null) => {
      if (needsVision(media) && !m.vision) return false
      // 上下文未知（null/0）不能当作无限窗口放行：无法确认装得下就不选。
      if (need > 0) {
        if (!(Number(m.context) > 0)) return false
        const threshold = aliasCtx ? Math.min(need + cfg.contextReserve, aliasCtx) : need + cfg.contextReserve
        if (m.context < threshold) return false
      }
      return true
    }

    const pick = (models, sessionID, media, need, kind, needDegraded = need, aliasCtx = null) => {
      const now = Date.now()
      const isTitle = kind === "title"
      // prefer 只是同健康档内的排序提示（不是独立策略）。
      const rank = (m) => {
        const i = cfg.prefer.indexOf(m.id)
        return i === -1 ? cfg.prefer.length : i
      }
      // 轮询：环按“健康”排序——最近成功的在前，最近失败过的垫底，
      // 其余未知档居中；组内按模型 id，顺序不随目录返回顺序漂移。
      // 垫底有 2 小时时效：更早的失败不再压底，额度可能已恢复。
      const group = (m) => {
        const okAt = healthOk.get(m.id) ?? 0
        const failAt = healthFail.get(m.id) ?? 0
        if (failAt > okAt && now - failAt < FAIL_DEMOTE_MS) return 2
        return okAt > 0 ? 0 : 1
      }
      const notCooling = (m) => !(cooldown.get(m.id)?.until > now)
      let fits = models.filter((m) => eligible(m, media, need, aliasCtx))
      let okAll = fits.filter(notCooling)
      // 能力优先：有支持所需附件类型的可用模型时只在它们里面选；没有才降级到其余模型
      // （降级由 applyChoice 把附件替换成可执行的说明）。
      let capable = okAll.filter((m) => mediaFit(m, media) === 0)
      if (!capable.length && needDegraded < need) {
        // 没有支持所需附件的模型：请求必然被降级，窗口过滤应按降级后的尺寸算，
        // 否则大 PDF 会被当成谁都装不下而走溢出交接（绕过轮询与内部重试）。
        fits = models.filter((m) => eligible(m, media, needDegraded, aliasCtx))
        okAll = fits.filter(notCooling)
      }
      const ok = capable.length ? capable : okAll
      if (ok.length) {
        const stick = sticky.get(sessionID)?.model
        // 刚因持续失败被垫底的模型不再享有粘性，交给正常选择重新钉一个健康模型。
        const cur = ok.find((m) => m.id === stick && group(m) !== 2)
        if (cur) {
          if (!isTitle) {
            sticky.set(sessionID, { model: cur.id, at: now })
            assigned.set(sessionID, now)
            lastModel.set(sessionID, { model: cur.id, at: now })
          }
          return { ...cur, why: "sticky" }
        }
        const ring = [...fits].sort((a, b) => {
          const ga = group(a), gb = group(b)
          if (ga !== gb) return ga - gb
          const fa = mediaFit(a, media), fb = mediaFit(b, media)
          if (fa !== fb) return fa - fb
          if (ga === 0) {
            const newer = (healthOk.get(b.id) ?? 0) - (healthOk.get(a.id) ?? 0)
            if (newer !== 0) return newer
          }
          const ra = rank(a), rb = rank(b)
          if (ra !== rb) return ra - rb
          return byId(a, b)
        })
        const okSet = new Set(ok)
        const okRing = ring.filter((m) => okSet.has(m))
        const healthy = okRing.filter((m) => group(m) !== 2)
        const healthyList = healthy.length ? healthy : okRing
        // 标题请求是后台附属请求：沿用可用粘性，否则直接取健康环首；
        // 既不消耗轮询号，也不改写粘性/分配/lastModel。
        if (isTitle) return { ...healthyList[0], why: "title" }
        const first = !assigned.has(sessionID)
        assigned.set(sessionID, now)
        let picked
        if (first) {
          // 新会话只在“已知可用 + 未知”里轮；最近失败过的垫底，
          // 只有它们全都不可用时才会被探到。
          const turnNo = nextTurn()
          picked = { model: healthyList[turnNo % healthyList.length], why: "first" }
          log(`ROUND_ROBIN turn=${turnNo} -> ${picked.model.id}`)
        } else {
          // 重试：优先“最近成功”的候选（宿主最多只重试 5 次，每次都要打在
          // 最可能有额度的模型上）；没有健康候选时从上一个模型的下一个继续，
          // 优先非失败档，实在没有再碰失败档。
          const prev = lastModel.get(sessionID)?.model
          const candidates = okRing.filter((m) => m.id !== prev)
          const healthiest = candidates.find((m) => group(m) === 0)
          const at = ring.findIndex((m) => m.id === prev)
          let nextHealthy = healthiest
          let firstDemoted
          // d < ring.length：绕完整圈会回到 prev 自己，必须排除。
          for (let d = 1; !nextHealthy && at >= 0 && d < ring.length; d++) {
            const candidate = ring[(at + d) % ring.length]
            if (!okSet.has(candidate) || candidate.id === prev) continue
            if (group(candidate) !== 2) {
              nextHealthy = candidate
              break
            }
            firstDemoted ??= candidate
          }
          nextHealthy ??= firstDemoted
          if (!nextHealthy) {
            // 兜底也不能回到刚失败的模型：先找别的候选，只有别无选择才用它。
            const others = okRing.filter((m) => m.id !== prev)
            const turnNo = nextTurn()
            picked = { model: (others.length ? others : okRing)[turnNo % (others.length || okRing.length)], why: "retry-best" }
          } else {
            picked = { model: nextHealthy, why: "retry-best" }
          }
        }
        lastModel.set(sessionID, { model: picked.model.id, at: now })
        return { ...picked.model, why: picked.why }
      }
      // No model fits the current prompt: send it to the widest available model
      // so the host's overflow recovery (compaction + one retry) can take over.
      // Cooling models are never selected here.
      const overflow = models
        .filter((m) => !(cooldown.get(m.id)?.until > now))
        .filter((m) => (!needsVision(media) || m.vision) && Number(m.context) > 0)
        // 溢出也先看能力：声明了所需媒体且窗口最大的模型优先，让宿主的压缩更可能成功。
        .sort((a, b) => mediaFit(a, media) - mediaFit(b, media) || (b.context ?? 0) - (a.context ?? 0))
      if (overflow.length) {
        // 溢出尝试也是一次真实分配：后续失败必须能从它继续，而不是重新开一轮。
        if (!isTitle) {
          assigned.set(sessionID, now)
          lastModel.set(sessionID, { model: overflow[0].id, at: now })
        }
        return { ...overflow[0], why: "overflow", overflow: true }
      }
      // Empty pool or every candidate cooling: fail closed and leave the virtual model untouched.
      return null
    }

    const setCooldown = (model, until, reason, requestStartedAt) => {
      const now = Date.now()
      // 只有明确的持续性失败才在健康环上垫底 2 小时。
      noteFailure(model, now, reason)
      until = Number.isFinite(until) ? Math.min(until, now + MAX_UNAVAILABLE_MS) : now + cfg.shortCooldownMs
      try {
        const update = reason === "model-unavailable"
          ? recordUnavailable(cooldownFile, model, cfg.unavailableCooldownMs, now, requestStartedAt ?? now)
          : { cooldowns: writeCooldown(cooldownFile, model, until, reason, now) }
        if (reason === "model-unavailable") until = Math.min(update.result, now + MAX_UNAVAILABLE_MS)
        for (const [m, rec] of update.cooldowns) {
          const cur = cooldown.get(m)
          if (!cur || cur.until < rec.until) cooldown.set(m, rec)
        }
        cooldownAt = now
      } catch (e) {
        const cur = cooldown.get(model)
        if (!cur || cur.until < until) cooldown.set(model, { until, reason })
        log(`COOLDOWN_PERSIST_ERROR ${e?.message ?? e}`)
      }
      log(`COOLDOWN ${model} until ${new Date(until).toISOString()} (${reason})`)
    }

    // ---- 选定模型之后对请求体做的“模型专属”处理（请求钩子与内部重试共用）----
    const applyChoice = (body, choice, models, requestedVariant, key, media) => {
      const responses = Array.isArray(body.input) || typeof body.input === "string"
      // 跨协议历史清洗（首发与内部重试共用本函数，两条路径同等生效）：
      // assistant 历史里顶层的 reasoning_details 由上一个协议签发，换模型重发
      // 会被上游拒绝；宿主只看到虚拟模型名，不会触发它自己的换模型元数据清理。
      // 模板每跳重新 parse，幂等清洗不会累积；Responses 形状在 helper 内部短路。
      const cleanedMsgs = sanitizeAssistantHistory(body)
      if (cleanedMsgs) log(`REQ_SANITIZE reasoning_details n=${cleanedMsgs} model=${choice.id}`)
      // 能力优先的降级：选中的模型不支持请求里的某类附件（pdf/audio/video）时，把附件
      // 替换成可执行的说明再发；图片不会走到这里（硬闸门已在 eligible 拦住）。
      const missing = PREFERRED_MEDIA.filter((t) => media?.[t] > 0 && !choice[t])
      if (missing.length) {
        const files = degradeMedia(body, missing, responses)
        log(`MEDIA_DEGRADE types=${missing.join(",")} to=${choice.id} files=${files.join(",") || "-"}`)
      }
      // 只剥离“本次选中的模型”曾拒绝的参数：同一 session/kind 换模型时，
      // 别的模型的请求字段必须原样保留。必须在选模型之后做。
      const rejected = rejectedFor(key, choice.id)
      if (rejected?.size) {
        const removed = []
        for (const name of rejected) {
          if (Object.prototype.hasOwnProperty.call(body, name)) {
            delete body[name]
            removed.push(name)
          }
        }
        if (removed.length) {
          const rec = stripped.get(key)
          if (rec) rec.at = Date.now()
          log(`REQ_STRIP ${removed.join(",")} model=${choice.id}`)
        }
      }

      // 只对显式选择的非 default 变体做映射，且只改写请求体里已有的 effort 槽位。
      // default 是虚拟别名的人造变体：宿主机已按别名构建好请求体，这里不能动。
      // 实测两次事故（2026-12-10）：
      //   - 改写已有 reasoningEffort → Zen 网关对每个免费模型回 FreeUsageLimit；
      //   - 拷贝含 reasoningSummary 的 settings → openai-responses 协议直接拒绝
      //     "reasoningSummary: cannot be represented"。
      // 后一条对显式变体同样成立，所以任何变体都只改 effort，不拷贝其他 settings。
      const target = models.find((x) => x.id === choice.id)
      const targetVariants = target?.variants ?? []
      if (requestedVariant && requestedVariant !== "default" && targetVariants.length && body && typeof body === "object") {
        const ids = targetVariants.map((v) => v?.id ?? v)
        if (!ids.includes(requestedVariant)) {
          const chosen = nearestVariant(ids, requestedVariant)
          if (chosen) {
            const hit = targetVariants.find((v) => (v?.id ?? v) === chosen)
            const settings = hit?.settings && typeof hit.settings === "object" ? hit.settings : {}
            const effort = variantEffort(settings, chosen)
            if (effort && remapEffort(body, effort, rejected ?? new Set())) {
              log(`VARIANT remap ${requestedVariant} -> ${chosen} (${effort}) for ${choice.id}`)
            }
          }
        }
      }

      body.model = choice.id
      for (const k of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
        if (choice.output && typeof body[k] === "number" && body[k] > choice.output) body[k] = choice.output
      }
      // stream_options.include_usage 是 Chat Completions 专属字段：
      // Responses 请求没有该语义（宿主 Responses builder 从不发），注入会变成
      // 未知字段。只给 Chat 形状补；Responses 保持原样。
      if (!responses && body.stream && !body.stream_options) body.stream_options = { include_usage: true }
    }

    // ---- 失败分类与冷却（宿主路径与内部重试共用同一套规则）----
    // 分类是纯函数，不做副作用；冷却由 applyCooldown 执行。
    const classifyFailure = (status, message, retryAfterHeader) => {
      // 只要上游明确说额度耗尽（无论返回 429、400 还是其他状态码），
      // 一律按免费额度耗尽处理：冷却、垫底、轮换。
      const freeLimit = /FreeUsageLimit|Free usage limit/i.test(message)
      if (status === 429 || freeLimit) {
        // 普通 429 用配置里的限流冷却（与 retry hook 一致），理由统一为 rate-limit。
        const retryAfter = parseRetryAfter(retryAfterHeader)
        return {
          type: freeLimit ? "free-limit" : "rate-limit",
          status,
          until: retryAfter ?? (freeLimit ? nextUtcMidnight() : Date.now() + cfg.freeLimitCooldownMs),
        }
      }
      if ((status === 400 || status === 410) && classifyProviderError(message) === "model-unavailable") return { type: "unavailable", status }
      // 403 RegionError（实测 opencode 网关）：该免费模型在当前地区不提供。
      // 复用 unavailable 通道：冷却翻倍退避 + 2h 垫底 + 内部重试换下一个模型，
      // 避免被地区限制的模型反复被轮中、每次都给会话回一条硬 403。
      if (status === 403 && /region|not available in your country/i.test(message)) return { type: "unavailable", status }
      const params = status === 400 ? parseUnsupportedParams(message) : []
      if (status === 400 && params.length) return { type: "unsupported", status, params }
      if (status === 400 && isContextOverflow(message)) return { type: "overflow", status }
      if (status >= 500) return { type: "server", status }
      if (status === 408) return { type: "timeout", status }
      return { type: "client", status }
    }
    const COOLING_TYPES = ["free-limit", "rate-limit", "unavailable", "server", "timeout"]
    const applyCooldown = (model, cls, requestStartedAt) => {
      switch (cls.type) {
        case "free-limit":
          setCooldown(model, cls.until, "FreeUsageLimit")
          break
        case "rate-limit":
          setCooldown(model, cls.until, "rate-limit")
          break
        case "unavailable":
          // 上游明确该模型不可用/已下线（400 unavailable、410 deprecated）：隔离一段时间。
          setCooldown(model, Date.now() + cfg.unavailableCooldownMs, "model-unavailable", requestStartedAt)
          break
        case "server":
          setCooldown(model, Date.now() + cfg.shortCooldownMs, `http-${cls.status}`)
          break
        case "timeout":
          // 请求超时：短冷却，与 retry hook 的 408 处理完全一致。
          setCooldown(model, Date.now() + cfg.shortCooldownMs, "request-timeout")
          break
      }
    }
    const pushPending = (key, rec) => {
      const list = pending.get(key) ?? []
      if (!list.includes(rec)) list.push(rec)
      pending.set(key, list)
    }
    // 宿主路径：按原规则处理一次失败（内部重试关闭、不可内部重试、或内部重试回退时）。
    const handleHostPath = (event, rec, cls, key, cooled = false) => {
      if (COOLING_TYPES.includes(cls.type)) {
        if (!cooled) applyCooldown(rec.model, cls, rec.at)
        if (cls.type === "unavailable") {
          // 保留归因给 retry，以便有限重试到下一个免费模型；普通 400 不冷却也不重试。
          rec.done = false
          rec.ok = true
          rec.unavailable = true
          rec.template = null
          pushPending(key, rec)
        }
        return
      }
      if (cls.type === "unsupported") {
        // 上游拒绝某个请求参数（例如 reasoningEffort）：模型本身可用，不冷却。
        // 记录待剥离参数并保留归因记录，让下一次重试的请求钩子删掉它们。
        rememberStripped(key, cls.params, rec.model)
        rec.done = false
        rec.ok = true
        rec.unsupported = true
        rec.stripParams = cls.params
        rec.template = null
        pushPending(key, rec)
        log(`RESPONSE_UNSUPPORTED_PARAM ${cls.params.join(",")} model=${rec.model}; will strip and retry (no cooldown)`)
        return
      }
      if (cls.type === "overflow") {
        // Prompt too long: the model is fine. Leave it eligible and clear the
        // sticky choice so the host's compaction + retry can pick again.
        log(`RESPONSE_CONTEXT_OVERFLOW model=${rec.model}; no cooldown, host compaction handles it`)
        // 标题请求不 pin 也不能解 pin：它的失败不能改动主请求的路由状态（冷却是全局信号，保留）。
        if (event.kind !== "title" && sticky.get(event.sessionID)?.model === rec.model) sticky.delete(event.sessionID)
        return
      }
      // 4xx 客户端错误（如格式不兼容该模型）：清除 sticky 换下一个模型尝试，但不加入长期冷却。
      log(`RESPONSE_CLIENT_ERROR status=${cls.status} model=${rec.model}; clearing sticky to try next model`)
      if (event.kind !== "title" && sticky.get(event.sessionID)?.model === rec.model) sticky.delete(event.sessionID)
    }

    // ---- 内部重试：在 http.response 钩子内换下一个免费模型重发 ----
    // 可内部重试的失败类型；其余（溢出、参数不支持、其他 4xx）交给宿主路径。
    const INTERNAL_RETRY_TYPES = new Set(COOLING_TYPES)
    // 返回 true：event.response 已被替换（成功，或候选耗尽时的合成错误）。
    // 返回 false：无法内部重试（网络错误/已中止），调用方把宿主原本收到的响应原样交回。
    // 失败模型的冷却由调用方先行执行，这里只负责换模型。
    const retryInternally = async (event, rec, first, key) => {
      const template = rec.template
      rec.template = null
      const { kind, sessionID } = event
      let from = rec.model
      // pick() 会把选中的模型记进 lastModel；若内部重试因网络错误回退，宿主路径必须
      // 像什么都没发生一样从原模型续接，不能跳过一个从未真正尝试过的模型。
      const prevLast = lastModel.get(sessionID)
      const restoreLast = () => {
        if (prevLast) lastModel.set(sessionID, prevLast)
        else lastModel.delete(sessionID)
      }
      const models = await getFreeModels()
      for (let i = 0; i < models.length; i++) {
        if (template.signal?.aborted) {
          log(`INTERNAL_RETRY_FALLBACK reason=abort`)
          restoreLast()
          return false
        }
        // 内部重试的每一跳都强制读盘：别的进程刚写入的冷却/恢复必须立刻可见（最多十次小文件读取）。
        refreshCooldowns(Date.now(), true)
        const choice = pick(models, sessionID, template.media, template.need, kind, template.needDegraded, template.aliasContext)
        if (!choice) break
        if (choice.overflow) {
          // 没有装得下的候选：溢出是宿主"故意发出去触发压缩"的交接路径，
          // 不在内部重试；恢复 lastModel，把原响应原样交回宿主。
          restoreLast()
          log(`INTERNAL_RETRY_FALLBACK reason=overflow`)
          return false
        }
        let body
        try {
          body = JSON.parse(template.bodyText)
        } catch {
          break
        }
        applyChoice(body, choice, models, template.requestedVariant, key, template.media)
        const headers = new Headers(template.headers)
        headers.delete("content-length")
        headers.delete("content-encoding")
        const hopStartedAt = Date.now()
        let next
        try {
          // 头只在内存里过这一次 fetch；原 URL 原样复用，禁止跟随重定向，沿用原请求的中止信号。
          next = await globalThis.fetch(template.url, {
            method: template.method,
            headers,
            body: JSON.stringify(body),
            signal: template.signal,
            redirect: "error",
          })
        } catch {
          log(`INTERNAL_RETRY_FALLBACK reason=${template.signal?.aborted ? "abort" : "network"}`)
          restoreLast()
          return false
        }
        if (next.ok) {
          noteSuccess(choice.id)
          try {
            // 用本跳的开始时间：更晚到达的并发失败不能被这次成功抹掉（与宿主路径一致）。
            clearUnavailableHistory(cooldownFile, choice.id, hopStartedAt)
          } catch (e) {
            log(`COOLDOWN_PERSIST_ERROR ${e?.message ?? e}`)
          }
          // 成功后粘性跟随真正服务的模型；标题请求不写粘性、不占轮询号。
          if (kind !== "title") {
            sticky.set(sessionID, { model: choice.id, at: Date.now() })
            lastModel.set(sessionID, { model: choice.id, at: Date.now() })
          }
          // 与宿主路径的成功分支一致：保留一小段归因窗口。宿主拿到的是流式 200，
          // 若流中途出错，retry 钩子仍能把失败归到真正服务的模型并冷却它。
          pushPending(key, { model: choice.id, reqId: eventRequestID(event), done: false, ok: true, at: Date.now(), template: null })
          log(`INTERNAL_RETRY_OK kind=${kind} from=${from} to=${choice.id}`)
          event.response = next
          return true
        }
        let text = ""
        try {
          text = await next.clone().text()
        } catch {}
        const cls = classifyFailure(next.status, text, next.headers.get("retry-after"))
        log(`INTERNAL_RETRY kind=${kind} from=${from} to=${choice.id} reason=${cls.type} status=${cls.status}`)
        if (!INTERNAL_RETRY_TYPES.has(cls.type)) {
          // 下一个模型返回了不可内部重试的结果（溢出/参数不支持/其他 4xx）：
          // 交给宿主路径按原规则处理（压缩、剥离后重试同一模型、或直接失败）。
          const rec2 = { model: choice.id, reqId: null, done: false, ok: false, at: Date.now(), template: null }
          if (kind !== "title") {
            sticky.set(sessionID, { model: choice.id, at: Date.now() })
            lastModel.set(sessionID, { model: choice.id, at: Date.now() })
          }
          handleHostPath(event, rec2, cls, key)
          event.response = next
          return true
        }
        applyCooldown(choice.id, cls, Date.now())
        if (kind !== "title") lastModel.set(sessionID, { model: choice.id, at: Date.now() })
        from = choice.id
      }
      // 候选耗尽：合成明确错误（含最早恢复时间）；宿主对合成失败不重试。
      const now = Date.now()
      const summary = summarizePool(models, cooldown, now)
      log(`INTERNAL_RETRY_EXHAUSTED kind=${kind} free=${summary.total} cooling=${summary.cooling.length} earliest=${summary.earliest ?? "-"}`)
      event.response = noFreeModelResponse(noFreeModelMessage(summary, { kind, now }), summary.earliest)
      return true
    }

    log(
      `loaded: catalog=runtime(ctx.model.list) prefer=${cfg.prefer.length} exclude=${cfg.exclude.length} cooldown={persisted:${cooldown.size}}`,
    )

    await ctx.session.hook(
      "http.request",
      async (event) => {
        let body
        let activeAlias
        try {
          if (event.request.method !== "POST") return
          // OpenCode 2.4+ 会 gzip 压缩 provider 请求体；先解压再解析。
          const encoding = event.request.headers.get("content-encoding") ?? ""
          let text
          if (/\bgzip\b/i.test(encoding)) {
            const bytes = new Uint8Array(await event.request.clone().arrayBuffer())
            text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text()
          } else {
            text = await event.request.clone().text()
          }
          body = JSON.parse(text)
          if (!aliasIDs.has(body?.model)) return
          activeAlias = aliases.find((a) => a.id === body.model) ?? aliases[0]
        } catch (e) {
          log(`REQ_READ_ERROR ${e?.message ?? e}`)
          return
        }

        let req = event.request
        const now = Date.now()
        const key = pendingKey(event.sessionID, event.kind)
        refreshCooldowns(now)
        sweepMemory({ pending, sticky, assigned, stripped, lastModel }, now)
        const isResponses = Array.isArray(body.input) || typeof body.input === "string" || typeof body.previous_response_id === "string"
        const payloadItems = isResponses ? body.input : body.messages
        const media = isResponses ? responsesMedia(payloadItems) : messageMedia(payloadItems)
        const need = isResponses ? estimateResponsesTokens(payloadItems) : estimateTokens(payloadItems)
        // 没有模型支持请求里的 pdf/音视频时附件会被替换成说明；窗口过滤按这个降级尺寸算。
        const needDegraded = isResponses ? estimateResponsesTokens(payloadItems, { degradable: true }) : estimateTokens(payloadItems, { degradable: true })
        // 状态性请求（previous_response_id/conversation）一律显式短路，且必须在
        // 任何选模型之前判定：不调用 pick（无二次选择竞态）、不查粘性、不读响应体
        // 建绑定。插件无法确认该状态串由哪条原始连接签发，历史也无法从 delta
        // 重建；转发给未确认上游或删 ID 发 delta 都不安全。合成 400 经
        // event.response 短路（宿主 prepare 的 http 包装见 TT.response 非空即
        // 跳过真实请求并走 http.response 链）；http.response 入口先行排除标记。
        const cursor = statefulCursor(body)
        if (cursor) {
          log(`RESP_STATEFUL_BLOCKED kind=${event.kind} cursor=${cursor} media=${mediaLabel(media)} need=${need}`)
          try {
            event.response = blockedResponse()
          } catch (e) {
            log(`RESP_CONTINUATION_FAIL ${e?.message ?? e}`)
          }
          return
        }
        const models = await getFreeModels()
        const choice = pick(models, event.sessionID, media, need, event.kind, needDegraded, activeAlias.context)
        if (!choice) {
          // 失败关闭，但不再静默：原请求体不改写（虚拟模型名不会落到任何真实模型），
          // 由插件合成一条明确的错误直接短路。详见 noFreeModelMessage。
          const poolNow = Date.now()
          const summary = summarizePool(models, cooldown, poolNow)
          const message = noFreeModelMessage(summary, { kind: event.kind, now: poolNow })
          log(
            `NO_MODEL kind=${event.kind} media=${mediaLabel(media)} need=${need} free=${summary.total} cooling=${summary.cooling.length} counts=${JSON.stringify(summary.counts)} earliest=${summary.earliest ?? "-"}; failing with explicit error`,
          )
          try {
            event.response = noFreeModelResponse(message, summary.earliest)
          } catch (e) {
            log(`NO_MODEL_FAIL ${e?.message ?? e}`)
          }
          return
        }
        if (choice.overflow) {
          log(`OVERFLOW need=${need} -> ${choice.id} (window=${choice.context}); rely on host compaction and one retry`)
        }

        // 模板保存宿主的原始请求体（选模型之前、未剥离任何参数）：内部重试换模型时
        // 从同一份原始体出发，发给 B 的参数与 B 在请求钩子里本应得到的完全一致。
        const templateText = JSON.stringify(body)
        applyChoice(body, choice, models, event.model?.variant, key, media)

        const headers = new Headers(req.headers)
        headers.delete("content-length")
        headers.delete("content-encoding") // 重写后的 body 是未压缩 JSON

        // 独立 provider 时把请求重定向到 opencode 聚合器的真实 endpoint。
        // 虚拟模型在 opencode SDK 下注册的占位 baseURL（127.0.0.1:1/v1）不可达，
        // 必须改到 opencode 的 settings.baseURL 才能到达实际网关。
        if (providerID && targetSettings?.baseURL) {
          const original = new URL(req.url)
          const upstream = new URL(targetSettings.baseURL)
          // 路径改写：把占位 baseURL 的 base path（注册占位 provider 时固定为
          // /v1）整段换成目标的 base path。目标常带前缀（如
          // https://opencode.ai/inference/openai/v1），只换 origin 会丢掉前缀打 404。
          const placeholderBase = "/v1"
          const targetBase = (upstream.pathname || "/").replace(/\/+$/, "")
          let suffix = original.pathname
          if (suffix.startsWith(placeholderBase)) suffix = suffix.slice(placeholderBase.length)
          const targetUrl = `${upstream.origin}${targetBase}${suffix}`
          // 认证：实测 opencode 网关只认目标 provider 的 headers（x-opencode-org-id），
          // 携带宿主 Bearer key 反而 401；目标没有 apiKey 时必须先清掉旧凭据。
          if (targetHeaders) {
            for (const [hk, hv] of Object.entries(targetHeaders)) {
              if (hv != null && hk) headers.set(hk, String(hv))
            }
          }
          if (targetSettings.apiKey) {
            headers.set("authorization", `Bearer ${targetSettings.apiKey}`)
          } else {
            headers.delete("authorization")
            headers.delete("x-api-key")
          }
          req = new Request(targetUrl, { method: req.method, headers, body: await req.clone().text(), signal: req.signal })
        } else if (providerID) {
          // 独立 provider 已启用但重定向目标缺失：显式失败，绝不把请求发进
          // 不可达的占位 baseURL（那会被误判为"所有免费模型都挂"）。
          log(`SEPARATE_PROVIDER_UNREACHABLE kind=${event.kind}; providerID=${providerID} has no reachable opencode endpoint — failing fast`)
          try {
            event.response = noFreeModelResponse(
              `The separate provider "${providerID}" has no reachable target. The opencode aggregator did not expose a baseURL the plugin can redirect to. Remove "providerID" from free-rotate config (fall back to opencode registration) and retry.`,
            )
          } catch (e) {
            log(`SEPARATE_PROVIDER_UNREACHABLE_FAIL ${e?.message ?? e}`)
          }
          return
        }

        event.request = new Request(req.url, { method: req.method, headers, body: JSON.stringify(body), signal: req.signal })

        // 新请求开始时丢弃上一轮已成功、仅用于流内 retry 的窗口记录，避免它们
        // 越积越多导致后续失败无法归因。
        const list = (pending.get(key) ?? []).filter((r) => !r.done && !r.ok)
        list.push({
          model: choice.id,
          reqId: eventRequestID(event),
          done: false,
          ok: false,
          at: Date.now(),
          // 内部重试模板：url/method 原样；headers 是已去掉 content-length/encoding 的
          // 副本，只在内存里过一次 fetch，绝不写日志或状态文件；请求结束即释放。
          template: {
            url: req.url,
            method: req.method,
            headers: new Headers(headers),
            bodyText: templateText,
            need,
            needDegraded,
            media,
            aliasContext: activeAlias.context,
            requestedVariant: event.model?.variant ?? null,
            signal: req.signal,
          },
        })
        pending.set(key, list)
        // 标题请求不 pin：它不能改变后续主请求的粘性或轮询位置。
        if (event.kind !== "title") sticky.set(event.sessionID, { model: choice.id, at: Date.now() })
        log(`REQ kind=${event.kind} media=${mediaLabel(media)} need=${need} -> ${choice.id} (${choice.why})`)
      },
      { providerID: regProvider },
    )

    await ctx.session.hook(
      "http.response",
      async (event) => {
        // 第一行排除合成短路响应：它不是上游结果，不得冷却/归因任何在途请求，
        // 尤其同 session 并发时会被 findPending 误匹配到别的 pending。
        if (isSyntheticBlocked(event.response)) {
          log(`RESPONSE_SYNTHETIC_IGNORED kind=${event.kind}; synthetic response not attributed`)
          return
        }
        const key = pendingKey(event.sessionID, event.kind)
        const { rec, ambiguous } = findPending(event, key)
        if (!rec) {
          if (ambiguous) {
            // 无法判断这是哪个在途请求的响应：不冷却任何模型；只移除已完成的
            // 记录，保留仍在途的，让后续失败仍可归因。
            const live = (pending.get(key) ?? []).filter((r) => !r.done)
            if (live.length) pending.set(key, live)
            else pending.delete(key)
            // 歧义失败无法归咎到具体模型，不冷却；但也不能把会话粘在刚失败的
            // 模型上反复重试：清掉粘性，下一次请求从失败模型的下一个续接。
            if (!event.response?.ok && event.kind !== "title") sticky.delete(event.sessionID)
            log(`RESPONSE_AMBIGUOUS kind=${event.kind}; multiple in-flight requests, not cooling any model`)
          }
          return
        }
        const res = event.response
        if (res.ok) {
          // 成功也是健康信号：最近成功的模型在轮询环上排前。
          noteSuccess(rec.model)
          try {
            clearUnavailableHistory(cooldownFile, rec.model, rec.at)
          } catch (e) {
            log(`COOLDOWN_PERSIST_ERROR ${e?.message ?? e}`)
          }
          rec.ok = true
          rec.at = Date.now()
          rec.template = null // 成功后不再需要请求模板，释放内存（带图时可达数 MB）
          // 不读响应体：流式响应在此不得被 clone().text() 阻塞或无界缓冲。
          // 保留一小段成功窗口：流内错误仍会走 retry hook 记录冷却；随后由 sweep 释放。
          return
        }
        // retry 可能已先消费该记录（先到的 retry 不再重复处理响应）。
        if (rec.done) return
        rec.done = true
        removePending(key, rec)
        let message = ""
        // 额度耗尽的文本可能落在任何非 2xx 状态上（实测 400/403/429 都有）；
        // 2xx 的流式响应绝不 clone，避免阻塞或无界缓冲。
        try {
          message = await res.clone().text()
        } catch {}
        const cls = classifyFailure(res.status, message, res.headers.get("retry-after"))
        if (cfg.internalRetry && rec.template && INTERNAL_RETRY_TYPES.has(cls.type)) {
          // 内部重试：先按宿主路径同样的规则冷却失败的模型，再在钩子内换下一个
          // 免费模型重发。宿主只看到最终结果，不消耗它的重试预算。
          applyCooldown(rec.model, cls, rec.at)
          const handled = await retryInternally(event, rec, cls, key)
          if (handled) return
          // 网络错误/已中止：原响应原样交回，补齐宿主路径的剩余处理（不重复冷却）。
          handleHostPath(event, rec, cls, key, true)
          return
        }
        handleHostPath(event, rec, cls, key)
      },
      { providerID: regProvider },
    )

    await ctx.session.hook(
      "retry",
      (event) => {
        if (event.model.providerID !== regProvider || !aliasIDs.has(event.model.id)) return
        const e = event.error
        const status = e.status ?? 0
        // 插件自己合成的失败（无可用免费模型 / 续写门）不可重试。宿主会按消息
        // 文本把它归类（实测归成 provider.rate-limit）并退避重试约十次，白等
        // 一分多钟，而免费池的状态不会因此改变。这里显式否决，立即以明确信息失败。
        if (status === 400 && isSyntheticFailure(e)) {
          log(`RETRY attempt=${event.attempt} model=- type=${e.type} status=400 (synthetic failure); not retrying`)
          event.decision = { retry: false }
          return
        }
        const key = pendingKey(event.sessionID, event.kind)
        const { rec, ambiguous } = findPending(event, key, { includeOk: true })
        if (!rec && ambiguous) {
          // 与响应钩子的 ambiguous 分支一致：只清掉已完成的记录，仍在途的请求
          // 必须保留，否则后续带 id 的响应再也归不到任何模型。
          const live = (pending.get(key) ?? []).filter((r) => !r.done)
          if (live.length) pending.set(key, live)
          else pending.delete(key)
          // 重试事件本身就意味着一次失败：不冷却（归因不明），但清掉粘性，
          // 下一次请求从失败模型的下一个续接，而不是粘在同一个模型上。
          if (event.kind !== "title") sticky.delete(event.sessionID)
        }
        const unsupportedParams = status === 400 ? parseUnsupportedParams(e.message) : []
        const unsupported = status === 400 && !!rec && (unsupportedParams.length > 0 || !!rec.unsupported)
        if (unsupported) rememberStripped(key, unsupportedParams.length ? unsupportedParams : rec.stripParams ?? [], rec?.model)
        // 响应钩子可能已将可归因的模型标为不可用并冷却；retry 先于响应到达时，
        // 仅凭通用错误文本无法判定，这里再读取响应钩子已记录的不可用标记。
        const unavailable = (status === 400 || status === 410) && !!rec && (classifyProviderError(e.message) === "model-unavailable" || rec?.unavailable)
        const overflow = status === 400 && !!rec && isContextOverflow(e.message)
        // 400 + "Free usage limit reached" 与 429 同属额度耗尽（不依赖 rec：
        // 响应钩子可能已先消费掉归因记录，这里仍要允许重试并轮换）。
        const freeLimit = /FreeUsageLimit|Free usage limit/i.test(String(e.message ?? ""))
        // 通用 400 什么都不能证明：把归因留给 http.response，由它读取响应体判断。
        const generic400 = status === 400 && !unavailable && !freeLimit && !overflow && !unsupported
        if (rec && !rec.done && !generic400) {
          rec.done = true
          removePending(key, rec)
          if (status === 429 || freeLimit) {
            const until = errorRetryAfter(e) ?? (freeLimit ? nextUtcMidnight() : Date.now() + cfg.freeLimitCooldownMs)
            setCooldown(rec.model, until, freeLimit ? "FreeUsageLimit" : "rate-limit")
          } else if (status >= 500) {
            setCooldown(rec.model, Date.now() + cfg.shortCooldownMs, `http-${status}`)
          } else if (status === 0 && /timeout|transport/i.test(e.type ?? "")) {
            // 超时/传输错误没有状态码：给短冷却，避免刚失败的模型立刻被再选中
            // （与 408 的处理对齐：短冷却既不无限重试，也不长期逐出）。
            setCooldown(rec.model, Date.now() + cfg.shortCooldownMs, "request-timeout")
          } else if (unavailable && !rec.unavailable) {
            setCooldown(rec.model, Date.now() + cfg.unavailableCooldownMs, "model-unavailable", rec.at)
          }
          // 4xx 客户端错误不冷却模型：换模型也修不好坏请求，只会逐次污染整个池。
          // unsupported-parameter 例外也不冷却：剥离参数后重试同一模型即可。
          // 400 free-limit 例外见上：那是额度耗尽，必须冷却并轮换。
        }
        if (overflow) {
          log(`RETRY_CONTEXT_OVERFLOW model=${rec?.model ?? "?"}; no cooldown, host compaction handles it`)
        }
        // 只有粘性仍指向失败模型时才清除；不支持的参数会在下一次请求里被剥离，
        // 模型本身可用，因此保留粘性继续重试同一模型。
        if (!unsupported && !generic400 && rec && sticky.get(event.sessionID)?.model === rec.model) sticky.delete(event.sessionID)
        // 429/5xx 可重试；408 给一次重试但同 attempt 不再无限重试（上游自身有上限）；
        // 不可恢复 4xx（400/404/422/401/403）不盲目轮换，但 unsupported-parameter
        // 可以剥离参数做最多三次有界重试。
        const typeRetryable = /rate-limit|quota|internal|transport|timeout|overloaded|unavailable/i.test(e.type ?? "")
        const retryable = status === 429 || freeLimit || status >= 500 || (status < 400 && typeRetryable)
        const status408 = status === 408
        // attempt 缺失或非整数时保持既有行为（只给一次机会，不因目录大小变化而卡死）。
        const boundedUnsupported = Number.isInteger(event.attempt) && event.attempt <= 3
        const unsupportedRetry = unsupported && (Number.isInteger(event.attempt) ? boundedUnsupported : true)
        log(`RETRY attempt=${event.attempt} model=${rec?.model ?? "?"} type=${e.type} status=${e.status ?? "-"}${status408 ? " (408 single retry)" : ""}${freeLimit ? " (free-limit)" : ""}${unsupported ? " (unsupported-param)" : ""}${ambiguous ? " (ambiguous)" : ""}`)
        if (status408) {
          // 408 只重试一次：给短冷却既避免无限重试，又不会把模型长期逐出池子。
          if (rec) setCooldown(rec.model, Date.now() + cfg.shortCooldownMs, "request-timeout")
          event.decision = { retry: true, delay: cfg.retryDelayMs }
        } else if (retryable || (unavailable && Number.isInteger(event.attempt) && event.attempt <= (catalog?.length ?? 0)) || unsupportedRetry) {
          event.decision = { retry: true, delay: cfg.retryDelayMs }
        }
      },
      { providerID: regProvider },
    )

    return () => {
      try {
        controller?.abort()
      } catch {}
    }
  },
}
