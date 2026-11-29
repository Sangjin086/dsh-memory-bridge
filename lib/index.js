/**
 * dsh-memory-bridge — 主会话长期记忆 ↔ dsh-pet 桌宠记忆的桥接插件。
 *
 * 【两套记忆的现状（已源码核实）】
 * - 主会话长期记忆：memory-palace 管理的人类可读 Markdown。
 *   · 用户级：`~/.deepseek-harness/MEMORY.md`（跨项目偏好 / 硬约束）
 *   · 项目级：自动探测工作区 `.deepseek-harness/MEMORY.md`（约定 / 决策 / 踩坑）
 *   · 每日日志：工作区 `.deepseek-harness/memory/YYYY-MM-DD.md`（默认不注入，可选）
 * - 桌宠记忆：dsh-pet 自己读写的 `memory.json` 消息流水，**核心始终是唯一读写方**，
 *   本插件绝不直接改这个文件。
 *
 * 【桥接通道】dsh-pet 在宿主半侧把记忆后端注册口子挂成 Cordis 服务 `petApi7340`：
 * - `memory.register(def)`：注册第三方记忆实现，返回注销函数（配合 ctx.effect 自动清理）。
 * - `def.recall(input)`：每轮对话前被调用，可返回补丁覆盖 `system / history / userText`；
 *   抛错 / 超时 / 非法形状由核心降级为“不修改”，不影响回复。
 * - `def.capture(turn)`：本地记忆落盘后异步接收本轮问答，返回值被忽略，失败只记日志。
 *
 * 【本插件做什么（轻量本地、不烧 token）】
 * 1. 主 → 桌（recall）：对话前同步读主会话 Markdown 要点，拼成一段前缀接到桌宠 system 上；
 *    不动桌宠历史与用户原话。读盘用同步 node:fs（文件小、毫秒级），避开 recall 硬超时。
 * 2. 桌 → 主（capture）：把桌宠每轮问答追加到桥接自己的 JSONL 缓存，供主会话侧日后提炼；
 *    **不自动回写 MEMORY.md**——提炼需要 LLM，第一版只留原始流水，避免规则硬写污染真源。
 *
 * 【版本契约注意】本地 dsh-pet 0.4.9 的 recall 入参是 `{ petId, system, history, userText }`，
 * 返回字段补丁；线上新版文档改为 `{ petId, userText, prepared, raw }`、返回整包。本插件两种
 * 形状都兼容：system 取 `input.system ?? input.prepared?.system`，返回补丁 `{ system }`。
 *
 * @module dsh-memory-bridge
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appendFile, mkdir } from 'node:fs/promises'

/** Cordis 插件行 id（与 cordis.patch.yml 一致）。 */
export const name = 'memory-bridge'

/**
 * 硬依赖 dsh-pet 暴露的宿主半侧服务；容器等它就绪后再跑 apply。
 * 服务未就绪 / 拿不到时 apply 内部仍会告警并静默退出，不把插件挂崩。
 */
export const inject = ['petApi7340']

/** dsh-pet 对外宿主半侧服务名。 */
const PET_SERVICE = 'petApi7340'

/** 本插件在桌宠记忆后端注册用的 id（不能占用内置 `native`）。 */
const PROVIDER_ID = 'memory-bridge'

/** 设置命名空间（老 host 经 settings.register 挂卡；新 host 由 Config schema 自动派生）。 */
const SETTINGS_NS = 'dsh-memory-bridge'

/** 设置服务实时快照：老 host 的 settings scope 写入，新 host 走 apply 收到的 config。 */
let liveSettings = {}

/** 注入到桌宠 system 前的段落标题。 */
const DEFAULT_HEADING = '【主会话长期记忆】'

/** 单个记忆文件注入截断上限（字符）。 */
const DEFAULT_MAX_CHARS = 3000

/** 自动检索缺省取段数。 */
const DEFAULT_AUTO_SECTIONS = 3

/** 桥接缓存目录名（落在 `<DSH_HOME>/storages/<插件名>/`）。 */
const STORAGE_DIR = 'dsh-memory-bridge'

/** 桥接缓存单文件大小上限（字节，默认 2MB）：超过后把当前文件轮换为 `.1`，再写新文件。 */
const CAPTURE_MAX_BYTES = 2 * 1024 * 1024

// ── 配置 schema（优先 schemastery；解析不到用兜底 standard-schema）─────────────

