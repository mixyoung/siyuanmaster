import {
  deny,
  digest,
  integer,
  list,
  native,
  object,
  only,
  params,
  requireWorkspace,
  str,
  verified,
  waitReadback,
  type Args,
  type Extension,
  type Prepared,
} from "./extension-contract";
import { changed, exactId, requireInput, unavailable } from "./native-reads";
import { likeSubstringLiteral } from "./notes-search";

const readOps = ["get", "render", "keys", "view_get"] as const;
const layouts = ["table", "list", "gallery", "calendar", "kanban"];
const keyTypes = [
  "text",
  "number",
  "date",
  "checkbox",
  "select",
  "mSelect",
  "url",
  "email",
  "phone",
  "template",
  "created",
  "updated",
  "lineNumber",
];
const writes: Record<string, string[]> = {
  key_add: ["name", "type", "icon", "prev"],
  key_update: ["keyID", "config"],
  key_remove: ["keyID"],
  key_set_template: ["keyID", "template"],
  item_add: ["blockID", "detached", "content"],
  item_remove: ["itemIDs"],
  item_update: ["itemID", "keyID", "value"],
  items_add: ["items"],
  items_update: ["updates"],
  view_add: ["name", "layout"],
  view_duplicate: ["viewID", "name"],
  view_remove: ["viewID"],
  view_update: ["viewID", "name", "desc", "icon"],
  view_move: ["viewID", "previousID"],
  view_field_move: ["viewID", "keyID", "previousID"],
  view_visibility_set: ["viewIDs"],
  view_filters_set: ["viewID", "revision", "filters"],
  view_sorts_set: ["viewID", "revision", "sorts"],
  view_group_set: ["viewID", "revision", "group"],
  view_layout_set: ["viewID", "revision", "layout"],
};
export const databaseOperations = {
  read: ["search", ...readOps, "unused"],
  write: ["create", ...Object.keys(writes), "clean"],
};

type Key = { id: string; type: string; name: string; template?: string; renderTemplate?: string; relation?:{avID:string} };
type Cell = Args & { blockID: string; block?: { id?: string; content?: string }; isDetached?: boolean };
type Database = {
  id: string;
  name: string;
  views: Array<{ id: string; name: string; type: string; subItemsDisplay?:string }>;
  subItems?: {enabled:boolean;parentKeyID:string;childrenKeyID:string};
  keyValues: Array<{ key: Key; values?: Cell[] }>;
};

async function authorizeBlocks(ctx: Extension, ids: string[], carriers = false) {
  const unique = [...new Set(ids.map(exactId))];
  requireInput(unique.length <= 2000, "Selection exceeds 2000 bound blocks");
  for (let start = 0; start < unique.length; start += 50) {
    const group = unique.slice(start, start + 50);
    const rows = await ctx.client.sql<{
      id: string;
      box: string;
      type: string;
    }>(`SELECT b.id,b.box,b.type FROM blocks b
      JOIN blocks d ON d.id=b.root_id AND d.box=b.box AND d.type='d'
      WHERE b.id IN (${group.map((id) => `'${id}'`).join(",")}) LIMIT 50`);
    if (
      group.some(
        (id) =>
          !rows.some((r) => r.id === id && ctx.allowed.includes(r.box) && (!carriers || r.type === "av")),
      )
    )
      deny("The database or its linked blocks span unavailable notebooks");
  }
}

export async function databaseState(ctx: Extension, carrier: string) {
  const b = await ctx.client.getBlock(carrier);
  if (b.id !== carrier || b.box !== ctx.doc.box || b.type !== "av" || b.root_id !== ctx.doc.id)
    deny("Select a database block in this document");
  const dom = await ctx.client.post<{ id: string; dom: string }>("/api/block/getBlockDOM", {
    id: carrier,
  });
  if (dom.id !== carrier) changed();
  const id = exactId(dom.dom.split(">")[0]?.match(/\bdata-av-id="([^"]+)"/)?.[1]);
  const [references, data] = await Promise.all([
    ctx.client.post<{ refDefs: Array<{ refID: string }> }>("/api/av/getMirrorDatabaseBlocks", {
      avID: id,
    }),
    ctx.client.post<{ av: Database }>("/api/av/getAttributeView", { id }),
  ]);
  const mirrors = references.refDefs.map((r) => exactId(r.refID)).sort();
  if (!mirrors.includes(carrier) || data.av?.id !== id || !data.av.views?.length) changed();
  const av = data.av;
  const primary = av.keyValues.find((k) => k.key.type === "block") ?? unavailable();
  const rows = primary.values ?? [];
  const linked = rows
    .filter((r) => r.isDetached !== true || r.block?.id)
    .map((r) => exactId(r.block?.id));
  await Promise.all([authorizeBlocks(ctx, mirrors, true), authorizeBlocks(ctx, linked)]);
  const keys = new Map(av.keyValues.map((k) => [k.key.id, k]));
  const items = new Set(rows.map((r) => exactId(r.blockID)));
  const views = new Set(av.views.map((v) => exactId(v.id)));
  return { av, id, mirrors, keys, items, views, version: await digest({ av, mirrors }) };
}
type State = Awaited<ReturnType<typeof databaseState>>;

