# dsh-memory-bridge 🌉

<div align="center">

**主会话长期记忆 ↔ dsh-pet 桌宠记忆的本地桥接插件**

纯本地读写 · 不联网 · 不调模型 · 不烧 token

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![DSH: ≥0.2.0-rc.1](https://img.shields.io/badge/DSH-%E2%89%A50.2.0--rc.1-success.svg?labelColor=4D6BFE)](#依赖与前提)
[![Desktop: supported](https://img.shields.io/badge/Desktop-supported-success.svg?labelColor=4D6BFE)](#安装)

</div>

## 特性

- **主 → 桌：按话题自动回忆**：桌宠每轮对话前，按这轮说的话从主会话 Markdown 记忆里检索最相关的段落注入上下文，而不是整篇记忆硬塞。
- **桌 → 主：问答留档**：桌宠每轮问答追加一份本地 JSONL 缓存，供主会话侧日后提炼；**不自动回写主会话 Markdown**，避免规则硬写污染记忆真源。
- **纯本地算法**：检索用本地字符相似度（bigram Dice）打分，不发起网络请求、不调用模型、不烧 token。
- **设置页可调**：注入范围、截断字数、检索开关 / 取段数 / 零命中回退、缓存开关与路径等，全部可在 DSH 插件设置页调整。
- **静默降级**：dsh-pet 未装 / 版本过旧 / 设置服务不可用时，插件只记告警日志，不报错、不挂崩其他功能。

## 安装

前置：已安装并启用 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 桌宠插件。

- **npm 包（包发布后）**：在 DSH CLI 执行 `dsh plugin --profile desktop add dsh-memory-bridge`。
- **源码安装**：克隆本仓库，把包放入 profile 的 `node_modules`，并按 `cordis.patch.yml` 注释登记插件行。

## 工作原理

dsh-pet 在宿主半侧把“记忆后端可替换”的口子挂成 Cordis 服务 `petApi7340`：

- `memory.register(def)`：注册第三方记忆实现，返回注销函数；
- `def.recall(input)`：对话前被调用，返回补丁覆盖 `system / history / userText`；抛错 / 超时 / 非法形状由桌宠核心降级为“不修改”；
- `def.capture(turn)`：本地记忆落盘后异步接收本轮问答，返回值被忽略，失败只记日志。

本插件在 `apply` 里通过 `ctx.get('petApi7340')` 拿到该服务并注册自己的实现：

- `recall`：同步读主会话 Markdown（文件小、毫秒级，避开桌宠 recall 硬超时），按 `userText` 与记忆段落的字符相似度挑最相关的若干段，拼成段落前缀接到桌宠 `system` 前；不动历史与用户原话。
- `capture`：异步把 `{ petId, userText, replyText, action, image, ts, capturedAt }` 追加到桥接缓存。

> 桥接只读主会话 Markdown、只写自己的缓存文件；**绝不直接改桌宠 `memory.json`**——它的读写始终由 dsh-pet 核心独占，避免并发覆盖。

## 自动检索怎么挑

1. 记忆文件按 Markdown 标题（`#` ~ `####`）切成段落；
2. 桌宠本轮说的话与每段做字符 bigram 的 Dice 相似度打分（本地算法，不调模型）；
3. 每份记忆文件取相似度最高的前 `autoFindMaxSections` 段（默认 3），拼接后按 `maxCharsPerFile` 截断；
4. 一个段落都没命中时，默认回退注入整文件（可关，见 `autoFindFallback`）。

## 记忆文件约定

| 方向 | 文件 | 说明 |
| --- | --- | --- |
| 用户级（默认读） | `~/.deepseek-harness/MEMORY.md` | 跨项目偏好 / 硬约束 |
| 项目级（默认读） | 自动探测工作区 `.deepseek-harness/MEMORY.md` | 当前工作区约定 / 决策 / 踩坑；探测不到再回退 `<cwd>/.deepseek-harness/MEMORY.md` |
| 今日日志（默认不读） | 工作区 `.deepseek-harness/memory/YYYY-MM-DD.md` | 跟随项目级所在工作区；较长，`includeDailyLog` 打开才注入 |
| 桥接缓存（本插件写） | `<DSH_HOME>/storages/dsh-memory-bridge/pet-capture.jsonl` | 一行一条桌宠问答流水；单文件超过 2MB 自动轮换为 `.1` 备份后重开 |
| 启动留痕（本插件写） | `<DSH_HOME>/storages/dsh-memory-bridge/boot.log` | 每次启动记录解析到的记忆路径、命中情况与进程 cwd，便于排障 |

## 配置项（可在 DSH 插件设置页改）

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 总开关；关闭后不注入、不落缓存 |
| `injectUserMemory` | boolean | `true` | 是否带上用户级 MEMORY.md |
| `injectWorkspaceMemory` | boolean | `true` | 是否带上项目级 MEMORY.md |
| `includeDailyLog` | boolean | `false` | 是否把今日工作日志也注入桌宠上下文 |
| `maxCharsPerFile` | number | `3000` | 每个记忆文件注入截断上限（各自独立，非总量） |
| `systemHeading` | string | `【主会话长期记忆】` | 注入段落标题 |
| `captureEnabled` | boolean | `true` | 是否把桌宠问答落进桥接 JSONL 缓存 |
| `captureFile` | string | `""` | 缓存文件路径；留空走默认 storages 目录 |
| `userMemoryPath` | string | `~/.deepseek-harness/MEMORY.md` | 用户级记忆路径（支持 `~`） |
| `workspaceMemoryPath` | string | `""` | 项目级记忆路径（支持 `~`，可给 MEMORY.md 文件或工作区目录）；留空自动探测 DSH_HOME 下 `workspaces` 里含 `.deepseek-harness/MEMORY.md` 的工作区，找不到再回退 `<cwd>` |
| `autoFindEnabled` | boolean | `true` | 自动检索总开关；关闭后整文件注入（受截断） |
| `autoFindMaxSections` | number | `3` | 自动检索时每个记忆文件最多取几段 |
| `autoFindFallback` | boolean | `true` | 检索零命中时是否回退整文件注入 |

## 设置页说明

- dsh ≥ 0.1.7 的主机：设置命名空间由插件导出的 `Config` schema 自动派生，改完立即（或重启后）生效。
- 老主机（带 `settings.register`）：本插件会自行注册 `dsh-memory-bridge` 命名空间并实时 watch，改完立刻生效。
- 两种主机都拿不到设置服务时静默降级，仅用 compose 的 config，不影响桥接功能。

## 隐私与边界

- 全部读写发生在本机：不发起任何网络请求，不调用模型 / 外部 API，记忆内容与桌宠问答不会上传到外部。
- 读取范围仅限配置指定的本地记忆 Markdown；写入仅限本插件自己的 storages 目录（桥接 JSONL 缓存 + 启动留痕）。
- 不读取也不保存账号、密码、令牌等凭据；日志只记录路径与命中状态。
- 配置中的记忆 / 缓存路径为自由文本，指向哪里就读 / 写哪里——信任边界等同于本机用户自己的设置。

## 依赖与前提

- 依赖 dsh-pet 桌宠插件（`petApi7340` 记忆服务）；已在 dsh-pet 0.4.9 上验证契约。未安装或版本过旧时插件静默不生效，不影响其他功能。
- Node.js ≥ 20；DSH ≥ 0.2.0-rc.1。
- 配置库 `@deepseek-ai/schemastery` 为可选 peer：解析不到时插件自带兜底 schema，功能不受影响。

## 许可

[MIT License](./LICENSE)，代码可自由使用与修改。
