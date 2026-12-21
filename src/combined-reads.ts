import { TOOL_ACTIONS } from "./generated/capabilities";
import { escapeSqlLiteral, type BlockRecord, type KernelApiClient } from "./kernel-api";
import { escapeLikePattern, likeSubstringLiteral } from "./notes-search";
import type { LongDocumentPolicy } from "./types";
import { computeContentHash } from "./write-transaction";
import { mapWithConcurrency } from "./document-access";
import {
  ReadActionError, blockOriginals, changed, contentPage, dailyInfo, exactId, historyItems,
  historyMetadata, indexedAttachment, nativeNavigation, requireInput, unavailable, type AssetRef,
} from "./native-reads";

type SearchAction = Exclude<typeof TOOL_ACTIONS.search_notes[number], "notes">;
type SegmentAction = Exclude<typeof TOOL_ACTIONS.read_note_segments[number], "window">;
type Input = Record<string, unknown>;

function fields(input: Input, allowed: string[]) {
  requireInput(Object.keys(input).every(k => k === "action" || k === "confirmed" || allowed.includes(k)),
    "Unexpected parameter for the selected action");
}

function integer(value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  requireInput(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
    `Expected an integer between ${min} and ${max}`);
  return value;
}

function quoteId(id: string) {
  return `'${exactId(id)}'`;
}

function idsList(ids: string[]) {
  requireInput(ids.length > 0, "An empty selection cannot be queried");
  return ids.map(quoteId).join(",");
}

function clipped(text: string, max: number) {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max;
  return text.slice(0, end);
}

interface Hit {
  block_id: string;
  root_id: string;
  box: string;
  title: string;
  hpath: string;
  type: string;
  updated: string;
  snippet: string;
  asset_path?: string;
  asset_name?: string;
}

const hitColumns = `b.id AS block_id, b.root_id AS root_id, b.box AS box, d.content AS title,
  d.hpath AS hpath, b.type AS type, b.updated AS updated, substr(b.content,1,360) AS snippet`;
const rootJoin = "JOIN blocks d ON d.id=b.root_id AND d.type='d' AND d.box=b.box AND d.id=d.root_id";

function mapHit(row: Hit, allowed: string[]) {
  if (!allowed.includes(row.box)) changed();
  return {
    notebookId: row.box, documentId: exactId(row.root_id), blockId: exactId(row.block_id),
    title: row.title, hPath: row.hpath, blockType: row.type, updated: row.updated,
    snippet: clipped(row.snippet ?? "", 360),
  };
}

// The native index supplies rank and candidate IDs only. Fetch display fields
// through a second, policy-scoped join; never forward native blocks or counts.
export async function indexedSearch(client: KernelApiClient, query: string, boxes: string[], page: number, limit: number, semantic = false) {
  if (!boxes.length) return { matches: [], more: false };
  const data = await client.post<{blocks: Array<{id: string; box: string}> | null; pageCount: number}>(
    semantic ? "/api/search/semanticSearchBlock" : "/api/search/fullTextSearchBlock",
    { query, paths: boxes, page, pageSize: limit, ...(semantic ? {} :
      { method: 0, groupBy: 0, searchHPath: false, orderBy: 6 }) },
  );
  if (!Number.isSafeInteger(data.pageCount) || data.pageCount < 0 ||
      (data.blocks !== null && !Array.isArray(data.blocks))) changed();
  const blocks = data.blocks ?? [];
  if (blocks.length > limit || blocks.some(b => !boxes.includes(b.box))) changed();
  const ids = blocks.map(b => exactId(b.id));
  if (!ids.length) return { matches: [], more: false };
  const rows = await client.sql<Hit>(`SELECT ${hitColumns} FROM blocks b ${rootJoin}
    WHERE b.box IN (${idsList(boxes)}) AND b.id IN (${idsList(ids)}) LIMIT ${ids.length}`);
  const byId = new Map(rows.map(r => [r.block_id, r]));
  const matches = blocks.map(b => {
    const row = byId.get(b.id);
    if (!row || row.box !== b.box) changed();
    return mapHit(row, boxes);
  });
  return { matches, more: page < data.pageCount };
}