function validFormula(value: unknown) {
  const text = str(value, 512, true);
  // No HTTP, dynamic SQL, nested templates or user-selected function names.
  requireInput(
    text === "" ||
      /^\.action\{(?:add|sub|mul|div|max|min) (?:\.[\p{L}\p{N}_]+|-?\d{1,12}) (?:\.[\p{L}\p{N}_]+|-?\d{1,12})\}$/u.test(
        text,
      ),
    "Use a two-operand arithmetic template or an empty string",
  );
  return text;
}
function keySpec(input: unknown) {
  const spec = object(input);
  only(spec, ["name", "type", "icon"]);
  requireInput(keyTypes.includes(str(spec.type)), "Unsupported field type");
  str(spec.name, 128);
  if (spec.icon !== undefined) str(spec.icon, 128, true);
  return spec;
}
function safeValue(state: State, input: unknown) {
  const cell = object(input);
  const key = state.keys.get(exactId(cell.keyID))?.key;
  requireInput(key, "Choose an existing field");
  const type = key.type === "select" ? "mSelect" : key.type;
  const value = object(cell.value);
  only(value, [type]);
  if (type === "mSelect") {
    list(
      value[type],
      key.type === "select" ? 1 : 50,
      (v) => {
        const opt = object(v);
        only(opt, ["content"]);
        return str(opt.content, 128);
      },
      0,
    );
  } else {
    const item = object(value[type]);
    if (type === "number" || type === "date") {
      only(item, ["content", "isNotEmpty", "content2", "hasEndDate", "isNotTime"]);
      requireInput(
        typeof item.isNotEmpty === "boolean" && (!item.isNotEmpty || Number.isFinite(item.content)),
        "Number/date requires isNotEmpty and numeric content",
      );
      if (item.content2 !== undefined) requireInput(Number.isFinite(item.content2), "Invalid end date");
    } else if (type === "checkbox") {
      only(item, ["checked"]);
      requireInput(typeof item.checked === "boolean", "Use a checkbox value");
    } else {
      requireInput(
        ["text", "url", "email", "phone"].includes(type),
        "Computed, linked and primary fields cannot be overwritten",
      );
      only(item, ["content"]);
      str(item.content, 8192, true);
    }
  }
  return cell;
}
function fieldConfig(raw: unknown) {
  const config = object(raw);
  only(config, [
    "name",
    "icon",
    "desc",
    "numberFormat",
    "dateFormat",
    "type",
    "autoFillNow",
    "template",
    "renderTemplate",
  ]);
  const keys = Object.keys(config);
  requireInput(keys.length === 1, "Change exactly one field setting");
  const k = keys[0]!,
    v = config[k];
  if (k === "template" || k === "renderTemplate") validFormula(v);
  else if (k === "type") requireInput(keyTypes.includes(str(v)), "Unsupported type conversion");
  else if (k === "autoFillNow") requireInput(typeof v === "boolean", "Expected a boolean");
  else str(v, 512, k !== "name");
}

