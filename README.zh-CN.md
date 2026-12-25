# 思源大师（SiYuanMaster）

思源大师：让人工智能助手安全、可控地读写和管理思源笔记。

| | |
|---|---|
| **品牌** | 思源大师 / SiYuanMaster |
| **包名** | `siyuanmaster` |
| **版本** | `0.8.2` |
| **技术插件 ID** | `siyuanmaster` |
| **MCP 命名空间** | `plugin__siyuanmaster__*` |
| **仓库** | https://github.com/mixyoung/siyuanmaster |

**Breaking change（0.5.0）：** 技术插件 ID 已切换为 `siyuanmaster`。安装目录为 `data/plugins/siyuanmaster`；MCP 工具全名为 `plugin__siyuanmaster__*`。旧的 `plugin__siyuan_agent_access__*` 名称失效，外部 Agent/Skill 配置必须更新。首次加载时，若新路径无策略/审计，会**自动复制**旧 petal（`data/storage/petal/siyuan-agent-access/`）到 `data/storage/petal/siyuanmaster/`（新值始终优先、失败关闭）；**旧目录保留不删**。外部 Agent/Skill 的 MCP 命名空间仍须**手工**改为 `plugin__siyuanmaster__*`。

**兼容性变更（0.6.1）：** 思源 3.8.1 已移除内核插件的 `siyuan.mcp.registerTool` 接口。思源大师现通过 `siyuan.agent.registerCapability` 注册 67 项能力，并保守声明本地读写副作用。运行时模型名保留 `plugin__siyuanmaster__` 前缀，并追加思源生成的稳定 12 位十六进制哈希；应调用 `tools/list` 返回的精确名称，不再拼接旧的无后缀名称。

## 社区交流

扫描下方二维码加入本项目所在的 SuperDev AI 社区交流群。微信群二维码如已过期，可添加图片中的微信联系人邀请入群。

<p align="center">
  <img src="./community-qr.png" alt="SuperDev AI 社区交流群二维码" width="1000">
</p>

## 概述

思源大师作为思源桌面端原生插件运行，向内置 `/mcp` 注册受策略约束的工具，提供侧边栏展示连接状态与安全策略，不额外启动 Node/Python 常驻服务。

- 笔记本允许/禁止访问，以及按操作的 allow / confirm / deny
- `update_note`、`edit_block` 走 Safe Write Transaction
- 重命名/移动采用两阶段、一次性预演令牌
- 可选标签策略；AI 标签建议默认为提案
- 仅元数据审计（不含笔记正文）
- 界面字号跟随思源编辑器字体设置

## 已实现能力

- 侧边栏：连接状态、安全策略与 P1 能力状态
- GUI 配置笔记本访问、操作权限、标签策略与写入安全策略
- 在 `/mcp` 上注册 **67** 项能力（35 个原有工具 + 31 个领域工具 + 1 个操作指南）；模型名格式为 `plugin__siyuanmaster__<name>__<稳定哈希>`
- 有界文档树浏览（`list_document_tree`；仅元数据，不返回正文）
- 路径查找（`resolve_document`，只读）、长文窗口（`read_note_segments`）、块编辑（`edit_block`）
- 内核强制笔记本边界；笔记本决策下沉到全部子孙
- 能力目录：`catalog/capabilities.json`（生成物过期则构建失败）

## 快速开始

1. 构建或获取插件包（`pnpm build` 产出 `package.zip` / `dist/`）。
2. 安装到思源工作空间：

```text
<工作空间>/data/plugins/siyuanmaster
```

3. 在思源中启用插件，打开右侧边栏 **思源大师**。
4. 选择允许访问的笔记本。默认是允许名单模式且选择为空——未选择前不可访问任何笔记本。

最低思源版本：`3.8.1`（见 `plugin.json`）。

## 连接 AI 助手（MCP）

将本机 MCP 客户端指向思源内置端点。使用你自己的 API Token；切勿写入真实凭据。

```json
{
  "mcpServers": {
    "siyuan": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:6806/mcp",
      "headers": {
        "Authorization": "Token ${SIYUAN_API_TOKEN}"
      }
    }
  }
}
```

建议优先调用：

1. `tools/list` 中对应 `get_policy` 的 capability（`plugin__siyuanmaster__get_policy__<稳定哈希>`）
2. `tools/list` 中对应 `list_accessible_notebooks` 的 capability（`plugin__siyuanmaster__list_accessible_notebooks__<稳定哈希>`）
3. 再用 `list_document_tree` 浏览层级，用 `resolve_document` 做路径查找，用 `read_note_segments` 读长文，用 `edit_block` 做块编辑。

