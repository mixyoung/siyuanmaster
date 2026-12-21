import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as kernel from "siyuan/kernel";
import { clonePolicy, DEFAULT_POLICY } from "../src/config";
import { TOOL_ACTIONS } from "../src/generated/capabilities";
import type { KernelApiClient } from "../src/kernel-api";
import type { PluginPolicy } from "../src/types";
import { kernelRuntime } from "./helpers/plugin-runtime";

const key = (i: number) => `20260101000000-${String(i).padStart(7, "0")}`;
const [box, denied, doc, child, hidden, a, b, c, x, d] = Array.from({ length: 10 }, (_, i) => key(i));
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

async function fixture() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(`CREATE TABLE blocks (id TEXT PRIMARY KEY, root_id TEXT, box TEXT, path TEXT,
    hpath TEXT, name TEXT, alias TEXT, memo TEXT, tag TEXT, content TEXT, type TEXT,
    subtype TEXT, created TEXT, updated TEXT, parent_id TEXT, sort INTEGER);
    CREATE TABLE refs (block_id TEXT, def_block_id TEXT);
    CREATE TABLE attributes (block_id TEXT, root_id TEXT, box TEXT, name TEXT, value TEXT);
    CREATE TABLE assets (id TEXT, block_id TEXT, root_id TEXT, box TEXT, path TEXT, name TEXT, title TEXT);`);
  const put = db.prepare("INSERT INTO blocks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const [id, root, owner, title, type, parent] of [
    [doc, doc, box, "Alpha", "d", ""], [child, child, box, "Beta", "d", ""],
    [hidden, hidden, denied, "SECRET", "d", ""], [a, doc, box, "heading", "h", doc],
    [b, doc, box, "one", "p", a], [c, child, box, "two", "p", child],
    [x, hidden, denied, "SECRET", "p", hidden], [d, doc, box, "three", "p", a],
  ]) {
    put.run(id, root, owner, root === child ? `/${doc}/${child}.sy` : `/${root}.sy`,
      root === child ? "/Alpha/Beta" : "/" + title, "", id === doc ? "100%_guest" : "",
      id === child ? "memo42" : "", "", title, type, type === "h" ? "h1" : "", "1",
      id === child ? "20260202000000" : "20260101000000", parent, id === d ? 2 : 1);
  }
  for (const [from, to] of [[x,b], [b,x], [c,b], [b,c], [b,c]]) {
    db.prepare("INSERT INTO refs VALUES (?,?)").run(from, to);
  }
  for (const [id, block, root, owner, path] of [
    ["1", b, doc, box, "assets/report.pdf"], ["2", x, hidden, denied, "assets/SECRET-report.pdf"],
    ["3", x, doc, box, "assets/unowned-report.pdf"],
  ]) db.prepare("INSERT INTO assets VALUES (?,?,?,?,?,?,?)").run(id, block, root, owner, path, "", "");
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<any>>();
  const schemas = new Map();
  const effects = new Map();
  const audit: unknown[] = [];
  const api = {
    plugin: { lifecycle: {} },
    agent: { registerCapability: (name: string, config: { inputSchema: unknown; actionEffects?: unknown }, fn: never) => {
      effects.set(name,config.actionEffects);
      handlers.set(name, fn); schemas.set(name, config.inputSchema);
    } },
  };
  const runtime = await kernelRuntime<{
    registerSearchTool(): Promise<void>; registerReadNoteSegmentsTool(): Promise<void>; registerPolicyTool(): Promise<void>;
    registerAppendTool(): Promise<void>; registerCreateTool(): Promise<void>; registerEditBlockTool(): Promise<void>;
    registerReadTool(): Promise<void>; registerUpdateTool(): Promise<void>;
    policy: PluginPolicy; client: KernelApiClient; audit: {record: (entry: unknown) => Promise<void>};
  }>(api as unknown as kernel.ISiyuan);
  runtime.audit.record = async entry => { audit.push(entry); };
  const policy = runtime.policy = clonePolicy(DEFAULT_POLICY);
  policy.access.selectedNotebookIds = [box];
  runtime.client.listNotebooks = async () => [{ id: box, name: "index" }, { id: denied, name: "SECRET" }];
  runtime.client.sql = async <T>(statement: string) => db.prepare(statement).all() as T[];
  const post = vi.fn(async (path: string, _args?: Record<string,unknown>): Promise<unknown> => {
    if (path === "/api/search/fullTextSearchBlock") return {
      blocks: [{id: b, box, content: "raw SECRET"}, {id: a, box}], pageCount: 2,
    };
    if (path === "/api/block/getBlockKramdowns") return { [a]: "# heading", [b]: "one", [x]: "SECRET" };
    throw new Error("No other API allowed");
  });
  runtime.client.post = post as unknown as KernelApiClient["post"];
  await runtime.registerPolicyTool();
  await runtime.registerCreateTool();
  await runtime.registerAppendTool();
  await runtime.registerEditBlockTool();
  await runtime.registerReadTool();
  await runtime.registerUpdateTool();
  await runtime.registerSearchTool();
  await runtime.registerReadNoteSegmentsTool();
  const search = (action: string, args: object = {}) => handlers.get("search_notes")!({action, ...args});
  const read = (action: string, args: object = {}) =>
    handlers.get("read_note_segments")!({action, documentId: doc, ...args});
  return { db, runtime, handlers, policy, schemas, post, audit, search, read, effects };
}

