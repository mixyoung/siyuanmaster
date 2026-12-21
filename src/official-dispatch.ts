import type * as kernel from "siyuan/kernel";
import { computePolicyFingerprint, isNotebookAllowed } from "./config";
import { databaseState } from "./controlled-database";
import { actions, describe, domains, owns, type Field, type StockTool } from "./official-contract";
import {
  callStockTool,
  exposedStockTools,
  deny,
  digest,
  object,
  str,
  verified,
  waitReadback,
  type Args,
  type Extension,
} from "./extension-contract";
import { type KernelApiClient, type BlockRecord, escapeSqlLiteral } from "./kernel-api";
import { exactId, changed, requireInput, ReadActionError } from "./native-reads";
import type { PluginPolicy } from "./types";
import type { ControlledOperation } from "./policy-engine";
import { computeContentHash } from "./write-transaction";
import { documentParentId } from "./structure-safety";
import { normalizeEditBlockReadback } from "./edit-block";

export interface Runtime {
  api: kernel.ISiyuan;
  client: KernelApiClient;
  policy: PluginPolicy;
  version: string;
  check: (op: ControlledOperation, preview: boolean) => void;
  save: (fingerprint: string) => { token: string; expiresAt: number };
  consume: (token: string) => string;
}
export function actionName(tool: StockTool, input: Args) {
  const value = input.action ?? (tool.name === "http_request" ? "get" : undefined);
  return tool.inputSchema.properties.action
    ? actions(tool).find((a) => a === value)
    : input.action === undefined
      ? "direct"
      : undefined;
}
function validate(field: Field, value: unknown, level = 0): void {
  requireInput(level < 14, "Object nesting too deep");
  if (field.enum) requireInput(field.enum.includes(value as string), "Unsupported enum value");
  if (field.type === "array") {
    requireInput(Array.isArray(value), "Expected an array");
    if (field.items) for (const item of value) validate(field.items, item, level + 1);
  } else if (field.type === "object") {
    const obj = object(value);
    for (const k of field.required ?? []) requireInput(owns(obj, k), "Missing nested parameter");
    for (const key of Object.keys(obj)) {
      requireInput(!["__proto__", "prototype", "constructor"].includes(key), "Unsupported object key");
      if (field.properties) {
        requireInput(owns(field.properties, key), "Unknown nested parameter");
        validate(field.properties[key]!, obj[key], level + 1);
      }
    }
  } else if (field.type === "number" || field.type === "integer") {
    requireInput(
      Number.isFinite(value) && (field.type !== "integer" || Number.isSafeInteger(value)),
      "Invalid number",
    );
  } else if (field.type) requireInput(typeof value === field.type, "Incorrect input parameter type");
}
const controlFields = [
  "confirmed",
  "previewToken",
  "wholeWorkspace",
  "allowExternal",
  "expectedTitle",
  "expectedHash",
];
export function officialArgs(tool: StockTool, action: string, input: Args) {
  requireInput(actions(tool).includes(action), "Operation unavailable on this kernel");
  const scope = describe(tool, action);
  const args: Args = {};
  for (const key of Object.keys(input)) {
    if (controlFields.includes(key) || key === "action") continue;
    requireInput(
      owns(scope.fields, key) && owns(tool.inputSchema.properties, key),
      "Unknown or incompatible parameter for this action",
    );
    validate(tool.inputSchema.properties[key]!, input[key]);
    args[key] = input[key];
  }
  for (const key of domains[tool.name]!.operations[action]!.required)
    requireInput(owns(args, key), `Missing required field ${key}`);
  if (action !== "direct") args.action = action;
  if (tool.name === "search" && args.method !== undefined)
    requireInput(
      Number.isSafeInteger(args.method) && [0, 1, 2, 3].includes(Number(args.method)),
      "Invalid search method",
    );
  if (args.parentID !== undefined && args.path !== undefined && ["document", "inbox"].includes(tool.name))
    requireInput(false, "Pass either parentID or path");
  if (tool.name === "document" && ["create", "move"].includes(action)) {
    requireInput(args.path !== undefined || args.parentID !== undefined, "Specify the parentID or path");
    if (action === "create" && args.parentID !== undefined)
      requireInput(args.title !== undefined, "Pass a title with parentID");
  }
  if (tool.name === "block" && action === "insert")
    requireInput(args.previousID || args.nextID || args.parentID, "Missing insertion anchor");
  return args;
}

