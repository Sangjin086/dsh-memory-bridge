/**
 * dsh-memory-bridge — 自动检索（本地字符匹配，不调用模型、不联网）。
 *
 * 把记忆 Markdown 按标题切段，与桌宠本轮话语做字符 bigram 的 Dice 相似度打分，
 * 取最相关的若干段供注入；一段都没命中时由 recall 侧决定是否回退整文件。
 *
 * @module dsh-memory-bridge/retrieval
 */
import { DEFAULT_AUTO_SECTIONS, MIN_SCORE, MIN_QUERY_CHARS } from './schema.js'

export { MIN_SCORE, MIN_QUERY_CHARS }

/** 清洗文本：去空白 / 标点 / 符号并转小写，供字符匹配用。 */
export function normalizeForMatch(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** 字符 bigram 集合（相邻两字为一枚），对中文短句也有区分度。 */
export function bigramSet(text) {
  const clean = normalizeForMatch(text)
  const set = new Set()
  for (let i = 0; i + 1 < clean.length; i += 1) set.add(clean.slice(i, i + 2))
  return set
}

/** Dice 相似度（bigram 版）：0 = 无关，1 = 完全同构。 */
export function diceSimilarity(a, b) {
  const sa = bigramSet(a)
  const sb = bigramSet(b)
  if (sa.size === 0 || sb.size === 0) return 0
  let hit = 0
  for (const g of sa) if (sb.has(g)) hit += 1
  return (2 * hit) / (sa.size + sb.size)
}

/** 按 Markdown 标题把记忆文件切成段落；没有标题时整篇算一段。 */
export function splitSections(text) {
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

/**
 * 按与 userText 的相似度取最相关的若干段；无命中返回空数组。
 * opts.minScore：相似度下限（默认 MIN_SCORE）；opts.minQueryChars：查询最短字数（默认 MIN_QUERY_CHARS）。
 */
export function retrieveSections(userText, sections, maxSections, opts = {}) {
  const limit = Number.isFinite(maxSections) && maxSections > 0 ? Math.floor(maxSections) : DEFAULT_AUTO_SECTIONS
  const minScore = Number.isFinite(opts.minScore) && opts.minScore >= 0 ? opts.minScore : MIN_SCORE
  const minQueryChars = Number.isFinite(opts.minQueryChars) && opts.minQueryChars >= 0 ? Math.floor(opts.minQueryChars) : MIN_QUERY_CHARS
  // 极短输入（“嗯 / 好 / 那个”）bigram 太少、区分度差，直接跳过检索，交由回退逻辑处理。
  if (normalizeForMatch(userText).length < minQueryChars) return []
  return sections
    .map((s) => ({ s, score: diceSimilarity(userText, `${s.heading} ${s.body}`) }))
    .filter((x) => x.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.s)
}