当策略要求确认时，须先获得用户同意，再带 `confirmed=true` 重试。未获真实确认时不得设置 `confirmed=true`。

## 组合操作

原有 35 个入口中有 7 个支持按动作调用。本次另增 31 个 `official_` 领域工具及 `operation_guide`。详见 [授权及组合工作流](docs/domain-tools.zh-CN.md) 和 [逐操作、逐参数对照](docs/official-matrix.zh-CN.md)。运行时以 `get_policy.capabilities.actions`、`extensionOperations` 和实际输入定义为准。新增组合查询面向已打开、未加密且已授权的笔记本。插件权限不约束同一连接器下的其他原生工具。调用约定见随包提供的 `agent-skill/SKILL.md`。

| 工具 | 常用操作 |
|---|---|
| `search_notes` | 默认首页同时返回原生索引相关结果和稳定分页的文档结果。可查标题、最近更新、附件名、附件索引正文、书签、分类统计、数据库、日记和历史。语义及混合搜索需单独批准可能产生的外发与费用 |
| `read_note_segments` | 查原生大纲、章节、面包屑、文档统计、双向引用和批量原文。可查看媒体引用、附件索引、数据库字段和主列、Markdown 和 HTML 预览文本 |
| `create_note` | 按父 ID 创建，同笔记本复制一篇文档，打开或创建当天日记 |
| `append_note` | 追加、前置、相邻插入、向指定容器添加段落。上传提供的附件字节并校验，单文件上限 512 KiB，不自动插入链接 |
| `edit_block` | 编辑块。文档内的顶层段落可以按精确 ID 移动或删除，需要先预演，确认后用一次性令牌执行 |
| `read_note` | 保留分页阅读。扩展查询包括受控 SELECT、数据库渲染、媒体、分块下载、模板、历史差异、快照及同步状态 |
| `update_note` | 保留整篇替换。扩展操作包括数据库变更、分块上传、图片生成、PDF 图片提取、模板、历史恢复、快照、同步和 Word/Markdown ZIP/SY ZIP 导出 |

扩展调用指定 `documentId`、`action` 和 `params.operation`。首次变更返回预演。核对影响并获得批准后，原样附上 `previewToken` 和 `confirmed=true` 才执行。查询结果不计入目录覆盖。附件分块上传总上限 16 MiB，每块至多 512 KiB。整库操作在部分授权策略下拒绝，禁止为完成请求自动修改策略。详见 [扩展操作及验证说明](docs/official-operations.zh-CN.md)。

整篇更新请将完整读取的 `contentHash` 传给 `update_note.expectedContentHash`。检索、局部预览和导出均不能代替完整范围读取。新功能按思源 3.8.12 内核核对，旧内核可能不支持。

## 原有工具（35 = 原 16 + 3 个 P1 + 4 个范围读取 + 3 个笔记本管理 + 9 个知识/PDF 校验能力）

全部通过 Agent capability 注册，运行时暴露为 `plugin__siyuanmaster__<name>__<稳定12位十六进制哈希>`。下列目录保留稳定裸名；完整运行时名称以 `tools/list` 为准。

**原 16 个**（名称不变）：

`get_policy`、`list_accessible_notebooks`、`list_document_tree`、`search_notes`、`read_note`、`create_note`、`append_note`、`update_note`、`rename_note`、`move_note`、`delete_note`、`suggest_tags`、`apply_tags`、`prepare_summary`、`save_memory`、`get_audit_log`

**P1 新增：**

| 工具 | 作用 |
|---|---|
| `resolve_document` | 按笔记本 + 人类路径（`hPath`）只读查找；写入仍要求精确 ID |
| `read_note_segments` | 大纲 + 硬上限全块窗口，适合长文；`dbTruncated=true` 表示文档超过单文档块抓取上限（5000），此时 `totalBlocks` 为已抓取数而非真实总数，不得视为已读完 |
| `edit_block` | 精确块 ID、期望内容/哈希、引用影响、Safe Write Transaction；引用抓取上限 200（LIMIT+1 探测），`referencingTruncated=true` 时 `referencingCount` 为下界 |

**范围读取新增（0.7.0）：** 普通问答的知识底座是全部授权笔记——登记、Wiki 身份与分类都不是参与回答的前提。目录任务必须完整覆盖所选范围：