export async function discoverNotes(
  client: KernelApiClient, action: SearchAction, input: Input, allowed: string[], root?: BlockRecord,
) {
  const vector = action === "hybrid" || action === "semantic";
  fields(input, ["query", "page", "limit", "notebookId", "rootDocumentId",
    ...(vector ? ["allowExternal"] : []), ...(action === "history" ? ["created"] : [])]);
  const page = integer(input.page, 1, 1, 100000);
  const limit = integer(input.limit, 20, 1, 50);
  const optional = ["recent", "bookmarks", "statistics", "databases", "history", "daily_note"].includes(action);
  const query = input.query === undefined && optional ? "" : input.query;
  requireInput(typeof query === "string" && query.length <= 256 && !query.includes("\0") &&
    (optional || query.trim().length), "Provide a query of 1–256 characters");
  const notebook = input.notebookId === undefined ? undefined : exactId(input.notebookId);
  if (notebook && !allowed.includes(notebook)) {
    throw new ReadActionError("notebook_denied", "Notebook unavailable for this search");
  }
  if (root) {
    requireInput(!notebook || notebook === root.box, "Notebook and root document must agree");
    if (!allowed.includes(root.box)) changed();
  }
  const boxes = root ? [root.box] : notebook ? [notebook] : allowed;
  const result = (matches: unknown[], more: boolean) => ({
    action, matches, count: matches.length, page, limit, truncated: more, nextPage: more ? page + 1 : null,
  });
  if (!boxes.length) return result([], false);
  if (action === "history" || action === "daily_note") {
    requireInput(notebook && !root && input.limit === undefined, "Specify one notebook without root or limit");
    if (action === "daily_note") {
      requireInput(!input.query && page === 1, "Daily note lookup uses today's date");
      return {action, ...await dailyInfo(client, notebook)};
    }
    requireInput(input.created === undefined || typeof input.created === "string", "Invalid history timestamp");
    return { action, ...await (input.created === undefined ? historyMetadata(client, notebook, page, query)
      : historyItems(client, notebook, page, query, input.created)) };
  }
  if (action === "fulltext" || vector) {
    requireInput(!root, "Use notes for subtree search; indexed search is notebook-scoped");
    if (!vector) {
      const { matches, more } = await indexedSearch(client, query.trim(), boxes, page, limit);
      return result(matches, more);
    }
    if (input.confirmed !== true || input.allowExternal !== true) {
      throw new ReadActionError("confirmation_required", "Confirm possible external embedding and reranking charges and data transfer before vector search");
    }
    requireInput(page <= 100, "Vector search is limited to 100 pages");
    const stat = await client.post<{enabled:boolean}>("/api/ai/embeddingStat", {});
    if (stat?.enabled !== true && action === "semantic") unavailable();
    const [lexical, related] = await Promise.all([
      action === "hybrid" ? indexedSearch(client, query.trim(), boxes, page, limit) : undefined,
      stat?.enabled === true ? indexedSearch(client, query.trim(), boxes, page, limit, true) : undefined,
    ]);
    // Merge in rank order within this page. Keep both channels' candidates.
    const hits = new Map<string, ReturnType<typeof mapHit>>();
    for (let rank = 0; rank < limit; rank++) {
      for (const hit of [lexical?.matches[rank], related?.matches[rank]]) {
        if (hit) hits.set(hit.blockId, hit);
      }
    }
    return { ...result([...hits.values()], Boolean(lexical?.more || related?.more)),
      vectorStatus: !related ? "disabled" : related.matches.length ? "matched" : "no_results_or_unavailable",
      limitPerChannel: limit };
  }
  const filter = (columns: string[]) => columns.map(c =>
    `COALESCE(${c},'') LIKE '${likeSubstringLiteral(query.trim())}' ESCAPE '\\'`).join(" OR ");
  if (root && !root.path.endsWith(`/${root.id}.sy`)) changed();
  const directory = root ? escapeSqlLiteral(escapeLikePattern(root.path.slice(0, -3))) : "";
  const inRoot = root
    ? `AND (d.id=${quoteId(root.id)} OR d.path LIKE '${directory}/%' ESCAPE '\\')`
    : "";
  const scope = `b.box IN (${idsList(boxes)}) ${inRoot}`;
  const window = `LIMIT ${limit + 1} OFFSET ${(page - 1) * limit}`;
  let sql: string;
  if (action === "asset_content") {
    // Page authorized references first. Global asset FTS is not notebook-scoped.
    const size = Math.min(10, limit);
    const refs = await client.sql<AssetRef>(`SELECT DISTINCT b.id AS block_id, b.root_id AS root_id,
        b.box AS box, a.path AS asset_path FROM assets a
        JOIN blocks b ON b.id=a.block_id AND b.root_id=a.root_id AND b.box=a.box ${rootJoin}
        WHERE ${scope} AND a.path LIKE 'assets/%' ORDER BY asset_path, block_id
        LIMIT ${size+1} OFFSET ${(page-1)*size}`);
    const scanned = refs.slice(0,size);
    const candidates = await mapWithConcurrency(scanned, 2, async ref => {
      if (!boxes.includes(ref.box)) changed();
      const body = await indexedAttachment(client, ref);
      if (body === null) return null;
      const i = body.toLowerCase().indexOf(query.trim().toLowerCase());
      if (i < 0) return undefined;
      return { notebookId:ref.box, documentId:ref.root_id, blockId:ref.block_id, assetPath:ref.asset_path,
        snippet:clipped(body.slice(Math.max(0,i-120)),360) };
    });
    return { ...result(candidates.filter(Boolean),refs.length>size), limit:size, scanned:scanned.length,
      unindexed:candidates.filter(c => c === null).length };
  }
  if (action === "statistics") {
    const rows = await client.sql<{kind:string;n:number}>(`SELECT b.type AS kind, count(*) AS n
      FROM blocks b ${rootJoin} WHERE ${scope} ${query ? `AND (${filter(["b.content","b.name","b.tag"])})` : ""}
      GROUP BY b.type ORDER BY b.type ${window}`);
    return result(rows.slice(0,limit).map(row => ({blockType:row.kind, count:Number(row.n)})), rows.length>limit);
  }
  if (action === "databases" || action === "bookmarks") {
    const bookmark = action === "bookmarks";
    sql = `SELECT ${hitColumns}${bookmark ? ", a.value AS label" : ""}
      FROM blocks b ${rootJoin} ${bookmark ? "JOIN attributes a ON a.block_id=b.id AND a.box=b.box AND a.root_id=b.root_id" : ""}
      WHERE ${scope} AND ${bookmark ? "a.name='bookmark' AND a.value!=''" : "b.type='av'"}
      ${query ? `AND (${filter(bookmark ? ["a.value","b.content"] : ["b.content","d.hpath"])})` : ""}
      ORDER BY b.updated DESC, b.id ${window}`;
  } else if (action === "assets") {
    sql = `SELECT ${hitColumns}, a.path AS asset_path, a.name AS asset_name
      FROM assets a JOIN blocks b ON b.id=a.block_id AND b.root_id=a.root_id AND b.box=a.box
      ${rootJoin} WHERE ${scope} AND a.path LIKE 'assets/%'
        AND (${filter(["a.path", "a.name", "a.title"])})
      ORDER BY a.path ASC, b.id ASC, a.id ASC ${window}`;
  } else {
    const match = query.trim() ? `AND (b.id='${escapeSqlLiteral(query.trim())}' OR
      ${filter(["b.content", "b.hpath", "b.name", "b.alias", "b.memo", "b.tag"])})` : "";
    sql = `SELECT ${hitColumns} FROM blocks b ${rootJoin}
      WHERE ${scope} AND b.id=b.root_id AND b.type='d' ${match}
      ORDER BY ${action === "recent" ? "b.updated DESC," : ""} b.id ASC ${window}`;
  }
  const rows = await client.sql<Hit & {label?:string}>(sql);
  const matches = rows.slice(0, limit).map(row => {
    const hit = mapHit(row, boxes);
    if (action === "bookmarks") return { ...hit, label:row.label };
    return action === "assets" ? { ...hit, assetPath: row.asset_path, assetName: row.asset_name } : hit;
  });
  return result(matches, rows.length > limit);
}

