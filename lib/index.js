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
 * 【版本契约注意】本地 dsh-pet 0.4.9 的 recall 入参是 `{ petId, system, history, userText }`，
 * 返回字段补丁；线上新版文档改为 `{ petId, userText, prepared, raw }`、返回整包。本插件两种
 * 形状都兼容：system 取 `input.system ?? input.prepared?.system`，返回补丁 `{ system }`。
 *
 * 本文件只做接线（provider 注册 / 攒批队列 / 设置挂载 / route 注册），
 * 各功能已拆到 lib/ 下同名模块：schema（配置）、paths（路径）、recall（召回）、
 * retrieval（本地检索）、capture（落盘与提炼）、http（路由栅栏）。
 *
 * @module dsh-memory-bridge
 */
import fs from 'node:fs'
import {
  Config,
  DEFAULTS,
  DEFAULT_DISTILL_BATCH,
  DEFAULT_HEADING,
  unwrapConfig,
} from './schema.js'
import { resolveMemoryPaths, writeBootTrace } from './paths.js'
import { buildMemoryBlock } from './recall.js'
import { appendCapture, distillTurns } from './capture.js'
import {
  apiHostAdmissionRejection,
  apiIsTrustedRequest,
  apiReadJsonBody,
  apiWriteError,
  apiWriteJson,
  apiWriteOk,
} from './http.js'

export { Config }

/** Cordis 插件行 id（与 cordis.patch.yml 一致）。 */
export const name = 'memory-bridge'

/**
 * 硬依赖 dsh-pet 暴露的宿主半侧服务；容器等它就绪后再跑 apply。
 * 同时声明 DSH 宿主内置的模型服务（llm 流式调用 + 当前模型选择），
 * 供「桌宠流水自动提炼」用——这两项是 host 内置，dsh-pet 在则必在。
 * webServer / webStartup 供设置读写 route 用（参考 dsh-memory-palace，
 * 两者都在 Web 组合包内，Desktop profile 同样引用）。
 * connection 不放进顶层 inject（老宿主可能晚于插件提供，会卡死 apply）：
 * route 的宿主准入闸门在 apply 内部用 scoped inject 读取，拿不到就 fail closed。
 * 服务未就绪 / 拿不到时 apply 内部仍会告警并静默退出，不把插件挂崩。
 */
export const inject = ['petApi7340', 'llm', 'agentDefaultModel', 'webServer', 'webStartup']

/** dsh-pet 对外宿主半侧服务名。 */
const PET_SERVICE = 'petApi7340'

/** 本插件在桌宠记忆后端注册用的 id（不能占用内置 `native`）。 */
const PROVIDER_ID = 'memory-bridge'

/**
 * 设置命名空间 = cordis 插件行 id（与 cordis.patch.yml 的 `- id: memory-bridge` 一致）。
 * host 的设置服务按插件行 id 找可配置条目，ns 写成包名会报
 * 「No configurable plugin entry」——保存失败即由此而来。
 */
const SETTINGS_NS = 'memory-bridge'

