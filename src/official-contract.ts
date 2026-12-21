import type * as kernel from "siyuan/kernel";
import schemas from "../catalog/official-schemas.json";
import { OFFICIAL_DEFINITIONS } from "./generated/official";
import type { OperationPolicy } from "./types";

export interface Operation {
  required: string[];
  optional: string[];
  defaults: Record<string, string>;
  returns: string;
  failure: string;
  permission: string;
  external: boolean;
  sensitive: boolean;
}
export interface Domain {
  title: string;
  operations: Record<string, Operation>;
}
export interface Field {
  type?: string;
  description?: string;
  enum?: string[];
  required?: string[];
  properties?: Record<string, Field>;
  items?: Field;
}
export interface StockTool {
  name: string;
  inputSchema: Field & { properties: Record<string, Field> };
  outputSchema?: Field;
}
export const domains: Record<string, Domain> = OFFICIAL_DEFINITIONS;
export const domainNames = Object.keys(domains).sort();
export const domainTools = [...domainNames.map((n) => "official_" + n), "operation_guide"];
export const versions = Object.keys(schemas);
// Routes reference bare names. Clients always resolve the host's full identifiers.
export const workflows = {
  research: [
    "search_notes",
    "read_note_segments.overview",
    "read_note_segments.batch_kramdown",
    "read_note",
  ],
  full_directory: [
    "resolve_document",
    "open_scope_read",
    "read_note",
    "ack_scope_read",
    "scope_read_status",
    "close_scope_read",
  ],
  safe_edit: [
    "read_note_segments.get",
    "read_note_segments.backlinks",
    "edit_block.validateOnly",
    "edit_block",
    "read_note",
  ],
  database_change: [
    "search_notes.databases",
    "read_note_segments.database_fields",
    "official_database.view_get",
    "update_note.database",
    "official_database.render",
  ],
  restore_document: ["search_notes.history", "read_note.history", "update_note.history", "read_note"],
  attachment_review: [
    "search_notes.assets",
    "search_notes.asset_content",
    "read_note_segments.asset_text",
    "read_note_segments.media",
  ],
  visual_review: ["official_image.list", "read_note.image", "read_note.pdf", "update_note.pdf"],
  portable_copy: [
    "update_note.export_file",
    "official_export.sy",
    "official_import.sy",
    "list_document_tree",
  ],
  capture: [
    "official_web_search",
    "official_web_fetch",
    "create_note",
    "read_note",
    "register_knowledge_source",
  ],
  daily_log: ["search_notes.daily_note", "create_note.daily_note", "append_note", "read_note"],
  subitems: [
    "official_database.get",
    "official_database.sub_items_set",
    "official_database.items_reparent",
    "official_database.sub_items_display_set",
    "official_database.render",
  ],
};
const labels: Record<string, string> = {
  append: "追加",
  prepend: "前置插入",
  insert: "定位插入",
  delete: "删除",
  remove: "移除",
  rename: "重命名",
  move: "移动",
  set: "设置",
  get: "获取",
  close: "关闭",
  open: "打开",
  set_icon: "设置图标",
  random_icon: "随机更换图标",
  create: "创建",
  create_html: "创建 HTML 附件并插入沙箱框",
  duplicate: "复制",
  save: "保存",
  save_as: "另存为模板",
  load: "加载",
  list: "列出",
  read: "读取",
  write: "写入",
  copy: "复制",
  find: "查找",
  edit: "编辑",
  grep: "查找文本",
  search: "搜索",
  search_docs: "搜索文档",
  history: "查看历史",
  refresh: "刷新",
  install: "安装",
  uninstall: "卸载",
  update: "更新",
  update_all: "批量更新",
  enable: "启用",
  disable: "停用",
  install_local: "安装本地包",
  prepare_project: "准备开发项目",
  project_status: "查看开发项目",
  restore_project: "恢复开发项目",
  package_local: "打包本地项目",
  sub_items_set: "启用或关闭子记录",
  sub_items_display_set: "切换平铺与嵌套显示",
  items_reparent: "调整父子关系",
  key_add: "添加字段",
  key_update: "更新字段",
  key_remove: "移除字段",
  key_set_template: "修改字段公式",
  item_add: "添加记录",
  item_update: "修改记录",
  item_remove: "移除记录",
  items_add: "批量添加记录",
  items_update: "批量修改记录",
  view_add: "添加视图",
  view_duplicate: "复制视图",
  view_remove: "移除视图",
  view_update: "更新视图",
  view_move: "调整视图顺序",
  view_field_move: "调整字段顺序",
  view_visibility_set: "修改视图可见性",
  view_filters_set: "修改筛选条件",
  view_sorts_set: "设置排序",
  view_group_set: "设置分组",
  view_layout_set: "切换布局",
  clean: "清理未使用项",
  unused: "查找未使用项",
  purge: "清理仓库",
  clear: "清空历史",
  rollback: "还原历史版本",
  file_open: "预览快照文件",
  file_get: "读取快照文件",
  file_export: "导出快照文件",
  file_rollback: "恢复快照文件",
  tag: "添加快照标签",
  untag: "移除快照标签",
  checkout: "恢复整个工作空间",
  upload: "上传",
  download: "下载",
  perform: "双向同步",
  convert: "转入文档",
  generate: "生成图片",
  analyze: "分析图片",
  extract: "提取内嵌图片",
  render: "渲染",
  query: "执行原生只读查询",
  semantic: "语义搜索",
  asset: "附件全文搜索",
  getasset: "读取附件索引",
};
export function actionLabel(name: string, action: string) {
  if (name === "http_request") return "发送 " + action.toUpperCase() + " 请求";
  if (action === "direct") return domains[name]!.title;
  if (name === "import" || name === "export")
    return domains[name]!.title + " " + (action === "data" ? "全部工作空间数据" : action.toUpperCase());
  return labels[action] ?? domains[name]!.operations[action]!.returns;
}
export const owns = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
export const fullAccessOnly = (name: string, action: string) =>
  [
    "file",
    "repo",
    "import",
    "template",
    "skill",
    "http_request",
    "web_fetch",
    "web_search",
    "inbox",
    "workspace",
    "unzip",
    "bazaar",
    "history",
  ].includes(name) ||
  (name === "asset" && action !== "create_html") ||
  name === "export" ||
  (name === "database" && action === "key_set_template") ||
  (name === "ref" && action !== "refresh") ||
  (name === "document" && ["search_docs", "info"].includes(action)) ||
  (name === "sql" && action === "query") ||
  (name === "search" && ["asset", "getasset"].includes(action)) ||
  (name === "database" && ["search", "unused", "clean"].includes(action)) ||
  (name === "sync" && action !== "status") ||
  (["bookmark", "tag"].includes(name) && ["rename", "remove"].includes(action)) ||
  (name === "system" && action === "workspace");

