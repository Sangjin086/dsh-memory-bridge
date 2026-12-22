# 更新日志

## v0.5.3

- 移除 `dsh.engines.dsh` 与可选 peer `@deepseek-ai/dsh-llm` 的 0.3.0 上界封顶，只保留下界 `>=0.2.0-rc.1`：原上界是 0.3.0 未出、未实测时的稳妥限制，并非实测不兼容。主链路走 `petApi7340` 自定义协议 + 本地文件读写，未使用 0.3.0 改名的 session / projections / 工具注册接口。
- 本机 0.3.0-rc.1 连续运行观察：召回路径解析、桌宠问答落盘缓存与可选提炼均有实际写入记录；提炼链路依赖 `agentDefaultModel.currentSelection` 与 `llm.stream`，接口若变更会静默降级，不影响主链路。

## v0.5.2

- 检索加相似度下限与短输入跳过：`retrieveSections` 不再只判 `score > 0`，新增可配 `minScore`（Dice 系数，默认 0.02）低于此分判未命中；查询清洗后不足 `minQueryChars`（默认 4）字直接跳过检索，交由回退整文件逻辑处理，避免“嗯 / 好 / 那个”这类极短输入撞单枚二字组合、把无关记忆当噪音注入。两项均可在 DSH 设置页调整。
- JSONL 缓存轮换改为滚动三份：当前文件超 2MB 后留 `.1`（最新）/`.2`/`.3`（最老），原有备份逐级下沉、最老一份丢弃；不再只覆盖最近两段，历史桌宠问答可回溯更多轮。

## v0.5.1

- 修复 dsh-pet 0.4.11 下 DSH 设置页保存失败：注册给桌宠的记忆后端 provider 对象漏传 `name`，被宿主 `validateMemoryProvider` 的非空字符串校验拦下，effect 注册阶段抛 `TypeError: provider memory-bridge 的 name 必须是非空字符串` 中断，后续设置面挂载与设置读写路由都未执行。provider 补上展示名 `name: '记忆桥接'`。

## v0.5.0

- 设置读写路由接入 DSH 宿主连接级准入校验（#603 请求闸门）：handler 开头先问 `connection.admit`（0.2.3+）或 `connection.requestRejection`（0.1.x–0.2.2），拿不到闸门时 fail closed 拒绝，随后才走原有的请求头同源栅栏，两道防线叠加。
- 保留现有 `dsh.engines.dsh` 版本区间不变：接入准入校验后旧宿主同样安全（本机 DSH 0.2.2-rc.5 实测走 `requestRejection` 分支）。

## v0.4.5

- 修正 `engines.dsh` 与可选 peerDependencies `@deepseek-ai/dsh-llm` 的版本范围：补显式预发布分支，避免 0.2.x 后续 rc 构建被 semver 静默排除；上界挡在 0.3.0 之前。

## v0.4.4

- 修复已知 bug。

## v0.4.3

- 修复已知 bug。

## v0.4.2

- 宿主半侧单文件按功能拆分为 7 个模块：`schema`（配置 schema/默认值/解包）、`paths`（路径探测与启动留痕）、`recall`（主→桌召回拼块）、`retrieval`（切段与相似度检索）、`capture`（JSONL 落盘与流水提炼）、`http`（路由栅栏与 JSON 收发）、`index`（接线注册）；对外契约（`name`/`inject`/`apply`/`Config`）保持不变。
- 修复拆分过程中 `capture.js` 漏引 `node:path`，导致桌宠问答落盘时静默抛错、新对话不再写入桥接缓存的问题。

## v0.4.1

- 新增浏览器半侧设置页（左侧导航「记忆桥接」）：15 项配置全部可视化，保存即生效、无需重启。
- Config schema 全字段标 `volatile`——DSH 0.1.7+ 的 SettingsForms 只投影 volatile 字段，此前正是因此设置页不显示。
- 设置读写走插件自有 route `/dsh-memory-bridge/api`（带同源信任栅栏），经服务端 settings.describe / replace 持久化，绕开 settingsScope 非 loopback 不落盘的限制。

## v0.4.0

- 新增桌宠流水自动提炼（可选、默认关）：capture 攒够 `distillBatchSize` 条问答后，调一次模型把要点提炼进独立的 `pet-memory.md`。
- 提炼只写桥接自己的记忆文件，绝不写 MEMORY.md / 每日日志（那两处归 memory-palace 维护，直写会被覆盖或重排）。
- 新增配置项：`distillEnabled`、`distillBatchSize`、`distillMemoryFile`；关闭时保持纯本地、不调模型、不烧 token。
- 依赖上把 `@deepseek-ai/dsh-llm` 声明为可选 peer（与 dsh-pet 同源），拿不到时提炼静默降级。

## v0.3.1

- 移除本机专属的数据目录回退分支：`DSH_HOME` 未设置时回落当前用户主目录下的 `.dsh`。
- 桥接 JSONL 缓存单文件超过 2MB 自动轮换为 `.1` 备份后重开，避免缓存无限增长。
- README 补充「隐私与边界」「依赖与前提」说明，公开仓库就绪。

## v0.3.0（内部版本，未公开发布）

- 召回时按桌宠本轮话语与记忆段落做本地字符相似度检索，取相关段落注入；零命中可回退整文件。
- 全部配置项带说明并接入 DSH 设置页，兼容新老 host 的设置服务。

## v0.2.0（内部版本）

- 主 → 桌：注入用户级 / 项目级 MEMORY.md 要点。
- 桌 → 主：桌宠问答流水落本地 JSONL 缓存。
