// 免费池与持久化层：目录过滤 / 冷却读写（多进程安全）/ 会话内存清理 /
// 虚拟模型 context 窗口计算。不依赖 OpenCode 的 ctx，纯数据操作。

import fs from "fs"

const COOLDOWN_FILE = "free-rotate.cooldowns.json"
const MAX_COOLDOWN_ENTRIES = 200
const PENDING_TTL_MS = 60 * 60_000 // 超过 1 小时仍无响应的请求视为已死
const PENDING_OK_TTL_MS = 5 * 60_000 // 成功响应后留一小段窗口，供流内错误触发 retry 冷却
const STICKY_TTL_MS = 6 * 60 * 60_000
const ASSIGNED_TTL_MS = 24 * 60 * 60_000
const MAX_TRACKED_SESSIONS = 2_000

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v)

// 只接受 opencode 主目录里的明确零价模型：
// - providerID 必须精确等于 "opencode"（opencode-go 是订阅渠道，自动排除）
// - 价签必须同时给出 input/output/cache.read/cache.write，且全部为 0
// - 任一字段缺失、非数组、空数组或非零都拒绝（绝不当成免费）
export const isFreeModel = (m, autoModelID, exclude) =>
  m?.providerID === "opencode" &&
  typeof m.id === "string" &&
  m.id.length > 0 &&
  m.id !== autoModelID &&
  m.enabled === true &&
  m.status === "active" &&
  !exclude.includes(m.id) &&
  Array.isArray(m.cost) &&
  m.cost.length > 0 &&
  m.cost.every((c) => c?.input === 0 && c?.output === 0 && c?.cache?.read === 0 && c?.cache?.write === 0)

// 虚拟模型上报给 OpenCode 的 context 窗口：取"当前可用"（目录内、未冷却）模型的最大 context，
// 再被用户配置的 contextLimit 封顶；一个可用模型都没有时直接用 contextLimit，不编造数字。
// 必须同步且便宜：它在 model.transform 回调里被调用，OpenCode 每次 rebuild 都会重放。
// 输出不在此处维护——单次请求的 output 由 http.request 直接 clamp 到所选模型的 output。
export function effectiveContext(catalog, cooldown, now = Date.now(), limits = {}) {
  const cap = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback)
  const contextLimit = cap(limits.context, 1_048_576)
  let maxContext = 0
  for (const m of catalog ?? []) {
    if (cooldown?.get(m.id)?.until > now) continue
    if (m.context > maxContext) maxContext = m.context
  }
  return maxContext > 0 ? Math.min(maxContext, contextLimit) : contextLimit
}

// ---- 冷却持久化：跨重启 + 多进程（Warp / 多窗口）共享 ----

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
// 避免两个进程交错读旧值导致丢条目。抢不到锁时限时等待，超时后降级为原来的
// 尽力合并（不比旧实现更差），过期锁按 mtime 清理以防崩溃残留。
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

// 先读后合并再原子 rename：多进程各自只追加/延长自己的条目，不会清空别人的冷却。
export function writeCooldown(file, model, until, reason, now = Date.now()) {
  const lock = `${file}.lock`
  const locked = (() => {
    try {
      return acquireDirLock(lock)
    } catch {
      return false
    }
  })()
  try {
    const merged = readCooldowns(file, now)
    const prev = merged.get(model)
    if (!prev || prev.until < until) merged.set(model, { until, reason })
    const entries = [...merged.entries()].sort((a, b) => b[1].until - a[1].until).slice(0, MAX_COOLDOWN_ENTRIES)
    writeJsonAtomic(file, {
      version: 1,
      updatedAt: new Date(now).toISOString(),
      cooldowns: Object.fromEntries(entries),
    })
    return new Map(entries)
  } finally {
    if (locked) {
      try {
        fs.rmdirSync(lock)
      } catch {}
    }
  }
}

export { COOLDOWN_FILE }

// 冷却文件读盘合并的节流窗口（毫秒）：多进程各自最多每 5 秒重新读一次磁盘。
export const COOLDOWN_REFRESH_MS_EXPORT = 5_000

// ---- 会话内存清理：只清理已完成或明显超时的请求；新近仍进行中的请求保留 ----
export function sweepMemory({ pending, sticky, assigned }, now = Date.now(), limits = {}) {
  const pendingTtlMs = limits.pendingTtlMs ?? PENDING_TTL_MS
  const pendingOkTtlMs = limits.pendingOkTtlMs ?? PENDING_OK_TTL_MS
  const stickyTtlMs = limits.stickyTtlMs ?? STICKY_TTL_MS
  const assignedTtlMs = limits.assignedTtlMs ?? ASSIGNED_TTL_MS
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
}
