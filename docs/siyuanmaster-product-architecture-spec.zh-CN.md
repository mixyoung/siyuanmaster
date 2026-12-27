# 思源大师（SiYuanMaster / siyuanmaster）产品架构规格

> 最新领域能力修订 2026-12-21.1 新增 31 个领域工具及操作指南，当前为 67 个注册入口。原有 35 项作为兼容层。以 [领域授权及工作流](domain-tools.zh-CN.md) 和 [双版本操作对照](official-matrix.zh-CN.md) 更新下列旧版数量和授权方式。独立网关不参与此次扩展。

> 2026-12-21 插件增量说明见 [组合操作](plugin-workflows.zh-CN.md) 与 [官方能力接入及验证](official-operations.zh-CN.md)。两份说明更新下文旧版的数据库、附件、导出和时间线能力范围。插件优先使用思源内核 HTTP API，少数专有操作由固定的宿主内部适配器执行。没有开放通用 MCP 转发、任意路径或任意 SQL。插件执行范围未扩展到独立网关。旧版发布与安装证据不代表此次构建已部署。

> 2026-11-16 修复契约（本地实现完成，实机待验）：授权笔记仍是知识底座。范围读取区分页面生成、调用方接收确认、正文版本终检；只有确认区间完整、逐篇导出哈希终检通过、范围与权限仍有效且账本持久化成功，才返回 `complete=true`。页凭据由 `read_note` 返回，通过 `ack_scope_read` 批量确认；`scope_read_status` 分批终检，返回续检游标和核验时间，不承诺跨文档原子快照。`close_scope_read` 只关闭覆盖会话，不改笔记。旧账本保留服务端读取区间，但不冒充已确认接收。正文偏移按完整导出长度校验，搜索在数据库内每文档只返回一个匹配块。实机验收另行记录，历史记录不追溯改写。
>
> 本地验证（基于 `06eef5d` 的工作区修改）：搜索 64 行截断与 200 万偏移回归先失败后通过；完整构建、27 文件 / 574 项 TypeScript 测试（含 19 项临时目录安装测试）、71 项 Rust 测试、生产类型检查、核心改动测试严格类型检查、目录新鲜度、Skill 校验与 ZIP CRC 均通过。额外对两个旧 MCP 冒烟测试启用严格类型检查仍有 42 项既有诊断；内存加载 HEAD 与当前文件的诊断完全一致，未扩大为本轮修复。本地验证未操作真实思源；后续提交与推送状态以 Git 记录为准。
>
> 本地安装包 SHA-256：`4953a8ba0ea4c9bf3a3d8be2b037547c35c75f03611c89cf7c3e98d5e4a1e4b5`。新版本协议要求调用方使用配套 Skill 的接收确认步骤；旧 v1 账本须重新读取确认，v2 重启保留已确认进度并重新终检。

> 唯一规格文档 · 中文 · 自包含
>
> - 规格版本：1.4
> - 产品基线：`siyuan-agent-access` v0.3.0（git 基线 94af5b2）
> - 当前开发版本：0.8.3（更新仓库说明、集市介绍和社区二维码，插件权限与操作行为不变）
> - 编写日期：2026-08-12
> - 一致性声明：本文档描述**本仓库当前实际实现**。所有“已实现”条目均可在仓库中找到对应代码与测试；已在思源实机验证的路径单独标注证据；其余“未接入”或“未在思源实机验证”的行为均如实标注，不冒充已实现。**不宣称**与外部参考项目（Bridge / Sisyphus）功能全量对等。
> - 专项路线：知识复利产品线、SiYuan + LLM 与成熟知识工具 + LLM 实现的差距及分阶段验收标准，见 [《SiYuanMaster 知识复利产品路线与能力差距基线》](knowledge-compounding-product-roadmap.zh-CN.md)。专项路线只描述计划，不改变本文的“当前已实现”口径。

---

## 1. 产品定位

**思源大师（SiYuanMaster，品牌 slug `siyuanmaster`）** 是思源笔记（SiYuan）的可信本机 Agent 接入产品，由原 `siyuan-agent-access` 插件演进而来。它解决的核心问题是：

> 让本机 AI Agent 可以安全、可审计、可回读地读写用户的思源笔记，同时把“管理员级思源 API Token”与外部 Agent 尽可能隔离开。

### 1.1 内部组件（自有名称）

| 内部名称 | 职责 |
|---|---|
| **Access Boundary（访问边界）** | 笔记本允许/禁止名单、操作级允许/需确认/禁止、文档树权限继承（当前=笔记本决策下沉）、标签策略、审计（无正文）、插件 Agent capability 注册与 `/mcp` 暴露 |
| **Safe Write Transaction（安全写事务，`SafeWriteTxn`）** | 写前快照 → 确认 → 执行前状态复核 → 只执行一次 → 回读验证 → 无正文审计；快照失败停止；结果语义三分：`state_changed`（未写入）/ `outcome_unknown`（可能已写入，先回读、禁止自动重试）/ `verification_failed`（已执行但回读不符）；错误保留 `txnId` 与目标 ID；三类失败审计均记 `failed`，其中 `state_changed` 明确说明“未执行”，`denied` 仅用于访问/操作策略拒绝。非事务正文写入及重命名/移动的写 API 失败返回结构化 `outcome_unknown`；结构写入回读不符返回 `verification_failed`、回读不可用返回 `outcome_unknown`，均禁止自动重试。标签失败返回部分成功（`tagStatus="failed"`）且审计带部分成功说明 |
| **Capability Catalog（能力目录）** | `catalog/capabilities.json` 单一事实源；Rust 内嵌解析；TS 生成 + 新鲜度门禁 |
| **Wiki Template Catalog（Wiki 模板目录）** | `catalog/wiki-templates.json` 单一语义事实源；六类中英模板、版本、创建门槛、预览渲染和只读结构校验 |
| **Local Gateway（本机网关 `siyuanmasterd`）** | 健康检查、能力目录、范围令牌校验、审计查询、事务预览/确认骨架；默认拒绝 |
| **CLI（`siyuanmaster`）** | capabilities / token / txn / migrate check |