interface BlockMeta {
  id: string;
  type: string;
  subtype: string;
  updated: string;
  parent_id: string;
}

function blockMeta(b: BlockMeta) {
  return { blockId: exactId(b.id), blockType: b.type, subtype: b.subtype,
    parentBlockId: b.parent_id || null, updated: b.updated };
}

async function selectBlocks(client: KernelApiClient, document: BlockRecord, ids: string[]) {
  const rows = await client.sql<BlockMeta>(`SELECT id, type, subtype, updated, parent_id FROM blocks
    WHERE box=${quoteId(document.box)} AND root_id=${quoteId(document.id)}
      AND type!='d' AND id IN (${idsList(ids)}) LIMIT ${ids.length}`);
  const byId = new Map(rows.map(r => [r.id, r]));
  if (ids.some(id => !byId.has(id))) {
    throw new ReadActionError("invalid_request", "Every block must belong to the selected document");
  }
  return ids.map(id => blockMeta(byId.get(id)!));
}

async function batch(client: KernelApiClient, document: BlockRecord, input: Input, limits: LongDocumentPolicy) {
  fields(input, ["documentId", "blockIds"]);
  const max = Math.min(20, limits.maxBlocksPerWindow);
  requireInput(Array.isArray(input.blockIds) && input.blockIds.length > 0 && input.blockIds.length <= max,
    `Provide 1–${max} unique content block IDs from one document`);
  const ids = input.blockIds.map(exactId);
  requireInput(new Set(ids).size === ids.length, "Duplicate block IDs are not allowed");
  const meta = await selectBlocks(client, document, ids);
  if (input.action === "batch_get") return meta;
  const raw = await blockOriginals(client, ids);
  const maxChars = Math.min(limits.maxCharsPerBlock, Math.floor(50000 / ids.length));
  const result = await Promise.all(meta.map(async (item, index) => {
    const text = raw[index];
    if (typeof text !== "string") changed();
    const truncated = text.length > maxChars;
    return { ...item, kramdown: clipped(text, maxChars), truncated,
      stateHash: truncated ? undefined : await computeContentHash(text) };
  }));
  const after = await selectBlocks(client, document, ids).catch(error => {
    if (error instanceof ReadActionError) changed();
    throw error;
  });
  if (JSON.stringify(meta) !== JSON.stringify(after)) changed();
  return result;
}

