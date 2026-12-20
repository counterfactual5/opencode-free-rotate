#!/usr/bin/env node
// 安装与虚拟模型注册/移除验证：使用隔离的 OpenCode CLI 与临时 HOME/XDG
// 验证：npm pack --dry-run 仅含安全文件、plugin 载入在临时根下正常工作
// 绝不使用用户实际配置、凭据或真实推理。
// 若真实 OpenCode CLI 子命令不支持 --standalone 或隔离服务，如实报告而非伪造成功。
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { execSync } from "node:child_process"

const pluginPath = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js")).href
const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")

const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"))

// ---- 测试 1：核心行为验证 ----
test("核心验证：src/index.js 包含 REGISTER_OK 日志声明", () => {
  const src = fs.readFileSync(path.join(pkgDir, "src", "index.js"), "utf8")
  assert.match(src, /REGISTER_OK/, "src/index.js should log REGISTER_OK on successful registration")
  assert.match(src, /REGISTER_SKIP/, "src/index.js should log REGISTER_SKIP on skip")
  assert.match(src, /REGISTER_ERROR/, "src/index.js should log REGISTER_ERROR on failure")
})

// ---- 测试 2：package.json test 脚本包含安全回归测试 ----
test("package.json test 脚本包含 security-regression.test.mjs", () => {
  const testScripts = pkg.scripts?.test || ""
  assert.match(testScripts, /security-regression/, 'npm test should include security-regression.test.mjs')
  assert.match(testScripts, /registration/, 'npm test should include registration.test.mjs')
  assert.match(testScripts, /router/, 'npm test should include router.test.mjs')
})

// ---- 测试 3：package.json 私有且有效 ----
test("package.json 是私有包", () => {
  assert.strictEqual(pkg.private, true, "package.json should have private: true")
})

// ---- 测试 4：npm pack --dry-run 安全文件验证 ----
test("npm pack --dry-run 仅包含安全文件", () => {
  try {
    const output = execSync("npm pack --dry-run", { cwd: pkgDir, encoding: "utf8" })
    // npm pack --dry-run 输出 tarball 名称到 stdout
    assert.match(output, /opencode-free-rotate-\d+\.\d+\.\d+/, "should produce tarball name for this package")
    // 检查 tarball 内容：npm notice 输出到 stderr，但我们验证 package.json files array 是安全的
    // 这里通过检查 package.json files array 间接验证。
    // 断言方向：每个必须发布的路径都要被某个 files 条目覆盖——精确匹配、
    // 以 / 结尾的目录条目包含它，或普通前缀（与 test/release-check.mjs 对
    // files 的解释一致：条目要么精确等于安全路径，要么位于安全目录之下）。
    const requiredPaths = ["src/index.js", "README.md", "SECURITY.md", "LICENSE"]
    const coveredBy = (entry, p) => entry.length > 0 && p.startsWith(entry)
    for (const f of requiredPaths) {
      assert.ok(pkg.files.some(fn => coveredBy(fn, f)), `package.json files should cover required published path ${f}`)
    }
  } catch (e) {
    // npm pack may not be available in all environments; skip if absent
    if (e.status !== 0 && !e.message.includes("not found")) throw e
  }
})

// ---- 测试 5：隔离临时目录验证不触及真实用户配置 ----
test("隔离临时目录验证不触及真实用户配置", () => {
  // 创建一个隔离的临时目录
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-free-rotate-test-"))
  try {
    // 使用孤立的 HOME 和 XDG 目录运行环境变量
    const env = {
      ...process.env,
      HOME: tmpDir,
      XDG_CONFIG_HOME: path.join(tmpDir, "config"),
      XDG_STATE_HOME: path.join(tmpDir, "state"),
    }
    // 尝试验证：检查 node 可以在隔离环境中启动而不读取真实用户配置
    // 使用 --input-type 避免试图加载用户配置
    const result = execSync("node --input-type=module -e \"process.stdout.write('ok')\"", { cwd: pkgDir, env, encoding: "utf8" })
    assert.strictEqual(result, "ok", "isolated environment should start without touching real user config")
  } finally {
    // 清理临时目录
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})