### 1.2 外部参考项目（不是内部支柱）

下列二者是**外部参考**，用于吸收能力与约束设计；**不是**本产品内部组件名称，也不得在架构图中当作内部模块。
**当前 P0/P1 不是全量功能对等**，不得宣传为“已吸收全部能力”。

#### SiYuan Bridge（外部参考）

- 源仓库：<https://github.com/alone-tree/siyuan-bridge>
- 定位（事实描述）：面向文档/知识库的思源 Agent 接入方案，而非本仓库子系统。
- 主要能力面：搜索与文档树浏览；大纲优先、段落安全的长文读取；精确块编辑与多块编辑；表格行列编辑；资源上传/本地文件夹链接；笔记本/文档的创建、重命名、移动、复制、导出、删除；块引用检查与破坏性引用防护；写入前确认 + 思源工作区快照；笔记本/文档的读写/只读/隐藏隐私及树继承；多工作区与个性化指令/索引。
- 其文档声明的排除项：数据库编辑、闪卡、标签/块样式、移动端。
- **本仓库不内嵌、不依赖、不宣称实现了名为 “SiYuan Bridge” 的子系统。** 对应内部实现是 **Access Boundary** + 思源原生插件 MCP 工具 + 可选 **Local Gateway**。

#### SiYuan Sisyphus（外部参考）

- 源仓库：<https://github.com/yangtaihong59/siyuan-plugins-mcp-sisyphus>
- 定位（事实描述）：广义 **MCP + CLI 产品**（v0.5.x 一线），**不是**本产品内部的安全写入方法论名称。
- 主要能力面：约 14 个低上下文聚合工具覆盖 100+ 思源能力；HTTP / stdio / 本机 / 远程 / Docker；笔记本权限 none / r / rw / rwd；通过扩展发现并转发官方插件 MCP；人类可读 fs 路径；database / export / tag / flashcard / timeline / system / markup 等场景技能；类 Git 的文档时间线 / diff / 回滚；MCP 与 CLI 共享核心。
- 重要边界：经转发的官方原生工具**可能绕过** Sisyphus 自身权限。
- **本仓库不内嵌名为 “Sisyphus” 的模块。** 对应内部实现是 **Safe Write Transaction**（Rust `core::txn` + TS `src/write-transaction.ts`，目录名 `SafeWriteTxn`）。不得把 “Sisyphus” 当作本产品写事务品牌名。

### 1.3 外部能力吸收矩阵（诚实边界）

下表说明外部参考能力在 SiYuanMaster P0/P1 的**当前落地状态**。
**结论：P0/P1 ≠ 功能全量对等；不得营销为“已吸收全部功能”。**

| 来源能力 | P0/P1 现状 | 阶段 |
|---|---|---|
| 搜索 / 文档树浏览 | 已实现：`search_notes`、`list_document_tree`、笔记本名单 | P0 |
| 大纲优先长文分段读 | 已实现：`read_note_segments`（含 `includeStateHash`）；专用笔记本写烟测路径已实机通过；**超长文档性能/排序未验证** | P1 |
| 路径只读解析 | 已实现：`resolve_document`；专用笔记本写烟测路径已实机通过 | P1 |
| 精确块编辑 | 已实现：`edit_block` + SafeWriteTxn + `validateOnly`；专用笔记本写烟测路径已实机通过（空引用场景） | P1 |
| 多块编辑 / 表格行列编辑 | 未实现 | P2 / backlog |
| 资源上传 / 本地文件夹链接 | 未实现 | P2 / backlog |
| 笔记本/文档创建·重命名·移动·导出·删除 | 部分：创建/重命名/移动/删除等既有工具；复制/导出等未全量 | 部分 P0；其余 backlog |
| 块引用检查 / 破坏性引用防护 | 已实现代码路径：`referenceProtection` warn/deny；**非空引用场景未思源实机验证** | P1 |
| 写前确认 + 工作区/内容快照 | **已强制**：`snapshotBeforeWrite=true`；插件侧为内容哈希快照；**非**完整工作区级 UI 快照产品 | P0/P1 不变量 |
| 笔记本级访问控制 | 已实现：允许/禁止名单 + 操作级 allow/confirm/deny | P0 |
| 文档级读写/只读/隐藏 + 最近祖先继承 | **未接入 TS 插件**（Rust `core::perm` 有原语与单测） | 缺口 / P2 |
| 多工作区 / 个性化指令与索引 | 未实现 | P2 / backlog |
| 低上下文聚合工具（14 工具 / 100+ 能力） | 未采用；本产品为显式 28 工具契约 | 不目标对等 |
| HTTP/stdio 远程 / Docker | 网关仅本机最小可用；远程/Docker 未实现 | P2 登记 |
| 官方插件 MCP 发现与转发 | 未实现；且转发可能绕过权限——非当前方向 | backlog |
| 人类可读 fs 路径写操作 | 仅只读 `resolve_document`；写入仍要求精确 ID | P1 只读侧 |
| database / flashcard / tag 场景技能包 | 标签策略有限支持；database/flashcard 未实现 | 标签 P0；其余 P2 |
| Git 式时间线 / diff / 回滚 | 未实现完整时间线；写事务无用户可见全量 diff | P2 / backlog |
| 跨调用持久 preview token | **未实现**；确认重试为新事务/新快照 | 未来工作 |
| 用户可见全量 diff | **未实现** | 未来工作 |