const STRING_FIELDS = ['systemHeading', 'captureFile', 'userMemoryPath', 'workspaceMemoryPath']
const BOOLEAN_FIELDS = ['enabled', 'injectUserMemory', 'injectWorkspaceMemory', 'includeDailyLog', 'captureEnabled', 'autoFindEnabled', 'autoFindFallback']
const NUMBER_FIELDS = ['maxCharsPerFile', 'autoFindMaxSections']

const DEFAULTS = {
  enabled: true,
  injectUserMemory: true,
  injectWorkspaceMemory: true,
  includeDailyLog: false,
  maxCharsPerFile: DEFAULT_MAX_CHARS,
  systemHeading: DEFAULT_HEADING,
  captureEnabled: true,
  captureFile: '',
  userMemoryPath: '~/.deepseek-harness/MEMORY.md',
  workspaceMemoryPath: '',
  autoFindEnabled: true,
  autoFindMaxSections: DEFAULT_AUTO_SECTIONS,
  autoFindFallback: true,
}

/**
 * 兜底 standard-schema：本地目录安装时常常解析不到 `@deepseek-ai/schemastery`，
 * 自带最小实现保证配置仍被校验并补默认值，而不是让整个插件加载失败。
 */
const FALLBACK_CONFIG = {
  '~standard': {
    version: 1,
    vendor: 'dsh-memory-bridge',
    validate(value) {
      const config = { ...DEFAULTS }
      if (value !== undefined && value !== null) {
        if (typeof value !== 'object' || Array.isArray(value)) {
          return { issues: [{ message: 'config must be an object', path: [] }] }
        }
        const issues = []
        for (const field of BOOLEAN_FIELDS) {
          if (value[field] === undefined) continue
          if (typeof value[field] !== 'boolean') issues.push({ message: `${field} must be a boolean`, path: [field] })
          else config[field] = value[field]
        }
        for (const field of NUMBER_FIELDS) {
          if (value[field] === undefined) continue
          if (typeof value[field] !== 'number' || !Number.isFinite(value[field])) {
            issues.push({ message: `${field} must be a finite number`, path: [field] })
          } else config[field] = value[field]
        }
        for (const field of STRING_FIELDS) {
          if (value[field] === undefined) continue
          if (typeof value[field] !== 'string') issues.push({ message: `${field} must be a string`, path: [field] })
          else config[field] = value[field]
        }
        if (issues.length > 0) return { issues }
      }
      return { value: config }
    },
  },
}

async function loadConfigSchema() {
  try {
    const loaded = await import('@deepseek-ai/schemastery')
    const z = loaded?.default ?? loaded
    if (typeof z?.object === 'function') {
      return z.object({
        enabled: z.boolean().default(true).description('总开关：关闭后不向桌宠注入主会话记忆，也不落桥接缓存。'),
        injectUserMemory: z.boolean().default(true).description('召回时是否带上用户级 MEMORY.md（跨项目偏好 / 硬约束）。'),
        injectWorkspaceMemory: z.boolean().default(true).description('召回时是否带上项目级 MEMORY.md（当前工作区约定 / 决策 / 踩坑）。'),
        includeDailyLog: z.boolean().default(false).description('是否把今日工作日志也注入桌宠上下文。默认关闭：日志较长，容易撑爆桌宠上下文。'),
        maxCharsPerFile: z.number().default(DEFAULT_MAX_CHARS).description('每个记忆文件注入时的字符上限（各自独立截断，不是总量封顶）。'),
        systemHeading: z.string().default(DEFAULT_HEADING).description('注入段落的标题，拼在记忆正文之前。'),
        captureEnabled: z.boolean().default(true).description('桌宠每轮问答落盘后，是否追加一份到桥接 JSONL 缓存（不回写主会话 Markdown）。'),
        captureFile: z.string().default('').description('桥接缓存文件路径；留空 = `<DSH_HOME>/storages/dsh-memory-bridge/pet-capture.jsonl`。'),
        userMemoryPath: z.string().default('~/.deepseek-harness/MEMORY.md').description('用户级记忆文件路径（支持 ~ 展开）。'),
        workspaceMemoryPath: z.string().default('').description('项目级记忆文件路径（支持 ~，可给 MEMORY.md 文件或工作区目录）；留空 = 自动探测 DSH_HOME 下 workspaces 里含 .deepseek-harness/MEMORY.md 的工作区，都找不到再回退 `<cwd>/.deepseek-harness/MEMORY.md`。'),
        autoFindEnabled: z.boolean().default(true).description('自动检索开关：开启后按桌宠本轮说的话，从记忆文件里挑相关段落注入（本地字符匹配，不调用模型）；关闭则注入整文件（受字数上限截断）。'),
        autoFindMaxSections: z.number().default(DEFAULT_AUTO_SECTIONS).description('自动检索时每个记忆文件最多取几段。'),
        autoFindFallback: z.boolean().default(true).description('自动检索没命中任何段落时，是否回退为注入整文件（受字数上限截断）。'),
      })
    }
  } catch {
    /* 解析不到属正常情况，静默使用兜底 schema */
  }
  return FALLBACK_CONFIG
}