/** 设置服务实时快照：老 host 的 settings scope 写入，新 host 走 apply 收到的 config。 */
let liveSettings = {}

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

  // 桌宠流水提炼攒批：capture 收到问答先进队列，攒够 batch 才调一次模型（省 token）。
  let pendingTurns = []
  let distilling = false
  const maybeDistill = async () => {
    if (distilling) return
    const cfg = source()
    if (cfg.distillEnabled !== true) return
    const raw = cfg.distillBatchSize
    const size = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_DISTILL_BATCH
    if (pendingTurns.length < size) return
    const turns = pendingTurns.splice(0, size)
    distilling = true
    try {
      await distillTurns(ctx, cfg, turns, log)
    } finally {
      distilling = false
      void maybeDistill()
    }
  }

  const provider = {
    id: PROVIDER_ID,
    /** 桌宠记忆后端展示名（dsh-pet 0.4.11 起校验 name 必须是非空字符串）。 */
    name: '记忆桥接',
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
    /** 落盘后接收本轮问答：追加桥接缓存；提炼开关开启时攒批，够量后调模型写 pet-memory.md。 */
    capture(turn) {
      const cfg = source()
      const wantCapture = cfg.captureEnabled !== false
      const wantDistill = cfg.distillEnabled === true
      if (!wantCapture && !wantDistill) return
      if (wantCapture) {
        void appendCapture(cfg, turn).catch((error) => {
          log?.warn?.(`[dsh-memory-bridge] 桥接缓存写入失败：${error instanceof Error ? error.message : String(error)}`)
        })
      }
      if (wantDistill) {
        pendingTurns.push(turn)
        void maybeDistill()
      }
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

  // ── 设置页挂载（host 半侧）─────────────────────────────────────────
  // 双栈适配（参考 dsh-memory-palace）：
  // - 老 host（<0.1.7）：settings 带 installSection / register，注册节并把实时快照并入 liveSettings；
  // - 新 host（0.1.7+ SettingsForms）：不注册节，配置真源就是 profile 条目 config
  //   （Config 字段已全部标 volatile，热改经 loader 原地更新，source() 每次调用时解包）；
  //   读写统一走 describe() / replace()，revision 由设置服务管理。
  // client 侧 fetch 同源 /dsh-memory-bridge/api/settings.get|update 完成真保存。
  let settingsFace = null
  try {
    ctx.inject?.(['settings'], (sctx) => {
      const service = sctx?.settings
      if (!service) return
      const viewOf = () => {
        try {
          if (typeof service.describe !== 'function') {
            return { value: undefined, user: undefined, revision: undefined }
          }
          const described = service.describe({ redactSecrets: true })
          const descriptor = Array.isArray(described)
            ? described.find((candidate) => candidate.ns === SETTINGS_NS)
            : undefined
          return descriptor === undefined
            ? { value: undefined, user: undefined, revision: undefined }
            : { value: descriptor.value, user: descriptor.user, revision: descriptor.revision }
        } catch {
          return { value: undefined, user: undefined, revision: undefined }
        }
      }
      if (typeof service.installSection === 'function') {
        // 0.1.6 线 SettingsProvider：注册节，新值经 setSource 接入 liveSettings。
        try {
          service.installSection(ctx, SETTINGS_NS, Config, { ...DEFAULTS }, {
            setSource: (next) => {
              try { liveSettings = unwrapConfig(next()) } catch { liveSettings = {} }
            },
            onChange: () => {},
          })
          log?.info?.(`[dsh-memory-bridge] 已安装设置节 ${SETTINGS_NS}（installSection）`)
        } catch (error) {
          log?.warn?.(`[dsh-memory-bridge] installSection 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      } else if (typeof service.register === 'function') {
        // 更老 host：settings.register（bridge 旧路径，实时快照进 liveSettings）。
        try {
          const scope = service.register(SETTINGS_NS, Config, { base: { ...DEFAULTS } })
          const snap = () => {
            try { liveSettings = unwrapConfig(scope.get()) } catch { liveSettings = {} }
          }
          snap()
          if (typeof scope.watch === 'function') scope.watch(snap)
          sctx.effect(() => () => { liveSettings = {} })
          log?.info?.(`[dsh-memory-bridge] 已注册设置命名空间 ${SETTINGS_NS}（register）`)
        } catch (error) {
          log?.warn?.(`[dsh-memory-bridge] 设置命名空间注册失败：${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        // 新 host SettingsForms：不注册节，仅用 describe/replace（配置真源 = profile 条目 config）。
        log?.info?.('[dsh-memory-bridge] 设置服务为 SettingsForms（dsh≥0.1.7），走 describe/replace 读写配置')
      }
      settingsFace = {
        get: viewOf,
        replace: async (section, expectedRevision) => {
          if (typeof service.replace !== 'function') {
            throw Object.assign(new Error('settings service has no replace (host too old)'), {
              code: 'settings-rejected',
              status: 503,
            })
          }
          await service.replace(SETTINGS_NS, section, expectedRevision)
          return viewOf()
        },
      }
    })
  } catch {
    /* 无 settings 服务的 host：静默降级，仅用 compose 的 config */
  }

  // ── 设置读写 route（真保存）─────────────────────────────────────────
  // 绕开 settingsScope（非 loopback 下 set() no-op）与 apiproxy allowlist，
  // client 直接 fetch 本 route，handler 内走服务端 settings.replace 持久化。
  //
  // 【宿主连接级准入】精确前缀路由早于宿主 `/api` 命中、不走宿主默认授权，
  // 因此 handler 开头先问 connection 服务同一道闸门（fail closed）。
  // connection 不进顶层 inject（避免老宿主服务晚到卡死 apply），改用两层
  // scoped inject 在 apply 内拿：
  // - 主分支 `connection + connection.authentication`：0.2.3+ 的 admit 内部会读
  //   authentication，按 dshmarket #1299 教训必须从双声明的上下文读才合法；
  // - 回退分支仅 `connection`：老宿主（0.1.x–0.2.2）无 authentication 服务时用，
  //   requestRejection 分支同样合法；
  // - 两层都拿不到：handler 里 fail closed 拒绝，不影响桌宠桥接主链路。
  let authConnection = undefined
  let fallbackConnection = undefined
  try {
    ctx.inject?.(['connection', 'connection.authentication'], (actx) => {
      try { authConnection = actx.get('connection') } catch { /* 保留 undefined */ }
      actx.effect(() => () => {
        authConnection = undefined
      }, 'dsh-memory-bridge: admission auth scope')
    })
  } catch {
    /* 无 authentication 服务：走回退分支 */
  }
  try {
    ctx.inject?.(['connection'], (cctx) => {
      try { fallbackConnection = cctx.get('connection') } catch { /* 保留 undefined */ }
      cctx.effect(() => () => {
        fallbackConnection = undefined
      }, 'dsh-memory-bridge: admission connection scope')
    })
  } catch {
    /* 无 connection 服务：fail closed */
  }
  try {
    ctx.effect(
      () => ctx.webServer.register({
        kind: 'prefix',
        path: '/dsh-memory-bridge/api',
        handler: async (req, res) => {
          // 第一道：宿主连接级准入（请求闸门），fail closed。
          const connection = authConnection ?? fallbackConnection
          const admission = apiHostAdmissionRejection(req, connection)
          if (admission !== undefined) {
            apiWriteJson(res, admission, {
              ok: false,
              error: {
                code: admission === 401 ? 'login-required' : 'host-admission-rejected',
                message: admission === 401 ? 'DSH login required' : 'request refused by host admission',
              },
            })
            return
          }
          // 第二道：请求头同源栅栏（loopback / trustedHosts / Origin）。
          const fence = (r) => apiIsTrustedRequest(r, ctx.webStartup?.trustedHosts ?? [])
          if (!fence(req)) {
            apiWriteJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
            return
          }
          if (req.method !== 'POST') {
            apiWriteJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
            return
          }
          const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
          const prefix = '/dsh-memory-bridge/api/'
          const method = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : undefined
          if (method === undefined || method.includes('/')) {
            apiWriteError(res, Object.assign(new Error('unknown dsh-memory-bridge API method'), { code: 'not-found', status: 404 }))
            return
          }
          try {
            const payload = await apiReadJsonBody(req)
            if (method === 'settings.get') {
              apiWriteOk(res, settingsFace?.get() ?? { value: undefined, user: undefined, revision: undefined })
              return
            }
            if (method === 'settings.update') {
              const section = payload?.section
              if (section === null || typeof section !== 'object' || Array.isArray(section)) {
                throw Object.assign(new Error('section must be a plain object'), { code: 'bad-request', status: 400 })
              }
              if (!settingsFace) {
                throw Object.assign(new Error('settings service is not mounted'), { code: 'settings-rejected', status: 503 })
              }
              const expectedRevision = typeof payload?.expectedRevision === 'number'
                ? payload.expectedRevision
                : undefined
              apiWriteOk(res, await settingsFace.replace(section, expectedRevision))
              return
            }
            apiWriteError(res, Object.assign(new Error(`unknown dsh-memory-bridge API method "${method}"`), { code: 'not-found', status: 404 }))
          } catch (error) {
            apiWriteError(res, error)
          }
        },
      }),
      'dsh-memory-bridge: /dsh-memory-bridge/api routes',
    )
    log?.info?.('[dsh-memory-bridge] 设置读写 route 已注册 /dsh-memory-bridge/api')
  } catch (error) {
    log?.warn?.(`[dsh-memory-bridge] webServer route 注册失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