export function writes(op: Operation) {
  return !["read", "search"].includes(op.permission);
}
export function requiresGrant(name: string, action: string, op: Operation) {
  return writes(op) || op.external || op.sensitive || fullAccessOnly(name, action);
}
export function approvedKeys(input: unknown) {
  if (!Array.isArray(input)) return [];
  return Array.from(
    new Set(
      input.filter((s): s is string => {
        if (typeof s !== "string") return false;
        const parts = s.split(".");
        return (
          parts.length === 2 &&
          owns(domains, parts[0]!) &&
          owns(domains[parts[0]!]!.operations, parts[1]!)
        );
      }),
    ),
  ).sort();
}
export function stockTools(version: string): StockTool[] {
  // Unknown releases only get the older compatible set. Live discovery
  // remains authoritative for the actions the host actually exposes.
  return schemas[version === "3.9.0" ? "3.9.0" : "3.8.12"] as unknown as StockTool[];
}
export function actions(tool: StockTool) {
  return tool.inputSchema.properties.action?.enum ?? ["direct"];
}
export function describe(tool: StockTool, action: string) {
  const def = domains[tool.name]!.operations[action]!;
  const fields = tool.inputSchema.properties;
  const args = [...def.required, ...def.optional].filter((k) => owns(fields, k));
  return {
    action,
    label: actionLabel(tool.name, action),
    fields: Object.fromEntries(
      args.map((key) => [
        key,
        {
          ...fields[key],
          requiredForOperation: def.required.includes(key),
          ...(def.defaults[key] !== undefined ? { default: def.defaults[key] } : {}),
        },
      ]),
    ),
    permission: def.permission as keyof OperationPolicy,
    grant: requiresGrant(tool.name, action, def),
    wholeWorkspace: fullAccessOnly(tool.name, action),
    additionalScope:
      tool.name === "notebook" && action === "random_icon"
        ? "Omitting id changes ALL notebooks"
        : tool.name === "search" && action === "fulltext"
          ? "method=2 requires a separate sql.query grant and global approval"
          : undefined,
    external: def.external,
    preview: writes(def) || def.external || def.sensitive || fullAccessOnly(tool.name, action),
    returns: def.returns,
    failure: def.failure,
  };
}
function effect(op: Operation) {
  return {
    localRead: true,
    ...(writes(op) ? { localWrite: true } : {}),
    ...(op.external ? { dataEgress: true, externalCost: true } : {}),
  };
}
export function domainSchema(tool: StockTool): kernel.IAgentCapabilityConfig {
  const { title, operations } = domains[tool.name]!;
  const variants = actions(tool);
  const fields = tool.inputSchema.properties;
  const props: Record<string, Field> = {};
  for (const [key, schema] of Object.entries(fields)) {
    const uses = variants.filter((a) =>
      [...operations[a]!.required, ...operations[a]!.optional].includes(key),
    );
    const meaning = uses.map((a) => {
      const d = operations[a]!;
      return (
        a + (d.required.includes(key) ? "*" : d.defaults[key] !== undefined ? "=" + d.defaults[key] : "?")
      );
    });
    props[key] = {
      ...schema,
      description:
        key === "action"
          ? "Choose an operation. Use operation_guide for the exact contract."
          : meaning.join(", "),
    };
  }
  const description = variants
    .map((a) => {
      const d = operations[a]!;
      const keys = [...d.required, ...d.optional].filter((k) => owns(fields, k));
      return (
        a +
        "(" +
        keys
          .map(
            (k) =>
              k + (d.required.includes(k) ? "" : d.defaults[k] !== undefined ? "=" + d.defaults[k] : "?"),
          )
          .join(",") +
        ")"
      );
    })
    .join(" ");
  return {
    title: "思源大师 · " + title,
    description: `${title} / ${tool.name}. ${description}. Use operation_guide for policy and versions. Preview mutations or external calls before sending confirmed + previewToken. Never retry uncertain writes.`,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...props,
        confirmed: { type: "boolean", description: "Only after approval of this exact operation." },
        previewToken: { type: "string", description: "Single-use token for unchanged arguments." },
        allowExternal: {
          type: "boolean",
          description: "Explicit consent for provider or network use and any cost.",
        },
        wholeWorkspace: { type: "boolean", description: "Explicit acknowledgement of the global scope." },
        expectedTitle: { type: "string", description: "Exact title required for document deletion." },
        expectedHash: {
          type: "string",
          description: "Optional expected SHA-256 of an ordinary source block.",
        },
      },
      additionalProperties: false,
    },
    outputSchema: { type: "object", additionalProperties: true },
    effects: {
      localRead: true,
      ...(variants.some((a) => writes(operations[a]!)) ? { localWrite: true } : {}),
      ...(variants.some((a) => operations[a]!.external) ? { dataEgress: true, externalCost: true } : {}),
    },
    ...(fields.action
      ? { actionEffects: Object.fromEntries(variants.map((a) => [a, effect(operations[a]!)])) }
      : {}),
  } as kernel.IAgentCapabilityConfig;
}