async function argumentsFor(ctx: Extension, state: State, carrier: string) {
  const { op } = ctx;
  const fields = writes[op]!;
  const args = params(ctx, "carrierId", ...fields);
  const values: Args = Object.fromEntries(
    fields.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]),
  );
  const existing = (ids: Set<string>, v: unknown) => {
    const id = exactId(v);
    requireInput(ids.has(id), "ID is not present in the selected database");
    return id;
  };
  const keyIds = new Set(state.keys.keys());
  const bound: string[] = [];
  const validateRow = (v: unknown) => {
    const row = object(v);
    only(row, ["detached", "blockID", "content", "values"]);
    if (row.detached === true) {
      requireInput(row.blockID === undefined, "A detached row cannot have a bound block ID");
      if (row.content !== undefined) str(row.content, 2048, true);
    } else {
      requireInput(
        row.content === undefined && (row.detached === undefined || row.detached === false),
        "Invalid bound row",
      );
      bound.push(exactId(row.blockID));
    }
    if (row.values !== undefined)
      list(row.values, 100, (c) => {
        only(object(c), ["keyID", "value"]);
        return safeValue(state, c);
      });
  };
  if (op === "item_add") validateRow(values);
  if (op === "items_add") list(values.items, 100, validateRow);
  await authorizeBlocks(ctx, bound);
  if (op === "item_update") {
    existing(state.items, values.itemID);
    safeValue(state, values);
  }
  if (op === "items_update")
    list(values.updates, 1000, (v) => {
      const cell = object(v);
      only(cell, ["itemID", "keyID", "value"]);
      existing(state.items, cell.itemID);
      safeValue(state, cell);
    });
  if (op === "item_remove") list(values.itemIDs, 100, (v) => existing(state.items, v));
  if (op === "key_add") {
    keySpec({ type: values.type, name: values.name, icon: values.icon });
    if (values.prev) existing(keyIds, values.prev);
  }
  if (fields.includes("keyID")) existing(keyIds, values.keyID);
  if (op === "key_update") fieldConfig(values.config);
  if (op === "key_set_template") validFormula(values.template);
  if (op === "key_remove")
    requireInput(
      state.keys.get(String(values.keyID))!.key.type !== "block",
      "Cannot remove primary field",
    );
  if (op.startsWith("view_")) {
    values.blockID = carrier;
    if (fields.includes("viewID")) existing(state.views, values.viewID);
    if (fields.includes("previousID") && values.previousID !== "")
      existing(op === "view_move" ? state.views : keyIds, values.previousID);
    if (op === "view_visibility_set") list(values.viewIDs, 100, (v) => existing(state.views, v));
    if (op === "view_remove") requireInput(state.views.size > 1, "Keep a view");
    if (values.layout !== undefined)
      requireInput(layouts.includes(str(values.layout)), "Unsupported layout");
    for (const k of ["name", "icon", "desc"])
      if (values[k] !== undefined) str(values[k], 512, k !== "name");
    if (fields.includes("revision")) {
      const before = await native(ctx, "database", "view_get", {
        id: state.id,
        blockID: carrier,
        viewID: values.viewID,
      });
      if (!values.revision || values.revision !== before.revision) changed();
    }
    if (op === "view_sorts_set")
      list(
        values.sorts,
        100,
        (s) => {
          const row = object(s);
          only(row, ["column", "order"]);
          existing(keyIds, row.column);
          requireInput(row.order === "ASC" || row.order === "DESC", "Invalid sort direction");
        },
        0,
      );
    if (op === "view_group_set") {
      const group = object(values.group);
      only(group, ["field", "method", "order", "hideEmpty"]);
      if (Object.keys(group).length) existing(keyIds, group.field);
    }
    if (op === "view_filters_set") {
      const filter = (node: unknown, depth: number): void => {
        const f = object(node);
        only(f, ["column", "operator", "value", "combination", "filters"]);
        requireInput(depth < 5, "Too many nested filters");
        if (f.column) existing(keyIds, f.column);
        if (f.filters) list(f.filters, 100, (v) => filter(v, depth + 1), 0);
      };
      list(values.filters, 100, (v) => filter(v, 0), 0);
    }
  }
  return { ...values, id: state.id };
}

function includesValue(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((v, i) => includesValue(actual[i], v))
    );
  if (expected && typeof expected === "object")
    return (
      !!actual &&
      typeof actual === "object" &&
      Object.entries(expected).every(([k, v]) => includesValue((actual as Args)[k], v))
    );
  return actual === expected;
}

function verifyCells(state: State, updates: Args[]) {
  for (const cell of updates) {
    const values = state.keys.get(String(cell.keyID))?.values ?? [];
    const observed = values.find((v) => v.blockID === cell.itemID);
    verified(includesValue(observed, cell.value));
  }
}
function verifyOrder(order: string[], id: string, previous: string) {
  const index = order.indexOf(id);
  verified(index >= 0 && (previous ? index > 0 && order[index - 1] === previous : index === 0));
}

