/**
 * dsh-memory-bridge — 主 → 桌召回（recall）。
 *
 * 同步读主会话 Markdown 要点（文件小、毫秒级，避开桌宠 recall 硬超时），
 * 按桌宠本轮话语检索最相关段落，拼成一段前缀供 index.js 接到桌宠 system 前；
 * 只读不写，任何路径异常都静默降级为空。
 *
 * @module dsh-memory-bridge/recall
 */
import { DEFAULT_MAX_CHARS } from './schema.js'
import { resolveMemoryPaths, readTextSafe } from './paths.js'
import { splitSections, retrieveSections } from './retrieval.js'

/** 按字符上限截断，超出补省略标记。 */
function trimTo(text, max) {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : DEFAULT_MAX_CHARS
  if (text.length <= limit) return text
  return text.slice(0, Math.max(0, limit - 1)) + '…'
}

/** 收集主会话记忆正文，拼成注入桌宠的文本块；全部为空返回空串。 */
export function buildMemoryBlock(cfg, userText) {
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
      const picked = retrieveSections(userText, splitSections(text), cfg.autoFindMaxSections, {
        minScore: cfg.minScore,
        minQueryChars: cfg.minQueryChars,
      })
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
