import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type * as kernel from "siyuan/kernel";
import { clonePolicy, computePolicyFingerprint, DEFAULT_POLICY, normalizePolicy } from "../src/config";
import type { BlockRecord, KernelApiClient } from "../src/kernel-api";
import type { AuditEntry, PluginPolicy } from "../src/types";
import { deferred, kernelRuntime, runtimeClock, type RuntimeClock } from "./helpers/plugin-runtime";

const NOTEBOOK_ID = "20260101000000-nbok001";
const DOCUMENT_ID = "20260101000001-doc0001";
const PARENT_ID = "20260101000002-parent1";
const JOINER = String.fromCharCode(0x200d);

interface ToolResponse {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

type Handler = (input: Record<string, unknown>) => Promise<ToolResponse>;

interface KernelRuntime {
  policy: PluginPolicy;
  client: KernelApiClient;
  status(): Promise<Record<string, unknown>>;
  registerCreateTool(): Promise<void>;
  registerAppendTool(): Promise<void>;
  registerMemoryTool(): Promise<void>;
  registerUpdateTool(): Promise<void>;
  registerRenameTool(): Promise<void>;
  registerMoveTool(): Promise<void>;
  registerNotebookManagementTools(): Promise<void>;
  registerCreateNotebookTool(): Promise<void>;
}

describe("controlled notebook management", () => {
  it("only creates in denylist mode after exact confirmation and verifies the ID", async () => {
    const setup = await fixture();
    let created = false;
    const newId = "20260101000004-newnb01";
    setup.client.listNotebooks = vi.fn(async () => created
      ? [{ id: NOTEBOOK_ID, name: "Existing" }, { id: newId, name: "New" }]
      : [{ id: NOTEBOOK_ID, name: "Existing" }]);
    setup.client.createNotebook = vi.fn(async () => {
      created = true;
      return { id: newId, name: "New" };
    });
    await setup.plugin.registerCreateNotebookTool();
    const fn = setup.handler("create_notebook");
    expect((await fn({ name: "New" })).error?.code).toBe("operation_denied");
    setup.plugin.policy.access.mode = "denylist";
    setup.plugin.policy.access.selectedNotebookIds = [];
    setup.plugin.policy.operations.create = "allow";
    const preview = await fn({ name: "New" });
    expect(preview.result?.requiresUserConfirmation).toBe(true);
    expect((await fn({ name: "New", previewToken: preview.result?.previewToken })).error?.code).toBe("confirmation_required");
    expect((await fn({ name: "New", previewToken: preview.result?.previewToken, confirmed: true })).result)
      .toMatchObject({ mode: "executed", notebookId: newId, verified: true });
    expect(setup.client.createNotebook).toHaveBeenCalledTimes(1);
  });

  it("stops creation when the policy changes after preview", async () => {
    const setup = await fixture();
    setup.plugin.policy.access.mode = "denylist";
    setup.plugin.policy.access.selectedNotebookIds = [];
    setup.plugin.policy.operations.create = "allow";
    setup.client.createNotebook = vi.fn();
    await setup.plugin.registerCreateNotebookTool();
    const fn = setup.handler("create_notebook");
    const preview = await fn({ name: "New" });
    setup.plugin.policy.operations.update = "deny";
    expect((await fn({ name: "New", previewToken: preview.result?.previewToken, confirmed: true })).error?.code).toBe("state_changed");
    expect(setup.client.createNotebook).not.toHaveBeenCalled();
  });
  async function notebookFixture() {
    const setup = await fixture();
    const state = { id: NOTEBOOK_ID, name: "Original", sort: 10, closed: false, encrypted: false };
    setup.client.listNotebooks = vi.fn(async () => [{ ...state }]);
    setup.client.renameNotebook = vi.fn(async (_id, name) => { state.name = name; });
    setup.client.setNotebookSort = vi.fn(async (_id, sort) => { state.sort = sort; });
    await setup.plugin.registerNotebookManagementTools();
    return { ...setup, state };
  }

  it.each([
    ["rename_notebook", { newName: "Renamed" }, "renameNotebook"],
    ["set_notebook_sort", { newSort: 42 }, "setNotebookSort"],
  ] as const)("%s requires a one-time exact confirmation and verifies readback", async (name, change, method) => {
    const setup = await notebookFixture();
    const fn = setup.handler(name);
    const args = { notebookId: NOTEBOOK_ID, ...change };
    const preview = await fn(args);
    expect(preview.result).toMatchObject({ mode: "preview", requiresUserConfirmation: true });
    const token = preview.result?.previewToken;
    expect((await fn({ ...args, previewToken: token })).error?.code).toBe("confirmation_required");
    expect(setup.client[method]).not.toHaveBeenCalled();
    expect((await fn({ ...args, previewToken: token, confirmed: true })).result).toMatchObject({ mode: "executed", verified: true });
    expect(setup.client[method]).toHaveBeenCalledTimes(1);
    expect((await fn({ ...args, previewToken: token, confirmed: true })).error?.code).toBe("preview_expired");
  });

  it("denies a forbidden notebook and a denied policy before writing", async () => {
    const setup = await notebookFixture();
    setup.plugin.policy.access.selectedNotebookIds = [];
    expect((await setup.handler("rename_notebook")({ notebookId: NOTEBOOK_ID, newName: "New" })).error?.code).toBe("notebook_denied");
    setup.plugin.policy.operations.rename = "deny";
    expect((await setup.handler("rename_notebook")({ notebookId: NOTEBOOK_ID, newName: "New" })).error?.code).toBe("operation_denied");
    expect(setup.client.renameNotebook).not.toHaveBeenCalled();
  });

  it("rejects stale state, argument changes and changed policy", async () => {
    const setup = await notebookFixture();
    const fn = setup.handler("rename_notebook");
    const args = { notebookId: NOTEBOOK_ID, newName: "New" };
    let p = await fn(args);
    expect((await fn({ ...args, newName: "Other", previewToken: p.result?.previewToken, confirmed: true })).error?.code).toBe("invalid_request");
    setup.state.sort = 11;
    expect((await fn({ ...args, previewToken: p.result?.previewToken, confirmed: true })).error?.code).toBe("state_changed");
    p = await fn(args);
    setup.plugin.policy.access.selectedNotebookIds = [];
    expect((await fn({ ...args, previewToken: p.result?.previewToken, confirmed: true })).error?.code).toBe("notebook_denied");
    expect(setup.client.renameNotebook).not.toHaveBeenCalled();
  });

  it("rejects duplicate names without revealing the other notebook", async () => {
    const setup = await notebookFixture();
    setup.client.listNotebooks = vi.fn(async () => [setup.state, { id: "20260101000003-other01", name: "Other" }]);
    const result = await setup.handler("rename_notebook")({ notebookId: NOTEBOOK_ID, newName: "Other" });
    expect(result.error?.code).toBe("name_conflict");
    expect(JSON.stringify(result)).not.toContain("20260101000003-other01");
    expect(setup.client.renameNotebook).not.toHaveBeenCalled();
  });

  it("never repeats an uncertain write or a mismatching readback", async () => {
    const setup = await notebookFixture();
    const fn = setup.handler("rename_notebook");
    const args = { notebookId: NOTEBOOK_ID, newName: "New" };
    setup.client.renameNotebook = vi.fn(async () => { throw new Error("connection lost"); });
    let p = await fn(args);
    expect((await fn({ ...args, previewToken: p.result?.previewToken, confirmed: true })).error?.code).toBe("outcome_unknown");
    expect(setup.client.renameNotebook).toHaveBeenCalledTimes(1);
    setup.client.renameNotebook = vi.fn(async () => undefined);
    p = await fn(args);
    expect((await fn({ ...args, previewToken: p.result?.previewToken, confirmed: true })).error?.code).toBe("verification_failed");
    expect(setup.client.renameNotebook).toHaveBeenCalledTimes(1);
  });
});

function document(id = DOCUMENT_ID, title = "Original"): BlockRecord {
  return {
    id, root_id: id, box: NOTEBOOK_ID, path: `/${id}.sy`, hpath: `/${title}`,
    content: title, type: "d", subtype: "", name: "", alias: "", memo: "", tag: "",
    created: "20260101000000", updated: "20260101000000",
  };
}

async function fixture(clock: RuntimeClock = runtimeClock()) {
  let payload = "[]";
  const handlers = new Map<string, Handler>();
  const api = {
    plugin: { lifecycle: {} },
    agent: {
      registerCapability: vi.fn(async (name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
      }),
    },
    client: { fetch: vi.fn(async () => { throw new Error("Unexpected HTTP in runtime test"); }) },
    storage: {
      get: vi.fn(async () => ({ json: async () => JSON.parse(payload) as unknown })),
      put: vi.fn(async (_key: string, value: string) => { payload = value; }),
      list: vi.fn(async () => [{ name: "audit.json" }]),
    },
    logger: { warn: vi.fn(async () => undefined), info: vi.fn(async () => undefined) },
  } as unknown as kernel.ISiyuan;
  const plugin = await kernelRuntime<KernelRuntime>(api, clock);
  plugin.policy = normalizePolicy({
    ...DEFAULT_POLICY,
    access: { ...DEFAULT_POLICY.access, selectedNotebookIds: [NOTEBOOK_ID] },
    operations: { ...DEFAULT_POLICY.operations, update: "allow", rename: "allow", move: "allow" },
    tagging: { ...DEFAULT_POLICY.tagging, mode: "off" },
  });
  const source = document();
  const parent = document(PARENT_ID, "Parent");
  const client = plugin.client;
  client.listNotebooks = vi.fn(async () => [{ id: NOTEBOOK_ID, name: "Test notebook" }]);
  client.getDocumentContext = vi.fn(async (id: string) => {
    const target = id === PARENT_ID ? parent : source;
    return { requested: target, document: target };
  });
  client.findDocumentByHPath = vi.fn(async () => undefined);
  client.countDocumentTree = vi.fn(async () => 1);
  client.getBlockAttrs = vi.fn(async () => ({}));
  client.createDocument = vi.fn(async () => DOCUMENT_ID);
  client.appendMarkdown = vi.fn(async () => undefined);
  client.updateDocument = vi.fn(async () => undefined);
  client.renameDocument = vi.fn(async () => undefined);
  client.moveDocument = vi.fn(async () => undefined);
  return {
    plugin, client, source, parent,
    handler: (name: string) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Unregistered test capability: ${name}`);
      return handler;
    },
    audit: () => JSON.parse(payload) as AuditEntry[],
  };
}

describe("batch organization document tags", () => {
  async function setup(kind: "move" | "rename" = "rename") {
    const f = await fixture();
    const { plugin, client, source, parent, handler } = f;
    plugin.policy.tagging.mode = "always";
    plugin.policy.tagging.fixedTags = ["AI整理"];
    plugin.policy.tagging.operations.batchOrganize = true;
    const attrs: Record<string, string> = { tags: "保留" };
    client.getBlockAttrs = vi.fn(async () => ({ ...attrs }));
    client.setBlockAttrs = vi.fn(async (_id, next) => { Object.assign(attrs, next); });
    client.countDocumentTree = vi.fn(async () => 5);
    client.renameDocument = vi.fn(async (_id, title) => {
      source.content = title;
      source.hpath = "/" + title;
    });
    client.moveDocument = vi.fn(async () => {
      source.path = "/" + parent.id + "/" + source.id + ".sy";
      source.hpath = parent.hpath + "/" + source.content;
      source.box = parent.box;
    });
    await plugin.registerRenameTool();
    await plugin.registerMoveTool();
    const fn = handler(kind + "_note");
    const args = kind === "move"
      ? { documentId: DOCUMENT_ID, targetNotebookId: NOTEBOOK_ID, targetParentDocumentId: PARENT_ID }
      : { documentId: DOCUMENT_ID, newTitle: "Renamed" };
    const preview = (extra = {}) => fn({ ...args, ...extra });
    const execute = (p: ToolResponse, extra = {}) => preview({ previewToken: p.result?.previewToken, ...extra });
    return { ...f, attrs, preview, execute };
  }

  it.each(["rename", "move"] as const)("previews and verifies only the %s target, preserving old tags", async kind => {
    const f = await setup(kind);
    const old = "保留," + "长".repeat(60);
    f.attrs.tags = old;
    const choice = { tagging: { decision: "add", tags: ["保留", "#AI整理", "资料"] } };
    const p = await f.preview(choice);
    expect(p.result?.tagging).toMatchObject({ action: "apply", tags: ["AI整理", "资料"], scope: "document" });
    expect(f.client.setBlockAttrs).not.toHaveBeenCalled();
    const result = await f.execute(p, choice);
    expect(result.result).toMatchObject({ verified: true, tagStatus: "applied", addedTags: ["AI整理", "资料"] });
    expect(f.client.setBlockAttrs).toHaveBeenCalledTimes(1);
    expect(f.client.setBlockAttrs).toHaveBeenCalledWith(DOCUMENT_ID, { tags: old + ",AI整理,资料" });
    expect(f.audit().at(-1)?.tagCount).toBe(2);
    expect((await f.execute(p, choice)).error?.code).toBe("preview_expired");
  });

  it.each(["duplicate", "disabled", "off", "skip", "legacy"] as const)("avoids unnecessary writes for %s", async mode => {
    const f = await setup();
    const policy = f.plugin.policy.tagging;
    if (mode === "duplicate") f.attrs.tags = "保留,AI整理";
    if (mode === "disabled") policy.operations.batchOrganize = false;
    if (mode === "off") policy.mode = "off";
    if (mode === "legacy") {
      policy.mode = "once";
      f.attrs["custom-agent-access-tagged"] = "true";
    }
    const choice = mode === "skip" ? { tagging: { decision: "skip" } } : {};
    const r = await f.execute(await f.preview(choice), choice);
    expect(r.result).toMatchObject({ verified: true, tagStatus: "skipped", addedTags: [] });
    expect(f.client.setBlockAttrs).not.toHaveBeenCalled();
  });

  it("requires a choice before the write in ask mode and binds it to the preview", async () => {
    const f = await setup("move");
    f.plugin.policy.tagging.mode = "ask";
    const p = await f.preview();
    expect(p.result?.tagging).toMatchObject({ action: "confirm" });
    expect((await f.execute(p)).error?.code).toBe("tag_decision_required");
    const choice = { tagging: { decision: "add" } };
    expect((await f.execute(await f.preview(choice), { tagging: { decision: "skip" } })).error?.code).toBe("state_changed");
    expect(f.client.moveDocument).not.toHaveBeenCalled();
    expect((await f.execute(await f.preview(choice), choice)).result?.tagStatus).toBe("applied");
  });

  it("checks update permission separately, with confirmation before consuming the token", async () => {
    const f = await setup();
    f.plugin.policy.operations.update = "deny";
    expect((await f.preview()).error?.code).toBe("operation_denied");
    f.plugin.policy.operations.update = "confirm";
    const p = await f.preview();
    expect(p.result?.requiresUserConfirmation).toBe(true);
    expect((await f.execute(p)).error?.code).toBe("confirmation_required");
    expect(f.client.renameDocument).not.toHaveBeenCalled();
    expect((await f.execute(p, { confirmed: true })).result?.tagStatus).toBe("applied");
  });

  it("uses the batch switch independently and writes the once marker", async () => {
    const f = await setup("move");
    f.plugin.policy.tagging.operations.update = false;
    f.plugin.policy.tagging.mode = "once";
    expect((await f.execute(await f.preview())).result?.tagStatus).toBe("applied");
    expect(f.attrs).toMatchObject({ "custom-siyuanmaster-tagged": "true", tags: "保留,AI整理" });
  });

  it.each(["attrs", "policy"])("stops for %s drift before renaming", async change => {
    const f = await setup();
    const p = await f.preview();
    if (change === "attrs") f.attrs.tags = "并发添加";
    else f.plugin.policy.tagging.fixedTags = ["另一个"];
    expect((await f.execute(p)).error?.code).toBe("state_changed");
    expect(f.client.renameDocument).not.toHaveBeenCalled();
    expect(f.client.setBlockAttrs).not.toHaveBeenCalled();
  });

  it.each(["lost", "drift", "timeout"])("reports partial success for %s without replaying the operation", async failure => {
    const f = await setup();
    if (failure === "drift") {
      f.client.renameDocument = vi.fn(async (_id, title) => {
        f.source.content = title;
        f.source.hpath = "/" + title;
        f.attrs.tags = "并发添加";
      });
    } else {
      f.client.setBlockAttrs = vi.fn(async () => {
        if (failure === "timeout") throw new Error("timeout");
        f.attrs.tags = "AI整理"; // missing previous tag
      });
    }
    const result = await f.execute(await f.preview());
    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({ verified: true, tagStatus: "failed", addedTags: [] });
    expect(f.client.renameDocument).toHaveBeenCalledTimes(1);
    expect(f.client.setBlockAttrs).toHaveBeenCalledTimes(failure === "drift" ? 0 : 1);
    expect(f.audit().at(-1)?.message).toContain("partial success");
  });

  it("does not touch attributes when a move cannot be verified", async () => {
    const f = await setup("move");
    f.client.moveDocument = vi.fn(async () => { throw new Error("unknown"); });
    expect((await f.execute(await f.preview())).error?.code).toBe("outcome_unknown");
    expect(f.client.setBlockAttrs).not.toHaveBeenCalled();
  });

  it("verifies a cross-notebook destination before applying tags, retrying only stale reads", async () => {
    const f = await setup("move");
    const destination = "20260101000002-nbok002";
    f.plugin.policy.operations.moveAcrossNotebooks = "confirm";
    f.plugin.policy.access.selectedNotebookIds.push(destination);
    f.client.listNotebooks = vi.fn(async () => [
      { id: NOTEBOOK_ID, name: "Source" }, { id: destination, name: "Target" },
    ]);
    f.parent.box = destination;
    f.client.setBlockAttrs = vi.fn(async (_id, next) => {
      expect(f.source.box).toBe(destination);
      vi.mocked(f.client.getBlockAttrs).mockResolvedValueOnce({ ...f.attrs });
      Object.assign(f.attrs, next);
    });
    const args = { targetNotebookId: destination };
    const p = await f.preview(args);
    expect((await f.execute(p, args)).error?.code).toBe("confirmation_required");
    expect(f.client.setBlockAttrs).not.toHaveBeenCalled();
    const result = await f.execute(p, { ...args, confirmed: true });
    expect(result.result).toMatchObject({ notebookId: destination, tagStatus: "applied" });
    expect(f.client.setBlockAttrs).toHaveBeenCalledTimes(1);
    expect(f.client.moveDocument).toHaveBeenCalledTimes(1);
  });
});

describe("strict parent creation and read-version binding", () => {
  it("checks native copy scope and version, with no path fallback after a transport failure", async () => {
    const {plugin,client,source,handler} = await fixture();
    await plugin.registerCreateTool();
    const create=handler("create_note");
    const args={action:"duplicate",notebookId:NOTEBOOK_ID,sourceDocumentId:DOCUMENT_ID,
      expectedContentHash:createHash("sha256").update("body").digest("hex")};
    client.exportMarkdown=vi.fn(async()=>({content:"body",hPath:"/Original"}));
    client.post=vi.fn().mockRejectedValue(new Error("connection lost"));
    expect((await create(args)).error?.code).toBe("confirmation_required");
    expect((await create({...args,confirmed:true,expectedContentHash:"0".repeat(64)})).error?.code).toBe("state_changed");
    expect(client.post).not.toHaveBeenCalled();
    expect((await create({...args,confirmed:true})).error?.code).toBe("outcome_unknown");
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(client.createDocument).not.toHaveBeenCalled();
    source.box="20260101000000-another";
    expect((await create({...args,confirmed:true})).error?.code).toBe("notebook_denied");
  });

  it("opens an existing daily note without creating or tagging it",async()=>{
    const {plugin,client,source,handler}=await fixture();
    await plugin.registerCreateTool();
    client.getBlock=vi.fn(async()=>source);
    client.post=vi.fn().mockResolvedValue({id:DOCUMENT_ID,existed:true,title:"Today",hPath:"/today"});
    const result=await handler("create_note")({action:"daily_note",notebookId:NOTEBOOK_ID,confirmed:true});
    expect(result.result).toMatchObject({existed:true,writeExecuted:false});
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(client.getBlockAttrs).not.toHaveBeenCalled();
  });

  it("keeps positioned inserts non-mutating on preview, stale state or policy denial",async()=>{
    const {plugin,client,handler}=await fixture();
    await plugin.registerAppendTool();
    client.exportMarkdown=vi.fn(async()=>({content:"body",hPath:"/Original"}));
    client.post=vi.fn();
    const append=handler("append_note");
    const args={action:"prepend",documentId:DOCUMENT_ID,markdown:"first",
      expectedContentHash:createHash("sha256").update("body").digest("hex")};
    expect((await append({...args,validateOnly:true,confirmed:true})).result?.writeExecuted).toBe(false);
    expect((await append(args)).error?.code).toBe("confirmation_required");
    expect((await append({...args,confirmed:true,expectedContentHash:"0".repeat(64)})).error?.code).toBe("state_changed");
    plugin.policy.operations.append="deny";
    expect((await append({...args,confirmed:true})).error?.code).toBe("operation_denied");
    expect(client.post).not.toHaveBeenCalled();
    expect(client.appendMarkdown).not.toHaveBeenCalled();
  });

  const create = { notebookId: NOTEBOOK_ID, parentDocumentId: PARENT_ID,
    title: "Chapter / Part", markdown: "original" };

  it("creates once by parent ID and waits for placement without using the legacy path", async () => {
    const { plugin, client, handler } = await fixture();
    await plugin.registerCreateTool();
    let created = "";
    client.post = vi.fn(async (endpoint, body) => {
      expect(endpoint).toBe("/api/filetree/createDocByParent");
      expect(body).toMatchObject({ parentID: PARENT_ID, title: { format: "plain", text: create.title } });
      expect(body).not.toHaveProperty("path");
      created = String(body.id);
      return {id:created};
    }) as KernelApiClient["post"];
    client.listExactDocumentsByIds = vi.fn().mockResolvedValueOnce([]).mockImplementation(async () => [
      {...document(created, create.title), path: `/${PARENT_ID}/${created}.sy`},
    ]);
    const reply = await handler("create_note")(create);
    expect(created).toMatch(/^\d{14}-[0-9a-z]{7}$/);
    expect(reply.result).toMatchObject({documentId: created, placementVerified:true, parentDocumentId:PARENT_ID});
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(client.listExactDocumentsByIds).toHaveBeenCalledTimes(2);
    expect(client.createDocument).not.toHaveBeenCalled();
  });

  it("rejects ambiguous targeting and unauthorized parents before any create", async () => {
    const { plugin, client, handler, parent } = await fixture();
    await plugin.registerCreateTool();
    client.post = vi.fn();
    const fn = handler("create_note");
    expect((await fn({...create,parentPath:"/other"})).error?.code).toBe("invalid_request");
    parent.box = "20260101000000-othernb";
    expect((await fn(create)).error?.code).toBe("notebook_denied");
    expect(client.post).not.toHaveBeenCalled();
    expect(client.createDocument).not.toHaveBeenCalled();
  });

  it("never falls back after an uncertain create, nor exposes a kernel error", async () => {
    const { plugin, client, handler, audit } = await fixture();
    await plugin.registerCreateTool();
    client.post = vi.fn().mockRejectedValue(new Error("PRIVATE"));
    const response = await handler("create_note")(create);
    expect(response.error?.code).toBe("outcome_unknown");
    expect(response.error?.message).toMatch(/documentId=\d{14}-[a-z0-9]{7}/);
    expect(JSON.stringify([response,audit()])).not.toContain("PRIVATE");
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(client.createDocument).not.toHaveBeenCalled();
  });

  it("rejects a prior read version even when the caller confirms; accepts the current one", async () => {
    const { plugin, client, handler } = await fixture();
    await plugin.registerUpdateTool();
    const fn = handler("update_note");
    const hash = (v:string) => createHash("sha256").update(v).digest("hex");
    let value = "current";
    client.exportMarkdown = vi.fn(async () => ({content:value, hPath:"/Original"}));
    client.updateDocument = vi.fn(async (_id, body) => { value = body; });
    const args = {documentId:DOCUMENT_ID,markdown:"replacement",confirmed:true};
    for (const expectedContentHash of ["",null,42,"bad"]) {
      expect((await fn({...args,expectedContentHash})).error?.code).toBe("invalid_request");
    }
    expect((await fn({...args,expectedContentHash:hash("old")})).error?.code).toBe("state_changed");
    expect(client.updateDocument).not.toHaveBeenCalled();
    expect((await fn({...args,expectedContentHash:hash("current")})).result?.verified).toBe(true);
    expect(client.updateDocument).toHaveBeenCalledTimes(1);
  });
});

async function structureFixture(kind: "rename" | "move", clock: RuntimeClock = runtimeClock()) {
  const setup = await fixture(clock);
  const { plugin } = setup;
  if (kind === "rename") await plugin.registerRenameTool();
  else await plugin.registerMoveTool();
  const handler = setup.handler(`${kind}_note`);
  const input = kind === "rename"
    ? { documentId: DOCUMENT_ID, newTitle: "Renamed" }
    : { documentId: DOCUMENT_ID, targetNotebookId: NOTEBOOK_ID, targetParentDocumentId: PARENT_ID };
  const preview = await handler(input);
  expect(preview.ok).toBe(true);
  expect(preview.result?.previewToken).toEqual(expect.any(String));
  return {
    ...setup,
    execute: () => handler({ ...input, previewToken: preview.result!.previewToken, confirmed: true }),
    write: kind === "rename" ? setup.client.renameDocument : setup.client.moveDocument,
  };
}

describe("kernel write-result regression", () => {
  it.each(["create", "append", "memory-create", "memory-append"] as const)(
    "%s returns outcome_unknown when the body committed but its response failed",
    async (kind) => {
      const { plugin, client, handler, audit } = await fixture();
      if (kind === "create") await plugin.registerCreateTool();
      else if (kind === "append") await plugin.registerAppendTool();
      else await plugin.registerMemoryTool();
      let committed = 0;
      const write = vi.fn(async () => {
        committed += 1;
        throw new Error("response lost after commit");
      });
      const creates = kind === "create" || kind === "memory-create";
      if (creates) client.createDocument = write;
      else client.appendMarkdown = write;
      const input = creates
        ? { notebookId: NOTEBOOK_ID, title: "Regression", markdown: "body" }
        : { documentId: DOCUMENT_ID, markdown: "body" };
      const result = await handler(kind.startsWith("memory") ? "save_memory" : `${kind}_note`)(input);

      expect(committed).toBe(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(result.error?.code).toBe("outcome_unknown");
      expect(result.error?.message).toContain("do not auto-retry");
      expect(result.error?.message).toContain("read back");
      expect(audit().at(-1)?.outcome).toBe("failed");
    },
  );

  it.each(["rename", "move"] as const)("%s distinguishes post-write state mismatch from an unwritten change", async (kind) => {
    const setup = await structureFixture(kind);
    const result = await setup.execute();

    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(result.error?.code).toBe("verification_failed");
    expect(result.error?.message).toContain("do not auto-retry");
    expect(result.error?.message).toContain(DOCUMENT_ID);
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
  });

  it.each(["rename", "move"] as const)("%s returns outcome_unknown if its write API loses the response", async (kind) => {
    const setup = await structureFixture(kind);
    vi.mocked(setup.write).mockRejectedValue(new Error("write response unavailable"));
    const result = await setup.execute();

    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(result.error?.code).toBe("outcome_unknown");
    expect(result.error?.message).toContain("do not auto-retry");
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
  });

  it.each(["rename", "move"] as const)("%s returns outcome_unknown if post-write readback is unavailable", async (kind) => {
    const setup = await structureFixture(kind);
    let written = false;
    vi.mocked(setup.write).mockImplementation(async () => { written = true; });
    vi.mocked(setup.client.getDocumentContext).mockImplementation(async (id) => {
      if (written) throw new Error("readback transport unavailable");
      const target = id === PARENT_ID ? setup.parent : setup.source;
      return { requested: target, document: target };
    });
    const result = await setup.execute();

    expect(written).toBe(true);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(result.error?.code).toBe("outcome_unknown");
    expect(result.error?.message).toContain("do not auto-retry");
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
  });

  it.each(["rename", "move"] as const)("%s records a pre-write state change as unexecuted, not policy denial", async (kind) => {
    const setup = await structureFixture(kind);
    setup.source.updated = "20260102000000";
    const result = await setup.execute();

    expect(setup.write).not.toHaveBeenCalled();
    expect(result.error?.code).toBe("state_changed");
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
    expect(setup.audit().at(-1)?.message).toContain("not executed");
  });

  it("keeps real operation-policy denial separate from write failures", async () => {
    const { plugin, client, handler, audit } = await fixture();
    plugin.policy.operations.rename = "deny";
    await plugin.registerRenameTool();
    const result = await handler("rename_note")({ documentId: DOCUMENT_ID, newTitle: "Renamed" });

    expect(result.error?.code).toBe("operation_denied");
    expect(client.getDocumentContext).not.toHaveBeenCalled();
    expect(client.renameDocument).not.toHaveBeenCalled();
    expect(audit().at(-1)?.outcome).toBe("denied");
  });

  it("records a failed update snapshot as unexecuted, not policy denial", async () => {
    const { plugin, client, handler, audit } = await fixture();
    await plugin.registerUpdateTool();
    client.exportMarkdown = vi.fn(async () => { throw new Error("snapshot unavailable"); });
    const result = await handler("update_note")({ documentId: DOCUMENT_ID, markdown: "replacement" });

    expect(client.updateDocument).not.toHaveBeenCalled();
    expect(result.error?.code).toBe("state_changed");
    expect(audit().at(-1)?.outcome).toBe("failed");
    expect(audit().at(-1)?.message).toContain("not executed");
  });

  it.each(["append", "update"] as const)("%s preserves tag partial success and accurate readback wording", async (kind) => {
    const { plugin, client, handler, audit } = await fixture();
    let written = false;
    client.getBlockAttrs = vi.fn(async () => {
      if (written) throw new Error("tag update unavailable");
      return {};
    });
    if (kind === "append") {
      await plugin.registerAppendTool();
      client.appendMarkdown = vi.fn(async () => { written = true; });
    } else {
      await plugin.registerUpdateTool();
      client.exportMarkdown = vi.fn(async () => ({ hPath: "/Original", content: written ? "replacement" : "original" }));
      client.updateDocument = vi.fn(async () => { written = true; });
    }
    const result = await handler(`${kind}_note`)({ documentId: DOCUMENT_ID, markdown: "replacement" });

    expect(result.ok).toBe(true);
    expect(result.result?.tagStatus).toBe("failed");
    expect(result.result?.reason).toEqual(expect.stringContaining(
      kind === "update" ? "verified by readback" : "no independent readback",
    ));
    expect(audit().at(-1)?.outcome).toBe("allowed");
    expect(audit().at(-1)?.message).toContain("partial success");
  });
});

describe("document update readback compatibility", () => {
  it.each([
    ["exact body", "replacement", "replacement"],
    ["one export LF", "replacement", "replacement\n"],
    ["empty document", "", "\n"],
    ["empty export paragraph placeholder", "", `${JOINER}\n`],
    ["submitted literal joiner", JOINER, `${JOINER}\n`],
    ["exact empty document", "", ""],
    ["closed code fence", "```ts\nconst x = 1;\n```", "```ts\nconst x = 1;\n```\n"],
    ["submitted LF", "replacement\n", "replacement\n"],
    ["exact CRLF", "first\r\nsecond\r\n", "first\r\nsecond\r\n"],
    ["exact multiple LFs", "replacement\n\n", "replacement\n\n"],
    ["exact significant spaces", "first  \nsecond\n", "first  \nsecond\n"],
  ])("accepts %s without changing submitted Markdown", async (_name, markdown, observed) => {
    const { plugin, client, handler, audit } = await fixture();
    await plugin.registerUpdateTool();
    let written = false;
    client.updateDocument = vi.fn(async () => { written = true; });
    client.exportMarkdown = vi.fn(async () => ({ hPath: "/Original", content: written ? observed : "original\n" }));
    const result = await handler("update_note")({ documentId: DOCUMENT_ID, markdown });

    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({ txnState: "committed", verified: true });
    expect(client.updateDocument).toHaveBeenCalledExactlyOnceWith(DOCUMENT_ID, markdown);
    expect(client.exportMarkdown).toHaveBeenCalledTimes(3);
    expect(audit().at(-1)?.outcome).toBe("allowed");
  });

  it.each([
    ["changed body", "replacement", "different\n"],
    ["placeholder without EOF LF", "", JOINER],
    ["duplicate empty placeholders", "", `${JOINER}${JOINER}\n`],
    ["empty placeholder with extra space", "", `${JOINER} \n`],
    ["empty placeholder with extra LF", "", `${JOINER}\n\n`],
    ["removed literal body joiner", `first${JOINER}second`, "firstsecond\n"],
    ["placeholder added to nonempty body", "replacement", `replacement${JOINER}\n`],
    ["missing body", "replacement", "\n"],
    ["two added LFs", "replacement", "replacement\n\n"],
    ["extra LF after submitted LF", "replacement\n", "replacement\n\n"],
    ["removed submitted LF", "replacement\n", "replacement"],
    ["collapsed multiple LFs", "replacement\n\n", "replacement\n"],
    ["normalized interior CRLF", "first\r\nsecond\r\n", "first\nsecond\n"],
    ["terminal CR", "replacement\r", "replacement\r\n"],
    ["stripped leading spaces", "  replacement", "replacement\n"],
    ["stripped hard-break spaces", "first  \nsecond\n", "first\nsecond\n"],
    ["changed code whitespace", "```ts\n  const x = 1;\n```", "```ts\nconst x = 1;\n```\n"],
    ["added root IAL", "replacement", `replacement\n{: id=\"${DOCUMENT_ID}\"}\n`],
  ])("rejects %s rather than trimming or retrying", async (_name, markdown, observed) => {
    const { plugin, client, handler, audit } = await fixture();
    await plugin.registerUpdateTool();
    let written = false;
    client.updateDocument = vi.fn(async () => { written = true; });
    client.exportMarkdown = vi.fn(async () => ({ hPath: "/Original", content: written ? observed : "original\n" }));
    const result = await handler("update_note")({ documentId: DOCUMENT_ID, markdown });

    expect(result.error?.code).toBe("verification_failed");
    expect(result.error?.message).toContain("do not auto-retry");
    expect(client.updateDocument).toHaveBeenCalledExactlyOnceWith(DOCUMENT_ID, markdown);
    expect(audit().at(-1)?.outcome).toBe("failed");
  });

  it("keeps a single LF difference in the pre-write snapshot strict", async () => {
    const { plugin, client, handler, audit } = await fixture();
    await plugin.registerUpdateTool();
    client.exportMarkdown = vi.fn()
      .mockResolvedValueOnce({ hPath: "/Original", content: "original" })
      .mockResolvedValueOnce({ hPath: "/Original", content: "original\n" });
    const result = await handler("update_note")({ documentId: DOCUMENT_ID, markdown: "replacement" });

    expect(result.error?.code).toBe("state_changed");
    expect(client.updateDocument).not.toHaveBeenCalled();
    expect(audit().at(-1)?.message).toContain("not executed");
  });

  it.each(["write", "readback"] as const)("keeps %s failure uncertain and never retries", async (stage) => {
    const { plugin, client, handler, audit } = await fixture();
    await plugin.registerUpdateTool();
    let written = false;
    client.updateDocument = vi.fn(async () => {
      written = true;
      if (stage === "write") throw new Error("response unavailable");
    });
    client.exportMarkdown = vi.fn(async () => {
      if (written) throw new Error("readback unavailable");
      return { hPath: "/Original", content: "original\n" };
    });
    const result = await handler("update_note")({ documentId: DOCUMENT_ID, markdown: "replacement" });

    expect(result.error?.code).toBe("outcome_unknown");
    expect(result.error?.message).toContain("do not auto-retry");
    expect(client.updateDocument).toHaveBeenCalledTimes(1);
    expect(audit().at(-1)?.outcome).toBe("failed");
  });
});

