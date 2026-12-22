# TODO

## v0.5.0 已实现（待发布）

- **内部重试**（`internalRetry`，默认开）：可重试失败（429 / 任意状态码的
  FreeUsageLimit 文本 / 5xx / 408 / 400-410 模型不可用）在 `http.response`
  钩子内换下一个免费模型重发，宿主只看到最终结果（成功，或候选耗尽时带最早
  恢复时间的合成错误），不再进入宿主的重试循环。不触发：溢出（交宿主压缩）、
  不支持的参数（剥离后重试同一模型）、其余 4xx、歧义、合成响应。
  回退：内部 fetch 网络错误 / 已中止 / 没有装得下的候选 → 原响应原样交回，
  并恢复 `lastModel`，宿主路径像什么都没发生一样续接。
  安全：请求头只作内存副本过一次 fetch，原 URL、`redirect: "error"`、沿用中止
  信号；日志经 `redactSecrets` 脱敏（有测试锁定）。
- 歧义失败后清掉粘性，下一次请求轮换到下一个模型；歧义成功保留粘性。
- 重试时优先最近成功的模型。宿主硬编码首发 + 10 次重试（Effect Activity
  调度器 `attempt <= 10`，本机 2.x 实测，不可配置）；内部重试绕开了这个上限。
- 超时/传输错误（无状态码）给短冷却，避免刚失败的模型被立刻再选中。
- 垫底时长 6 小时 → 2 小时（测试锁定 `FAIL_DEMOTE_MS === 2h`）。
- `prefer` 策略已整体删除：只剩健康感知轮询一种策略，`prefer` 列表降为同健康
  档内的排序提示；旧配置里的 `strategy`/`explore` 键被忽略。

### 关于上游 Retry-After 的实测结论（影响后续设计）

2026-12-22 21:29 subq 额度耗尽，上游 `Retry-After` 承诺 22:35 恢复；22:37 冷却
到期立刻探测，**仍然返回 FreeUsageLimit**，又给了新的 ~65 分钟窗口。结论：
上游的 Retry-After 是"一小时后再来问"，不是"额度恢复时间"，真实额度窗口更长
（可能按天）。因此：
- 冷却仍按 Retry-After（探测频率最多每窗口一次，代价小）。
- 垫底**不**跟随上游时间（否则每小时白探一次且每次都失败）；固定 2 小时让
  额度未恢复的模型只在别无选择时才被碰。
- 候选改进：连续 FreeUsageLimit 时垫底按次数翻倍（类似 model-unavailable 的
  `recordUnavailable` 退避），上限 24 小时。

## 下一批：媒体感知路由（pdf / video / audio）

**动机（现状缺陷）**：`partNeedsVision()` 把 PDF/视频/语音一律粗略当作"需要视觉"，
只按 image 能力过滤。而 OpenCode 宿主对模型不支持的附件的处理是**静默降级**
（官方文档："If the model does not support an attachment's type, OpenCode sends
a short note in its place"）——PDF 被换成一句注记，模型看不到内容却照常回答。
现状下发 PDF 可能路由到 4 个不声明 pdf 的模型，触发这种静默丢失。

**用户已拍板的语义**：

- pdf / video / audio：**能力优先（prefer），不硬性报错**。支持该类型的模型
  排前面；全部不可用时按现有规则降级路由。理由：agent 场景里附件在磁盘上，
  模型看不到内联附件仍可通过 read / shell 工具读取文件，降级是安全的。
- image：**维持 fail-closed 硬闸门不变**。图片是原样透传给供应商的，纯文本
  模型会直接拒绝整个请求（宿主不会替图片降级），不能赌。

### 设计：三道闸门

1. **媒体优先级**（新增）：按消息部件的 mime 识别实际需要
   `{image, pdf, video, audio}`。image 仍是硬约束（见上）；pdf/video/audio
   作为分区排序键：`capabilities.input` 声明了所需类型的模型排在前面，
   排序在健康环分组之后、组内生效。首选分区为空（全部冷却/额度耗尽）时，
   按现有规则在其余模型里选，日志记录降级原因。
2. **窗口硬约束**（细化现有逻辑）：媒体请求的溢出分支优先挑"声明了所需
   媒体且窗口最大"的模型（如 pdf 溢出挑 subq 4M 而非 200k 模型），
   纯文本请求维持现状。
3. **排序**：幸存者里仍按 健康环 → 轮询 → prefer。