### 1.4 产品形态

1. **思源原生插件**（TypeScript）：`plugin.json` **技术 name** = `siyuanmaster`；展示名 = SiYuanMaster / 思源大师；内核通过 `siyuan.agent.registerCapability` 注册受控能力并执行 Access Boundary + Safe Write Transaction，能力由思源暴露到 `/mcp`。
2. **Rust 工作区**：`core` / `siyuanmasterd` / `siyuanmaster`。
3. **单一能力目录**：`catalog/capabilities.json`。

**默认安全姿势**：笔记本访问默认拒绝（空允许名单）；写入默认需确认；删除默认禁止且始终需确认；标签默认不添加；AI 标签默认仅提案；网关默认拒绝；审计永不含正文；`snapshotBeforeWrite` 与 `permissionInheritance` 为强制不变量（恒为 true）。

---

## 2. 命名与技术身份（0.5.0）

### 2.1 矩阵

| 维度 | 值 | 说明 |
|---|---|---|
| 品牌 slug / package 名 | `siyuanmaster` | `package.json` name |
| 展示名 default | `SiYuanMaster` | 用户可见 |
| 展示名 zh-CN | `思源大师` | 用户可见 |
| **技术插件 ID**（`plugin.json` name） | **`siyuanmaster`** | **0.5.0 已切换**；旧安装路径与旧 MCP 全名失效 |
| Agent capability 模型名前缀 | **仅** `plugin__siyuanmaster__*` | 3.8.1 由技术 ID + 裸能力名推导，并追加稳定 12 位哈希；单插件不能注册双原生命名空间 |
| 插件存储目录 | `data/storage/petal/siyuanmaster/` | 首次加载自动复制旧 petal（新值优先、失败关闭；旧目录保留不删） |
| Dock 类型键 | `siyuanmaster-dock` | 随技术 ID 切换（breaking） |
| “仅首次”标记属性 | `custom-agent-access-tagged` | 保持不变 |
| 版本 | `0.8.3` | package / plugin / catalog / Rust workspace 统一 |

### 2.2 0.5.0 技术 ID 切换（breaking）

思源 3.8.1 将内核插件能力命名为 `plugin__<sanitize(plugin.json name)>__<capability>__<稳定哈希>`，并通过 `siyuan.agent.registerCapability` 注册；旧 `siyuan.mcp.registerTool` 接口已移除。0.5.0 已将 `plugin.json` 的 `name` 改为 `siyuanmaster`，0.6.1 完成 Agent capability 迁移：

1. 安装目录变为 `data/plugins/siyuanmaster`，petal 变为 `data/storage/petal/siyuanmaster/`；
2. 工具模型名前缀为 `plugin__siyuanmaster__*`，完整名称带稳定哈希后缀；旧 `plugin__siyuan_agent_access__*` **全部失效**，外部 Agent/Skill 必须使用 `tools/list` 发现的精确名称；
3. **同一插件无法同时注册两个原生命名空间**，故不做双命名空间兼容。

**旧数据迁移（已实现）：** `src/migration.ts` 在前端与 kernel 启动时运行幂等迁移：新 policy 始终优先；仅当新侧缺失时只读读取旧 petal 并复制到新 scoped storage；损坏/缺失则失败关闭到空 allowlist；新 audit 为空时才做有界 metadata-only 审计复制；写入 migration marker；**永不删除/改写旧目录**。外部 Agent 命名空间仍须手工更新。

### 2.3 工具集合

35 个裸工具名 = 原 16 + `create_notebook` + `set_notebook_sort` + `rename_notebook` + `ack_scope_read` + `close_scope_read` + `resolve_document` + `read_note_segments` + `open_scope_read` + `scope_read_status` + `edit_block` + `register_knowledge_source` + `register_wiki_authority` + `knowledge_status` + `find_wiki_candidates` + `list_wiki_templates` + `render_wiki_template` + `validate_wiki_template` + `validate_pdf_conversion` + `plan_source_ingest`。全部只生成当前 `plugin__siyuanmaster__` 前缀下的 Agent capability 模型名，并由思源 3.8.1 追加稳定哈希。

---

## 3. 功能版图总表