| 工具 | 作用 |
|---|---|
| `open_scope_read` | 把一个授权笔记本或一个精确文档子树的完整文档清单（含根文档）登记为覆盖会话；范围指纹不变时可恢复续读；超上限范围给出子根分片建议并显式拒绝，绝不静默裁剪 |
| `scope_read_status` | 分批重新导出正文并核验完整哈希；按 `nextVerificationCursor` 续检。整体 `complete` 要求接收确认覆盖无缺口、正文版本核验通过、范围/权限有效且进度已持久化；`counts.complete` 仅表示已确认接收的文档数 |
| `ack_scope_read` | 调用方收到完整分页响应后批量确认页凭据；仅更新覆盖元数据，重复确认幂等，旧账本不冒充已接收 |
| `close_scope_read` | 关闭指定的废弃读取会话并释放活动额度；保留历史，不修改笔记 |

既有读取工具同时获得分页契约：`read_note` 以 UTF-16 `offset` + `expectedContentHash` 对完整导出分页（版本变化返回 `state_changed` 并要求整篇重读，永不拼接两个版本）；`list_document_tree` 以 `afterPath` + `scopeFingerprint` 续页，成员一变即 `state_changed` 中止重列；`search_notes` 按文档聚合并以绑定查询/范围/授权集合的不透明游标按稳定文档序分页，`%`/`_` 按字面匹配。

**知识与 PDF 校验新增：**

| 工具 | 作用 |
|---|---|
| `register_knowledge_source` | 将一篇允许访问的 Raw 文档登记进私有 Source Manifest；保存 ID、哈希/URL、状态和链接，不保存正文 |
| `register_wiki_authority` | 登记 Wiki 权威页、别名、页面类型、知识角色及来源双向链接；不生成或改写页面正文 |
| `knowledge_status` | 按当前访问边界计算来源状态、权威页类型和链接覆盖率，不让模型猜统计值 |
| `find_wiki_candidates` | 仅用登记标题、别名、类型和来源链接做确定性低上下文候选查找；无结果时回退 `search_notes` |
| `list_wiki_templates` | 返回六类 Wiki 页的版本、用途、创建门槛、元数据枚举与固定标题顺序 |
| `render_wiki_template` | 只生成确定性 Markdown 草稿预览；明确返回 `writeExecuted=false`，不创建或更新笔记 |
| `validate_wiki_template` | 只检查标题、必需章节顺序/重复和元数据；不写笔记，额外二级标题仅警告 |
| `validate_pdf_conversion` | 只校验外部 PDF 转换结果的来源保真信号；不打开本地文件、不启动转换器、不安装依赖、不写笔记 |
| `plan_source_ingest` | 将一条精确 Raw、注册表/候选证据、创建门槛和模板选择编排成只读状态与有序操作计划；计划中的写入仍需后续逐项授权，工具本身不执行写入 |

结构类工具 `rename_note` / `move_note` 使用两阶段、一次性 `previewToken`。跨笔记本移动为独立权限，默认拒绝。

开启「标签策略 → 批量整理」后，移动或改名会按当前策略给指定文档追加标签。随父文档一起移动的子文档不会自动加标签。预览会列出计划追加的标签和更新权限。选择「每次询问」时，请先指定添加或跳过，再用相同参数预览和执行。执行结果中的 `verified` 表示位置或标题已核实，`tagStatus` 单独说明标签已写入、已跳过或写入失败。标签失败时，先回读属性，缺少的标签可用 `apply_tags` 补齐。不要重复移动或改名。

## 安全与标签行为

| 规则 | 行为 |
|---|---|
| 默认访问 | 空允许名单——未选中笔记本前全部拒绝 |
| 写入 | 遵循各操作策略（`allow` / `confirm` / `deny`）；多项写入默认需确认；删除默认禁止且始终需确认 |
| `snapshotBeforeWrite` | 强制为 `true`（即使存盘为 false 也会归一）；不是用户开关 |
| `permissionInheritance` | 强制为 `true`；笔记本决策适用于全部子孙 |
| 标签 | 先读取已有标签，再追加、修剪并去重——从不覆盖 |
| 自动打标 | 无显式选择或已保存策略时不自动打标；AI 建议默认为**提案**，除非启用自动应用 |
| 审计 | 仅元数据；开启正文脱敏 |
| 写入通道 | 仅通过思源内核 API——从不直接读写 `.sy` 文件 |

