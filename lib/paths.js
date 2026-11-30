/**
 * dsh-memory-bridge — 路径解析与本地文件读取。
 *
 * 主会话记忆路径三来源：显式配置 > 自动探测工作区 > process.cwd() 回退；
 * 桥接自己的缓存 / 提炼 / 启动留痕文件全部落在 `<DSH_HOME>/storages/dsh-memory-bridge/`。
 * 所有读盘走安全封装（不存在 / 损坏静默返回），绝不让路径问题打断桌宠召回。
 *
 * @module dsh-memory-bridge/paths
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appendFile, mkdir } from 'node:fs/promises'

/** 桥接缓存目录名（落在 `<DSH_HOME>/storages/<插件名>/`）。 */
export const STORAGE_DIR = 'dsh-memory-bridge'

/** 提炼记忆文件默认名（落在 storages 目录下）。 */
export const DISTILL_MEMORY_FILE = 'pet-memory.md'

/** 桥接缓存单文件大小上限（字节，默认 2MB）：超过后把当前文件轮换为 `.1`，再写新文件。 */
export const CAPTURE_MAX_BYTES = 2 * 1024 * 1024

/** 解析 DSH 数据根：环境变量优先；回落当前用户主目录下 `.dsh`。 */
export function resolveHome() {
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
export function findWorkspaceRoot() {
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
export function expandHome(p) {
  if (typeof p !== 'string' || p.length === 0) return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** 同步读文本文件；不存在 / 损坏一律返回 undefined，不抛错打断召回。 */
export function readTextSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    // 去 BOM（显式转义，避免源码里落不可见字符）
    return raw.replace(/^\uFEFF/, '').trim()
  } catch {
    return undefined
  }
}

/** 本地日期 YYYY-MM-DD。 */
export function todayStamp() {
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
export function resolveMemoryPaths(cfg) {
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

/** 桥接缓存文件路径。 */
export function resolveCaptureFile(cfg) {
  const configured = typeof cfg.captureFile === 'string' ? cfg.captureFile.trim() : ''
  if (configured) return path.resolve(expandHome(configured))
  return path.join(resolveHome(), 'storages', STORAGE_DIR, 'pet-capture.jsonl')
}

/** 提炼记忆文件路径。 */
export function resolveDistillFile(cfg) {
  const configured = typeof cfg.distillMemoryFile === 'string' ? cfg.distillMemoryFile.trim() : ''
  if (configured) return path.resolve(expandHome(configured))
  return path.join(resolveHome(), 'storages', STORAGE_DIR, DISTILL_MEMORY_FILE)
}

/**
 * 启动路径留痕落盘：host 侧插件 logger 通常只进控制台、不落盘，
 * 这里把解析到的记忆路径 / 命中情况 / 进程 cwd 追加一份到 storages 目录，便于事后排障。
 * 异步、失败静默，绝不影响插件加载。
 */
export async function writeBootTrace(bootPaths) {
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
