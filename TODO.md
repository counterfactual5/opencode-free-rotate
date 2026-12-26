# TODO

## v0.5.5 已实现（待发布）：多别名共享免费池

- 新增可选配置 `aliases`（数组，每项 `{ id, context?, output? }`）：多个虚拟别名
  共享同一免费池（冷却、轮询、粘性、健康记忆），各自声明目录里的 `limit.context`。
  不填时退化为 `[{ id: autoModelID }]`。
- 典型用法：保留 `free-rotate`（动态取池中最大窗口，如 1M），再加
  `free-rotate-200k`（`context: 200000`），让宿主对小模型回退场景按 200K 压缩，
  而不是总是按 1M。
- 200K 别名路由阈值取 `min(need + contextReserve, aliasContext)`，避免 200K 池子
  里的模型因为要求 `need + 32K` 窗口而被全部过滤。
- 内部重试模板携带 `aliasContext`，每一跳沿用同一上限；`isFreeModel` 接受别名
  id 集合（字符串向后兼容）；响应/重试钩子用 `aliasIDs.has` 识别所有别名。
- 注册日志改用合并 id 列表（`REGISTER_OK free-rotate,free-rotate-200k`）；单个
  别名时与旧日志兼容。回归测试 `test/multi-alias.test.mjs`（8 条，5 条在无此
  改动时失败）。

## v0.5.4 已实现（待发布）：冷启动时别名尽早注册

- 宿主把 `model.transform` 回调延迟到目录构建时执行。冷启动若宿主先解析 agent 的模型，
  `agents.general/explore.model = opencode/free-rotate` 会因别名尚不存在而回退到父会话
  模型（实测 2026-12-23/24：subagent 全部跑在 llm-christmas/auto 上）。插件在 setup
  末尾主动触发一次 `ctx.model.list()`，让别名尽早进入目录。

## v0.5.3 已发布：三路并行审计修复

路由与轮换（每项都有修复前会失败的回归测试）：
- 内部重试成功后保留一段归因窗口：流中途出错时，retry 钩子能把失败归到真正
  服务的模型并冷却它，不再粘着坏模型反复重试。
- 标题请求的失败（含歧义）不再改动主请求的粘性；冷却仍保留（全局信号）。
- 内部重试成功时用"本跳开始时间"清不可用历史，不会抹掉并发的更新失败。
- 被裁掉的模型回到目录后重新参与健康跟踪，别的进程写的新记录不再被洗掉。

媒体与估算：
- 自注册的别名声明全部五类输入（`text/image/pdf/audio/video`）；注册回调读取的
  `catalog` 先于回调声明（宿主立即执行回调也不再 TDZ）；回调延迟执行时日志记
  `REGISTER_PENDING` 而非误报成功。
- PDF 页数只认页树 `/Count`（书签的 `/Count` 不算页数），无 `/Count` 时数未压缩
  页对象；`file.data` 形式的载荷同样按页数估算。
- Responses 的文本附件按解码字节估算，且不再被当成需要视觉的二进制。
- 通用二进制 MIME（octet-stream 等）+ `.pdf/.mp3/.mp4…` 扩展名按扩展名推断类型。
- 没有支持附件的模型时，窗口过滤按降级后的尺寸算，大 PDF 不再误走溢出交接。
- `document` 进入日志标签；URL 形式的文件名先去掉查询串；`contextReserve`
  校验类型；Responses 的 reasoning 摘要数组与 encrypted_content 计入上下文。

已核实、暂不改（记录原因）：
- 响应钩子在无 requestID 且只有一条在途记录时，可能把同会话同类型的"外来"
  响应（用户中途切到真实模型）归到 free-rotate 模型上。修法需要先验证宿主在
  http.response 里传的是否就是请求钩子产出的同一个 Request 对象；未验证前不动。
- 低码率音频/视频会被低估（启发式按 128kbps / 1.2MB/s 折算）；估算取向是
  "温和偏大"，低估方向靠溢出交接兜底，暂不调整。

## v0.5.2 已发布：跨协议推理历史清洗

- 在 `applyChoice`（首发与内部重试共用）中，只从 Chat `messages` 里 `role === "assistant"` 的历史消息移除顶层 `reasoning_details`。不动 `reasoning_content`、assistant 正文、tool_calls、user/tool/system 消息、Responses `input`、`provider_metadata` 或 `reasoning_opaque`。
- 根因：宿主始终只看到虚拟模型 `opencode/free-rotate`，不会感知插件内部从 Nemotron 切到 Muse；Muse 网关拒绝前一模型留下的 `reasoning_details`（需匹配 provider_metadata）。
- 回归测试覆盖 helper 的 copy-on-write/idempotence、首发、内部单跳/多跳、Responses no-op 与字段保留；10/10 新测、170/170 全量通过。

