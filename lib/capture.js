/**
 * dsh-memory-bridge — 桌 → 主落盘与自动提炼（capture / distill）。
 *
 * capture：把桌宠每轮问答追加到桥接自己的 JSONL 缓存（异步、失败只记日志）。
 * distill：可选（默认关），攒够 N 条问答后调一次 DSH 本地 LLM，把流水提炼成
 * Markdown 要点追加到桥接自己的 `pet-memory.md`。
 *
 * 两者都**绝不写 MEMORY.md / 每日日志**——那两处是 memory-palace 的专属写入区，
 * bridge 直写会被下一轮覆盖或重排。
 *
 * @module dsh-memory-bridge/capture
 */
import fs from 'node:fs'
import path from 'node:path'
import { appendFile, mkdir } from 'node:fs/promises'
import {
  CAPTURE_MAX_BYTES,
  resolveCaptureFile,
  resolveDistillFile,
  todayStamp,
} from './paths.js'

/** 滚动备份保留份数：轮换后留 `.1`（最新）…`.KEEP`（最老），超出丢弃最老一份。 */
const CAPTURE_BACKUP_KEEP = 3

/**
 * 缓存文件超过上限时轮换：当前文件改名 `<file>.1`，原有备份逐级下沉（`.1`→`.2`→`.3`），
 * 最老一份丢弃；不再只留最近两段。文件不存在 / 任一步重命名失败都不阻塞本次写入。
 */
async function rotateCaptureIfNeeded(file) {
  let over = false
  try {
    const st = await fs.promises.stat(file)
    over = st.size >= CAPTURE_MAX_BYTES
  } catch {
    return // 文件不存在：无需轮换，交给后续 appendFile 自行建文件
  }
  if (!over) return

  // 先丢弃最老备份（若存在）。
  try {
    await fs.promises.rm(`${file}.${CAPTURE_BACKUP_KEEP}`, { force: true })
  } catch {
    /* 占用等失败不阻塞本轮写入 */
  }
  // 逐级下沉：.(KEEP-1)→.KEEP … .1→.2。目标位上一轮已下沉移走，rename 不会撞存量。
  for (let i = CAPTURE_BACKUP_KEEP - 1; i >= 1; i -= 1) {
    const from = `${file}.${i}`
    const to = `${file}.${i + 1}`
    try {
      if (fs.existsSync(from)) await fs.promises.rename(from, to)
    } catch {
      /* 单份下沉失败不阻塞本次写入 */
    }
  }
  // 当前文件 → 最新备份 .1。
  try {
    await fs.promises.rename(file, `${file}.1`)
  } catch {
    /* 占用等失败：appendFile 继续追加当前文件，不丢本轮问答 */
  }
}

/**
 * 把一轮桌宠问答追加到 JSONL 缓存。异步、不阻塞桌宠回复；失败只记日志。
 * 一行一条 JSON，便于主会话侧日后按行读取提炼。
 */
export async function appendCapture(cfg, turn) {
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
 * 调一次模型，把攒下的桌宠问答提炼成 Markdown 要点，追加到提炼记忆文件。
 *
 * - 动态 import `@deepseek-ai/dsh-llm`（host 内置 peer），拿不到就静默降级。
 * - 失败不重试当前批次（流水仍完整在 JSONL，日后可补提炼），避免反复烧 token 又堆积。
 * - 只写 bridge 自己的 `pet-memory.md`，绝不碰 MEMORY.md / 每日日志。
 */
export async function distillTurns(ctx, cfg, turns, log) {
  try {
    const loaded = await import('@deepseek-ai/dsh-llm')
    const { createUserMessage, BlockAssembler } = loaded
    const sel = typeof ctx?.agentDefaultModel?.currentSelection === 'function'
      ? ctx.agentDefaultModel.currentSelection()
      : null
    if (!sel || typeof sel.provider !== 'string' || typeof sel.model !== 'string') {
      throw new Error('当前对话未配置模型')
    }
    const llm = ctx?.llm
    if (!llm || typeof llm.stream !== 'function') throw new Error('LLM 服务不可用')

    const transcript = turns
      .map((t) => `用户：${t.userText ?? ''}\n桌宠：${t.replyText ?? ''}`)
      .join('\n\n')
    const system = [
      '你负责把桌宠与用户的一段对话流水，提炼成值得长期记住的要点。',
      '只输出 Markdown 要点列表，每条一行，用“- ”开头；不要输出标题、解释或寒暄。',
      '没有值得记的内容就只输出“（无）”。',
    ].join('\n')

    const options = {
      provider: sel.provider,
      model: sel.model,
      messages: [
        createUserMessage({
          content: [{ type: 'text', text: transcript }],
          source: { kind: 'user' },
        }),
      ],
      system,
      temperature: 0,
      signal: AbortSignal.timeout(60_000),
    }
    const assembler = new BlockAssembler()
    for await (const chunk of llm.stream(options)) {
      assembler.push(chunk)
    }
    const text = assembler
      .blocks()
      .filter((b) => b?.type === 'text')
      .map((b) => (typeof b?.text === 'string' ? b.text : ''))
      .join('')
      .trim()
    if (!text || text === '（无）') return

    const body = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n')
    const file = resolveDistillFile(cfg)
    await mkdir(path.dirname(file), { recursive: true })
    await appendFile(file, `## ${todayStamp()} 桌宠对话提炼\n${body}\n\n`, 'utf8')
  } catch (error) {
    log?.warn?.(`[dsh-memory-bridge] 桌宠流水提炼失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
