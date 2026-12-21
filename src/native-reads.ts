import type { BlockRecord, KernelApiClient } from "./kernel-api";
import { assertSiyuanId, escapeSqlLiteral } from "./kernel-api";
import { computeContentHash } from "./write-transaction";
import { slicePage } from "./scope-read";
import { mapWithConcurrency } from "./document-access";

export class ReadActionError extends Error {
  constructor(readonly code: "invalid_request" | "state_changed" | "notebook_denied" | "capability_unavailable" | "confirmation_required", message: string) {
    super(message);
  }
}

export function requireInput(test: unknown, message: string): asserts test {
  if (!test) throw new ReadActionError("invalid_request", message);
}

export function exactId(value: unknown): string {
  try { return assertSiyuanId(value, "id"); }
  catch { throw new ReadActionError("invalid_request", "An exact SiYuan ID is required"); }
}

export function changed(): never {
  throw new ReadActionError("state_changed", "Selection or ownership changed; resolve the selection again");
}

export function unavailable(): never {
  throw new ReadActionError("capability_unavailable", "The requested kernel capability or index is unavailable");
}

// Resolve identity before presenting kernel data. Never trust an ID
// supplied by a nested response to widen the document or notebook scope.
export async function localRows(client: KernelApiClient, doc: BlockRecord, ids: string[]) {
  const result = new Map<string, {id:string; parent_id:string; content:string; type:string; subtype:string}>();
  for (let start = 0; start < ids.length; start += 50) {
    const selection = ids.slice(start, start + 50).map(id => `'${exactId(id)}'`).join(",");
    const rows = await client.sql<{id:string; parent_id:string; content:string; type:string; subtype:string}>(
      `SELECT id, parent_id, type, subtype, substr(content,1,257) AS content FROM blocks
        WHERE box='${exactId(doc.box)}' AND root_id='${exactId(doc.id)}' AND id IN (${selection}) LIMIT 50`);
    for (const row of rows) result.set(row.id, row);
  }
  return ids.map(id => result.get(id) ?? changed());
}

type Node = { id: string; box?: string; rootID?: string; children?: Node[]; blocks?: Node[] };
function orderedIds(nodes: Node[], doc: BlockRecord) {
  const stack = nodes.slice().reverse();
  const ids: string[] = [];
  while (stack.length) {
    const n = stack.pop()!;
    if ((n.box && n.box !== doc.box) || (n.rootID && n.rootID !== doc.id)) changed();
    ids.push(exactId(n.id));
    const children = n.blocks ?? n.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return ids;
}

export async function nativeNavigation(
  client: KernelApiClient, doc: BlockRecord, action: "outline" | "section" | "breadcrumb" | "tree_stat",
  blockId: string | undefined, offset: number, limit: number,
) {
  const id = blockId ?? doc.id;
  if (action === "tree_stat") {
    const data = await client.post<{stat: Record<string, number>}>("/api/block/getTreeStat", { id: doc.id, includeEmbed: false });
    const stat: Record<string, number> = {};
    for (const field of ["runeCount", "wordCount", "linkCount", "imageCount", "refCount", "blockCount"]) {
      const value = data?.stat?.[field];
      if (!Number.isSafeInteger(value) || value < 0) unavailable();
      stat[field] = value;
    }
    return { stat, includesEmbeds: false };
  }
  const endpoint = action === "outline" ? "/api/outline/getDocOutline"
    : action === "section" ? "/api/block/getChildBlocks" : "/api/block/getBlockBreadcrumb";
  const nodes = await client.post<Node[] | null>(endpoint, action === "outline" ? {id,preview:false} : {id});
  if (nodes !== null && !Array.isArray(nodes)) unavailable();
  const ids = action === "outline" ? orderedIds(nodes ?? [], doc) : (nodes ?? []).map(n => exactId(n.id));
  const rows = await localRows(client, doc, ids.slice(offset, offset + limit));
  return {
    blocks: rows.map(r => ({
      blockId: r.id, parentBlockId: r.parent_id || null, blockType: r.type,
      subtype: r.subtype, preview: r.content.slice(0, 256), truncated: r.content.length > 256,
    })),
    offset, limit, truncated: ids.length > offset + limit,
    nextOffset: ids.length > offset + limit ? offset + limit : null,
  };
}

export async function blockOriginals(client: KernelApiClient, ids: string[]) {
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += 20) chunks.push(ids.slice(start, start + 20).map(exactId));
  const bodies = await mapWithConcurrency(chunks, 2, async chunk => {
    const raw = await client.post<Record<string, string>>("/api/block/getBlockKramdowns", { ids: chunk, mode: "md" });
    return chunk.map(id => typeof raw?.[id] === "string" ? raw[id]! : changed());
  });
  return bodies.flat();
}