const idList = (v: unknown) =>
  str(v, 200000)
    .split(",")
    .map((s) => exactId(s.trim()));

async function scopeRead(
  client: KernelApiClient,
  name: string,
  action: string,
  args: Args,
  allowed: string[],
) {
  if (!allowed.length) return { rows: [] };
  const boxes = allowed.map((b) => `'${exactId(b)}'`).join(",");
  if (name === "bookmark") {
    const rows =
      await client.sql<Args>(`SELECT a.value AS label,COUNT(DISTINCT a.block_id) AS count FROM attributes a
      JOIN blocks b ON a.block_id=b.id AND a.box=b.box WHERE a.name='bookmark' AND a.value<>'' AND b.box IN (${boxes})
      GROUP BY a.value ORDER BY a.value LIMIT 10001`);
    return {
      labels: rows.slice(0, 10000).map((r) => (action === "labels" ? r.label : r)),
      truncated: rows.length > 10000,
    };
  }
  if (name === "tag") {
    const keyword = escapeSqlLiteral(String(args.keyword ?? ""));
    const rows =
      await client.sql<Args>(`SELECT s.content AS tag,COUNT(DISTINCT s.block_id) AS count FROM spans s
      JOIN blocks b ON b.id=s.block_id AND b.box=s.box WHERE b.box IN (${boxes})
      AND (' '||s.type||' ') LIKE '% tag %' AND instr(s.content,'${keyword}')>0 GROUP BY s.content ORDER BY s.content LIMIT 10001`);
    return { tags: rows.slice(0, 10000), truncated: rows.length > 10000 };
  }
  return undefined;
}