/** 插件配置。 */
export const Config = await loadConfigSchema()

// ── 路径与读取纯函数 ──────────────────────────────────────────────────────────

/**
 * 解包 cordis 解析后的 cosmokit Volatile 引用：字段值可能是 `{ get(): snapshot }`，
 * 鸭子类型判外部对象，递归解包成纯数据快照。
 */
function unwrapConfig(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get === 'function' && !Array.isArray(value)) return unwrapConfig(value.get())
  if (Array.isArray(value)) return value.map(unwrapConfig)
  const out = {}
  for (const [k, v] of Object.entries(value)) out[k] = unwrapConfig(v)
  return out
}

/** 解析 DSH 数据根：环境变量优先；回落当前用户主目录下 `.dsh`。 */
function resolveHome() {
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) return process.env.DSH_HOME.trim()
  return path.join(os.homedir(), '.dsh')
}

/** 安全列目录：读不到 / 不是目录一律返回空数组，不抛错。 */
function safeReaddir(dir) {
  try {
    if (!fs.existsSync(dir)) return []
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
}

/** 目录下是否存在 `.deepseek-harness/MEMORY.md`；是则返回该目录，否则 null。 */
function probeWorkspaceDir(dir) {
  if (!dir) return null
  const mem = path.join(dir, '.deepseek-harness', 'MEMORY.md')
  return fs.existsSync(mem) ? dir : null
}

/** 探测结果缓存：工作区在进程生命周期内基本固定，避免每轮 recall 重复扫盘。 */
let cachedWorkspaceRoot = null

/**
 * 探测主会话工作区根目录（含 `.deepseek-harness/MEMORY.md`）。
 * host 进程 cwd 通常是安装目录、不等于会话工作区，故不靠 cwd：
 * 从 DSH_HOME 逐级向上找 `workspaces` 目录，再扫其下两层子目录命中即返回。
 * 命中结果缓存，复用前先校验 MEMORY.md 仍在；全部落空返回 null（回退 process.cwd()）。
 */
function findWorkspaceRoot() {
  if (cachedWorkspaceRoot && probeWorkspaceDir(cachedWorkspaceRoot)) return cachedWorkspaceRoot

  const home = resolveHome()
  const ancestors = [home]
  let cur = home
  for (let i = 0; i < 3; i += 1) {
    const parent = path.dirname(cur)
    if (!parent || parent === cur) break
    ancestors.push(parent)
    cur = parent
  }
  for (const base of ancestors) {
    const wsRoot = path.join(base, 'workspaces')
    if (!fs.existsSync(wsRoot)) continue
    for (const l1 of safeReaddir(wsRoot)) {
      const d1 = path.join(wsRoot, l1)
      const hit = probeWorkspaceDir(d1)
      if (hit) { cachedWorkspaceRoot = hit; return hit }
      for (const l2 of safeReaddir(d1)) {
        const hit2 = probeWorkspaceDir(path.join(d1, l2))
        if (hit2) { cachedWorkspaceRoot = hit2; return hit2 }
      }
    }
  }
  cachedWorkspaceRoot = null
  return null
}

/** 展开路径开头的 `~` 为用户主目录。 */
function expandHome(p) {
  if (typeof p !== 'string' || p.length === 0) return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** 同步读文本文件；不存在 / 损坏一律返回 undefined，不抛错打断召回。 */
function readTextSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    // 去 BOM（显式转义，避免源码里落不可见字符）
    return raw.replace(/^\uFEFF/, '').trim()
  } catch {
    return undefined
  }
}

/** 按字符上限截断，超出补省略标记。 */
function trimTo(text, max) {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : DEFAULT_MAX_CHARS
  if (text.length <= limit) return text
  return text.slice(0, Math.max(0, limit - 1)) + '…'
}