Safe Write Transaction（`update_note`、`edit_block`）：写前快照（失败即停）→ 按需确认 → 状态复核 → 只执行一次 → 回读验证。结果语义明确区分：`state_changed` 表示未写入；`outcome_unknown` 表示写入调用出错或回读无法执行、写入**可能已生效**（先回读核实，绝不盲目重试）；`verification_failed` 表示已执行但回读验证不符。错误信息保留 `txnId` 与目标 ID 供人工核查。非事务写入（`create_note`、`append_note`、`save_memory`、`rename_note`、`move_note`）的写 API 失败也返回 `outcome_unknown`；已接受的重命名/移动若回读始终不符，返回 `verification_failed`。两者审计均记 `failed`，不记 `denied`。写前 `state_changed` 审计记 `failed` 并明确说明“未执行”；`denied` 仅用于访问/操作策略拒绝。标签失败但正文成功时，以成功返回并附 `tagStatus="failed"` 与 `tagError`——请用 `apply_tags` 单独补标签，不要重复正文写入；提示区分“事务回读验证”与“仅 API 返回成功”。审计记录不含正文。

文档更新的执行后回读先做逐字节匹配；仅兼容思源导出在未以 LF/CR 结尾的输入后补**一个末尾 LF**（空正文额外只接受默认空段落的 U+200D + LF）。不做全局 `trim`，不忽略正文、CRLF 或显著空白差异；写前快照哈希及 `edit_block` 的严格规则不变。重命名/移动仅对**只读回查**轮询：立即读取、总预算 5 秒（包含读取耗时）、间隔最多 250ms、最多 21 次；读失败/超时为 `outcome_unknown`，持续可信但不匹配为 `verification_failed`，写 API 始终只执行一次。

策略保存与后台同步共用串行的“加载/保存 → 内核重载 → 指纹确认”队列；每次保存绑定独立策略快照，内核状态字段也来自同一份深复制快照。只有确认成功时 Dock 才显示“策略已就绪”；确认失败明确显示“已保存，内核未确认”。审计追加只有在目录探测成功且确认文件不存在时才创建空日志；读取/探测失败、JSON 解析失败或记录必要字段异常时，保留原载荷、停止写回，并增加 `get_audit_log.writeFailures`；旧数据迁移归一化继续保持容错。

**边界：** 插件策略仅保护本插件注册的工具。思源原生 `/mcp` 为管理员级认证入口；持有完整 API Token 的客户端仍可调用其他原生高权限工具。该边界已知，本插件不掩盖。

## 可选 Rust 组件

| Crate | 作用 |
|---|---|
| `siyuanmaster-core` | 共享目录、令牌、权限原语与事务辅助 |
| `siyuanmasterd` | 本机 HTTP 网关（范围令牌、健康检查、目录与事务端点） |
| `siyuanmaster` | CLI |

以上为可选本机辅助组件，不替代日常使用的 TypeScript 插件路径。

## 思源 3.8.1 实机验证

> **带时间戳的历史记录（2025-08，27 项工具目录时期）。** 以下证据采集于 `validate_pdf_conversion` 加入之前；当前构建注册 **67** 项能力，冒烟脚本按原有目录和领域清单联合校验。以下数字应视为历史记录——引用新的验收结论前，请在当前构建上重跑 `pnpm smoke:mcp` / `pnpm smoke:mcp:write`。

当时 0.6.1 在真实本机思源 3.8.1 上的验证：

- 安全安装流程备份 0.6.0，安装与 `dist/` 逐项一致的 13 个文件并完成重载；
- MCP `initialize` 协商协议为 **`2025-03-26`**；
- `tools/list` 总计 **58** 项：思源大师 Agent capability **27**、旧命名空间 **0**、思源其他工具 31；
- 带稳定哈希的 `get_policy`、`list_accessible_notebooks` 只读冒烟成功；kernel RPC 返回 `ready=true`、`toolCount=27`；
- 已安装 `kernel.js` 存在 Agent 注册/注销调用，不存在旧 `.mcp.registerTool(...)` 调用。

当时 35 项能力的发布候选已通过仓库门禁，但尚未替换上述历史安装。本次 3.8.1 兼容性验收未执行破坏性笔记写入。此前 3.8.0-alpha.2 可弃笔记本上的 create/read/resolve/segments/edit/update/delete 全流程属于历史证据，不能替代未来单独执行的 3.8.1 写入冒烟。

## 当前限制