describe("native and policy-aware composition", () => {
  it("adds native relevance only to the first default page without changing literal results", async () => {
    const { handlers, post } = await fixture();
    const search = handlers.get("search_notes")!;
    const combined = await search({query:"one"});
    expect(combined.result.rankedMatches[0].blockId).toBe(b);
    const plain = await search({query:"one",action:"notes"});
    expect(plain.result.matches).toEqual(combined.result.matches);
    expect(plain.result.rankedMatches).toBeUndefined();
    await search({query:"one",rootDocumentId:doc});
    expect(post).toHaveBeenCalledTimes(1);
    post.mockRejectedValueOnce(new Error("sensitive kernel response"));
    const degraded = await search({query:"one"});
    expect(degraded.result.rankingUnavailable).toBe(true);
    expect(degraded.result.matches).toEqual(plain.result.matches);
  });

  it("requires consent for query and reranker egress, preserving per-action effect hints", async () => {
    const { search, post, effects, policy } = await fixture();
    for (const action of ["hybrid","semantic"]) {
      expect(effects.get("search_notes")[action]).toMatchObject({dataEgress:true,externalCost:true});
      for (const input of [{confirmed:true},{allowExternal:true},{}]) {
        expect((await search(action,{query:"abc",...input})).error.code).toBe("confirmation_required");
      }
    }
    policy.operations.read = "deny";
    expect((await search("semantic",{query:"q",confirmed:true,allowExternal:true})).error.code).toBe("operation_denied");
    expect(post).not.toHaveBeenCalled();
  });

  it("shows missing vector support and never silently claims a semantic hit", async () => {
    const { search, post } = await fixture();
    const options = {query:"subject",confirmed:true,allowExternal:true};
    post.mockResolvedValueOnce({enabled:false});
    expect((await search("semantic",options)).error.code).toBe("capability_unavailable");
    post.mockResolvedValueOnce({enabled:false});
    expect((await search("hybrid",options)).result.vectorStatus).toBe("disabled");
    expect(post.mock.calls.some(c=>c[0].includes("semanticSearch"))).toBe(false);
    post.mockResolvedValueOnce({enabled:true}).mockResolvedValueOnce({blocks:[{id:b,box}],pageCount:1})
      .mockResolvedValueOnce({blocks:[{id:b,box},{id:a,box}],pageCount:1});
    const hybrid = await search("hybrid",options);
    expect(hybrid.result).toMatchObject({count:2,vectorStatus:"matched"});
    expect(post).toHaveBeenCalledWith("/api/search/semanticSearchBlock",expect.objectContaining({paths:[box]}));
  });

  it("orders native headings and breadcrumbs and rejects foreign nodes", async () => {
    const { read,post } = await fixture();
    post.mockResolvedValueOnce([{id:a,box,blocks:[{id:b,rootID:doc}]}]);
    expect((await read("outline")).result.blocks.map((r:{blockId:string})=>r.blockId)).toEqual([a,b]);
    post.mockResolvedValueOnce([{id:doc},{id:a},{id:b}]);
    expect((await read("breadcrumb",{blockId:b,limit:2})).result.nextOffset).toBe(2);
    post.mockResolvedValueOnce([{id:x,content:"SECRET"}]);
    expect((await read("section")).error.code).toBe("state_changed");
    post.mockResolvedValueOnce({stat:{blockCount:5}});
    expect((await read("tree_stat")).error.code).toBe("capability_unavailable");
  });

  it("only fetches referenced attachment indexes and binds subsequent content pages", async () => {
    const {db,read,search,post} = await fixture();
    const path = `assets/report-${a}.pdf`;
    db.exec("DELETE FROM assets");
    db.prepare("INSERT INTO assets VALUES (?,?,?,?,?,?,?)").run("asset",b,doc,box,path,"","");
    for (const assetPath of ["../report","assets/../test",`assets/other-${b}.pdf`]) {
      expect((await read("asset_text",{blockId:b,assetPath})).ok).toBe(false);
    }
    expect(post).not.toHaveBeenCalled();
    const text = "original".repeat(100);
    post.mockResolvedValue({assetContent:{path,content:text}});
    const hits = await search("asset_content",{query:"original"});
    expect(hits.result).toMatchObject({count:1,scanned:1,unindexed:0});
    const input = {blockId:b,assetPath:path,maxChars:256};
    const page = (await read("asset_text",input)).result;
    expect(page.truncated).toBe(true);
    post.mockResolvedValueOnce({assetContent:{path,content:"changed"}});
    expect((await read("asset_text",{...input,offset:page.nextOffset,expectedContentHash:page.contentHash})).error.code).toBe("state_changed");
    post.mockResolvedValueOnce({assetContent:null});
    expect((await search("asset_content",{query:"original"})).result.unindexed).toBe(1);
    post.mockImplementationOnce(async () => {
      db.exec("DELETE FROM assets");
      return {assetContent:{path,content:"SECRET"}};
    });
    expect((await read("asset_text",input)).error.code).toBe("state_changed");
  });

  it("blocks export by policy and excludes dynamic documents even after approval", async () => {
    const { read,policy,db,post } = await fixture();
    expect((await read("export_md",{confirmed:true})).error.code).toBe("operation_denied");
    policy.operations.export="confirm";
    expect((await read("export_html")).error.code).toBe("confirmation_required");
    expect((await read("export_html",{confirmed:true})).error.code).toBe("notebook_denied");
    expect(post).not.toHaveBeenCalled();
    db.exec("DELETE FROM refs");
    post.mockResolvedValueOnce({id:doc,content:"<p>example</p>",attrs:{private:"SECRET"}});
    const html=await read("export_html",{confirmed:true});
    expect(html.result).toMatchObject({fileWritten:false,format:"untrusted_html"});
    expect(JSON.stringify(html)).not.toContain("SECRET");
  });

  it("limits bookmark, history and statistics output to the allowed source", async () => {
    const { search,post,db }=await fixture();
    for (const [block,root,owner,name] of [[a,doc,box,"ok"],[x,hidden,denied,"SECRET"]]) {
      db.prepare("INSERT INTO attributes VALUES (?,?,?,?,?)").run(block,root,owner,"bookmark",name);
    }
    expect((await search("bookmarks")).result.matches).toMatchObject([{label:"ok"}]);
    expect((await search("statistics",{query:"SECRET"})).result.count).toBe(0);
    expect((await search("history",{notebookId:denied})).ok).toBe(false);
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({items:[{notebook:denied,id:x,title:"SECRET"}],pageCount:1});
    expect((await search("history",{notebookId:box,created:"12345"})).error.code).toBe("state_changed");
  });

  it("checks AV mirrors and filters unauthorized bound rows without leaking cached text", async () => {
    const { read,db,post }=await fixture();
    db.prepare("UPDATE blocks SET type='av' WHERE id=?").run(a);
    const mirrors = [a];
    post.mockImplementation(async path=>{
      if (path.endsWith("getBlockDOM")) return {id:a,dom:`<div data-av-id="${d}"></div>`};
      if (path.endsWith("getMirrorDatabaseBlocks")) return {refDefs:mirrors.map(refID=>({refID}))};
      if (path.endsWith("getAttributeView")) return {av:{id:d,keyValues:[{key:{type:"block"},values:[
        {blockID:a,block:{id:b,content:"SECRET cached"}},{blockID:c,block:{id:x,content:"SECRET hidden"}},
      ]}]}};
      throw new Error("unhandled");
    });
    const response=await read("database_rows",{blockId:a});
    expect(response.result.rows).toMatchObject([{linked:{blockId:b,snippet:"one"}}]);
    expect(JSON.stringify(response)).not.toContain("SECRET");
    mirrors.push(x);
    expect((await read("database_fields",{blockId:a})).error.code).toBe("state_changed");
  });

  it("requires a fresh one-shot preview for paragraph movement or deletion", async () => {
    const { db,handlers,post,policy } = await fixture();
    db.exec("DELETE FROM refs");
    db.prepare("UPDATE blocks SET parent_id=? WHERE root_id=? AND type='p'").run(doc,doc);
    let order=[a,b,d];
    post.mockImplementation(async path=>{
      if(path.endsWith("getBlockKramdowns")) return {[b]:"one",[d]:"three"};
      if(path.endsWith("getChildBlocks")) return order.map(id=>({id}));
      if(path.endsWith("moveBlock")) { order=[a,d,b]; return []; }
      if(path.endsWith("deleteBlock")) { order=[a,d]; return []; }
      throw new Error("unexpected");
    });
    const fn=handlers.get("edit_block")!;
    const del={blockId:b,expectedHash:createHash("sha256").update("one").digest("hex"),action:"delete"};
    expect((await fn(del)).error.code).toBe("operation_denied");
    policy.operations.delete="confirm";
    for(const args of [{...del,action:"move",previousBlockId:d},del]){
      const preview=await fn(args);
      expect(preview.result.writeExecuted).toBe(false);
      const request={...args,previewToken:preview.result.previewToken};
      expect((await fn(request)).error.code).toBe("confirmation_required");
      expect((await fn({...request,confirmed:true})).result.verified).toBe(true);
      expect((await fn({...request,confirmed:true})).ok).toBe(false);
    }
    expect(post.mock.calls.filter(([path])=>/moveBlock|deleteBlock/.test(path))).toHaveLength(2);
  });
});