/** 本地日期 YYYY-MM-DD。 */
function todayStamp() {
  const d = new Date()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

/**
 * 解析各记忆文件绝对路径。
 * 项目级路径优先级：显式配置 > 自动探测工作区 > process.cwd() 回退。
 * 今日日志跟随项目级 MEMORY.md 所在工作区，不再按进程 cwd 拼。
 */
function resolveMemoryPaths(cfg) {
  const userPath = expandHome(cfg.userMemoryPath)

  let workspaceDir = null
  let workspacePath
  const explicit = typeof cfg.workspaceMemoryPath === 'string' ? cfg.workspaceMemoryPath.trim() : ''
  if (explicit) {
    const abs = path.resolve(expandHome(explicit))
    if (abs.endsWith('MEMORY.md')) {
      workspacePath = abs
      // .../.deepseek-harness/MEMORY.md → 工作区根 = 上两级
      workspaceDir = path.dirname(path.dirname(abs))
    } else {
      workspaceDir = abs
      workspacePath = path.join(abs, '.deepseek-harness', 'MEMORY.md')
    }
  } else {
    workspaceDir = findWorkspaceRoot()
    workspacePath = workspaceDir
      ? path.join(workspaceDir, '.deepseek-harness', 'MEMORY.md')
      : path.join(process.cwd(), '.deepseek-harness', 'MEMORY.md')
  }

  const dailyDir = workspaceDir
    ? path.join(workspaceDir, '.deepseek-harness', 'memory')
    : path.join(process.cwd(), '.deepseek-harness', 'memory')
  const dailyLogPath = path.join(dailyDir, `${todayStamp()}.md`)

  return { userPath, workspacePath, dailyLogPath, workspaceDir }
}

/** 收集主会话记忆正文，拼成注入桌宠的文本块；全部为空返回空串。 */
function buildMemoryBlock(cfg, userText) {
  const { userPath, workspacePath, dailyLogPath } = resolveMemoryPaths(cfg)
  const max = cfg.maxCharsPerFile
  const sources = []
  if (cfg.injectUserMemory !== false) sources.push(['## 用户偏好', userPath])
  if (cfg.injectWorkspaceMemory !== false) sources.push(['## 项目约定', workspacePath])
  if (cfg.includeDailyLog === true) sources.push(['## 今日记录', dailyLogPath])

  const sections = []
  for (const [title, file] of sources) {
    const text = readTextSafe(file)
    if (!text) continue
    let body
    if (cfg.autoFindEnabled !== false && typeof userText === 'string' && userText.trim()) {
      const picked = retrieveSections(userText, splitSections(text), cfg.autoFindMaxSections)
      body = picked.length > 0
        ? picked.map((s) => (s.heading ? `### ${s.heading}\n${s.body}` : s.body)).join('\n\n')
        : (cfg.autoFindFallback !== false ? trimTo(text, max) : '')
    } else {
      body = trimTo(text, max)
    }
    if (body) sections.push(`${title}\n${trimTo(body, max)}`)
  }
  return sections.join('\n\n')
}

/** 桥接缓存文件路径。 */
function resolveCaptureFile(cfg) {
  const configured = typeof cfg.captureFile === 'string' ? cfg.captureFile.trim() : ''
  if (configured) return path.resolve(expandHome(configured))
  return path.join(resolveHome(), 'storages', STORAGE_DIR, 'pet-capture.jsonl')
}

// ── 自动检索（本地字符匹配，不调用模型）────────────────────────────────────────

/** 清洗文本：去空白 / 标点 / 符号并转小写，供字符匹配用。 */
function normalizeForMatch(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 字符 bigram 集合（相邻两字为一枚），对中文短句也有区分度。 */
function bigramSet(text) {
  const clean = normalizeForMatch(text)
  const set = new Set()
  for (let i = 0; i + 1 < clean.length; i += 1) set.add(clean.slice(i, i + 2))
  return set
}

/** Dice 相似度（bigram 版）：0 = 无关，1 = 完全同构。 */
function diceSimilarity(a, b) {
  const sa = bigramSet(a)
  const sb = bigramSet(b)
  if (sa.size === 0 || sb.size === 0) return 0
  let hit = 0
  for (const g of sa) if (sb.has(g)) hit += 1
  return (2 * hit) / (sa.size + sb.size)
}

/** 按 Markdown 标题把记忆文件切成段落；没有标题时整篇算一段。 */
function splitSections(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const sections = []
  let current = null
  for (const line of lines) {
    const m = /^(#{1,4})\s+(.+)$/.exec(line)
    if (m) {
      if (current) sections.push(current)
      current = { heading: m[2].trim(), lines: [] }
    } else if (current) {
      current.lines.push(line)
    } else {
      current = { heading: '', lines: [line] }
    }
  }
  if (current) sections.push(current)
  return sections
    .map((s) => ({ heading: s.heading, body: s.lines.join('\n').trim() }))
    .filter((s) => s.body || s.heading)
}

/** 按与 userText 的相似度取最相关的若干段；无命中返回空数组。 */
function retrieveSections(userText, sections, maxSections) {
  const limit = Number.isFinite(maxSections) && maxSections > 0 ? Math.floor(maxSections) : DEFAULT_AUTO_SECTIONS
  return sections
    .map((s) => ({ s, score: diceSimilarity(userText, `${s.heading} ${s.body}`) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.s)
}

// ── 桥接缓存写入 ──────────────────────────────────────────────────────────────

/**
 * 缓存文件超过上限时轮换：旧文件改名 `<file>.1`（覆盖上一份备份），随后追加新文件。
 * 文件不存在 / 重命名失败都不阻塞本次写入。
 */
async function rotateCaptureIfNeeded(file) {
  try {
    const st = await fs.promises.stat(file)
    if (st.size < CAPTURE_MAX_BYTES) return
    await fs.promises.rename(file, `${file}.1`)
  } catch {
    /* 忽略：交给后续 appendFile 自行建文件 */
  }
}

/**
 * 把一轮桌宠问答追加到 JSONL 缓存。异步、不阻塞桌宠回复；失败只记日志。
 * 一行一条 JSON，便于主会话侧日后按行读取提炼。
 */
async function appendCapture(cfg, turn) {
  const file = resolveCaptureFile(cfg)
  const record = {
    petId: turn?.petId,
    userText: turn?.userText,
    replyText: turn?.replyText,
    action: turn?.action,
    image: turn?.image,
    ts: typeof turn?.ts === 'number' ? turn.ts : Date.now(),
    capturedAt: new Date().toISOString(),
  }
  await mkdir(path.dirname(file), { recursive: true })
  await rotateCaptureIfNeeded(file)
  await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
}

/**
 * 启动路径留痕落盘：host 侧插件 logger 通常只进控制台、不落盘，
 * 这里把解析到的记忆路径 / 命中情况 / 进程 cwd 追加一份到 storages 目录，便于事后排障。
 * 异步、失败静默，绝不影响插件加载。
 */
async function writeBootTrace(bootPaths) {
  const file = path.join(resolveHome(), 'storages', STORAGE_DIR, 'boot.log')
  const tag = (f) => (fs.existsSync(f) ? '存在' : '缺失')
  const record = {
    at: new Date().toISOString(),
    cwd: process.cwd(),
    userPath: bootPaths.userPath,
    user: tag(bootPaths.userPath),
    workspacePath: bootPaths.workspacePath,
    workspace: tag(bootPaths.workspacePath),
    dailyLogPath: bootPaths.dailyLogPath,
    daily: tag(bootPaths.dailyLogPath),
    workspaceDir: bootPaths.workspaceDir ?? null,
  }
  await mkdir(path.dirname(file), { recursive: true })
  await appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
}

/** 取一个可用的 logger；拿不到返回 undefined，绝不因日志失败抛错。 */
function loggerOf(ctx) {
  try {
    if (typeof ctx.logger === 'function') return ctx.logger('dsh-memory-bridge')
    return ctx.logger
  } catch {
    return undefined
  }
}

/**
 * 注册宿主侧一切。
 * @param ctx 插件上下文
 * @param config 可选配置，缺省即用内置默认
 */
export function apply(ctx, config) {
  // 合并默认值：schema 正常时宿主已填默认；兜底 schema / 部分 config 缺字段时这里再补一次，
  // 避免 undefined 路径被 readTextSafe 当坏文件吞掉。设置服务快照最后合入（老 host 实时生效）。
  const source = () => ({ ...DEFAULTS, ...unwrapConfig(config), ...liveSettings })
  const log = loggerOf(ctx)

  const petApi = typeof ctx.get === 'function' ? ctx.get(PET_SERVICE) : undefined
  if (!petApi || typeof petApi.memory?.register !== 'function') {
    // 拿不到服务 = 在另一半容器，或 dsh-pet 未装 / 未启用 / 版本过旧。
    log?.warn?.(`[dsh-memory-bridge] 未拿到 ${PET_SERVICE} 服务，桥接未生效（dsh-pet 是否安装并启用？）`)
    return
  }

  // 启动一次性留痕：解析到的记忆路径与命中情况，便于排障「项目级为什么没读到」。
  try {
    const bootPaths = resolveMemoryPaths(source())
    const tag = (f) => (fs.existsSync(f) ? '存在' : '缺失')
    log?.info?.(`[dsh-memory-bridge] 记忆路径 用户级=${tag(bootPaths.userPath)} 项目级=${tag(bootPaths.workspacePath)} 今日日志=${tag(bootPaths.dailyLogPath)}（工作区=${bootPaths.workspaceDir ?? 'cwd 回退'}）`)
    log?.info?.(`[dsh-memory-bridge] 自动检索=${source().autoFindEnabled !== false ? '开' : '关'}，每文件最多 ${source().autoFindMaxSections} 段，无命中回退整文件=${source().autoFindFallback !== false ? '开' : '关'}`)
    void writeBootTrace(bootPaths).catch(() => {})
  } catch (error) {
    log?.warn?.(`[dsh-memory-bridge] 记忆路径解析异常：${error instanceof Error ? error.message : String(error)}`)
  }

  const provider = {
    id: PROVIDER_ID,
    /** 对话前召回：把主会话要点拼到桌宠 system 前缀。 */
    async recall(input) {
      const cfg = source()
      if (cfg.enabled === false) return undefined

      // 兼容本地 0.4.9（system）与新版契约（prepared.system）。
      const system = input?.system ?? input?.prepared?.system ?? ''
      const block = buildMemoryBlock(cfg, input?.userText)
      if (!block) return undefined

      const heading = typeof cfg.systemHeading === 'string' && cfg.systemHeading.trim()
        ? cfg.systemHeading.trim()
        : DEFAULT_HEADING
      const merged = `${heading}\n${block}\n\n${typeof system === 'string' ? system : ''}`.trim()
      if (!merged) return undefined
      // 只覆盖 system；不动 history 与 userText。
      return { system: merged }
    },
    /** 落盘后接收本轮问答：追加桥接缓存，不回写主会话 Markdown。 */
    capture(turn) {
      const cfg = source()
      if (cfg.captureEnabled === false) return
      void appendCapture(cfg, turn).catch((error) => {
        log?.warn?.(`[dsh-memory-bridge] 桥接缓存写入失败：${error instanceof Error ? error.message : String(error)}`)
      })
    },
  }

  ctx.effect(
    () => petApi.memory.register(provider),
    'dsh-memory-bridge: pet memory provider',
  )

  let listInfo = ''
  try {
    const listed = petApi.memory.list?.()
    if (listed) listInfo = `；当前后端=${JSON.stringify(listed.external ?? listed.providers ?? [])}`
  } catch {
    /* list 不可用不影响注册 */
  }
  log?.info?.(`[dsh-memory-bridge] 已注册桌宠记忆后端 ${PROVIDER_ID}${listInfo}`)

  // ── 设置页挂载 ──────────────────────────────────────────────────────────
  // 老 host（dsh<0.1.7）：settings 服务带 register，注册命名空间挂设置卡并实时生效；
  // 新 host（0.1.7+）：设置命名空间由插件 Config schema 自动派生，此处只探测并降级。
  try {
    ctx.inject?.(['settings'], (scopedCtx) => {
      const service = scopedCtx?.settings
      if (typeof service?.register !== 'function') {
        log?.info?.('[dsh-memory-bridge] 本 host 设置服务无 register（dsh≥0.1.7 由插件 Config 派生设置页），跳过手动注册')
        return
      }
      try {
        const scope = service.register(SETTINGS_NS, Config, { base: { ...DEFAULTS } })
        const snap = () => {
          try { liveSettings = unwrapConfig(scope.get()) } catch { liveSettings = {} }
        }
        snap()
        if (typeof scope.watch === 'function') scope.watch(snap)
        scopedCtx.effect(() => () => { liveSettings = {} })
        log?.info?.(`[dsh-memory-bridge] 已注册设置命名空间 ${SETTINGS_NS}`)
      } catch (error) {
        log?.warn?.(`[dsh-memory-bridge] 设置命名空间注册失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })
  } catch {
    /* 无 settings 服务的 host：静默降级，仅用 compose 的 config */
  }
}
