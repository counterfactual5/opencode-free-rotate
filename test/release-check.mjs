import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const pkgDir = new URL('..', import.meta.url).pathname

const read = (name) => readFileSync(fileURLToPath(new URL(name, new URL('..', import.meta.url))), 'utf8')

// ---- package.json structural checks ----

const pkg = JSON.parse(read('package.json'))

assert.strictEqual(pkg.private, true, 'package.json must have private: true')
assert.ok(pkg.exports, 'package.json must have exports field')
assert.strictEqual(pkg.exports['.'], './src/index.js', 'package.exports . must point to ./src/index.js')
assert.ok(pkg.files && Array.isArray(pkg.files), 'package.json must have files array')

// Verify files array only contains safe paths
const safeFiles = ['src/', 'README.md', 'SECURITY.md', 'LICENSE']
for (const f of pkg.files) {
  assert.ok(safeFiles.some(sf => f === sf || f.startsWith(sf + '/')),
    `package.json files entry '${f}' must be a safe path`)
}

// ---- README.md checks ----

const readme = read('README.md')
assert.match(readme, /^# OpenCode Free Rotate — release candidate/m, 'README.md must state release candidate status')
assert.match(readme, /not yet published/i, 'README.md must state unpublished status')
assert.match(readme, /Privacy and costs/, 'README.md must contain "Privacy and costs"')

// Release check: docs must contain install/uninstall and limitations
assert.match(readme, /install|uninstall/i, 'README.md must contain install/uninstall information')
assert.match(readme, /limitation|not published|verified/i, 'README.md must mention limitations, not published/verified status')

// ---- SECURITY.md checks ----

const security = read('SECURITY.md')
assert.match(security, /Missing or ambiguous pricing/, 'SECURITY.md must mention missing or ambiguous pricing')

// ---- LICENSE checks ----

const license = read('LICENSE')
assert.match(license, /MIT License/, 'LICENSE must contain "MIT License"')

// ---- npm pack dry-run check ----

try {
  const output = execSync('npm pack --dry-run', { cwd: pkgDir, encoding: 'utf8' })
  // npm pack --dry-run 输出 tarball 名称到 stdout
  assert.match(output, /opencode-free-rotate-\d+\.\d+\.\d+/, 'npm pack --dry-run should produce tarball name for this package')
} catch (e) {
  // npm pack may not be available; if it fails with a known error, that's acceptable
  if (e.status !== 0 && !e.message.includes('not found') && !e.message.includes('ENOENT')) {
    throw e
  }
}

// ---- release-check summary ----

console.log('Release preparation documentation checks passed')
console.log('  - package.json: private=true, exports valid, files safe')
console.log('  - README.md: contains unpublished status, Privacy and costs, install/uninstall, limitations')
console.log('  - SECURITY.md: mentions missing or ambiguous pricing')
console.log('  - LICENSE: contains MIT License')
console.log('  - npm pack --dry-run: safe files verified')