### 估算器修正

- 现状：任何附件一律按 `IMAGE_TOKEN_ESTIMATE = 4000` 估；50 页 PDF 被估成
  4000 token，严重低估。
- **原则：媒体 token 的计费驱动是像素/页数/秒数，不是字节数**；字节只能
  作解析不出驱动量时的保守代理。
- 校准表（供应商典型计费：图片≈像素/750，PDF≈每页 300–3000，视频≈300/秒，
  音频≈32/秒）：

| 类型 | 估算方式 | 依据 |
|---|---|---|
| image | 常数 4000 → **5500** | 宿主把图片规范到最大 2000×2000，最坏 ≈ 5333（Anthropic 公式），常数取略高于上界 |
| pdf | 尽力解析页数（解 base64 后在头尾找 `/Count`）→ **页数 × 2500**；解析不出按字节保守折算 | 每页计费 300–3000，取保守档 |
| audio | **bytes / 512**（≈128kbps 码率 × 32 token/秒），下限 4000 | WAV 等高码率格式会被高估——方向安全 |
| video | **bytes / 3000**（≈1.2MB/s 码率 × 300 token/秒），下限 4000 | 低码率视频被高估——方向安全 |

- 校准取向取"温和偏大"：降级语义下估大的最坏代价只是绕开一个其实塞得下
  的模型或走降级路径；估小的最坏代价是供应商拒绝 + 重试/压缩弯路。

### 目录池子现状（2026-12-21 快照，实现时需重查）

| 类型 | 声明的模型 | 池子 |
|---|---|---|
| image | hy4, muse-ember, mimo, deepseek, nemotron-super-vl, subq | 6 |
| pdf | muse-ember, subq | 2 |
| video | mimo | 1 |
| audio | mimo | 1 |

video/audio 只有 mimo 一个 → 降级路径（其余 9 个 + 工具读取）会是常态而非
例外，这正是用户选降级的原因。

### 测试要点

- 带 PDF 的请求：优先路由到 muse-ember/subq；两者都冷却时降级到普通模型，
  日志含降级原因；不带 PDF 的请求不受影响。
- 图片请求：fail-closed 行为与现状逐字一致（回归）。
- 溢出分支：pdf + 超大请求 → 选声明 pdf 且窗口最大的模型。
- 估算器：50 页 PDF 的估算显著大于单张图。
- 变异对照：偏好分区被移除 / 硬闸门误伤 pdf / 估算退回 4000 各有测试能抓住。

### 实现时需核实的开放项

- 宿主替换附件的"short note"里是否包含文件路径（决定降级后模型能否直接
  用工具读文件；用户断言可以——待一次性实测确认）。
- `capabilities.input` 里 pdf 的确切字面量（目录 API 返回 `input: [..., "pdf"]`，
  插件读运行时目录时以实际值为准）。

## v0.5.0 发布说明草稿（GitHub release，英文）

### Changed

- **Internal retry.** Retryable failures (429, free-limit exhaustion on any
  status code, 5xx, 408, model-unavailable) are now handled inside the plugin by
  re-issuing the request to the next eligible free model. The host only sees the
  final outcome, so its retry budget (initial attempt plus 10 retries) and the
  "attempt N" UI no longer apply to rotation. Context overflow, unsupported
  parameters, other 4xx and ambiguous responses still follow the host path. If
  the in-process request fails (network error, abort, no candidate fits), the
  original response is returned unchanged. `internalRetry: false` restores the
  previous behaviour.
- An ambiguous failure clears the session's sticky model so the next request
  rotates; retries prefer the most recently successful model; transport errors
  without a status code cool the model briefly.
- The legacy `prefer` strategy and the `strategy` / `explore` keys are removed;
  `prefer` now only orders models inside the same health tier.
- Health demotion shortened from 6 hours to 2.

### Security

- In-process re-issue reuses the host request's headers in memory only, against
  the original URL, with redirects refused and the abort signal honored; scoped
  to the `opencode` provider. Log lines are redacted before reaching disk.

### Verification

- 148 offline tests pass (15 new for internal retry); mutation checks on a copy
  of the release confirm the tests catch a disabled loop, an ignored abort, a
  wrong fallback, and an overflow candidate being re-issued.
- Live gateway smoke test: （发布时填写）

## 已决定暂不做

- 垫底跟随上游 Retry-After（见上面的实测结论，方向相反）。