export async function contentPage(text: string, offset: number, maxChars: number, expected: unknown) {
  if (typeof text !== "string") unavailable();
  requireInput(offset === 0 || typeof expected === "string", "Continuation requires expectedContentHash");
  const contentHash = await computeContentHash(text);
  if (expected !== undefined && expected !== contentHash) changed();
  let page;
  try { page = slicePage(text, offset, maxChars); }
  catch { throw new ReadActionError("invalid_request", "Invalid content offset"); }
  return { ...page, contentHash, contentLength: text.length, offset, truncated: page.nextOffset !== null };
}

export interface AssetRef {
  block_id: string;
  root_id: string;
  box: string;
  asset_path: string;
}

function validAssetPath(path: unknown): path is string {
  // Only a canonical, workspace-relative asset name. A human filename,
  // absolute path, URL or user-provided filesystem destination is never used.
  return typeof path === "string" && path.length <= 512 &&
    /^assets\/[^\\/:?#%\x00-\x1f]+-\d{14}-[0-9a-z]{7}\.[a-z0-9]{1,16}$/i.test(path);
}

export async function indexedAttachment(client: KernelApiClient, ref: AssetRef) {
  requireInput(validAssetPath(ref.asset_path), "Provide a canonical attachment reference from an authorized note");
  const path = ref.asset_path;
  const belongs = async () => {
    const rows = await client.sql<{id:string}>(`SELECT a.id FROM assets a
      JOIN blocks b ON b.id=a.block_id AND b.box=a.box AND b.root_id=a.root_id
      JOIN blocks d ON d.id=b.root_id AND d.box=b.box AND d.type='d'
      WHERE a.box='${exactId(ref.box)}' AND a.block_id='${exactId(ref.block_id)}'
        AND a.root_id='${exactId(ref.root_id)}' AND a.path='${escapeSqlLiteral(path)}' LIMIT 1`);
    return rows[0]?.id;
  };
  const before = await belongs();
  if (!before) changed();
  const data = await client.post<{assetContent: {path:string;content:string} | null}>(
    "/api/search/getAssetContentByPath", {path});
  if (await belongs() !== before) changed();
  const asset = data?.assetContent;
  if (!asset) return null;
  if (asset.path !== path || typeof asset.content !== "string") changed();
  return asset.content;
}

export async function dailyInfo(client: KernelApiClient, notebook: string) {
  const info = await client.post<{id:string;existed:boolean;title:string;hPath:string}>(
    "/api/filetree/getDailyNoteInfo", {notebook:exactId(notebook)});
  if (typeof info?.existed !== "boolean" || typeof info.title !== "string") unavailable();
  if (info.existed) {
    const doc = await client.getBlock(exactId(info.id));
    if (doc.type !== "d" || doc.box !== notebook || doc.id !== info.id) changed();
  }
  return {notebookId:notebook, documentId:info.existed ? info.id : null, existed:info.existed,
    title:info.title, hPath:info.hPath};
}

export async function historyMetadata(client: KernelApiClient, notebook: string, page: number, query: string) {
  const groups = await client.post<{histories:string[];pageCount:number}>(
    "/api/history/searchHistory", {notebook, page, query});
  if (!Array.isArray(groups?.histories) || !Number.isSafeInteger(groups.pageCount)) unavailable();
  return {notebookId:notebook, page, timestamps:groups.histories.map(stamp => {
    if (typeof stamp !== "string" || !/^\d{1,14}$/.test(stamp)) unavailable();
    return stamp;
  }), nextPage:page < groups.pageCount ? page+1 : null};
}

export async function historyItems(client: KernelApiClient, notebook: string, page: number, query: string, created: string) {
  requireInput(/^\d{1,14}$/.test(created), "Use a timestamp from history");
  const result = await client.post<{items:Array<{notebook:string;id:string;title:string;op:string}>;pageCount:number}>(
    "/api/history/getHistoryItems", {notebook, page, query, created});
  if (!Array.isArray(result?.items) || !Number.isSafeInteger(result.pageCount)) unavailable();
  const items = result.items.map(item => {
    if (item.notebook !== notebook) changed();
    return { documentId: exactId(item.id), title:item.title, operation:item.op };
  });
  return {notebookId:notebook, created, items, nextPage:page < result.pageCount ? page+1 : null};
}