## v0.5.1 已发布：媒体感知路由

- **别名必须声明输入类型**（实证 2026-12-22）：宿主按"选中模型"的能力决定附件能否
  随请求发送，而选中的是别名 `free-rotate`。别名只声明 text+image 时，宿主在插件
  看到请求之前就把 PDF 换成注记 `ERROR: Cannot read "x.pdf" (this model does not
  support pdf input). Inform the user.`——任何免费模型都收不到文件。全局配置里的别名
  已改为 `input: ["text","image","pdf","audio","video"]`，README 写明了这个要求。
- **图片 / 未知二进制仍是硬闸门**；**pdf / audio / video 能力优先**：有声明了该类型
  的可用模型时只在它们里选（轮询号不泄漏到能力不匹配的模型），没有才降级。
- **降级由插件做**：把附件部件替换成可执行的说明（文件名 + "用 read 工具或 shell
  打开"），再发给下一个免费模型；日志 `MEDIA_DEGRADE types=.. to=.. files=类型:文件名`，
  载荷绝不进日志。内部重试的重发请求走同一套 `applyChoice`，降级语义一致。
- **估算器按计费驱动校准**：图片 5500；PDF 按页数（解析 `/Count`，否则 ~20KB/页）
  × 2500；音频 bytes/512、视频 bytes/3000，下限 4000。
- **溢出分支**先看能力再看窗口；内部重试每跳强制读盘同步冷却。
- 测试：12 条新用例 + 6 项变异对照全部被抓住；全量 160/160。

### 关于上游 Retry-After 的实测结论（2026-12-22）

21:29 subq 额度耗尽，Retry-After 承诺 22:35 恢复；22:37 探测仍耗尽。23:14 muse-ember
到期，23:16 探测仍耗尽。结论：Retry-After 是"一小时后再来问"，不是恢复时间。因此
冷却按 Retry-After（探测代价小），垫底维持固定 2 小时（不跟随上游，否则每小时白探
一次）。候选改进：连续 FreeUsageLimit 时垫底按次数翻倍，上限 24 小时。

## v0.5.0 已发布：内部重试

可重试失败在 `http.response` 钩子内换下一个免费模型重发；宿主只看到最终结果。
详见 README "Internal retry" 与 release 说明。

## v0.5.1 发布说明草稿（GitHub release，英文）

### Changed

- **Attachment-aware routing.** PDF, audio and video attachments now go to a
  free model that declares the matching input type whenever one is available;
  round-robin turns stay inside that capable pool. Only when no capable model
  is available does the plugin degrade: the attachment is replaced by an
  explanatory note (file name plus how to read it with tools) and the request
  is sent to the next free model. Every degradation is logged by type and file
  name only. Images and unknown binaries keep the hard fail-closed gate.
- **Declare the input types on the alias.** OpenCode decides whether an
  attachment may travel from the selected model's declared capabilities — the
  `free-rotate` alias. Without `pdf`/`audio`/`video` on the alias, OpenCode
  replaces the attachment before the plugin sees it, and no free model receives
  the file. See README for the snippet.
- **Estimates follow the billing driver.** Images use the normalized upper
  bound (5500); PDFs are estimated per page (2500 tokens, `/Count` parsed when
  available); audio ≈ bytes/512, video ≈ bytes/3000 with a 4000-token floor.
- Internal retry refreshes cooldowns from disk on every hop; the overflow
  hand-off prefers a capable model with the widest window.

### Security

- Degradation never logs or persists attachment payloads; only the media type
  and file name are recorded.

### Verification

- 160 offline tests pass (12 new). Mutation checks: removing the capability
  filter, skipping the note replacement, dropping the unknown-binary gate,
  reverting the PDF or image estimate, and ignoring capability in overflow are
  each caught.
- Live smoke (2026-12-22 15:49Z, installed v0.5.1): with both pdf-capable models cooling, a
  PDF request was degraded to a text model with the explanatory note; the agent
  opened the file with a tool and answered with the secret code inside the PDF.
  `MEDIA_DEGRADE` logged type and file name only.

## 已决定暂不做

- 垫底跟随上游 Retry-After（方向相反，见实测结论）。
- 连续额度失败时垫底翻倍（候选，待数据）。
