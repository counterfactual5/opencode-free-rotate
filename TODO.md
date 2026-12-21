# TODO

## v0.4.6（与其他改动攒批发布，已定稿的设计）

### 媒体感知路由（pdf / video / audio）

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
- 改为：pdf/video/audio 按部件 base64 载荷字节数设保守下限（大附件按
  页数/时长量级估算），避免媒体请求被路由进过小的窗口。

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

## 已决定暂不做

- （无）