| 功能 | 归属 | 阶段 | 实现位置 | 状态 |
|---|---|---|---|---|
| 笔记本允许/禁止名单 | Access Boundary | P0 保留 | `src/config.ts` / `src/kernel.ts` | 已实现 |
| 操作级权限 | Access Boundary | P0 保留 | `src/policy-engine.ts` | 已实现 |
| 标签策略 / AI 提案 | Access Boundary | P0 保留 | `src/policy-engine.ts` | 已实现 |
| 写标签先读后追加去重 | Access Boundary | P0 保留 | `mergeTags` | 已实现 |
| 文档树有界浏览 | Access Boundary | P0 保留 | `list_document_tree` | 已实现 |
| 两阶段重命名/移动 | Access Boundary | P0 保留 | `rename_note` / `move_note` | 已实现（结构预演；**未**走 SafeWriteTxn 状态机） |
| 审计（无正文） | Access Boundary | P0 保留 | `src/audit.ts` + `core::audit` | 已实现；追加串行化（并发不丢记录）；文件状态三分为“存在/确认不存在/无法判断”，只有目录探测成功且确认不存在才能初始化空日志；读取/探测/JSON 解析失败以及数组或记录必要字段异常都停止回写、保留原载荷，失败经告警与 `writeFailures` 反馈；当前日志严格校验，旧迁移归一化保持容错；持久化失败不阻断工具 |
| 品牌展示与 package 名 | — | P0 | plugin/package/README/i18n | 已实现 |
| 技术 ID 过渡策略 | — | P0 | plugin.json + catalog.compatibility | 已实现 |
| 未来 ID 切换纯决策 | — | P0 | `src/migration.ts` | 已实现（纯函数；**未**接 onload） |
| 启动自动迁移旧 petal | — | P0 | `src/migration.ts`（仅 kernel PolicyStorage 单写者调用；前端不再直接读写策略存储） | 已实现（幂等有界复制；永不删除/改写旧目录；迁移与策略保存共用内核串行队列，审计复制经审计文件互斥原子合并） |
| 双命名空间/旧别名双注册 | — | — | — | **未实现（单插件不可能）** |
| Rust 工作区 | — | P0 | `crates/*` | 已实现（单元测试绿） |
| 能力目录 + 生成/新鲜度 | — | P0 | catalog + scripts + tests | 已实现 |
| 网关健康/令牌/默认拒绝 | Local Gateway | P0 | `siyuanmasterd` | 已实现（本地 HTTP 单测） |
| 管理员 Token 可信边界设计 | Local Gateway | P0 | `core::secret` + 网关 | 已实现（设计+单测；**无思源出站代理实机**） |
| SafeWriteTxn 状态机 | Safe Write Transaction | P0 | `core::txn` + `write-transaction.ts` | 已实现 |
| `snapshotBeforeWrite` 强制 true | Safe Write Transaction | P0/P1 不变量 | `normalizePolicy` + UI 状态展示 | **强制**：存盘 false 亦归一为 true；UI **状态**非开关 |
| `permissionInheritance` 强制 true | Access Boundary | P0/P1 不变量 | `normalizePolicy` + UI 状态展示 | **强制**：存盘 false 亦归一为 true；UI **状态**非开关 |
| 笔记本判定下沉全部子孙 | Access Boundary | P0/P1 | `assertDocumentAllowed` + `isNotebookAllowed` | **当前真实边界**：无文档级覆盖表 |
| 文档级 rw/ro/hidden 与最近祖先继承 | Access Boundary | — | Rust `core::perm` 原语/单测 | **缺口**：TS 插件未接线 |
| `update_note` 接入写事务 | Safe Write Transaction | P1 | `kernel.ts` | 进程内 SafeWriteTxn；需确认时返回 `confirmation_required`；重试=**新事务/新快照**；专用笔记本写烟测路径已实机通过 |
| `edit_block` | Safe Write Transaction | P1 | `kernel.ts` + `edit-block.ts` + `document-access.ts` | SafeWriteTxn + 严格 root-IAL 回读；`validateOnly` 原子预检不写；专用笔记本写烟测路径已实机通过（空引用） |
| 跨调用持久 preview token | Safe Write Transaction | — | — | **未实现（未来工作）** |
| 用户可见全量 diff | Safe Write Transaction | — | — | **未实现（未来工作）** |
| 引用影响检查 | Safe Write Transaction | P1 | `document-access` + refs SQL | 已实现代码路径；**非空引用场景未思源实机验证** |
| 长文分段读取 | Access Boundary | P1 | `read_note_segments` | 已实现；`includeStateHash` 已实机用于写烟测 expectedHash；**超长文档性能/排序未验证** |
| 路径只读查找 | Access Boundary | P1 | `resolve_document` | 已实现；专用笔记本写烟测路径已实机通过 |
| GUI 展示安全策略与 P1 状态 | Access Boundary | P1 | `src/index.ts` Dock/设置 | 保存与后台同步共用串行队列，每次确认绑定独立快照指纹；Dock 单独展示“同步中/已确认/失败”，失败不显示就绪；内核状态从同一深复制快照生成。已实现代码路径（**3.8.6 同步状态及只读控制器已部分取证，实际 GUI 保存与完整布局未完成验收**，见 §13.3）；快照/继承为状态文案 |
| 属性视图数据库 | — | P2 | — | 未实现（仅登记） |
| 闪卡 | — | P2 | — | 未实现（仅登记） |
| 完整时间线 | — | P2 | — | 未实现（仅登记） |
| Docker 部署 | — | P2 | — | 未实现（仅登记） |
| 远程/公网接入 | — | P2 | — | 未实现（仅登记） |
| 移动端 | — | P2 | — | 未实现（仅登记） |

---

## 4. Access Boundary 与 Safe Write Transaction

### 4.1 Access Boundary

