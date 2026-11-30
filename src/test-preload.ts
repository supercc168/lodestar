/**
 * Isolate the Bun test process from real Lodestar credentials and XDG state.
 * (上游 b264b60 按线移植:mkdtemp 临时根 + 最小 config + env 注入 + 清理。)
 *
 * 必须是 bunfig.toml [test].preload 的第一项 —— src/config.ts 在模块加载时
 * 即读 CONFIG_FILE(config.ts `export const config = loadConfig()`),
 * env 注入必须先于任何读 paths/config 的模块执行(feishu-test-mock 也在其后)。
 */
import { afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const testRoot = mkdtempSync(join(tmpdir(), 'lodestar-test-'))
const testTmp = join(testRoot, 'tmp')

// 系统临时目录与线上 daemon 共用：收件附件目录的创建和按年龄清理等逻辑在测试里只能落在
// 测试自己的临时目录，进程退出时随 testRoot 一起删除。子进程继承同一设置。
mkdirSync(testTmp)
process.env.TMPDIR = process.env.TMP = process.env.TEMP = testTmp

// 配置与运行状态也放在 testTmp 之下：隔离断言要求 LODESTAR_CONFIG / CODEX_HOME 等
// 路径位于 os.tmpdir()（即 testTmp）前缀内。
const configFile = join(testTmp, 'config.toml')
const dataDir = join(testTmp, 'data')
const codexHome = join(testTmp, 'codex')
const claudeConfigDir = join(testTmp, 'claude')

mkdirSync(dataDir, { recursive: true })
mkdirSync(codexHome, { recursive: true })
mkdirSync(claudeConfigDir, { recursive: true })
// config 模板(并集合并,保留本地差异点 D-02 保护线):
// - [feishu].app_id/app_secret 用本地哨兵值(src/config.ts 缺则 throw;
//   test-preload.test.ts 按该值锁定隔离不变式);
// - [runtime].projects_root 指向临时根,项目解析不落真实 homedir(上游同款行为);
// - [token_source.glm] 随上游并入:合并后上游 token-source 注册表在树内,
//   上游派生的测试依赖该确定性来源;本地 slim 适配层不受影响。
writeFileSync(configFile, [
  '[feishu]',
  'app_id = "test_app_id"',
  'app_secret = "test_app_secret"',
  '',
  '[runtime]',
  `projects_root = "${testRoot.replace(/\\/g, '\\\\')}"`,
  '',
  '[token_source.glm]',
  'base_url = "https://open.bigmodel.cn/api/anthropic"',
  'auth_token = "test-token"',
  'model = "GLM-5.2"',
  '',
  '[deepseek-harness]',
  'api_key = "test-dsh-key"',
  'model = "deepseek-v4-pro"',
  '',
].join('\n'))
writeFileSync(join(claudeConfigDir, 'settings.json'), '{"env":{}}\n')

process.env.NODE_ENV = 'test'
// 慢机器上 DSH 原生初始化可能超过 30 秒；测试放宽请求时限，生产默认不变。
process.env.LODESTAR_DSH_TIMEOUT_MS ||= '180000'
// Codex app-server 原生握手/回合请求同理。
process.env.LODESTAR_CODEX_TIMEOUT_MS ||= '180000'
const testRuntime = join(testRoot, 'agent-runtime')
mkdirSync(testRuntime)
writeFileSync(join(testRuntime, 'package.json'), '{"private":true,"type":"module"}\n')
symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(testRuntime, 'node_modules'), 'junction')
process.env.LODESTAR_TEST_AGENT_RUNTIME_ROOT = testRuntime
process.env.LODESTAR_CONFIG = configFile
process.env.LODESTAR_DATA_DIR = dataDir
process.env.CODEX_HOME = codexHome
process.env.CLAUDE_CONFIG_DIR = claudeConfigDir
// 在受管 Agent 会话里跑测试时，这些变量指向线上 daemon 与真实 capability；子进程继承
// 后，`lodestar agent` 之类的测试会请求线上 daemon。测试需要时自行设置。
for (const name of ['LODESTAR_AGENT_ROLE', 'LODESTAR_AGENT_URL', 'LODESTAR_AGENT_CAPABILITY', 'LODESTAR_AGENT_SESSION', 'DSH_LODESTAR_AGENT_CONTEXT']) {
  delete process.env[name]
}

// The machine's proxy must not choose the transport a test exercises. With a proxy in
// the environment, loopback and bypassed requests leave `globalThis.fetch` for Bun's
// direct dispatcher and skip fetch mocks; without one, non-loopback requests probe the
// system proxy. Tests of proxy routing pass an explicit environment instead.
for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
  delete process.env[name]
  delete process.env[name.toLowerCase()]
}
process.env.NO_PROXY = process.env.no_proxy = '*'

const removeTestRoot = () => {
  try { rmSync(testRoot, { recursive: true, force: true }) } catch {}
}
// `bun test` 不触发 process 的 exit 事件，测试根目录（含私有临时目录）以前每次都残留在
// 系统临时目录里：测试进程改用预加载里的全局 afterAll（全部测试文件结束后执行）。以
// `--preload` 加载本文件的普通子进程不能调用 afterAll，仍在退出时清理。
try { afterAll(removeTestRoot) } catch { process.on('exit', removeTestRoot) }