function clearedFilter(value: unknown) {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const root = object(value[0]);
  return (
    root.combination === "and" &&
    !root.column &&
    !root.operator &&
    root.value == null &&
    (root.filters == null || (Array.isArray(root.filters) && !root.filters.length))
  );
}

export async function database(ctx: Extension): Promise<Prepared> {
  const { op, client, doc } = ctx;
  const operations = ctx.write ? databaseOperations.write : databaseOperations.read;
  requireInput(operations.includes(op), "Invalid database operation");
  if (op === "search") {
    ctx.check("search");
    const p = params(ctx, "keyword", "offset");
    const filter = likeSubstringLiteral(str(p.keyword ?? "", 256, true));
    const offset = integer(p.offset, 0, 1000000, 0);
    const rows = await client.sql<{
      id: string;
      content: string;
    }>(`SELECT id,substr(content,1,256) AS content FROM blocks
      WHERE root_id='${exactId(doc.id)}' AND box='${exactId(doc.box)}' AND type='av'
      AND content LIKE '${filter}' ESCAPE '\\' ORDER BY id LIMIT 51 OFFSET ${offset}`);
    return { read: { carriers: rows.slice(0, 50), nextOffset: rows.length > 50 ? offset + 50 : null } };
  }
  if (op === "unused" || op === "clean") {
    requireWorkspace(ctx);
    const scan = async () => {
      const result = await native(ctx, "database", "unused", {});
      return list(result.items, 5000, (v) => exactId(object(v).item), 0).sort();
    };
    const ids = await scan();
    if (!ctx.write) {
      params(ctx);
      return { read: { ids } };
    }
    ctx.check("delete");
    const id = exactId(params(ctx, "id").id);
    requireInput(ids.includes(id), "Only one confirmed unused database is eligible");
    return {
      state: ids,
      impact: { id, destructive: true },
      run: async () => {
        await native(ctx, "database", "clean", { id }, true);
        verified(!(await scan()).includes(id));
        return { removed: id, verified: true };
      },
    };
  }
  if (op === "create") {
    ctx.check("create", "append");
    const p = params(ctx, "name", "primaryKeyName", "layout", "keys");
    const layout = str(p.layout ?? "table");
    requireInput(layouts.includes(layout), "Unknown database layout");
    const keys = list(p.keys ?? [], 40, keySpec, 0);
    const name = str(p.name, 128);
    const args = {
      parentID: doc.id,
      name,
      primaryKeyName: str(p.primaryKeyName ?? "Title", 128),
      layout,
      keys,
    };
    return {
      state: doc.updated,
      impact: { name, layout, fields: keys.length },
      run: async () => {
        const result = await native(ctx, "database", "create", args, true);
        const carrier = exactId(result.blockID);
        await waitReadback(
          () =>
            client.sql<{ id: string }>(
              `SELECT id FROM blocks WHERE id='${carrier}' AND root_id='${doc.id}' LIMIT 1`,
            ),
          (rows) => rows.length === 1,
        );
        const after = await databaseState(ctx, carrier);
        verified(
          after.id === result.avID && after.av.name === name && after.views.has(String(result.viewID)),
        );
        return { carrierId: carrier, databaseId: after.id, viewId: result.viewID, verified: true };
      },
    };
  }
  const carrier = exactId(ctx.params.carrierId);
  const state = await databaseState(ctx, carrier);
  const { id, version } = state;
  if (!ctx.write) {
    const p = params(
      ctx,
      "carrierId",
      ...(op === "view_get"
        ? ["viewID"]
        : op === "render"
          ? ["viewID", "query", "page", "pageSize"]
          : []),
    );
    const args: Args = { id };
    if (op === "view_get" || op === "render") {
      requireInput(state.views.has(exactId(p.viewID)), "Unknown view");
      args.viewID = p.viewID;
      if (op === "view_get") args.blockID = carrier;
      else {
        for (const { key } of state.keys.values()) {
          if (["relation", "rollup", "template", "mAsset"].includes(key.type) || key.renderTemplate)
            deny("Use database_rows for linked or computed views");
        }
        args.page = integer(p.page, 1, 10000, 1);
        args.pageSize = integer(p.pageSize, 1, 50, 20);
        args.query = str(p.query ?? "", 256, true);
      }
    }
    const data = await native(ctx, "database", op, args);
    if (data.id !== id || (await databaseState(ctx, carrier)).version !== version) changed();
    requireInput(JSON.stringify(data).length <= 250000, "Reduce the page size");
    return { read: { version, data } };
  }
  if (op.endsWith("_remove")) ctx.check("delete");
  if (op.endsWith("_add") || op === "view_duplicate") ctx.check("append");
  if (op === "view_move" || op === "view_field_move") ctx.check("move");
  if ([...state.keys.values()].some((k) => ["relation", "rollup"].includes(k.key.type)))
    deny("Database has linked fields whose side effects cannot be scoped");
  const args: Args = await argumentsFor(ctx, state, carrier);
  return {
    state: version,
    impact: {
      carrierId: carrier,
      databaseId: id,
      mirrors: state.mirrors.length,
      affected:
        ([args.items, args.updates, args.itemIDs].find(Array.isArray) as unknown[] | undefined)?.length ??
        1,
      removes: op.endsWith("_remove"),
    },
    run: async () => {
      const result = await native(ctx, "database", op, args, true);
      const after = await databaseState(ctx, carrier);
      verified(after.id === id && result.id === id);
      const receipt: Args = { databaseId: id, version: after.version };
      if (op === "key_add") {
        const keyID = exactId(object(result.key).id);
        verified(after.keys.get(keyID)?.key.name === args.name);
        receipt.keyID = keyID;
      }
      if (op === "key_remove") verified(!after.keys.has(String(args.keyID)));
      if (op === "key_update" || op === "key_set_template") {
        const key = after.keys.get(String(args.keyID))?.key;
        verified(includesValue(key, op === "key_update" ? args.config : { template: args.template }));
      }
      if (op === "item_remove")
        verified((args.itemIDs as string[]).every((item) => !after.items.has(item)));
      if (op === "items_add" || op === "item_add") {
        const added = op === "item_add" ? [exactId(result.itemID)] : list(result.itemIDs, 100, exactId);
        const requested = op === "item_add" ? [args] : (args.items as Args[]);
        verified(added.length === requested.length && added.every((i) => after.items.has(i)));
        const primary = after.av.keyValues.find((k) => k.key.type === "block")?.values;
        requested.forEach((row, i) => {
          const current = primary?.find((v) => v.blockID === added[i]);
          if (row.content !== undefined) verified(current?.block?.content === row.content);
          if (row.blockID !== undefined) verified(current?.block?.id === row.blockID);
          if (row.values)
            verifyCells(
              after,
              (row.values as Args[]).map((cell) => ({ ...cell, itemID: added[i] })),
            );
        });
        receipt.itemIDs = added;
      }
      if (op === "items_update" || op === "item_update")
        verifyCells(after, op === "item_update" ? [args] : (args.updates as Args[]));
      if (op === "view_remove") verified(!after.views.has(String(args.viewID)));
      else if (op.startsWith("view_")) {
        const viewID = exactId(result.viewID ?? (args.viewIDs as string[] | undefined)?.[0]);
        const observed = await native(ctx, "database", "view_get", { id, blockID: carrier, viewID });
        verified(observed.id === id && observed.viewID === viewID && after.views.has(viewID));
        if (op === "view_add" || op === "view_duplicate") verified(!state.views.has(viewID));
        if (op === "view_move") verifyOrder([...after.views], viewID, String(args.previousID));
        if (op === "view_field_move")
          verifyOrder(observed.fieldIDs as string[], String(args.keyID), String(args.previousID));
        if (op === "view_visibility_set") verified(includesValue(observed.visibleViewIDs, args.viewIDs));
        for (const key of ["name", "icon", "desc", "layout", "filters", "sorts", "group"]) {
          if (args[key] !== undefined)
            verified(
              includesValue(observed[key], args[key]) ||
                (key === "filters" &&
                  Array.isArray(args.filters) &&
                  args.filters.length === 0 &&
                  clearedFilter(observed.filters)) ||
                (key === "group" && !Object.keys(object(args.group)).length && !observed.group),
            );
        }
        receipt.viewID = viewID;
        receipt.revision = observed.revision;
      }
      return { ...receipt, verified: true };
    },
  };
}