1. 策略：笔记本名单、操作决策、标签、安全策略（`safety.*`）。
2. 入口：思源 `/mcp` 上注册的 `plugin__siyuanmaster__*` 工具；可选网关范围令牌入口。
3. 审计：元数据 only。
4. 默认拒绝。
5. **当前权限边界（诚实）**：有效边界 = **笔记本决策继承到该笔记本下全部子孙文档/块**。文档级读写/只读/隐藏覆盖、最近祖先覆盖表**尚未接入 TS 插件**；Rust `core::perm` 仅有原语与单测，不得宣称插件已具备文档级隐私矩阵。

### 4.2 Safe Write Transaction

统一状态（与目录一致）：`previewed` → `awaiting_confirmation` → `confirmed` → `executing` → `committed` | `failed` | `unknown`。

不变量：`snapshot_failure_stops`、`exactly_once`、`no_auto_retry_on_uncertain`、`state_or_hash_check_required`、`readback_required`、`audit_without_body`。
P0/P1 另强制：`snapshotBeforeWrite ≡ true`、`permissionInheritance ≡ true`（`normalizePolicy` 将存盘 false 归一为 true）。

插件侧已接入：`update_note`、`edit_block`。`create_note` / `append_note` / 结构变更仍走既有路径（结构变更用预演令牌，非 SafeWriteTxn 状态机）。

**当前确认语义（落地事实）**：

1. 每次调用在进程内跑一次 `runWriteTransaction` 尝试。
2. 需要确认且未带 `confirmed=true` 时，返回 `confirmation_required`（事务停在 awaiting 语义；**不**保留跨调用可复用的插件侧 preview token）。
3. Agent/用户确认后的重试会创建**新的事务 ID 与新的快照**；执行前仍做哈希复核。
4. **无**用户可见的全量 diff；diff/持久 preview token 属未来工作，规格不得声称已具备。

---

## 5. P0 / P1 / P2 边界

### 5.1 P0

品牌与技术 ID 过渡策略、Rust 工作区、能力目录、网关最小可用、SafeWriteTxn 骨架、原插件能力不回归、`snapshotBeforeWrite`/`permissionInheritance` 强制不变量。

### 5.2 P1

关键写入接入写前快照与确认重试语义、`edit_block`、引用保护、笔记本决策下沉式权限继承、长文分段、路径只读查找、GUI 以**状态**展示强制安全项与 P1 能力。

### 5.3 P2 / backlog（仅登记，非本轮交付）

属性视图数据库、闪卡、完整时间线、Docker、远程/公网、移动端；网关→思源内核出站代理实机接通；文档级 rw/ro/hidden 与最近祖先继承接线；跨调用 preview token；用户可见全量 diff；多块/表格编辑；资源上传；官方插件 MCP 转发等。
**不宣称与 Bridge / Sisyphus 功能全量对等。**

---

## 6. 架构组件与数据流

```text
外部 Agent
  ├─ ① 思源 /mcp + 管理员 Token（用户自配）
  └─ ② 可选 siyuanmasterd + 范围令牌
        │
        ▼
思源内核 3.7+
  └─ 插件 kernel.js（技术 ID: siyuanmaster）
       ├─ Access Boundary（策略/工具/审计）
       └─ Safe Write Transaction（update_note / edit_block）
插件前端 index.js（Dock / 设置）
Rust core / siyuanmasterd / siyuanmaster
catalog/capabilities.json
```

写入只通过思源 Kernel API（如 `/api/block/updateBlock`、`/api/export/exportMdContent`、`/api/block/getBlockKramdown`、SQL 查询），**禁止**直接读写 `.sy` 文件。

---

## 7. 为何 TS 插件 + Rust core/gateway/CLI

1. 思源插件运行时是 JS/TS，MCP 注册与内核 API 只能在此完成。
2. 令牌/事务/哈希/权限等安全关键逻辑用 Rust 纯实现便于独立测试与 clippy 门禁。
3. 网关需要轻量本机 HTTP 进程形态。
4. CLI 便于运维与自动化。
5. 单一能力目录防止双语言漂移。

---

## 8. 单一能力目录

- 事实源：`catalog/capabilities.json`
- Rust：`include_str!` + 校验
- TS：`pnpm run generate` → `src/generated/capabilities.ts`；`pnpm run check:catalog` 与 `tests/catalog.test.ts` 门禁
- `pnpm build` **必须**执行 catalog check
- 只声明当前技术命名空间；不声明 `legacyPlugin` 双命名空间

基础工具 35 个（见 §2.3）。事务名：`SafeWriteTxn`。Wiki 模板另以 `catalog/wiki-templates.json` 为语义事实源，由生成脚本固化进 TS 内核，并受 freshness test 约束。

---

## 9. 威胁模型（摘要）

| 场景 | 缓解 |
|---|---|
| 持完整管理员 Token 调原生工具 | 已知边界：插件无法阻止；文档与 `get_policy` 声明 |
| 范围令牌越权 | 作用域裁剪 + 默认拒绝 |
| 预览后并发修改 | 执行前哈希复核 → `state_changed`（重试为新快照） |
| 破坏块引用 | `referenceProtection` warn/deny；不可访问来源的引用仅计数（`hiddenReferencingCount`），不回传其 block/document ID 或正文片段 |
| 跨笔记本引用来源泄露 | 引用查询结果按笔记本访问边界二次判定后返回；deny 判定基于全量引用（含不可访问来源） |
| 删除目标身份错位（子块 ID 解析为根文档） | `delete_note` 与重命名/移动一致要求 `documentId` 精确指向文档本身；子块 ID 直接拒绝 |
| 通过子文档绕过笔记本限制 | 笔记本判定应用于全部子孙（**非**文档级覆盖矩阵） |
| 官方能力调用 | 不接受通用 MCP 转发。31 个领域工具按对应版本的枚举检查操作及参数，应用授权范围、预演与回读规则。原有组合工具继续使用各自的受控协议 |