function expectedStructure(source: BlockRecord, kind: "rename" | "move"): BlockRecord {
  return kind === "rename"
    ? { ...source, content: "Renamed", hpath: "/Renamed" }
    : { ...source, path: `/${PARENT_ID}/${DOCUMENT_ID}.sy`, hpath: "/Parent/Original" };
}

function observeStructure(
  setup: Awaited<ReturnType<typeof structureFixture>>,
  read: () => Promise<BlockRecord>,
) {
  let written = false;
  let reads = 0;
  vi.mocked(setup.write).mockImplementation(async () => { written = true; });
  vi.mocked(setup.client.getDocumentContext).mockImplementation(async (id) => {
    if (written) {
      reads += 1;
      const target = await read();
      return { requested: target, document: target };
    }
    const target = id === PARENT_ID ? setup.parent : setup.source;
    return { requested: target, document: target };
  });
  return () => reads;
}

describe("bounded structure readback", () => {
  it.each(["rename", "move"] as const)("%s returns immediately when every target field matches", async (kind) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    const start = clock.now();
    const reads = observeStructure(setup, async () => expectedStructure(setup.source, kind));
    const result = await setup.execute();

    expect(result.ok).toBe(true);
    expect(reads()).toBe(1);
    expect(clock.now()).toBe(start);
    expect(clock.pending()).toBe(0);
    expect(setup.write).toHaveBeenCalledTimes(1);
  });

  it.each(["rename", "move"] as const)("%s rejects a matching read that returns after the deadline", async (kind) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    const reads = observeStructure(setup, async () => {
      clock.advance(5001);
      return expectedStructure(setup.source, kind);
    });
    const result = await setup.execute();

    expect(result.error?.code).toBe("outcome_unknown");
    expect(reads()).toBe(1);
    expect(clock.pending()).toBe(0);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
  });

  it.each(["rename", "move"] as const)("%s stops on a transport error after a stale read", async (kind) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    let attempts = 0;
    const reads = observeStructure(setup, async () => {
      if (++attempts === 2) throw new Error("readback disconnected");
      return setup.source;
    });
    const result = await setup.execute();

    expect(result.error?.code).toBe("outcome_unknown");
    expect(reads()).toBe(2);
    expect(clock.pending()).toBe(0);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
  });

  it.each(["rename", "move"] as const)("%s accepts delayed SQL visibility without a second write", async (kind) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    const start = clock.now();
    const expected = expectedStructure(setup.source, kind);
    const reads = observeStructure(setup, async () => clock.now() - start >= 1500 ? expected : setup.source);
    const result = await setup.execute();

    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({ mode: "executed", verified: true });
    expect(clock.now() - start).toBeGreaterThanOrEqual(1500);
    expect(clock.now() - start).toBeLessThanOrEqual(5000);
    expect(reads()).toBeLessThanOrEqual(21);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(setup.audit().at(-1)?.outcome).toBe("allowed");
    expect(clock.pending()).toBe(0);
  });

  it.each(["rename", "move"] as const)("%s stops persistent mismatch at the total deadline", async (kind) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    const start = clock.now();
    const reads = observeStructure(setup, async () => setup.source);
    const result = await setup.execute();

    expect(result.error?.code).toBe("verification_failed");
    expect(clock.now() - start).toBe(5000);
    expect(reads()).toBeGreaterThan(8);
    expect(reads()).toBeLessThanOrEqual(21);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
    expect(clock.pending()).toBe(0);
  });

  it.each(["rename", "move"] as const)("%s includes slow reads in the deadline", async (kind) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    const start = clock.now();
    const reads = observeStructure(setup, () => new Promise(resolve => {
      clock.setTimeout(() => resolve(setup.source), 2000);
    }));
    const result = await setup.execute();

    expect(result.error?.code).toBe("outcome_unknown");
    expect(clock.now() - start).toBe(5000);
    expect(reads()).toBe(3);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
  });

  it.each(["rename", "move"] as const)("%s bounds a hung read and ignores its late success", async (kind) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    const pending = deferred<BlockRecord>();
    const start = clock.now();
    const reads = observeStructure(setup, () => pending.promise);
    let watchdog = 0;
    const result = await Promise.race([
      setup.execute(),
      new Promise<ToolResponse>(resolve => {
        watchdog = clock.setTimeout(() => resolve({
          ok: false, error: { code: "test_unbounded_read", message: "No result within the verification budget" },
        }), 6000);
      }),
    ]);
    clock.clearTimeout(watchdog);
    const auditBefore = setup.audit();

    expect(result.error?.code).toBe("outcome_unknown");
    expect(clock.now() - start).toBe(5000);
    expect(reads()).toBe(1);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(clock.pending()).toBe(0);
    pending.resolve(expectedStructure(setup.source, kind));
    await Promise.resolve();
    await Promise.resolve();
    expect(result.ok).toBe(false);
    expect(setup.audit()).toEqual(auditBefore);
    expect(reads()).toBe(1);
  });

  it.each(["rename", "move"] as const)("%s caps attempts even if the clock does not progress", async (kind) => {
    const clock = runtimeClock();
    const start = clock.now();
    const setup = await structureFixture(kind, { ...clock, now: () => start });
    const reads = observeStructure(setup, async () => setup.source);
    const result = await setup.execute();

    expect(result.error?.code).toBe("verification_failed");
    expect(reads()).toBe(21);
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(clock.pending()).toBe(0);
  });

  it.each([
    ["rename", "content"], ["rename", "hpath"], ["rename", "box"],
    ["move", "box"], ["move", "path"], ["move", "hpath"],
  ] as const)("%s does not accept a mismatched %s", async (kind, field) => {
    const clock = runtimeClock();
    const setup = await structureFixture(kind, clock);
    const observed = { ...expectedStructure(setup.source, kind), [field]: "wrong" };
    observeStructure(setup, async () => observed);
    const result = await setup.execute();

    expect(result.error?.code).toBe("verification_failed");
    expect(setup.write).toHaveBeenCalledTimes(1);
    expect(setup.audit().at(-1)?.outcome).toBe("failed");
  });
});

describe("kernel policy status snapshot", () => {
  it("uses one deep snapshot for fingerprint and every policy-dependent status field", async () => {
    const { plugin } = await fixture();
    const snapshot = clonePolicy(plugin.policy);
    const expectedFingerprint = await computePolicyFingerprint(snapshot);
    const pending = plugin.status();
    plugin.policy.access.mode = "denylist";
    plugin.policy.access.selectedNotebookIds.push("20260101000000-denied1");
    plugin.policy.tagging.mode = "always";
    plugin.policy.safety.referenceProtection = "deny";
    plugin.policy.safety.permissionInheritance = false;
    const status = await pending;

    expect(status.policyFingerprint).toBe(expectedFingerprint);
    expect(status.accessMode).toBe(snapshot.access.mode);
    expect(status.selectedNotebookCount).toBe(snapshot.access.selectedNotebookIds.length);
    expect(status.taggingMode).toBe(snapshot.tagging.mode);
    expect(status.safety).toEqual(snapshot.safety);
    expect(status.safety).not.toBe(plugin.policy.safety);
    expect(status.capabilities).toMatchObject({
      referenceProtection: snapshot.safety.referenceProtection,
      permissionInheritance: snapshot.safety.permissionInheritance,
    });
  });
});
