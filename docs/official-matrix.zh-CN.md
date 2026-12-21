# 官方操作与参数清单

从两个隔离的思源内核读取 tools/list，对照 [3.8.12](https://github.com/siyuan-note/siyuan/tree/v3.8.12/kernel/mcp/tools) 与 [3.9.0](https://github.com/siyuan-note/siyuan/tree/v3.9.0/kernel/mcp/tools) 的处理函数。两个版本均含 31 组，分别为 177 与 182 项。每组对应思源大师的同名领域工具，完整模型名以现场清单为准。这是接口对照，不是逐项实机通过记录。

调用时传 action，direct 代表不传 action。http_request 省略 action 时使用 get。等号标出明确默认值，其余可选项省略即不传，由内核按上下文处理。¹ 仅新版提供。块更新 lockType 在 Tabs 和思维导图容器及其项默认开启。加密本需要指定归属并先解锁。document 的 parentID 与 path 二选一。block.insert 至少要一个位置。独立行与绑定行互斥。数据库视图结构变更先读 revision。文件的条件写和受管项目仍需官方要求的修订、哈希及审批。

返回列描述业务内容，实际结果保留原生 content 和可用的 structuredContent。另有插件预演、拒绝、版本变化、宿主不可用和写入结果不确定等状态。参数及副作用校验在宿主前执行，不转发调用方指定的工具或端点。

| 操作 | 版本 | 必填 | 可选及默认值 | 业务返回 | 异常与限制 | 权限 |
|---|---|---|---|---|---|---|
| asset.upload | 3.8.12、3.9.0 | id, files | notebook | 上传映射和失败项 | 本地绝对路径、文件权限、分片失败 | append，敏感 |
| asset.create_html | 3.8.12、3.9.0 | id, html | name=component.html, parentID, previousID, nextID, notebook | HTML 资源与沙箱框块 ID | 名称、大小或插入锚点不属于文档 | append |
| asset.unused | 3.8.12、3.9.0 | — | — | 未使用附件集合 | 全库扫描失败 | read |
| asset.clean | 3.8.12、3.9.0 | — | path | 删除结果，省略路径为全部未用文件 | 仍在引用、路径为空或清理失败 | delete，敏感 |
| asset.stat | 3.8.12、3.9.0 | path | — | 大小、修改时间与目录标志 | 路径不属于资源目录 | read |
| attr.get | 3.8.12、3.9.0 | id | — | 单块属性 | 块不可读 | read |
| attr.set | 3.8.12、3.9.0 | id, attrs | — | 属性操作结果 | 属性不是键值对象或不合法 | update |
| attr.batch-get | 3.8.12、3.9.0 | ids | — | 按块返回的属性集合 | 列表为空或块缺失 | read |
| bazaar.list | 3.8.12、3.9.0 | pkgType | frontend, keyword, offset=0, limit=20 | 可用包、分页信息 | 网络、类型或页长错误 | read，外部 |
| bazaar.installed | 3.8.12、3.9.0 | pkgType | frontend, keyword, enabled, offset=0, limit=20 | 已安装包与分页信息 | 类型或页长错误 | read |
| bazaar.updates | 3.8.12、3.9.0 | — | pkgType, frontend, offset=0, limit=20 | 可更新项及修订值 | 网络不可用 | read，外部 |
| bazaar.readme | 3.8.12、3.9.0 | pkgType, packageName | frontend | 不可信 README 内容 | 包不存在 | read，外部 |
| bazaar.install | 3.8.12、3.9.0 | pkgType, packageName, frontend | — | 安装结果 | 前端不兼容、下载失败 | create，外部，敏感 |
| bazaar.uninstall | 3.8.12、3.9.0 | pkgType, packageName | — | 卸载结果 | 包不存在或不可卸载 | delete，敏感 |
| bazaar.update | 3.8.12、3.9.0 | pkgType, packageName, frontend | — | 升级结果 | 前端不兼容或版本变化 | update，外部，敏感 |
| bazaar.update_all | 3.8.12、3.9.0 | packages, frontend | — | 每个已确认包的更新结果 | 目标、仓库摘要发生变化 | update，外部，敏感 |
| bazaar.enable | 3.8.12、3.9.0 | packageName, pkgType, frontend | — | 启用结果 | 仅 plugins，前端不兼容或宿主未信任 | update，敏感 |
| bazaar.disable | 3.8.12、3.9.0 | packageName, pkgType | — | 停用结果 | 仅 plugins，包未安装 | update，敏感 |
| bazaar.install_local | 3.8.12、3.9.0 | path, frontend | overwrite=false, taskId, expectedPackageHash, expectedInstalledRevision | 本地安装结果 | 本地包或受管项目凭证不足 | create，敏感 |
| bazaar.prepare_project | 3.8.12、3.9.0 | taskId | expectedSourceRevision | 受管项目与源码修订 | 任务未授权或既有修订不一致 | create，敏感 |
| bazaar.project_status | 3.8.12、3.9.0 | taskId | sourcePath, sourceFiles | 受管项目状态 | 任务授权不匹配 | read，敏感 |
| bazaar.restore_project | 3.8.12、3.9.0 | taskId, expectedSourceRevision | — | 恢复后的源码修订 | 基线不存在或修订冲突 | update，敏感 |
| bazaar.package_local | 3.8.12、3.9.0 | taskId, expectedSourceRevision | — | ZIP 与校验摘要 | 修订冲突或打包失败 | update，敏感 |
| block.get | 3.8.12、3.9.0 | id | notebook | 块信息和截断预览 | 块不存在或加密本未解锁 | read |
| block.get_kramdown | 3.8.12、3.9.0 | id | notebook | 含标记的原文 | 块不存在 | read |
| block.get_children | 3.8.12、3.9.0 | id | notebook | 子块及预览 | 父块不可读 | read |
| block.tree_stat | 3.8.12、3.9.0 | id | notebook | 文档字数和块统计 | 所属文档不可读 | read |
| block.dom | 3.8.12、3.9.0 | id | notebook | 未执行的原生 DOM | 目标块不存在 | read |
| block.insert | 3.8.12、3.9.0 | data | dataType=markdown, parentID, previousID, nextID, notebook | 新块 ID | 缺少定位条件或锚点冲突 | append |
| block.append | 3.8.12、3.9.0 | parentID, data | dataType=markdown, notebook | 新块 ID | 父块不能容纳子块 | append |
| block.prepend | 3.8.12、3.9.0 | parentID, data | dataType=markdown, notebook | 新块 ID | 父块类型不兼容 | append |
| block.update | 3.8.12、3.9.0 | id, data | dataType=markdown, lockType=按块类型, notebook | 更新后的块 ID | 类型锁、格式或版本冲突 | update |
| block.delete | 3.8.12、3.9.0 | id | notebook | 删除结果 | 被引用、目标失效或类型不支持 | delete |
| block.move | 3.8.12、3.9.0 | id, parentID | previousID, notebook | 移动结果 | 循环、层级或容器不合法 | move |
| block.breadcrumb | 3.8.12、3.9.0 | id | notebook | 层级路径 | 目标不存在 | read |
| block.batch_get | 3.8.12、3.9.0 | ids | notebook | 多块元数据 | 部分 ID 缺失或越界 | read |
| block.batch_kramdown | 3.8.12、3.9.0 | ids | notebook | 按 ID 的原文 | 部分 ID 缺失或越界 | read |
| bookmark.list | 3.8.12、3.9.0 | — | — | 标签及块数 | 索引不可用 | read |
| bookmark.labels | 3.8.12、3.9.0 | — | — | 标签列表 | 读取失败 | read |
| bookmark.remove | 3.8.12、3.9.0 | label | — | 移除结果 | 标签无效 | delete |
| bookmark.rename | 3.8.12、3.9.0 | old, new | — | 重命名结果 | 标签冲突 | rename |
| dailynote.create | 3.8.12、3.9.0 | notebook | — | 当日日记 ID 及是否新建 | 配置、模板或路径错误 | create |
| dailynote.append | 3.8.12、3.9.0 | notebook, data | dataType=markdown | 日记和追加块 | 创建或追加失败 | append |
| dailynote.prepend | 3.8.12、3.9.0 | notebook, data | dataType=markdown | 日记和开头块 | 创建或前置失败 | append |
| database.create | 3.8.12、3.9.0 | parentID | previousID, nextID, notebook, name, primaryKeyName, layout=table, keys | 数据库、载体和视图 ID | 父块、字段或布局无效 | create |
| database.search | 3.8.12、3.9.0 | keyword | — | 搜索到的数据库 | 缺少关键词 | search |
| database.get | 3.8.12、3.9.0 | id | — | 元数据、字段与视图 | 数据库不存在 | read |
| database.render | 3.8.12、3.9.0 | id | viewID, query, page=1, pageSize=50, nested¹ | 指定视图的分页渲染结果 | 嵌套配置或视图无效 | read |
| database.keys | 3.8.12、3.9.0 | id | — | 字段定义 | 数据库不存在 | read |
| database.key_add | 3.8.12、3.9.0 | id, name, type | icon, prev | 新增字段 | 类型、名称或前序字段无效 | update |
| database.key_update | 3.8.12、3.9.0 | id, keyID, config | — | 修改后的字段 | 一次只能修改一项设置 | update |
| database.key_set_template | 3.8.12、3.9.0 | id, keyID, template | — | 保存的公式 | 字段类型错误或公式无效 | update |
| database.key_remove | 3.8.12、3.9.0 | id, keyID | removeRelationDest=false | 移除的字段 | 主列或关联目标受保护 | delete |
| database.item_add | 3.8.12、3.9.0 | id | blockID, content, viewID, groupID, previousID, detached=false, ignoreDefaultFill=false, parentItemID¹ | 新记录 ID | 独立行与绑定行条件冲突 | append |
| database.item_remove | 3.8.12、3.9.0 | id, itemIDs | — | 移除的行及数量 | 行不存在 | delete |
| database.item_update | 3.8.12、3.9.0 | id, keyID, itemID, value | — | 已保存的单元格 | 值类型错误或计算字段 | update |
| database.view_get | 3.8.12、3.9.0 | id, blockID, viewID | — | 字段顺序、显示项、筛选与版本 | 视图不属于载体 | read |
| database.view_add | 3.8.12、3.9.0 | id, blockID | layout=table, name | 新视图和修订 | 布局无效 | update |
| database.view_duplicate | 3.8.12、3.9.0 | id, blockID, viewID | name | 复制后的视图 | 原视图不存在 | update |
| database.view_remove | 3.8.12、3.9.0 | id, blockID, viewID | — | 移除结果 | 最后一个视图受保护 | delete |
| database.view_update | 3.8.12、3.9.0 | id, blockID, viewID | name, icon, desc | 视图元数据 | 目标视图不匹配 | update |
| database.view_move | 3.8.12、3.9.0 | id, blockID, viewID, previousID | — | 视图顺序 | 前序视图无效 | move |
| database.view_field_move | 3.8.12、3.9.0 | id, blockID, viewID, keyID, previousID | — | 字段顺序 | 前序字段无效 | move |
| database.view_visibility_set | 3.8.12、3.9.0 | id, blockID, viewIDs | — | 可见视图 ID | 至少保留一个视图 | update |
| database.view_filters_set | 3.8.12、3.9.0 | id, blockID, viewID, revision, filters | — | 筛选和新修订 | 版本变化或条件树无效 | update |
| database.view_sorts_set | 3.8.12、3.9.0 | id, blockID, viewID, revision, sorts | — | 排序和新修订 | 版本变化或排序键无效 | update |
| database.view_group_set | 3.8.12、3.9.0 | id, blockID, viewID, revision, group | — | 分组和新修订 | 版本变化或分组无效 | update |
| database.view_layout_set | 3.8.12、3.9.0 | id, blockID, viewID, revision, layout | — | 布局和新修订 | 版本变化或布局无效 | update |
| database.unused | 3.8.12、3.9.0 | — | — | 无引用的数据库 | 扫描失败 | read |
| database.clean | 3.8.12、3.9.0 | — | id | 移除的数据库 ID，省略 ID 清理全部 | 仍被引用 | delete，敏感 |
| database.items_add | 3.8.12、3.9.0 | id, items | — | 新行 ID 与已保存的值 | 超过 100 行或 1000 单元格 | append |
| database.items_update | 3.8.12、3.9.0 | id, updates | — | 按请求返回的保存结果 | 重复单元格、类型错误或超过 1000 格 | update |
| database.sub_items_set | 3.9.0 | id, subItemsEnabled | viewID | 数据库 ID | 缺少启停值 | update |
| database.sub_items_display_set | 3.9.0 | id, viewID, subItemsDisplay | — | 数据库 ID | 仅 flat 或 nested | update |
| database.items_reparent | 3.9.0 | id, itemIDs, parentItemID | — | 数据库 ID | 父行、子行或层级无效 | move |
| document.get | 3.8.12、3.9.0 | id | — | 标题与元数据，正文另取 | 目标文档不存在 | read |
| document.create | 3.8.12、3.9.0 | notebook | parentID, path, title, markdown | 新文档身份与路径 | 指定父 ID 要求 title，不能并传路径 | create |
| document.list | 3.8.12、3.9.0 | notebook | parentID, path | 直接子文档，最多 128 条 | 父 ID 与路径歧义 | read |
| document.delete | 3.8.12、3.9.0 | id | — | 删除结果 | 身份错误或目标失效 | delete |
| document.rename | 3.8.12、3.9.0 | id, title | — | 重命名结果 | 标题冲突 | rename |
| document.move | 3.8.12、3.9.0 | id, notebook | parentID, path | 移动结果 | 缺目标位置或循环 | move |
| document.duplicate | 3.8.12、3.9.0 | id | — | 同级副本 | 读取或创建失败 | create |
| document.search_docs | 3.8.12、3.9.0 | keyword | — | 标题路径和元数据匹配项 | 索引不可用 | search |
| document.info | 3.8.12、3.9.0 | id | — | 引用数、子文件、图标、属性等 | 无效文档 | read |
| export.md | 3.8.12、3.9.0 | id | — | Markdown 文本 | 空内容或导出失败 | export |
| export.html | 3.8.12、3.9.0 | id | — | HTML 文本 | 导出失败 | export |
| export.preview | 3.8.12、3.9.0 | id | — | 预览 HTML 文本 | 渲染失败 | export |
| export.docx | 3.8.12、3.9.0 | id, output | — | Word 文件路径 | 目录或 Pandoc 不可用 | export，敏感 |
| export.sy | 3.8.12、3.9.0 | id | — | SY ZIP 下载路径 | 打包失败 | export |
| export.md-zip | 3.8.12、3.9.0 | id | — | Markdown ZIP 下载路径 | 打包失败 | export |
| export.data | 3.8.12、3.9.0 | — | — | 完整工作空间备份路径 | 全库导出失败 | export，敏感 |
| file.list | 3.8.12、3.9.0 | path | limit=200 | 子路径列表 | 路径越界或无效 | read，敏感 |
| file.read | 3.8.12、3.9.0 | path | offset=0, limit=200, withMetadata=false, byteOffset=0, lineLimit=200, expectedRevision | 文本或带版本字节分页 | 编码、大小或版本不符合 | read，敏感 |
| file.write | 3.8.12、3.9.0 | path, data | expectedRevision, ifAbsent=false | 写入及版本结果 | 冲突或文件受保护 | update，敏感 |
| file.edit | 3.8.12、3.9.0 | path, edits, expectedRevision | dryRun=false | 预演或更新摘要 | 锚点不唯一或版本变化 | update，敏感 |
| file.delete | 3.8.12、3.9.0 | path | expectedRevision | 删除结果 | 目标受保护或已变化 | delete，敏感 |
| file.rename | 3.8.12、3.9.0 | old, new | expectedRevision | 重命名结果 | 冲突、无权限或修订变化 | rename，敏感 |
| file.copy | 3.8.12、3.9.0 | src, dst | — | 复制结果 | 路径或目标不允许 | create，敏感 |
| file.grep | 3.8.12、3.9.0 | path, pattern | include, context=0, limit=200 | 命中及上下文 | 表达式或路径无效 | search，敏感 |
| file.find | 3.8.12、3.9.0 | path | include, limit=200 | 匹配文件名 | 模式无效 | search，敏感 |
| file.stat | 3.8.12、3.9.0 | path | — | 文件元数据 | 路径无效 | read，敏感 |
| history.list | 3.8.12、3.9.0 | — | query, notebook, op, type=1, page=1 | 历史分组 | 历史不可用 | read |
| history.search | 3.8.12、3.9.0 | query | notebook, op, type=1, page=1 | 历史匹配结果 | 查询无效 | search |
| history.get | 3.8.12、3.9.0 | path | — | 历史内容 | 无效历史路径 | read |
| history.rollback | 3.8.12、3.9.0 | path | — | 覆盖恢复结果 | 目标或历史不一致 | update，敏感 |
| history.clear | 3.8.12、3.9.0 | — | — | 历史清理结果 | 清理失败 | delete，敏感 |
| http_request.get | 3.8.12、3.9.0 | url | headers, body | 响应状态及正文 | 目标、请求头或 HTTP 错误 | read，外部，敏感 |
| http_request.post | 3.8.12、3.9.0 | url | headers, body | 响应状态及正文 | 网络失败，禁止重复副作用 | update，外部，敏感 |
| http_request.put | 3.8.12、3.9.0 | url | headers, body | 响应状态及正文 | 网络或服务器失败 | update，外部，敏感 |
| http_request.delete | 3.8.12、3.9.0 | url | headers, body | 响应状态及正文 | 网络或服务器失败 | delete，外部，敏感 |
| http_request.patch | 3.8.12、3.9.0 | url | headers, body | 响应状态及正文 | 网络或服务器失败 | update，外部，敏感 |
| image.list | 3.8.12、3.9.0 | documentID | — | 文档图片引用 | 文档不可读 | read |
| image.analyze | 3.8.12、3.9.0 | documentID, assetPath | detail=auto | 图片信息及模型素材 | 未引用、格式错误或客户端不显示附件 | read，外部 |
| image.generate | 3.8.12、3.9.0 | documentID, prompt | size, quality, outputFormat | 生成的图片路径 | 提供商未配置、计费或执行结果不确定 | append，外部 |
| import.md | 3.8.12、3.9.0 | notebook, path | targetPath=/ | Markdown 导入结果 | 源文件或目标无效 | create，敏感 |
| import.sy | 3.8.12、3.9.0 | notebook, path | targetPath=/ | SY 导入结果 | 源文件或目标无效 | create，敏感 |
| import.data | 3.8.12、3.9.0 | path | — | 工作空间恢复结果 | 备份无效或占用冲突 | update，敏感 |
| inbox.list | 3.8.12、3.9.0 | — | page=1 | 收集条目 | 订阅、鉴权或网络不可用 | read，外部 |
| inbox.get | 3.8.12、3.9.0 | id | — | 条目正文及资源 | 条目失效 | read，外部 |
| inbox.convert | 3.8.12、3.9.0 | ids, notebook | parentID, path, remove_after=true | 转入的文档 | 父文档、订阅或删除失败 | create，外部，敏感 |
| notebook.list | 3.8.12、3.9.0 | — | — | 笔记本集合 | 工作空间不可用 | read |
| notebook.open | 3.8.12、3.9.0 | id | — | 打开结果 | 加密锁或加载失败 | update |
| notebook.close | 3.8.12、3.9.0 | id | — | 关闭结果 | 关闭失败 | update |
| notebook.create | 3.8.12、3.9.0 | name | — | 新笔记本 ID | 名称冲突 | create |
| notebook.rename | 3.8.12、3.9.0 | id, name | — | 标题更新 | 目标或名称无效 | rename |
| notebook.remove | 3.8.12、3.9.0 | id | — | 移除结果 | 操作被拒绝 | delete，敏感 |
| notebook.set_icon | 3.8.12、3.9.0 | id, icon | — | 图标更新 | 图标无效 | update |
| notebook.random_icon | 3.8.12、3.9.0 | — | id | 随机图标，可选应用到笔记本 | 图标或笔记本不可用 | update |
| outline.get | 3.8.12、3.9.0 | id | — | 标题层次 | 目标不存在 | read |
| pdf.list | 3.8.12、3.9.0 | documentID, path | pages, offset=0, limit=20, revision | 页数、对象和版本 | 文件未引用、大小或版本不符合 | read |
| pdf.preview | 3.8.12、3.9.0 | documentID, path, revision, page, object | — | 图片信息与预览素材 | 版本过期或对象无效 | read，外部 |
| pdf.extract | 3.8.12、3.9.0 | documentID, path, revision, id, images | — | 逐对象图片提取结果 | 跨加密域、部分失败或超过 20 张 | append |
| ref.backlinks | 3.8.12、3.9.0 | id | keyword, sort=0 | 反链 | 目标无效 | read |
| ref.mentions | 3.8.12、3.9.0 | id | keyword, sort=0 | 文本提及 | 目标无效 | read |
| ref.refresh | 3.8.12、3.9.0 | id | — | 刷新结果 | 索引不可用 | update |
| repo.list | 3.8.12、3.9.0 | — | tag=false, page=1 | 快照 ID 和说明 | 仓库未初始化 | read |
| repo.create | 3.8.12、3.9.0 | — | memo | 快照 ID 与创建标志 | 仓库未就绪 | create，敏感 |
| repo.tag | 3.8.12、3.9.0 | id, name | — | 快照标签 | 快照或名称无效 | update，敏感 |
| repo.untag | 3.8.12、3.9.0 | name | — | 移除标签 | 标签不存在 | delete，敏感 |
| repo.checkout | 3.8.12、3.9.0 | id | — | 整库恢复请求 | 快照不可用或恢复待核验 | update，敏感 |
| repo.diff | 3.8.12、3.9.0 | left, right | — | 快照差异及文件 ID | 快照不存在 | read |
| repo.search | 3.8.12、3.9.0 | keyword | page=1 | 文件及快照匹配 | 关键词或仓库无效 | search |
| repo.purge | 3.8.12、3.9.0 | — | — | 仓库清理结果 | 仓库不可用 | delete，敏感 |
| repo.file_get | 3.8.12、3.9.0 | id | — | 快照文件及路径 | 文件 ID 无效 | read，敏感 |
| repo.file_rollback | 3.8.12、3.9.0 | id | — | 快照单文件恢复 | 文件或版本冲突 | update，敏感 |
| repo.file_open | 3.8.12、3.9.0 | id | — | 快照文件预览 | 文件不可用 | read，敏感 |
| repo.file_export | 3.8.12、3.9.0 | id | — | 下载路径 | 导出失败 | export，敏感 |
| search.fulltext | 3.8.12、3.9.0 | query | page=1, pageSize=32, notebook, path, type, subtype, method=0, orderBy=0, groupBy=0 | 命中块和分页 | 语法、过滤条件或目标无效 | search |
| search.semantic | 3.8.12、3.9.0 | query | page=1, pageSize=32, notebook, path, type, subtype | 语义候选 | 向量服务关闭、费用或无结果 | search，外部 |
| search.asset | 3.8.12、3.9.0 | query | page=1, pageSize=32, ext, method=0, orderBy=0 | 附件全文命中 | 索引不可用 | search |
| search.getasset | 3.8.12、3.9.0 | path | — | 一个附件的索引正文 | 未建立索引 | read |
| skill.load | 3.8.12、3.9.0 | name | source | 技能说明或资源 | 内置技能要求宿主工作流授权 | read |
| skill.save | 3.8.12、3.9.0 | name, content | — | 保存结果 | 名称或内容无效 | update，敏感 |
| skill.install | 3.8.12、3.9.0 | url | — | 安装结果 | 来源、网络或授权失败 | create，外部，敏感 |
| skill.remove | 3.8.12、3.9.0 | name | — | 移除结果 | 技能受保护 | delete，敏感 |
| skill.rename | 3.8.12、3.9.0 | name, new_name | — | 重命名结果 | 名称冲突 | rename，敏感 |
| skill.list | 3.8.12、3.9.0 | — | source | 可用技能 | 目录不可用 | read |
| skill.status | 3.9.0 | name | — | 安装摘要比较 | 工作空间技能不存在 | read |
| skill.check-update | 3.9.0 | — | name | 更新检查 | 来源无效或网络失败 | read，外部，敏感 |
| sql.query | 3.8.12、3.9.0 | stmt | notebook | 只读行集与截断提示，缺省上限 100 | 语法、权限、加密锁 | search，敏感 |
| sql.schema | 3.8.12、3.9.0 | — | — | 可用表、字段、类型与示例 | 架构不可用 | read |
| sync.perform | 3.8.12、3.9.0 | — | — | 双向同步结果 | 提供商或合并失败 | update，外部，敏感 |
| sync.upload | 3.8.12、3.9.0 | — | — | 上传同步结果 | 网络或覆盖失败 | update，外部，敏感 |
| sync.download | 3.8.12、3.9.0 | — | — | 下载同步结果 | 网络或覆盖失败 | update，外部，敏感 |
| sync.status | 3.8.12、3.9.0 | — | — | 同步状态 | 服务不可用 | read |
| system.version | 3.8.12、3.9.0 | — | — | 内核版本 | 内核不可用 | read |
| system.current_time | 3.8.12、3.9.0 | — | — | 时间和时区 | 系统时钟错误 | read |
| system.workspace | 3.8.12、3.9.0 | — | — | 工作空间及容器信息 | 无访问权限 | read，敏感 |
| tag.list | 3.8.12、3.9.0 | — | keyword | 匹配标签 | 索引不可用 | read |
| tag.rename | 3.8.12、3.9.0 | old, new | — | 重命名结果 | 名称冲突 | rename，敏感 |
| tag.remove | 3.8.12、3.9.0 | label | — | 移除结果 | 引用或索引更新失败 | delete，敏感 |
| template.search | 3.8.12、3.9.0 | — | keyword | 模板列表 | 模板目录不可用 | search |
| template.get | 3.8.12、3.9.0 | path | — | 模板原文 | 路径无效 | read |
| template.remove | 3.8.12、3.9.0 | path | — | 删除结果 | 模板路径无效 | delete，敏感 |
| template.render | 3.8.12、3.9.0 | path, id | — | 渲染内容 | 函数、网络或模板授权失败 | read，外部，敏感 |
| template.save_as | 3.8.12、3.9.0 | id, name | overwrite=false | 保存当前文档为模板 | 目标已存在 | create，敏感 |
| template.create | 3.8.12、3.9.0 | name, content | overwrite=false | 模板创建结果 | 名称冲突 | create，敏感 |
| unzip.direct | 3.8.12、3.9.0 | zipPath, destPath | — | 解压结果 | 归档内容或目标路径无效 | create，敏感 |
| web_fetch.direct | 3.8.12、3.9.0 | url | format=markdown | 网页正文或下载结果 | 网络、计费或格式失败 | read，外部，敏感 |
| web_search.direct | 3.8.12、3.9.0 | query | — | 网页候选与摘要 | 提供商、计费或网络失败 | search，外部，敏感 |
| workspace.list | 3.8.12、3.9.0 | — | — | 工作空间路径列表 | 目录不可用 | read，敏感 |
| workspace.info | 3.8.12、3.9.0 | — | — | 工作空间有效性 | 目录或鉴权错误 | read，敏感 |

## 参数类型与嵌套结构

星号标记嵌套对象必填字段，数组用 [] 表示。动态对象的业务约束由思源按类型验证。两个版本的逐字段机器定义见 catalog/official-schemas.json。

| 领域 | 参数 | 类型 | 枚举 |
|---|---|---|---|
| asset | action | string | upload, create_html, unused, clean, stat |
| asset | files | string | — |
| asset | html | string | — |
| asset | id | string | — |
| asset | name | string | — |
| asset | nextID | string | — |
| asset | notebook | string | — |
| asset | parentID | string | — |
| asset | path | string | — |
| asset | previousID | string | — |
| attr | action | string | get, set, batch-get |
| attr | attrs | object | — |
| attr | id | string | — |
| attr | ids | string | — |
| bazaar | action | string | list, installed, updates, readme, install, uninstall, update, update_all, enable, disable, install_local, prepare_project, project_status, restore_project, package_local |
| bazaar | enabled | boolean | — |
| bazaar | expectedInstalledRevision | string | — |
| bazaar | expectedPackageHash | string | — |
| bazaar | expectedSourceRevision | string | — |
| bazaar | frontend | string | desktop, desktop-window, mobile, browser-desktop, browser-mobile |
| bazaar | keyword | string | — |
| bazaar | limit | integer | — |
| bazaar | offset | integer | — |
| bazaar | overwrite | boolean | — |
| bazaar | packageName | string | — |
| bazaar | packages | array | — |
| bazaar | packages[] | object | — |
| bazaar | packages[].packageName* | string | — |
| bazaar | packages[].pkgType* | string | plugins, widgets, themes, icons, templates |
| bazaar | packages[].repoHash* | string | — |
| bazaar | path | string | — |
| bazaar | pkgType | string | plugins, widgets, themes, icons, templates |
| bazaar | sourceFiles | array | — |
| bazaar | sourceFiles[] | string | — |
| bazaar | sourcePath | string | — |
| bazaar | taskId | string | — |
| block | action | string | get, get_kramdown, get_children, tree_stat, dom, insert, append, prepend, update, delete, move, breadcrumb, batch_get, batch_kramdown |
| block | data | string | — |
| block | dataType | string | markdown, dom |
| block | id | string | — |
| block | ids | string | — |
| block | lockType | boolean | — |
| block | nextID | string | — |
| block | notebook | string | — |
| block | parentID | string | — |
| block | previousID | string | — |
| bookmark | action | string | list, labels, remove, rename |
| bookmark | label | string | — |
| bookmark | new | string | — |
| bookmark | old | string | — |
| dailynote | action | string | create, append, prepend |
| dailynote | data | string | — |
| dailynote | dataType | string | markdown, dom |
| dailynote | notebook | string | — |
| database | action | string | create, search, get, render, keys, key_add, key_update, key_set_template, key_remove, item_add, item_remove, item_update, view_get, view_add, view_duplicate, view_remove, view_update, view_move, view_field_move, view_visibility_set, view_filters_set, view_sorts_set, view_group_set, view_layout_set, unused, clean, items_add, items_update, sub_items_set, sub_items_display_set, items_reparent |
| database | blockID | string | — |
| database | config | object | — |
| database | config.autoFillNow | boolean | — |
| database | config.dateFormat | string | , full, month-day-year, day-month-year, year-month-day |
| database | config.desc | string | — |
| database | config.fillSpecificTime | boolean | — |
| database | config.icon | string | — |
| database | config.includeTime | boolean | — |
| database | config.name | string | — |
| database | config.numberFormat | string | , commas, percent, USD, CNY, EUR, GBP, JPY, RUB, INR, KRW, TRY, CAD, CHF, THB, AUD, HKD, TWD, MOP, SGD, NZD, ILS, SKK |
| database | config.optionRemove | string | — |
| database | config.optionUpdate | object | — |
| database | config.optionUpdate.color | string | — |
| database | config.optionUpdate.desc | string | — |
| database | config.optionUpdate.name* | string | — |
| database | config.optionUpdate.newName | string | — |
| database | config.options | array | — |
| database | config.options[] | object | — |
| database | config.options[].color | string | — |
| database | config.options[].desc | string | — |
| database | config.options[].name* | string | — |
| database | config.relation | object | — |
| database | config.relation.avID* | string | — |
| database | config.relation.backKeyName | string | — |
| database | config.relation.isTwoWay* | boolean | — |
| database | config.relationFilters | array | — |
| database | config.relationFilters[] | object | — |
| database | config.renderTemplate | string | — |
| database | config.rollup | object | — |
| database | config.rollup.keyID* | string | — |
| database | config.rollup.operator* | string | , Unique values, Count all, Count values, Count unique values, Count empty, Count not empty, Percent empty, Percent not empty, Percent unique values, Sum, Average, Median, Min, Max, Range, Earliest, Latest, Checked, Unchecked, Percent checked, Percent unchecked |
| database | config.rollup.relationKeyID* | string | — |
| database | config.rollupFilters | array | — |
| database | config.rollupFilters[] | object | — |
| database | config.template | string | — |
| database | config.type | string | text, number, date, select, mSelect, url, email, phone, location, mAsset, template, created, updated, checkbox, relation, rollup, lineNumber |
| database | content | string | — |
| database | desc | string | — |
| database | detached | boolean | — |
| database | filters | array | — |
| database | filters[] | object | — |
| database | group | object | — |
| database | groupID | string | — |
| database | icon | string | — |
| database | id | string | — |
| database | ignoreDefaultFill | boolean | — |
| database | itemID | string | — |
| database | itemIDs | array | — |
| database | itemIDs[] | string | — |
| database | items | array | — |
| database | items[] | object | — |
| database | items[].blockID | string | — |
| database | items[].content | string | — |
| database | items[].detached | boolean | — |
| database | items[].values | array | — |
| database | items[].values[] | object | — |
| database | items[].values[].keyID* | string | — |
| database | items[].values[].value* | object | — |
| database | keyID | string | — |
| database | keys | array | — |
| database | keys[] | object | — |
| database | keys[].icon | string | — |
| database | keys[].name* | string | — |
| database | keys[].type* | string | text, number, date, select, mSelect, url, email, phone, location, mAsset, template, created, updated, checkbox, relation, rollup, lineNumber |
| database | keyword | string | — |
| database | layout | string | — |
| database | name | string | — |
| database | nested | object | — |
| database | nested.childPaging | object | — |
| database | nested.expandedIDs | array | — |
| database | nested.expandedIDs[] | string | — |
| database | nested.groupExpandedIDs | object | — |
| database | nextID | string | — |
| database | notebook | string | — |
| database | page | integer | — |
| database | pageSize | integer | — |
| database | parentID | string | — |
| database | parentItemID | string | — |
| database | prev | string | — |
| database | previousID | string | — |
| database | primaryKeyName | string | — |
| database | query | string | — |
| database | removeRelationDest | boolean | — |
| database | revision | string | — |
| database | sorts | array | — |
| database | sorts[] | object | — |
| database | subItemsDisplay | string | flat, nested |
| database | subItemsEnabled | boolean | — |
| database | template | string | — |
| database | type | string | text, number, date, select, mSelect, url, email, phone, location, mAsset, template, created, updated, checkbox, relation, rollup, lineNumber |
| database | updates | array | — |
| database | updates[] | object | — |
| database | updates[].itemID* | string | — |
| database | updates[].keyID* | string | — |
| database | updates[].value* | object | — |
| database | value | object | — |
| database | viewID | string | — |
| database | viewIDs | array | — |
| database | viewIDs[] | string | — |
| document | action | string | get, create, list, delete, rename, move, duplicate, search_docs, info |
| document | id | string | — |
| document | keyword | string | — |
| document | markdown | string | — |
| document | notebook | string | — |
| document | parentID | string | — |
| document | path | string | — |
| document | title | string | — |
| export | action | string | md, html, preview, docx, sy, md-zip, data |
| export | id | string | — |
| export | output | string | — |
| file | action | string | list, read, write, edit, delete, rename, copy, grep, find, stat |
| file | byteOffset | integer | — |
| file | context | number | — |
| file | data | string | — |
| file | dryRun | boolean | — |
| file | dst | string | — |
| file | edits | array | — |
| file | edits[] | object | — |
| file | edits[].newText* | string | — |
| file | edits[].oldText* | string | — |
| file | expectedRevision | string | — |
| file | ifAbsent | boolean | — |
| file | include | string | — |
| file | limit | number | — |
| file | lineLimit | integer | — |
| file | new | string | — |
| file | offset | number | — |
| file | old | string | — |
| file | path | string | — |
| file | pattern | string | — |
| file | src | string | — |
| file | withMetadata | boolean | — |
| history | action | string | list, search, get, rollback, clear |
| history | notebook | string | — |
| history | op | string | — |
| history | page | number | — |
| history | path | string | — |
| history | query | string | — |
| history | type | number | — |
| http_request | action | string | get, post, put, delete, patch |
| http_request | body | string | — |
| http_request | headers | object | — |
| http_request | url | string | — |
| image | action | string | list, analyze, generate |
| image | assetPath | string | — |
| image | detail | string | auto, low, high |
| image | documentID | string | — |
| image | outputFormat | string | png, jpeg, webp |
| image | prompt | string | — |
| image | quality | string | — |
| image | size | string | — |
| import | action | string | md, sy, data |
| import | notebook | string | — |
| import | path | string | — |
| import | targetPath | string | — |
| inbox | action | string | list, get, convert |
| inbox | id | string | — |
| inbox | ids | string | — |
| inbox | notebook | string | — |
| inbox | page | integer | — |
| inbox | parentID | string | — |
| inbox | path | string | — |
| inbox | remove_after | boolean | — |
| notebook | action | string | list, open, close, create, rename, remove, set_icon, random_icon |
| notebook | icon | string | — |
| notebook | id | string | — |
| notebook | name | string | — |
| outline | action | string | get |
| outline | id | string | — |
| pdf | action | string | list, preview, extract |
| pdf | documentID | string | — |
| pdf | id | string | — |
| pdf | images | array | — |
| pdf | images[] | object | — |
| pdf | images[].object* | integer | — |
| pdf | images[].page* | integer | — |
| pdf | limit | integer | — |
| pdf | object | integer | — |
| pdf | offset | integer | — |
| pdf | page | integer | — |
| pdf | pages | array | — |
| pdf | pages[] | integer | — |
| pdf | path | string | — |
| pdf | revision | string | — |
| ref | action | string | backlinks, mentions, refresh |
| ref | id | string | — |
| ref | keyword | string | — |
| ref | sort | number | — |
| repo | action | string | list, create, tag, untag, checkout, diff, search, purge, file_get, file_rollback, file_open, file_export |
| repo | id | string | — |
| repo | keyword | string | — |
| repo | left | string | — |
| repo | memo | string | — |
| repo | name | string | — |
| repo | page | number | — |
| repo | right | string | — |
| repo | tag | boolean | — |
| search | action | string | fulltext, semantic, asset, getasset |
| search | ext | string | — |
| search | groupBy | number | — |
| search | method | number | — |
| search | notebook | string | — |
| search | orderBy | number | — |
| search | page | number | — |
| search | pageSize | number | — |
| search | path | string | — |
| search | query | string | — |
| search | subtype | string | — |
| search | type | string | — |
| skill | action | string | load, save, install, remove, rename, list, status, check-update |
| skill | content | string | — |
| skill | name | string | — |
| skill | new_name | string | — |
| skill | source | string | builtin |
| skill | url | string | — |
| sql | action | string | query, schema |
| sql | notebook | string | — |
| sql | stmt | string | — |
| sync | action | string | perform, upload, download, status |
| system | action | string | version, current_time, workspace |
| tag | action | string | list, rename, remove |
| tag | keyword | string | — |
| tag | label | string | — |
| tag | new | string | — |
| tag | old | string | — |
| template | action | string | search, get, remove, render, save_as, create |
| template | content | string | — |
| template | id | string | — |
| template | keyword | string | — |
| template | name | string | — |
| template | overwrite | boolean | — |
| template | path | string | — |
| unzip | destPath | string | — |
| unzip | zipPath | string | — |
| web_fetch | format | string | markdown, text |
| web_fetch | url | string | — |
| web_search | query | string | — |
| workspace | action | string | list, info |