---

## 10. 工具契约要点

| 工具 | 要点 |
|---|---|
| `resolve_document` | 只读；`notebookId`+`hPath`；不写 |
| `read_note_segments` | 大纲 + 窗口；limit 被 `safety.longDocument` 硬夹紧。**`includeStateHash`**（默认 `false`）：为 `true` 时仅为**当前返回窗口**内每个块附加 `getBlockKramdown` 原文的 64 位小写 SHA-256 `stateHash`（不是 SQL markdown 文本哈希；从不对全文扫哈希）。该哈希是 `edit_block.expectedHash` 的权威来源。`dbTruncated=true` 表示文档超过单文档块抓取上限（5000）：此时 `totalBlocks` 为已抓取数而非真实总数，不得视为已读完。 |
| `edit_block` | 精确 block ID；`expectedContent` 或 `expectedHash`（与当前 `getBlockKramdown` 原文比对/哈希）；引用影响；默认确认；进程内 SafeWriteTxn（快照→确认→复核→**只执行一次**→回读；失败不重试）。**`validateOnly=true`**：跑完整 expected-state + 引用预检后返回 `mode=validated` / `writeExecuted=false`，**永不**调用写 API（即使 `confirmed=true`）。审计 `preview`：`validateOnly` → `true`，真实写入 → `false`（仅元数据，无正文/哈希）。回读使用目标 ID 感知的 root-IAL 规范化（提交 markdown 逐字节前缀；body→IAL 边界为 rest 上恰好一个 LF/CRLF 分隔，或 expected 本身以 LF/CRLF 结尾且 rest 紧接单一 root IAL——后者把提交尾部换行当作分隔、不再额外要求；严格游标分词 IAL + 可选一个结尾 LF/CRLF；拒绝重复键/缺空白/畸形转义/同行第二 IAL 等）。确认后重试=新事务/新快照。引用视图按笔记本访问边界过滤：不可访问来源仅计入 `hiddenReferencingCount`（deny 判定仍基于全量引用）。引用抓取上限 200（LIMIT+1 探测）：`referencingTruncated=true` 时 `referencingCount` 为下界，deny 提示为 more than N。非 committed 终态错误码三分：`state_changed`（未写入）/ `outcome_unknown`（可能已写入，先回读、禁止自动重试）/ `verification_failed`（已执行但回读不符），均携带 `txnId` 与目标 ID。 |
| `register_knowledge_source` | 由 `update` 策略约束；只登记允许访问的精确文档；存 source ID、文档/笔记本 ID、标题路径、SHA-256/URL、状态、operation ID 和权威页链接，不存正文；并发写串行化，重复来源不静默创建第二条。 |
| `register_wiki_authority` | 由 `update` 策略约束；登记允许访问的精确 Wiki 文档、别名、六类页面类型、知识角色、source container 和来源链接；维护来源/权威页双向引用，竞争权威页只报告不自动合并。 |
| `knowledge_status` | 只读；按当前访问边界计算来源状态、页面类型、链接覆盖率与最近更新时间；不可访问记录不计数、不返回，全局 registry revision 也不对外暴露。 |
| `find_wiki_candidates` | 只读；仅对已登记标题、别名、类型和来源链接做确定性排序，不读正文；无候选时显式建议回退 `search_notes`。 |
| `list_wiki_templates` | 只读；返回 template schema/version、六类页面用途、创建门槛、元数据枚举和固定章节顺序。 |
| `render_wiki_template` | 只读预览；确定性生成中英 Markdown 骨架和带标识的 YAML 代码块元数据（不依赖 front matter 语义），返回 `previewOnly=true` / `writeExecuted=false`，不调用思源写接口。 |
| `validate_wiki_template` | 只读检查；验证 H1、必需 H2 的缺失/重复/顺序、可选预期标题与元数据枚举；忽略代码围栏中的伪标题，不写笔记。 |
| `plan_source_ingest` | 只读预演；读取精确 Raw 与注册表元数据，输出重复/复核/已摄取/更新/候选/回退/创建门槛/新建/保留 Raw 状态、有序操作计划及结构化影响摘要；不读正文、不执行写入，`readyForWorkflow` 也不代表写授权。 |
| `validate_pdf_conversion` | 只读校验调用方提交的 Markdown 转换产出（标题/表格/代码围栏/截断标记计数）；不接触 PDF 原件，不做原件视觉/内容忠实度验证 |
| `update_note` | 同上：快照/确认/复核/回读；执行后先逐字节匹配，仅兼容未以 LF/CR 结尾的输入在导出时补一个 EOF LF（空正文额外只接受默认空段落的 U+200D + LF）；不 trim、不忽略正文/CRLF/显著空白变化，写前 SHA-256 仍严格；**无**跨调用 preview token；**无**用户可见全量 diff；非 committed 终态错误码三分（见 `edit_block`）；正文经事务回读验证后标签失败以成功返回并附 `tagStatus="failed"`/`tagError`（`create/append/save_memory` 的对应提示明确其正文仅“API 返回成功、无独立回读”），标签经 `apply_tags` 单独补 |
| `rename_note` / `move_note` | 两阶段一次性预演 token、写前状态复核、写 API 一次；执行后立即只读回查，总预算 5 秒（含读取耗时）、间隔最多 250ms、最多 21 次。SQL 索引延迟不放松笔记本/父目录/hPath/标题等现有谓词；读失败或超时为 `outcome_unknown`，持续可信但不匹配为 `verification_failed`，都禁止自动重试写入。迟到回读不能改写已返回结果；错误只附 ID/尝试数/耗时等元数据，不附正文 |