- **权限模型：** 实际行为是笔记本决策继承到全部子孙。文档级读/写/隐藏覆盖**尚未**接入插件。
- **写入确认重试：** `update_note` / `edit_block` 在确认后重试会创建**新的**事务与快照。无跨调用持久 preview token，也无用户可见的全量 diff。
- **网关 / 端到端：** 网关向思源内核的出站代理，以及完整思源实机端到端行为，在本版本**未**做生产级验证。
- **范围：** 不宣称覆盖思源全部能力（无属性视图数据库工具、闪卡、完整时间线、Docker/远程部署、多块/表格编辑、资源上传等 backlog 项）。

## 开发与构建

```bash
pnpm build          # generate → check → typecheck → build:package → test
pnpm build:package  # 仅 esbuild + dist/ + package.zip
cargo fmt --check
cargo clippy --workspace -- -D warnings
cargo test --workspace
```

### MCP 发现冒烟（可选）

需要本机思源已运行且设置 `SIYUAN_API_TOKEN`。仅 loopback；Token 从不打印。脚本复现思源 3.8.1 的稳定 capability 名称哈希，按基础工具目录和领域清单精确校验 67 个 `plugin__siyuanmaster__*` 名称，并断言旧命名空间 `plugin__siyuan_agent_access__*` 为 0。

- **默认 discovery：** 零笔记写入（仅 initialize → session → tools/list + 目录精确匹配）。
- **`--read-smoke`：** 依次调用两个只读工具 `get_policy` 与 `list_accessible_notebooks`；仅输出 `isError`、`structuredContent` 是否存在、顶层 key，以及顶层数组字段的名称与计数——绝不输出数组元素/值。这两次调用可能写入**仅元数据**审计记录。
- **Token：** 脚本始终发送 `Authorization: Token …`。在思源 `3.8.0-alpha.2` 实机观察到：无 `Authorization` 也可能成功，错误 Token 返回 `401`。本脚本**不宣称**原生认证为必需。

```bash
pnpm smoke:mcp
pnpm smoke:mcp -- --read-smoke   # 额外调用 get_policy + list_accessible_notebooks（只读；仅安全摘要）
```

### MCP 破坏性写入冒烟（可选，显式确认）

**与发现/只读冒烟分开。** 默认 `pnpm smoke:mcp` / `--read-smoke` **不会**创建、更新或删除笔记。本写入冒烟为**破坏性**操作：未同时提供可丢弃笔记本 id 与显式确认标志时**不会运行**。

前置条件：

- 一个**可丢弃且策略允许**的笔记本，通过 `--notebook-id` 传入其 id（仅操作该笔记本）。
- 插件策略：`create` / `update` / `read` / `delete` 均**不能**为 `deny`。`delete` 默认 `deny` — 须将 delete 设为 **`allow` 或 `confirm`**，以便预检允许清理；否则冒烟在 create 前**拒绝执行**。
- 已设置 `SIYUAN_API_TOKEN`（永不打印）。仅 loopback MCP URL。
- 显式确认：**`--confirm-destructive-smoke`**（必填）。

生命周期（仅插件工具；无原生 API / 旁路）：
`get_policy` → `list_accessible_notebooks`（预检）→ `create_note` → 就绪 `read_note`（有界轮询）→ `update_note` → `read_note` → `delete_note`。
create 之后，冒烟会在**有界时间窗**内（约 5 秒：20 × 250ms）仅通过插件 **`read_note`**（`confirmed=true`）等待思源索引可见。仅这些就绪读可重试；**create / update / delete 绝不重试**。`{ok:false}` 在窗口内视为尚未可见；畸形 MCP/`structuredContent` 为硬失败。
成功后**不留下**冒烟笔记。**已知 ID** 的 create 后失败（`documentId` 通过思源 id 校验）会尝试**恰好一次**插件 `delete_note` 清理；若清理失败，可能**留下一篇**笔记，错误信息**仅**打印该已校验的 `documentId`（不含标题/正文/Token/会话）。**未知 create 结果**（超时、envelope 缺失/畸形、`{ok:false}`、或 `documentId` 缺失/非法）无法安全清理——错误会报告 **`artifactPossiblyCreated=true`**，并提示需在所选可丢弃笔记本中人工检查（**不含** `documentId` / 标题 / 正文 / Token / 会话）。

```bash
pnpm smoke:mcp:write -- --notebook-id <可丢弃笔记本ID> --confirm-destructive-smoke
# 可选: --url http://127.0.0.1:6806/mcp
```

### Windows 一键本地循环（`dev:local`）

桌面端开发一键流程：**构建 → 安全安装 → 思源重载 → MCP 冒烟**（需 PowerShell 7+）。安装目标固定为：

```text
<工作空间>/data/plugins/siyuanmaster
```

