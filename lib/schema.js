/**
 * dsh-memory-bridge — 配置 schema 与默认值。
 *
 * 优先用可选 peer `@deepseek-ai/schemastery` 构建带说明的 schema（全字段 .volatile()，
 * DSH 0.1.7+ 的 SettingsForms 只投影 volatile 字段进设置表单）；解析不到时回落内置
 * 兜底 standard-schema，保证配置仍被校验并补默认值，不让插件加载失败。
 *
 * @module dsh-memory-bridge/schema
 */

/** 注入到桌宠 system 前的段落标题。 */
export const DEFAULT_HEADING = '【主会话长期记忆】'

/** 单个记忆文件注入截断上限（字符）。 */
export const DEFAULT_MAX_CHARS = 3000

/** 相似度命中下限（Dice 系数，0–1）默认值。 */
export const MIN_SCORE = 0.02

/** 查询最短字数（清洗后）默认值。 */
export const MIN_QUERY_CHARS = 4

/** 自动检索缺省取段数。 */
export const DEFAULT_AUTO_SECTIONS = 3

/** 自动提炼缺省攒批条数：攒够这么多条桌宠问答才调一次模型提炼。 */
export const DEFAULT_DISTILL_BATCH = 6

const STRING_FIELDS = ['systemHeading', 'captureFile', 'userMemoryPath', 'workspaceMemoryPath', 'distillMemoryFile']
const BOOLEAN_FIELDS = ['enabled', 'injectUserMemory', 'injectWorkspaceMemory', 'includeDailyLog', 'captureEnabled', 'autoFindEnabled', 'autoFindFallback', 'distillEnabled']
const NUMBER_FIELDS = ['maxCharsPerFile', 'autoFindMaxSections', 'distillBatchSize', 'minScore', 'minQueryChars']

export const DEFAULTS = {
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
  minScore: MIN_SCORE,
  minQueryChars: MIN_QUERY_CHARS,
  distillEnabled: false,
  distillBatchSize: DEFAULT_DISTILL_BATCH,
  distillMemoryFile: '',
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
        // 全部字段标 .volatile()：DSH 0.1.7+ 的 SettingsForms 只把 volatile 字段
        // 投影进设置表单，无 volatile 字段的条目不进 describe、replace 直接抛
        // 「no volatile fields」——bridge 之前设置页不显示就是栽在这。volatile 字段
        // 热改经 loader 原地更新（配置值变成 cosmokit 引用对象，读取前须 unwrapConfig）。
        enabled: z.boolean().default(true).description('总开关：关闭后不向桌宠注入主会话记忆，也不落桥接缓存。').volatile(),
        injectUserMemory: z.boolean().default(true).description('召回时是否带上用户级 MEMORY.md（跨项目偏好 / 硬约束）。').volatile(),
        injectWorkspaceMemory: z.boolean().default(true).description('召回时是否带上项目级 MEMORY.md（当前工作区约定 / 决策 / 踩坑）。').volatile(),
        includeDailyLog: z.boolean().default(false).description('是否把今日工作日志也注入桌宠上下文。默认关闭：日志较长，容易撑爆桌宠上下文。').volatile(),
        maxCharsPerFile: z.number().default(DEFAULT_MAX_CHARS).description('每个记忆文件注入时的字符上限（各自独立截断，不是总量封顶）。').volatile(),
        systemHeading: z.string().default(DEFAULT_HEADING).description('注入段落的标题，拼在记忆正文之前。').volatile(),
        captureEnabled: z.boolean().default(true).description('桌宠每轮问答落盘后，是否追加一份到桥接 JSONL 缓存（不回写主会话 Markdown）。').volatile(),
        captureFile: z.string().default('').description('桥接缓存文件路径；留空 = `<DSH_HOME>/storages/dsh-memory-bridge/pet-capture.jsonl`。').volatile(),
        userMemoryPath: z.string().default('~/.deepseek-harness/MEMORY.md').description('用户级记忆文件路径（支持 ~ 展开）。').volatile(),
        workspaceMemoryPath: z.string().default('').description('项目级记忆文件路径（支持 ~，可给 MEMORY.md 文件或工作区目录）；留空 = 自动探测 DSH_HOME 下 workspaces 里含 .deepseek-harness/MEMORY.md 的工作区，都找不到再回退 `<cwd>/.deepseek-harness/MEMORY.md`。').volatile(),
        autoFindEnabled: z.boolean().default(true).description('自动检索开关：开启后按桌宠本轮说的话，从记忆文件里挑相关段落注入（本地字符匹配，不调用模型）；关闭则注入整文件（受字数上限截断）。').volatile(),
        autoFindMaxSections: z.number().default(DEFAULT_AUTO_SECTIONS).description('自动检索时每个记忆文件最多取几段。').volatile(),
        autoFindFallback: z.boolean().default(true).description('自动检索没命中任何段落时，是否回退为注入整文件（受字数上限截断）。').volatile(),
        minScore: z.number().default(MIN_SCORE).description('检索相似度下限（Dice 系数 0–1）：低于此分判未命中，避免极短输入撞出无关记忆。').volatile(),
        minQueryChars: z.number().default(MIN_QUERY_CHARS).description('查询最短字数：清洗后不足此长度的输入不进检索，直接走回退整文件逻辑。').volatile(),
        distillEnabled: z.boolean().default(false).description('桌宠流水自动提炼总开关：开启后攒够 distillBatchSize 条问答调一次模型，把要点写进 pet-memory.md；关闭则只留原始 JSONL 流水，不调模型、不烧 token。').volatile(),
        distillBatchSize: z.number().default(DEFAULT_DISTILL_BATCH).description('自动提炼的攒批条数：桌宠问答攒到这么多条才触发一次提炼。').volatile(),
        distillMemoryFile: z.string().default('').description('提炼记忆文件路径；留空 = `<DSH_HOME>/storages/dsh-memory-bridge/pet-memory.md`。').volatile(),
      })
    }
  } catch {
    /* 解析不到属正常情况，静默使用兜底 schema */
  }
  return FALLBACK_CONFIG
}

/** 插件配置。 */
export const Config = await loadConfigSchema()

/**
 * 解包 cordis 解析后的 cosmokit Volatile 引用：字段值可能是 `{ get(): snapshot }`，
 * 鸭子类型判外部对象，递归解包成纯数据快照。
 */
export function unwrapConfig(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get === 'function' && !Array.isArray(value)) return unwrapConfig(value.get())
  if (Array.isArray(value)) return value.map(unwrapConfig)
  const out = {}
  for (const [k, v] of Object.entries(value)) out[k] = unwrapConfig(v)
  return out
}