describe("in-plugin discovery and inspection", () => {
  it("publishes exactly the catalog action lists to both the caller and the input schemas", async () => {
    const { handlers, schemas } = await fixture();
    const policy = await handlers.get("get_policy")!({});
    expect(policy.capabilities.actions).toEqual(TOOL_ACTIONS);
    for (const [tool, actions] of Object.entries(TOOL_ACTIONS)) {
      expect(schemas.get(tool).properties.action.enum).toEqual(actions);
    }
    expect(policy.toolWorkflow.join(" ")).toContain("ack_scope_read");
  });

  it("searches aliases, memo, exact ID and path with literal wildcard handling before pagination", async () => {
    const { search } = await fixture();
    for (const query of ["100%_", "memo42", doc, "/Alpha/Beta"]) {
      expect((await search("search_docs", { query })).result.count).toBe(1);
    }
    for (const query of ["' OR 1=1 --", "SECRET", "100_X"]) {
      expect((await search("search_docs", { query })).result.count).toBe(0);
    }
    const first = await search("recent", { rootDocumentId: doc, limit: 1 });
    expect(first.result).toMatchObject({ nextPage: 2, matches: [{documentId: child}] });
    const next = await search("recent", { rootDocumentId: doc, page: 2, limit: 1 });
    expect(next.result).toMatchObject({ nextPage: null, matches: [{documentId: doc}] });
    expect((await search("recent", { rootDocumentId: child })).result.count).toBe(1);
  });

  it("filters asset references by block, root and notebook, including orphaned references", async () => {
    const { search } = await fixture();
    const reply = await search("assets", { query: "report" });
    expect(reply.result.matches).toMatchObject([{assetPath: "assets/report.pdf", blockId: b, documentId: doc}]);
    expect(JSON.stringify(reply)).not.toContain("SECRET");
    expect((await search("assets", {query: "report", rootDocumentId: child})).result.count).toBe(0);
  });

  it("uses only fixed native fulltext mode and reselects authorized fields in rank order", async () => {
    const { search, post } = await fixture();
    const result = await search("fulltext", {query: "word"});
    expect(result.result.matches.map((h: {blockId: string}) => h.blockId)).toEqual([b, a]);
    expect(result.result.nextPage).toBe(2);
    expect(post).toHaveBeenCalledWith("/api/search/fullTextSearchBlock", expect.objectContaining({paths: [box], method: 0}));
    expect(JSON.stringify(result)).not.toContain("SECRET");
    post.mockResolvedValueOnce({ blocks: [{id: x, box: denied}], pageCount: 1 });
    expect((await search("fulltext", {query: "word"})).error.code).toBe("state_changed");
    post.mockResolvedValueOnce({ blocks: [{id: x, box}], pageCount: 1 });
    expect((await search("fulltext", {query: "word"})).ok).toBe(false);
  });

  it("does not query an empty, closed or encrypted selection or accept arbitrary parameters", async () => {
    const { runtime, search, post, read } = await fixture();
    runtime.client.listNotebooks = async () => [{id: box, name:"private", encrypted:true}, {id: denied, name:"closed", closed:true}];
    for (const args of [{method:2}, {rootDocumentId:doc}, {cursor:"ignore"}, {page:-1}, {notebookId:denied}]) {
      expect((await search("fulltext", {query:"a", ...args})).ok).toBe(false);
    }
    expect((await search("fulltext", {query:"a"})).result.matches).toEqual([]);
    expect((await read("batch_get", {blockIds:[a]})).ok).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it("paginates children, counts blocks and distinguishes container previews from raw text", async () => {
    const { read } = await fixture();
    expect((await read("overview")).result).toMatchObject({
      blockCounts:[{type:"h",count:1},{type:"p",count:2}],outline:[{blockId:a,text:"heading"}],
    });
    expect((await read("children",{blockId:a, limit:1})).result).toMatchObject({blocks:[{blockId:b}],nextOffset:1});
    expect((await read("children",{blockId:a, limit:1,offset:1})).result).toMatchObject({blocks:[{blockId:d}],nextOffset:null});
    expect((await read("children",{blockId:x})).ok).toBe(false);
  });

  it.each(["backlinks","outgoing"])("filters both sides of %s and suppresses duplicate edges", async action => {
    const { read, policy } = await fixture();
    const reply = await read(action, {blockId:b, limit:1});
    expect(reply.result).toMatchObject({truncated:false,links:[{blockId:c,localBlockId:b}]});
    expect(JSON.stringify(reply)).not.toContain("SECRET");
    expect((await read(action,{blockId:a})).result.links).toEqual([]);
    policy.operations.search = "deny";
    expect((await read(action,{confirmed:true})).error.code).toBe("operation_denied");
  });

  it("fetches originals once, preserving order without returning unrequested IDs or hashes of clipped text", async () => {
    const { read, post, policy } = await fixture();
    const blockIds = [b,a];
    const meta = await read("batch_get",{blockIds});
    expect(meta.result.blocks.map((item: {blockId:string})=>item.blockId)).toEqual(blockIds);
    expect(post).not.toHaveBeenCalled();
    const batch = await read("batch_kramdown",{blockIds});
    expect(batch.result.blocks[0]).toMatchObject({blockId:b,kramdown:"one",stateHash:createHash("sha256").update("one").digest("hex")});
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(batch)).not.toContain("SECRET");
    policy.safety.longDocument.maxCharsPerBlock = 2;
    const clipped = await read("batch_kramdown",{blockIds:[b]});
    expect(clipped.result.truncated).toBe(true);
    expect(clipped.result.blocks[0].stateHash).toBeUndefined();
    expect(clipped.result.pageReceipt).toBeUndefined();
  });

  it("rejects missing, duplicate and cross-document IDs before reading any bodies", async () => {
    const { read, post, policy } = await fixture();
    for(const blockIds of [[a,c],[a,x],[a,a],[doc],[],["bad"],[key(44)]]) {
      expect((await read("batch_kramdown",{blockIds})).ok).toBe(false);
    }
    policy.safety.longDocument.maxBlocksPerWindow = 1;
    expect((await read("batch_kramdown",{blockIds:[a,b]})).ok).toBe(false);
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({});
    expect((await read("batch_kramdown",{blockIds:[a]})).error.code).toBe("state_changed");
  });

  it("drops results on mid-flight policy or ownership changes", async () => {
    const { read, post, db, policy } = await fixture();
    post.mockImplementationOnce(async () => {
      db.prepare("UPDATE blocks SET root_id=? WHERE id=?").run(child,b);
      return {[b]:"SECRET"};
    });
    const drift = await read("batch_kramdown",{blockIds:[b]});
    expect(drift.ok).toBe(false);
    expect(JSON.stringify(drift)).not.toContain("SECRET");
    post.mockImplementationOnce(async () => {
      policy.operations.read = "deny";
      return {[a]:"SECRET"};
    });
    expect((await read("batch_kramdown",{blockIds:[a]})).error.code).toBe("operation_denied");
  });

  it("uses the confirmation gate and never echoes requests or host errors to audit", async () => {
    const { read, search, policy, audit, post } = await fixture();
    policy.operations.read = "confirm";
    expect((await read("batch_get",{blockIds:[a]})).error.code).toBe("confirmation_required");
    expect((await read("batch_get",{blockIds:[a],confirmed:true})).ok).toBe(true);
    post.mockRejectedValueOnce(new Error("SECRET kernel log"));
    const bad = await search("fulltext",{query:"SECRET"});
    expect(bad.ok).toBe(false);
    expect((await read("SECRET")).error.code).toBe("invalid_request");
    expect(JSON.stringify([bad,audit])).not.toContain("SECRET");
    expect(audit).toContainEqual(expect.objectContaining({operation:"search_notes.fulltext",outcome:"failed"}));
  });
});