// Normal access and native access share the same policy engine. An elevated
// grant names exactly one (tool, action) pair and cannot override any deny.
export async function runOfficial(runtime: Runtime, tool: StockTool, action: string, input: Args) {
  const { api, client, version, policy } = runtime;
  const name = tool.name,
    key = name + "." + action;
  const args = officialArgs(tool, action, input);
  const spec = describe(tool, action);
  const nativeSQL = name === "search" && args.method === 2;
  const whole = spec.wholeWorkspace || nativeSQL || (key === "notebook.random_icon" && !args.id);
  const previewed = spec.preview || nativeSQL;
  const preview = previewed && input.previewToken === undefined;
  const grantKey = nativeSQL ? "sql.query" : key;
  if ((spec.grant || whole) && !policy.officialActions?.includes(grantKey))
    deny(`Enable ${grantKey} in SiYuanMaster settings for this operation`);
  if (!previewed && input.previewToken !== undefined) requireInput(false, "No preview token expected");
  if (whole && (policy.access.mode !== "denylist" || policy.access.selectedNotebookIds.length > 0))
    deny("Workspace-wide access is unavailable under a partial notebook policy");
  const required = new Set<ControlledOperation>(["read", spec.permission]);
  if (whole) required.add("export");
  if (
    [
      "sync.perform",
      "sync.download",
      "repo.checkout",
      "import.data",
      "history.rollback",
      "repo.file_rollback",
    ].includes(key)
  ) {
    for (const k of ["update", "delete", "create", "move", "moveAcrossNotebooks"] as const)
      required.add(k);
  }
  if (name === "dailynote" && action !== "create") required.add("create");
  if (name === "inbox" && action === "convert" && args.remove_after !== false) required.add("delete");
  if (name === "database" && action === "create") required.add("append");
  if (
    key === "asset.clean" ||
    key === "database.clean" ||
    key === "file.write" ||
    (key === "template.create" && args.overwrite)
  )
    required.add("update");
  const check = () => {
    for (const permission of required)
      runtime.check(permission, preview && permission !== "read" && permission !== "search");
  };
  check();
  if (!preview && (previewed || whole) && input.confirmed !== true)
    throw new ReadActionError("confirmation_required", "Confirm this exact operation first");
  if (!preview && whole && input.wholeWorkspace !== true)
    deny("Acknowledge the full workspace scope explicitly");
  if (!preview && spec.external && input.allowExternal !== true)
    deny("Explicit approval for external processing is required");

  const notebooks = await client.listNotebooks();
  const allowed = notebooks.filter((n) => isNotebookAllowed(n.id, policy));
  const open = allowed
    .filter((n) => !n.closed && !n.encrypted)
    .map((n) => n.id)
    .sort();
  const notebook = (id: unknown) => {
    const n = allowed.find((b) => b.id === exactId(id));
    if (!n) deny("Notebook outside access policy");
    return n;
  };
  const targets = new Map<string, BlockRecord>();
  const owners = new Set<string>();
  const encrypted =
    typeof args.notebook === "string" &&
    name !== "search" &&
    args.notebook &&
    notebook(args.notebook).encrypted === true
      ? exactId(args.notebook)
      : undefined;
  const resolve = async (value: unknown, documentOnly = false) => {
    const id = exactId(value);
    if (targets.has(id)) return targets.get(id)!;
    const block = encrypted
      ? (
          await client.post<BlockRecord[]>("/api/query/sql", {
            notebook: encrypted,
            stmt: `SELECT id,root_id,box,type,path,hpath,content,updated FROM blocks WHERE id='${id}' LIMIT 1`,
          })
        )[0]
      : await client.getBlock(id);
    if (
      !block ||
      block.id !== id ||
      !isNotebookAllowed(block.box, policy) ||
      notebook(block.box).closed ||
      (encrypted && block.box !== encrypted)
    )
      deny("Target outside notebook scope");
    if (documentOnly && block.type !== "d") requireInput(false, "Select an exact document ID");
    owners.add(block.box);
    targets.set(id, block);
    return block;
  };
  let selectedNotebook;
  if (name === "notebook") {
    if (action === "list") return { notebooks: allowed, scope: "authorized" };
    if (action === "create" && policy.access.mode === "allowlist")
      deny("Cannot pre-authorize a new ID on an allowlist");
    if (args.id) selectedNotebook = notebook(args.id);
  }
  if (name === "search" && ["semantic", "fulltext"].includes(action) && !nativeSQL) {
    const ids = args.notebook ? idList(args.notebook) : open;
    if (!ids.length) deny("No authorized notebooks for this search");
    for (const id of ids) if (notebook(id).closed) deny("Notebook closed");
    args.notebook = ids.join(",");
  }
  if (name === "block" || name === "attr") {
    if (args.ids) for (const id of idList(args.ids)) await resolve(id);
    for (const field of ["id", "parentID", "previousID", "nextID"])
      if (args[field]) await resolve(args[field]);
    if (!targets.size) requireInput(false, "Missing target");
    if (args.notebook && [...owners].some((b) => b !== args.notebook)) deny("Notebook mismatch");
    if (
      name === "block" &&
      ["delete", "move", "update"].includes(action) &&
      targets.get(String(args.id))?.type === "d"
    )
      deny("Use document operations for document roots");
    if (action === "move" && owners.size > 1) required.add("moveAcrossNotebooks");
  }
  if (name === "document") {
    if (args.id) await resolve(args.id, true);
    if (args.parentID) {
      const parent = await resolve(args.parentID, true);
      if (parent.box !== args.notebook) deny("Parent notebook mismatch");
    }
    if (action === "move" && targets.get(String(args.id))?.box !== args.notebook)
      required.add("moveAcrossNotebooks");
    if (action === "delete" && input.expectedTitle !== targets.get(String(args.id))?.content)
      requireInput(false, "Deletion requires expectedTitle to match the selected document");
  }
  if (name === "outline" || name === "ref" || (name === "export" && action !== "data"))
    await resolve(args.id, name === "export");
  if (name === "asset" && args.id) {
    await resolve(args.id, true);
    for (const k of ["parentID", "previousID", "nextID"]) if (args[k]) await resolve(args[k]);
  }
  if (name === "pdf" || name === "image") {
    await resolve(args.documentID);
    if (args.id) await resolve(args.id, true);
    if (owners.size > 1) required.add("moveAcrossNotebooks");
  }
  if (name === "dailynote") {
    const conf = await client.post<{ conf: { dailyNoteTemplatePath: string } }>(
      "/api/notebook/getNotebookConf",
      { notebook: args.notebook },
    );
    if (
      conf.conf.dailyNoteTemplatePath &&
      (policy.access.mode !== "denylist" || policy.access.selectedNotebookIds.length)
    )
      deny("Custom daily templates require full workspace authorization");
  }
  if (name === "attr" && action === "set") {
    const attrs = object(args.attrs);
    const previous = await client.getBlockAttrs(exactId(args.id));
    if (Object.keys(attrs).some((k) => previous[k] && (attrs[k] === null || attrs[k] === "")))
      required.add("delete");
    if (owns(attrs, "tags") && previous.tags) {
      const next = new Set(
        String(attrs.tags ?? "")
          .split(",")
          .map((s) => s.trim()),
      );
      if (previous.tags.split(",").some((t) => !next.has(t.trim()))) required.add("delete");
    }
  }
  let dbVersion: string | undefined;
  if (name === "database" && !whole) {
    if (action === "create") {
      for (const k of ["parentID", "previousID", "nextID"]) if (args[k]) await resolve(args[k]);
    } else {
      const id = exactId(args.id);
      const refs = await client.post<{ refDefs: Array<{ refID: string }> }>(
        "/api/av/getMirrorDatabaseBlocks",
        { avID: id },
      );
      const carrier = exactId(refs.refDefs[0]?.refID);
      const b = await resolve(carrier);
      const doc = await resolve(b.root_id, true);
      const ctx: Extension = {
        client,
        api,
        doc,
        allowed: open,
        whole: false,
        write: spec.preview,
        params: args,
        op: action,
        check: () => check(),
        recheck: async () => check(),
      };
      const state = await databaseState(ctx, carrier);
      if (state.id !== id) changed();
      if (action.startsWith("view_") && !state.mirrors.includes(String(args.blockID)))
        deny("Invalid view carrier");
      if (action === "item_add" && args.blockID) await resolve(args.blockID);
      if (action === "items_add" && Array.isArray(args.items))
        for (const row of args.items) {
          const item = object(row);
          if (item.blockID) await resolve(item.blockID);
        }
      // 3.9 stores a hierarchy as two self-referencing columns. Opposite
      // ends are already checked by databaseState; unrelated relations are not.
      const hierarchy = state.av.subItems;
      const complex = [...state.keys.values()].some(({ key }) => {
        if (
          key.type === "relation" &&
          key.relation?.avID === id &&
          hierarchy &&
          [hierarchy.parentKeyID, hierarchy.childrenKeyID].includes(key.id)
        )
          return false;
        return ["relation", "rollup", "template", "mAsset"].includes(key.type) || key.renderTemplate;
      });
      const elevated =
        complex ||
        ["relation", "rollup", "mAsset", "template"].includes(String(args.type)) ||
        (action === "key_update" &&
          Object.keys(object(args.config)).some((k) =>
            ["template", "renderTemplate", "type"].includes(k),
          ));
      if (elevated && (policy.access.mode !== "denylist" || policy.access.selectedNotebookIds.length))
        deny("Use the scoped database workflow for limited access to linked or computed data");
      if (elevated && !spec.grant) {
        required.add("export");
        if (input.wholeWorkspace !== true || input.confirmed !== true)
          throw new ReadActionError(
            "confirmation_required",
            "Linked views require explicit workspace read approval",
          );
      }
      dbVersion = state.version;
    }
  }
  check();
  if (
    (name === "tag" && action === "list") ||
    (name === "bookmark" && ["list", "labels"].includes(action))
  ) {
    const filtered = await scopeRead(client, name, action, args, open);
    check();
    return { scope: "authorized", ...filtered };
  }
  let references: number | undefined;
  let subtreeDocuments: number | undefined;
  let subtreeVersion: string | undefined;
  const source = targets.get(String(args.id));
  if (source && ["document.rename", "document.move", "document.delete"].includes(key)) {
    const subtree = await client.listScopeMembers({ notebookId: source.box, parentDocument: source });
    if (!subtree.some((member) => member.id === source.id)) changed();
    subtreeDocuments = subtree.length;
    subtreeVersion = await digest(subtree);
  }
  if (source && ["block.delete", "block.move", "block.update"].includes(key)) {
    const impact = await client.listReferencingBlocks(source.id);
    references = impact.referencing.length;
    if (
      impact.dbTruncated ||
      (references && (action === "delete" || policy.safety.referenceProtection === "deny"))
    )
      deny("Reference protection prevents this change");
  }
  if (previewed) {
    const snapshot = [];
    for (const row of targets.values()) {
      const content = await client.post<{ kramdown: string; id: string }>("/api/block/getBlockKramdown", {
        id: row.id,
        ...(encrypted ? { notebook: encrypted } : {}),
      });
      if (content?.id !== row.id || typeof content.kramdown !== "string") changed();
      const hash = await computeContentHash(content.kramdown);
      if (row.id === args.id && input.expectedHash !== undefined && input.expectedHash !== hash)
        changed();
      snapshot.push({ id: row.id, box: row.box, root: row.root_id, path: row.path, hash });
    }
    const fingerprint = await digest({
      version,
      key,
      args,
      policy: await computePolicyFingerprint(policy),
      notebooks: allowed.map((n) => [n.id, n.closed, n.encrypted, n.name]).sort(),
      snapshot,
      dbVersion,
      references,
      selectedNotebook,
      subtreeVersion,
    });
    check();
    if (preview) {
      const ticket = runtime.save(fingerprint);
      return {
        mode: "preview",
        operation: key,
        previewToken: ticket.token,
        expiresAt: ticket.expiresAt,
        writeExecuted: false,
        confirmationRequired: true,
        permissions: [...required],
        wholeWorkspace: whole,
        external: spec.external,
        targets: snapshot.map((r) => r.id),
        references,
        subtreeDocuments,
        sourceTitle: source?.type === "d" ? source.content : undefined,
        selectedNotebook: selectedNotebook?.id,
        parameterNames: Object.keys(args),
        requestDigest: await digest(args),
        resultContract: spec.returns,
        warning: spec.failure,
      };
    }
    if (runtime.consume(str(input.previewToken, 128)) !== fingerprint) changed();
  }
  check();
  // The MCP sy action uses the Pandoc conversion archive in 3.8.12 and
  // 3.9.0. The native SY importer instead requires a single root directory.
  // Honor host exposure even though the dedicated HTTP export is used.
  if (key === "export.sy") {
    const published = await exposedStockTools(api);
    if (!published.get("export")?.inputSchema.properties.action?.enum?.includes("sy"))
      deny("The native SY exporter is not exposed");
    check();
    const { zip } = await client.post<{ zip: string }>("/api/export/exportSY", { id: args.id });
    verified(
      typeof zip === "string" &&
        zip.startsWith("/export/") &&
        zip.endsWith(".sy.zip") &&
        !decodeURIComponent(zip).split("/").includes(".."),
    );
    const response = await api.client.fetch(`/export/${zip.slice(8)}`, { method: "GET" });
    verified(response.ok);
    const bytes = new Uint8Array(await response.arrayBuffer());
    verified(bytes.length > 22 && bytes[0] === 80 && bytes[1] === 75 && bytes[2] === 3 && bytes[3] === 4);
    check();
    return {
      operation: key,
      source: "exportSY",
      content: [{ type: "text", text: `exported sy.zip to: ${zip}` }],
      downloadPath: zip,
      byteLength: bytes.length,
      verifiedFields: ["container"],
      executed: true,
    };
  }
  const output = await callStockTool(api, name, args, previewed);
  check();
  if (!previewed) {
    for (const row of targets.values()) {
      if (encrypted) continue; // The kernel holds the notebook lease during the call.
      const latest = await client.getBlock(row.id);
      if (latest.box !== row.box || latest.root_id !== row.root_id) changed();
    }
    check();
  }
  const verifiedFields =
    previewed && !encrypted ? await verifyOfficial(client, name, action, args, output, source) : [];
  check();
  return {
    operation: key,
    source: "SiYuan",
    kernel: version,
    content: output.content,
    structuredContent: output.structuredContent,
    ...(previewed
      ? {
          executed: true,
          accepted: true,
          verifiedFields,
          readback: verifiedFields.length ? "fields_checked" : "not_verified",
        }
      : {}),
    ...(["image.analyze", "pdf.preview"].includes(key) ? { visualAttachmentNotGuaranteed: true } : {}),
  };
}