```bash
pnpm dev:local -- -Workspace "D:\path\to\siyuan-workspace"
pnpm dev:local -- -Workspace "D:\path\to\siyuan-workspace" -ReadSmoke
pnpm dev:local -- -Workspace "D:\path\to\siyuan-workspace" -WhatIf
pnpm dev:local -- -Workspace "D:\path\to\siyuan-workspace" -SkipBuild -SkipReload   # 仅安装；端口须关闭，除非显式覆盖
```

| 参数 | 行为 |
|---|---|
| `-Workspace` | **必填。** 思源工作空间根目录（建议绝对路径）。 |
| `-SkipBuild` | 使用已有 `dist/`（跳过 `pnpm build`）。 |
| `-SkipReload` | 仅安装；**不**调用 `setPetalEnabled`，**不**跑 MCP smoke。输出 `manual restart required`。默认若 `-ApiBaseUrl` TCP 端口可达则**拒绝安装**（运行中的思源会继续用旧插件文件）。仅在思源未运行或你将手动重启时使用。默认路径始终 reload + smoke。 |
| `-AllowRunningWithoutReload` | **仅配合 `-SkipReload`。** 允许在 API 端口可达时仍安装。**风险：** 运行中的思源实例可能继续提供旧插件，直到真正 reload/重启。优先保证端口关闭，而不是依赖此覆盖开关。 |
| `-ReadSmoke` | 重载后执行 `pnpm smoke:mcp --url <ApiBaseUrl-origin>/mcp --read-smoke`（可能写入**仅元数据**审计记录）。 |
| `-WhatIf` | 只校验 `dist/` 与路径并打印计划——不 build、不调 API、不做 TCP、不建目录、不移动、不改环境变量。不打印凭据。 |
| `-ApiBaseUrl` | 默认 `http://127.0.0.1:6806`。**必须是严格 origin**（无 userinfo/query/fragment；path 只能为空或 `/`）。仅 loopback（`localhost` / `127.0.0.0/8` / `::1`）。 |

**安全与失败恢复**

- 要求完整 `dist/`（`index.js`、`index.css`、`kernel.js`、`plugin.json`、README、图标、`i18n/`、`agent-skill/`）；对 `dist/` 与 staging 递归拒绝 reparse point。
- 先落到 `data/plugins/.siyuanmaster-staging-<guid>/`，再用 **Move-Item** 交换进正式目标（禁止覆盖式 Copy-Item 到已存在目标；禁止递归删除插件/备份目录）。
- 旧安装移到工作空间根目录下的 `.siyuanmaster-dev-backups/<timestamp-guid>/siyuanmaster`，避开 `data/plugins` 的插件扫描；且仅当其 `plugin.json` 的 `name` 恰好为 `siyuanmaster`（拒绝把普通同名目录当备份）。无旧安装时不创建空 backup 根目录。
- Token 仅从 `<工作空间>/conf/conf.json` 的 `api.token` 读入当前进程环境变量（不打印、不写文件）；`finally` 中恢复调用方原值。
- 默认 reload 路径在 disable/swap **之前**，用同一 origin+token 调用 `POST /api/system/getWorkspaceInfo {}`，要求 `data.workspaceDir` 与 `-Workspace` 一致（Windows 规范化后大小写不敏感）。不一致则固定失败且不做目录移动。
- 重载调用 `POST /api/petal/setPetalEnabled`，`app=siyuanmaster-dev-local-<guid>`。此处 `app` **只**是该次调用的 **excludeApp** 值，**不是**登录/调用方身份；因与真实前端 app id 不匹配，官方 `PushReloadPlugin` 仍会广播到真实前端。
- MCP smoke 始终显式传入 `--url <ApiBaseUrl-origin>/mcp`（本循环不继承 `SIYUAN_MCP_URL` 或环境默认 6806）。
- 交换后失败：尽力禁用新插件，将失败目标移到 `data/plugins/.siyuanmaster-failed-<guid>`，若原先有安装则恢复 backup，且**仅在身份确定时**重新启用旧插件（`backupRestored`，或从未移动/替换）。若新 target 隔离失败且 backup 未恢复，则禁止 enable 并标记 recover incomplete。若原先不存在则**不伪造**恢复。
- 不修改认证配置。

- Node `>= 24`（见 `package.json` engines）
- 能力目录源：`catalog/capabilities.json` → `src/generated/capabilities.ts`
- 插件包输出：`dist/` 与 `package.zip`

```text
安装目录：
<工作空间>/data/plugins/siyuanmaster
```