### 10.1 思源 3.8.1 历史实机证据（加入 PDF 校验能力前，2025-08 27 项目录时期）

> 以下数字采集于 `validate_pdf_conversion` 加入之前（当时目录为 27 项）。当前构建注册 **28** 项，冒烟脚本按 28 项校验；引用当前构建验收前须重新取证。

当时 0.6.1 在**真实本地思源 3.8.1** 实例上确认：

1. MCP `initialize` 协商协议 **`2025-03-26`**
2. `tools/list` **总计 58** 项，其中 **27** 项 `plugin__siyuanmaster__*` Agent capability、**0** 项旧命名空间、31 项思源其他工具
3. 带稳定哈希的 `get_policy`、`list_accessible_notebooks` 只读探测成功
4. kernel RPC 返回 `ready=true`、`toolCount=27`；安装目录 13 个文件与 `dist/` 逐项 SHA-256 一致
5. 安全安装流程保留 0.6.0 备份；最新日志显示 27 项 Agent capability 已加载且无新的 `onload` 错误

当前 28 项能力发布候选已通过仓库门禁，并于 2026-10-05 在真实思源 **3.8.6** 完成安全更新、安装文件一致性、当前目录发现及两个必需只读工具取证（见 §13.3）；这不将上述 3.8.1 历史数字改写为当前构建的 3.8.1 验收。本次历史 3.8.1 兼容性验收未执行破坏性写烟测。此前 3.8.0-alpha.2 可弃笔记本上的完整 create/read/resolve/segments/edit/update/delete 流程只作为历史证据。**仍未宣称实机验证**（见 §13）：当前构建在 3.8.1 的全量验收、写入全流程、非空块引用场景、超长文档性能/排序、GUI 完整保存链路与布局表现、网关出站链路；**不**宣称 Bridge / Sisyphus 功能全量对等。

---

## 11. 配置 `safety` 默认值

```jsonc
{
  "snapshotBeforeWrite": true,      // 强制不变量；存盘 false → normalize 为 true；UI 仅展示状态
  "referenceProtection": "warn",
  "permissionInheritance": true,    // 强制不变量；存盘 false → normalize 为 true；UI 仅展示状态
  "longDocument": {
    "maxBlocksPerWindow": 50,
    "maxCharsPerBlock": 8000,
    "maxOutlineBlocks": 500
  },
  "blockEdit": {
    "requireExpectedState": true,
    "defaultConfirm": true,
    "maxBlocks": 200
  }
}
```

说明：当前 `permissionInheritance=true` 的**实现含义**是“笔记本决策继承到全部子孙”，**不是**“已启用文档级覆盖 + 最近祖先查找”。

---

## 12. 测试与质量门禁

与思源官方 API 的逐端点一致性对照、未文档化依赖面（SQL 内部表结构、`/mcp` + Agent capability）与版本升级回归清单见 [`docs/api-conformance.md`](./api-conformance.md)。

- `pnpm build`：generate → check:catalog → typecheck → vitest → package.zip（目录仍为技术 ID 产物）
- `cargo fmt --check`
- `cargo clippy --workspace -- -D warnings`
- `cargo test --workspace`

Vitest 覆盖：安全策略默认与 normalize（含强制 true 归一）、`mergeTags` 不覆盖、未来迁移决策、事务快照失败/状态漂移/unknown 不重试/回读、长文窗口、路径只读、引用保护、能力与模板目录新鲜度、28 工具含原 16、PDF 转换结果校验、知识注册表并发/去重/双向引用/权限过滤/状态/候选排序、六类模板双语渲染/结构校验，以及单来源 Ingest 的 17 类边界与状态迁移。

---

## 13. 思源实机验证状态（强制如实）

### 13.1 已在真实思源 3.8.1 本地实例确认

见 §10.1。加入 PDF 校验能力前的 0.6.1 已完成安全安装/备份/重载；协议协商 `2025-03-26`；`tools/list` 58 = 27 插件 Agent capability + 0 遗留 + 31 其他；两个必需只读能力与 RPC 状态通过。当前 28 项构建在思源 3.8.6 的部分实机取证见 §13.3；3.8.1 当前构建的写入、模板/Ingest 预演调用、注册表持久化和权限拒绝场景仍未重新取证。

### 13.2 仍有代码/单测但未（或仅部分）实机验证

1. **非空引用场景**：`referenceProtection` warn/deny 在真实库中存在引用块时的行为（写烟测为空引用）
2. 确认重试路径下“新事务/新快照”与**并发编辑**的实机表现
3. `refs` 表引用查询在真实库中的完整性（有引用数据时）
4. `read_note_segments` 对**超长文档**的性能与排序
5. Dock/设置 **GUI 完整保存链路与布局表现**；3.8.6 浏览器桌面端的同步状态及只读控制器已部分取证（见 §13.3），不代表实际保存链路通过
6. `siyuanmasterd` 作为 Agent 前置网关的实机链路
7. 网关持管理员 Token 代理调用思源内核（**未实现出站代理**）
8. 其余未出现在 §13.1 写烟测路径中的工具组合与边界条件