export async function inspectNote(
  client: KernelApiClient, action: SegmentAction, input: Input, doc: BlockRecord,
  allowed: string[], limits: LongDocumentPolicy,
) {
  if (!allowed.includes(doc.box)) changed();
  const identity = { action, documentId: doc.id, notebookId: doc.box };
  if (action === "batch_get" || action === "batch_kramdown") {
    const blocks = await batch(client, doc, input, limits);
    return { ...identity, blocks, truncated: blocks.some(b => "truncated" in b && b.truncated) };
  }
  if (action === "asset_text" || action === "export_md" || action === "export_html" || action === "dom") {
    fields(input, ["documentId", "offset", "maxChars", "expectedContentHash",
      ...(action === "asset_text" ? ["blockId","assetPath"] : action === "dom" ? ["blockId"] : [])]);
    const offset = integer(input.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const cap = action === "dom" ? limits.maxCharsPerBlock : 50000;
    const max = integer(input.maxChars, Math.min(cap,20000), 256, cap);
    let text: string;
    if (action === "asset_text") {
      requireInput(typeof input.assetPath === "string", "Select a referenced asset");
      text = await indexedAttachment(client, {block_id:exactId(input.blockId), root_id:doc.id,
        box:doc.box, asset_path:input.assetPath}) ?? unavailable();
    } else if (action === "dom") {
      const id = exactId(input.blockId);
      const [block] = await selectBlocks(client, doc, [id]);
      requireInput(block && ["p","h","c","m","t","tb"].includes(block.blockType),
        "DOM is restricted to text, heading, code, math, table or divider blocks");
      const data = await client.post<{id:string;dom:string}>("/api/block/getBlockDOM", {id});
      if (data.id !== id) changed();
      await selectBlocks(client, doc, [id]);
      text = data.dom;
    } else {
      // Avoid expanding embedded queries or external block references into
      // export previews. The caller never controls savePath or merge flags.
      const unsafe = async () => (await client.sql<{id:string}>(`SELECT b.id FROM blocks b
        WHERE b.root_id=${quoteId(doc.id)} AND b.box=${quoteId(doc.box)} AND
        (b.type IN ('av','query_embed','iframe','widget','html') OR
         EXISTS (SELECT 1 FROM refs r WHERE r.block_id=b.id)) LIMIT 1`)).length;
      if (await unsafe()) throw new ReadActionError("notebook_denied", "Export requires a self-contained document");
      if (action === "export_md") text = (await client.exportMarkdown(doc.id)).content;
      else {
        const data = await client.post<{id:string;content:string}>("/api/export/exportPreviewHTML",
          {id:doc.id,keepFold:false,merge:false,keepJSEmbed:false});
        if (data.id !== doc.id) changed();
        text = data.content;
      }
      if (await unsafe()) changed();
    }
    return { ...identity, ...await contentPage(text,offset,max,input.expectedContentHash),
      format: action === "export_html" || action === "dom" ? "untrusted_html" :
        action === "export_md" ? "markdown" : "indexed_text", fileWritten:false };
  }
  const targetOptional = ["children","backlinks","outgoing","section","breadcrumb","get","database_fields","database_views","database_rows"].includes(action);
  fields(input, ["documentId", ...(action === "tree_stat" || action === "get" ? [] : ["offset","limit"]),
    ...(targetOptional ? ["blockId"] : [])]);
  const offset = integer(input.offset, 0, 0, 1_000_000);
  const cap = Math.min(50, action === "overview" || action === "outline" ? limits.maxOutlineBlocks : limits.maxBlocksPerWindow);
  const limit = integer(input.limit, Math.min(cap, 20), 1, cap);
  const window = `LIMIT ${limit + 1} OFFSET ${offset}`;
  const page = (count: number) => ({ ...identity, offset, limit, truncated: count > limit,
    nextOffset: count > limit ? offset + limit : null });
  const scope = `box=${quoteId(doc.box)} AND root_id=${quoteId(doc.id)}`;
  const target = input.blockId === undefined ? undefined : exactId(input.blockId);
  const block = target ? (await selectBlocks(client, doc, [target]))[0] : undefined;
  if (action === "get") {
    requireInput(block && target, "Provide blockId");
    const [text] = await blockOriginals(client,[target]);
    await selectBlocks(client,doc,[target]);
    const truncated = text!.length > limits.maxCharsPerBlock;
    return { ...identity, ...block, kramdown:clipped(text!,limits.maxCharsPerBlock), truncated,
      stateHash:truncated ? undefined : await computeContentHash(text!) };
  }
  if (action === "section" || action === "breadcrumb" || action === "outline" || action === "tree_stat") {
    return {...identity, ...await nativeNavigation(client,doc,action,target,offset,limit)};
  }
  if (action === "media") {
    const rows = await client.sql<AssetRef>(`SELECT DISTINCT a.path AS asset_path, a.block_id AS block_id
      FROM assets a JOIN blocks b ON b.id=a.block_id AND b.box=a.box AND b.root_id=a.root_id
      WHERE a.box=${quoteId(doc.box)} AND a.root_id=${quoteId(doc.id)} AND a.path LIKE 'assets/%'
      ORDER BY asset_path, block_id ${window}`);
    return { ...page(rows.length), assets:rows.slice(0,limit).map(r => ({
      assetPath:r.asset_path, blockId:exactId(r.block_id), kind:/\.pdf$/i.test(r.asset_path) ? "pdf" :
        /\.(png|webp|gif|jpe?g|svg|bmp|avif)$/i.test(r.asset_path) ? "image" : "file",
    })) };
  }
  if (action === "database_fields" || action === "database_views" || action === "database_rows") {
    requireInput(target && block?.blockType === "av", "Select an attribute-view block in this document");
    const {dom,id} = await client.post<{id:string;dom:string}>("/api/block/getBlockDOM", {id:target});
    const avID = exactId(dom?.split(">")[0]?.match(/\bdata-av-id="([^"]+)"/)?.[1]);
    if (id !== target) changed();
    const check = async () => {
      const data = await client.post<{refDefs:Array<{refID:string}>}>("/api/av/getMirrorDatabaseBlocks",{avID});
      const ids = data.refDefs.map(r => exactId(r.refID));
      if (!ids.includes(target) || ids.length > 50) unavailable();
      const owners = await client.sql<{id:string}>(`SELECT b.id FROM blocks b ${rootJoin}
        WHERE b.id IN (${idsList(ids)}) AND b.type='av' AND b.box IN (${idsList(allowed)}) LIMIT 50`);
      if (ids.some(i => !owners.some(o => o.id === i))) changed();
    };
    await check();
    if (action !== "database_fields") {
      type Value = {blockID:string; isDetached?:boolean; block?:{id?:string;content?:string}};
      const {av} = await client.post<{av:{
        id:string; views:Array<{id:string;type:string;name:string}>;
        keyValues:Array<{key:{type:string};values?:Value[]}>;
      }}>("/api/av/getAttributeView",{id:avID});
      if (av?.id !== avID) changed();
      if (action === "database_views") {
        await check();
        return {...page(av.views.length-offset),views:av.views.slice(offset,offset+limit).map(v => ({
          viewId:exactId(v.id),viewType:v.type,name:clipped(v.name,256),
        }))};
      }
      // Project the primary column only. Never forward cached linked text,
      // computed fields, rollups, relations, view filters or hidden columns.
      const primary = av.keyValues.find(k => k.key.type === "block") ?? unavailable();
      const values = primary.values ?? [];
      const bound = new Map<string,Hit>();
      const linked = values.flatMap(v=>v.block?.id ? [exactId(v.block.id)] : []);
      if (linked.length > 2000) unavailable();
      for (let start=0; start<linked.length; start+=50) {
        const ids = linked.slice(start,start+50);
        const rows = await client.sql<Hit>(`SELECT ${hitColumns} FROM blocks b ${rootJoin}
          WHERE b.id IN (${idsList(ids)}) AND b.box IN (${idsList(allowed)}) LIMIT 50`);
        for (const row of rows) bound.set(row.block_id,row);
      }
      const visible = values.filter(v=>v.block?.id ? bound.has(v.block.id) : v.isDetached === true);
      await check();
      return {...page(visible.length-offset), primaryOnly:true,rows:visible.slice(offset,offset+limit).map(v => ({
        itemId:exactId(v.blockID), ...(v.block?.id
          ? {linked:mapHit(bound.get(v.block.id)!,allowed)}
          : {text:clipped(v.block?.content ?? "",256),detached:true}),
      }))};
    }
    const keys = await client.post<Array<{id:string;name:string;type:string}>>("/api/av/getAttributeViewKeysByAvID",{avID});
    await check();
    return {...page(keys.length-offset), fields:keys.slice(offset,offset+limit).map(k => ({
      id:exactId(k.id), name:clipped(k.name,256), type:k.type,
    }))};
  }
  if (action === "overview") {
    const [stats, headings] = await Promise.all([
      client.sql<{n: number; kind: string}>(`SELECT type AS kind, count(*) AS n FROM blocks
        WHERE ${scope} AND type!='d' GROUP BY type ORDER BY type LIMIT 64`),
      client.sql<BlockMeta & {content: string}>(`SELECT id, type, subtype, parent_id, updated, substr(content,1,257) AS content FROM blocks
        WHERE ${scope} AND type='h' ORDER BY sort, id ${window}`),
    ]);
    return { ...page(headings.length), title: doc.content, hPath: doc.hpath, updated: doc.updated,
      blockCounts: stats.map(s => ({ type: s.kind, count: Number(s.n) })),
      blockCountsMayBeTruncated: stats.length === 64,
      outline: headings.slice(0, limit).map(h => ({ ...blockMeta(h), text: clipped(h.content, 256),
        truncated: h.content.length > 256 })) };
  }
  if (action === "children") {
    const rows = await client.sql<BlockMeta & {content: string}>(`SELECT id, type, subtype, parent_id, updated, substr(content,1,201) AS content
      FROM blocks WHERE ${scope} AND parent_id=${quoteId(target ?? doc.id)} AND type!='d'
      ORDER BY sort, id ${window}`);
    return { ...page(rows.length), blocks: rows.slice(0, limit).map(b => ({
      ...blockMeta(b), preview: clipped(b.content, 200), truncated: b.content.length > 200,
    })) };
  }
  // 'local' is the selected side of an edge. Never infer access to the
  // other side from the presence of a link in an allowed note.
  requireInput(action === "backlinks" || action === "outgoing", "Unsupported reference action");
  const incoming = action === "backlinks";
  const local = incoming ? "def_block_id" : "block_id";
  const remote = incoming ? "block_id" : "def_block_id";
  const rows = await client.sql<Hit & {local_id: string}>(`SELECT DISTINCT ${hitColumns}, anchor.id AS local_id
    FROM refs r JOIN blocks anchor ON anchor.id=r.${local}
    JOIN blocks b ON b.id=r.${remote} ${rootJoin}
    WHERE anchor.root_id=${quoteId(doc.id)} AND anchor.box=${quoteId(doc.box)}
      ${target ? `AND anchor.id=${quoteId(target)}` : ""} AND b.box IN (${idsList(allowed)})
    ORDER BY local_id, block_id ${window}`);
  return { ...page(rows.length), links: rows.slice(0, limit).map(r => ({
    localBlockId: exactId(r.local_id), ...mapHit(r, allowed),
  })) };
}