async function verifyOfficial(
  client: KernelApiClient,
  name: string,
  action: string,
  args: Args,
  output: { content: unknown; structuredContent: unknown },
  source?: BlockRecord,
): Promise<string[]> {
  if (name === "attr" && action === "set") {
    const entries = Object.entries(object(args.attrs));
    await waitReadback(
      () => client.getBlockAttrs(exactId(args.id)),
      (actual) => entries.every(([k, v]) => (actual[k] ?? "") === (v ?? "")),
    );
    return ["attributes"];
  }
  if (name === "notebook" && args.id && ["open", "close", "rename", "set_icon"].includes(action)) {
    await waitReadback(
      () => client.listNotebooks(),
      (items) =>
        items.some(
          (n) =>
            n.id === args.id &&
            (action === "rename"
              ? n.name === args.name
              : action === "set_icon"
                ? n.icon === args.icon
                : !!n.closed === (action === "close")),
        ),
    );
    return ["notebookId", action];
  }
  if (name === "document" && ["create", "rename", "move"].includes(action)) {
    const text = Array.isArray(output.content) ? String(output.content[0]?.text) : "";
    const id = exactId(
      action === "create" ? text.match(/document created: (\d{14}-[a-z0-9]{7})/)?.[1] : args.id,
    );
    await waitReadback(
      () => client.listExactDocumentsByIds([id]),
      (rows) =>
        rows.length === 1 &&
        rows[0]!.id === id &&
        (args.notebook === undefined || rows[0]!.box === args.notebook) &&
        (args.parentID === undefined ||
          documentParentId(rows[0]!) === (args.parentID || args.notebook)) &&
        (args.title === undefined || rows[0]!.content === args.title),
    );
    return [
      "id",
      ...(args.notebook ? ["notebook"] : []),
      ...(args.parentID !== undefined ? ["parent"] : []),
      ...(args.title !== undefined ? ["title"] : []),
    ];
  }
  if ((name === "document" || name === "block") && action === "delete" && source) {
    await waitReadback(
      () => client.sql(`SELECT id FROM blocks WHERE id='${exactId(source.id)}' LIMIT 1`),
      (rows) => !rows.length,
    );
    return ["missingId"];
  }
  if (name === "block" && ["insert", "append", "prepend", "update"].includes(action)) {
    const id = exactId(object(output.structuredContent).id);
    if (action === "update") verified(id === args.id);
    const actual = await client.getBlockKramdown(id);
    verified(typeof actual === "string" && !!actual);
    if (
      args.dataType !== "dom" &&
      typeof args.data === "string" &&
      normalizeEditBlockReadback(actual, args.data, id) !== null
    )
      return ["id", "markdown"];
    return ["id"];
  }
  if (name === "block" && action === "move") {
    const id = exactId(args.id);
    const parent = exactId(args.parentID);
    await waitReadback(
      () => client.post<Array<{ id: string }>>("/api/block/getChildBlocks", { id: parent }),
      (rows) => {
        const pos = rows.findIndex((row) => row.id === id);
        return pos >= 0 && (!args.previousID || rows[pos - 1]?.id === args.previousID);
      },
    );
    return ["id", "parentID", ...(args.previousID ? ["previousID"] : [])];
  }
  if (
    name === "database" &&
    ["sub_items_set", "sub_items_display_set", "items_reparent"].includes(action)
  ) {
    const id = exactId(args.id);
    type Hierarchy = {
      subItems?: { enabled: boolean; parentKeyID: string };
      views: { id: string; subItemsDisplay?: string }[];
      keyValues: {
        key: { id: string };
        values?: { blockID: string; relation?: { blockIDs: string[] } }[];
      }[];
    };
    await waitReadback(
      () => client.post<{ av: Hierarchy }>("/api/av/getAttributeView", { id }),
      ({ av }) => {
        if (action === "sub_items_set") return Boolean(av.subItems?.enabled) === args.subItemsEnabled;
        if (action === "sub_items_display_set")
          return av.views.some(
            (v) => v.id === args.viewID && (v.subItemsDisplay ?? "flat") === args.subItemsDisplay,
          );
        const parent = av.keyValues.find((k) => k.key.id === av.subItems?.parentKeyID);
        return (
          !!parent &&
          (args.itemIDs as string[]).every(
            (row) =>
              (parent.values?.find((v) => v.blockID === row)?.relation?.blockIDs?.[0] ?? "") ===
              args.parentItemID,
          )
        );
      },
    );
    return [action];
  }
  return [];
}