### 13.3 2026-10-05 当前构建在思源 3.8.6 的部分实机取证

本轮【2-2】三组修复及七类回归的完整记录见 [《修复与验收记录》](verification-2-2-2026-10-05.zh-CN.md)。旧代码上的 34 项业务断言失败已转绿；重点回归 44/44、完整 Vitest 20 文件/379 项通过，类型检查、目录新鲜度与打包通过。

在用户已授权实例中，备份旧安装及策略后更新本轮构建；**16 个安装文件逐项 SHA-256 与 `dist` 一致，原策略字节级不变**。当前 MCP `tools/list` 为 **58 = 28 插件能力 + 0 遗留 + 30 其他**，精确目录匹配及 `get_policy` / `list_accessible_notebooks` 通过。

真实 **browser-desktop** 前端观察到同步中、真实重载 RPC 确认后就绪、临时期望指纹错配后的失败提示，以及后续同步控制器恢复。错配注入不修改存储策略，**不能替代实际 GUI 保存及后台数据变化链路**。

工具安全层先前分别拦截新建测试笔记本与保存当前配置，未通过其他通道绕过。用户随后手动新建并提供隔离测试本后，已通过当前插件能力执行创建/追加/记忆写入、分段限额与哈希预检、经用户确认的精确块编辑、带末尾 LF 的事务更新、重命名和精确删除清理。三篇自建文档均已清理，用户测试本及两篇非本次创建文档保留；审计 `writeFailures=0`。

实机同时暴露两项限制：无末尾 LF 的更新在思源导出增加换行后返回 `verification_failed`；同笔记本移动也返回 `verification_failed`，虽之后限定插件查询确认预期路径及内容已生效，仍不能将该次调用记为成功。两类失败审计均为 `failed`，没有自动重试。现场笔记本选择与安装前备份不同，未覆盖用户当前配置。

**GUI 实际保存仍未完成观察，整轮验收未完成**；上述取证也不覆盖非空引用、超长文档、完整布局或网关出站链路。详细通过项、失败项与未执行项以验收记录为准。

### 13.4 2026-10-06 回读兼容后续修复

针对 §13.3 的两项失败，已实现文档专用 EOF LF 匹配、仅对空输入生效的 U+200D + LF 默认空段落匹配，以及 5 秒/最多 21 次的结构只读回读（契约见 §10）。官方 3.8.6 源码确认导出最终 LF、空段落占位及 `MoveTreeQueue` 索引更新边界；不采用全局 trim，不改变写前哈希、严格块验证、权限或单次写约束。

首次新回归在后续修复前产生 13 项业务断言失败（65 项重点用例中其余 52 通过），修复后全部转绿；实机发现精确空占位后另补 8 项，其中 1 项先 RED 再 GREEN。本次共新增 54 项，完整 Vitest **20 文件/433 项**通过，类型、目录新鲜度、测试 helper 严格类型检查、完整构建与 ZIP CRC 通过。

最终产物安全安装后，16 文件逐项 SHA-256 一致，当前策略字节不变，MCP 58 = 28 插件能力 + 0 遗留 + 30 其他。本轮普通有/无末尾 LF 更新通过；最终构建的闭合代码围栏、另一自建文档的独立空正文及新的最终无 LF 标记均 `committed / verified=true`。CRLF 转换与多个尾部 LF 的差异仍严格拒绝且审计 `failed`。重命名约 1985ms、同本移动约 1460ms 后 `verified=true`，独立正文及限定父树回读通过，写 API 各一次；`writeFailures=0`。

不将 §13.3 或本轮中间构建的失败调用追溯改记成功。两篇自建文档已在用户精确确认后先子后父清理，测试本及原有两篇文档保留，当前策略未改；实际 GUI 保存仍未观察，不宣称旧【2-2】整体验收闭环。详情以同一验收记录为准。

---

## 14. P2 / 未来工作登记

知识复利产品线采用独立、可验收的专项路线，见 [《SiYuanMaster 知识复利产品路线与能力差距基线》](knowledge-compounding-product-roadmap.zh-CN.md)。该路线把模板、Raw 清单、证据索引、健康检查、批量事务、后台任务和检索能力拆为四个阶段；在代码与实机门禁完成前，任何条目均不得从“计划”宣传为“已实现”。

- 属性视图数据库
- 闪卡
- 完整时间线 / 用户可见全量 diff
- 跨调用持久 preview token
- 文档级读写/只读/隐藏 + 最近祖先继承（接线 TS 插件）
- Docker 部署
- 远程/公网接入
- 移动端
- 多块/表格编辑、资源上传、官方插件 MCP 转发（若做，须单独评估绕过风险）

---

## 15. 版本与交付物

- 版本：0.8.3
- 规格版本：1.4
- 插件包：`package.zip`（技术目录名 `siyuanmaster`）
- 规格：本文档
- 不提交密钥；`.gitignore` 仅保留构建产物和本地输出目录；保留 `Cargo.lock` 与生产规格
- 交付边界声明：P0/P1 **不是** Bridge/Sisyphus 全量功能对等；营销与 README 不得声称“已吸收全部功能”
