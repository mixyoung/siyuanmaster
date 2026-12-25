import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type * as kernel from "siyuan/kernel";
import { clonePolicy, DEFAULT_POLICY } from "../src/config";
import type { KernelApiClient, BlockRecord } from "../src/kernel-api";
import type { PluginPolicy } from "../src/types";
import { kernelRuntime } from "./helpers/plugin-runtime";
import { compileScopedSelect } from "../src/scoped-query";
import { native, type Extension, type Args } from "../src/extension-contract";

const id = (n: number) => `20261220120000-${String(n).padStart(7, "0")}`;
const [box, doc, hidden, other, block, carrier, av, view, key] = Array.from({ length: 9 }, (_, i) =>
  id(i),
);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

describe("allowlisted SELECT compiler", () => {
  it("filters ownership before aggregation, pagination and reference joins", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE blocks (id TEXT, root_id TEXT, box TEXT, type TEXT, content TEXT);CREATE TABLE refs(block_id TEXT, def_block_id TEXT)",
      );
      for (const row of [
        [doc, doc, box, "d", "title"],
        [block, doc, box, "p", "it's public"],
        [other, other, hidden, "d", "private"],
      ]) {
        db.prepare("INSERT INTO blocks VALUES (?,?,?,?,?)").run(...row);
      }
      for (const pair of [
        [block, doc],
        [other, doc],
        [block, other],
      ])
        db.prepare("INSERT INTO refs VALUES (?,?)").run(...pair);
      const run = (s: string) => db.prepare(compileScopedSelect(s, [box], doc).sql).all();
      expect(run("SELECT type, count(*) as n FROM blocks GROUP BY type ORDER BY type")).toEqual([
        { type: "d", n: 1 },
        { type: "p", n: 1 },
      ]);
      expect(run("select id from blocks where content = 'it''s public'")).toEqual([{ id: block }]);
      expect(run("select id from blocks where content='a'' OR 1=1 --'")).toEqual([]);
      expect(run("select block_id, def_block_id from refs")).toEqual([
        { block_id: block, def_block_id: doc },
      ]);
    } finally {
      db.close();
    }
  });
  it.each([
    "DELETE FROM blocks",
    "SELECT * FROM blocks",
    "SELECT id FROM blocks; SELECT id FROM blocks",
    "select id from blocks union select id from blocks",
    "select load_extension('a') from blocks",
    "select id from blocks where id='x' or 1=1",
    "select id from blocks where box in (select box from blocks)",
    "select ial from blocks",
    "select id from sqlite_master",
    "select id from blocks limit 5000",
    "select id from blocks --",
    "select id from blocks /*x*/",
    "select id from blocks as s join refs",
    "select id from blocks where id = 'oops",
  ])("rejects unsupported syntax %s", (stmt) => {
    expect(() => compileScopedSelect(stmt, [box])).toThrow();
  });
});

async function fixture() {
  const handlers = new Map<string, (input: Args) => Promise<any>>();
  const audit: Args[] = [];
  const post = vi.fn(async (_path: string, _body: Args): Promise<unknown> => {
    throw new Error("private api response");
  });
  const fetch = vi.fn(async (_path: string, _init: kernel.IRequestInit): Promise<unknown> => {
    throw new Error("unhandled endpoint");
  });
  const api = {
    plugin: { lifecycle: {} },
    agent: { registerCapability: (name: string, _config: unknown, fn: never) => handlers.set(name, fn) },
    client: { fetch },
  };
  const plugin = await kernelRuntime<{
    registerReadTool(): Promise<void>;
    registerUpdateTool(): Promise<void>;
    client: KernelApiClient;
    policy: PluginPolicy;
    audit: { record: (entry: Args) => Promise<void> };
  }>(api as unknown as kernel.ISiyuan);
  const policy = (plugin.policy = clonePolicy(DEFAULT_POLICY));
  policy.access.selectedNotebookIds = [box];
  policy.operations.update = "allow";
  const document = {
    id: doc,
    box,
    type: "d",
    root_id: doc,
    path: `/${doc}.sy`,
    content: "Test",
    updated: "1",
  } as BlockRecord;
  const client = plugin.client;
  plugin.audit.record = async (entry) => {
    audit.push(entry);
  };
  client.listNotebooks = vi.fn(async () => [
    { id: box, name: "lab" },
    { id: hidden, name: "excluded" },
  ]);
  client.getDocumentContext = vi.fn(async () => ({ document, requested: document }));
  client.getBlockKramdown = vi.fn(async () => "version 1");
  client.post = post as unknown as KernelApiClient["post"];
  client.sql = vi.fn().mockResolvedValue([]);
  await plugin.registerReadTool();
  await plugin.registerUpdateTool();
  const invoke = (write: boolean, action: string, params: Args, options: Args = {}) =>
    handlers.get(write ? "update_note" : "read_note")!({ documentId: doc, action, params, ...options });
  return { client, policy, document, invoke, fetch, post, audit, handlers };
}

describe("extension dispatch and previews", () => {
  it("denies unlisted operations, unknown SQL and writes smuggled through reads", async () => {
    const { invoke, post, fetch, client } = await fixture();
    for (const [write, action, params] of [
      [false, "database", { operation: "clean" }],
      [false, "query", { operation: "select", statement: "select api from config" }],
      [true, "query", { operation: "select" }],
      [true, "untrusted", { operation: "post", url: "/api/system/exit" }],
      [true, "export_file", { operation: "docx", savePath: "C:/elsewhere" }],
      [false, "template", { operation: "create", name: "leak" }],
      [false, "sync", { operation: "download" }],
    ] as const)
      expect((await invoke(write, action, params)).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(client.sql).not.toHaveBeenCalled();
  });

  it("denies writes affecting the workspace under a notebook boundary", async () => {
    const { policy, invoke, fetch, post } = await fixture();
    for (const k of Object.keys(policy.operations) as Array<keyof typeof policy.operations>)
      policy.operations[k] = "allow";
    for (const [action, operation] of [
      ["snapshot", "create"],
      ["snapshot", "checkout"],
      ["sync", "upload"],
      ["sync", "download"],
      ["database", "clean"],
      ["attachment", "clean"],
    ]) {
      const r = await invoke(
        true,
        action,
        { operation, wholeWorkspace: true, allowExternal: true },
        { confirmed: true },
      );
      expect(r.error.code).toBe("operation_denied");
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("binds previews to source version, permission settings and parameters and never repeats a write", async () => {
    const { client, invoke, post, policy } = await fixture();
    const args = { operation: "create" };
    post.mockResolvedValue(null);
    const preview = async () => (await invoke(true, "history", args)).result.previewToken;
    const commit = (previewToken: string) =>
      invoke(true, "history", args, { previewToken, confirmed: true });
    const token = await preview();
    expect((await invoke(true, "history", args, { previewToken: token })).error.code).toBe(
      "confirmation_required",
    );
    client.getBlockKramdown = vi.fn(async () => "updated");
    expect((await commit(token)).error.code).toBe("state_changed");
    const next = await preview();
    policy.operations.export = "allow";
    expect((await commit(next)).error.code).toBe("state_changed");
    const latest = await preview();
    expect(post).not.toHaveBeenCalled();
    expect((await commit(latest)).result.writeExecuted).toBe(true);
    expect((await commit(latest)).error.code).toBe("preview_expired");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("serializes the confirmation point across racing callers, sanitizes errors and consumes uncertain writes", async () => {
    const { invoke, post, audit } = await fixture();
    const args = { operation: "create" };
    const { previewToken } = (await invoke(true, "history", args)).result;
    const execute = () => invoke(true, "history", args, { previewToken, confirmed: true });
    const calls = await Promise.all([execute(), execute()]);
    expect(calls.map((c) => c.error.code).sort()).toEqual(["outcome_unknown", "preview_expired"]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([audit, calls])).not.toContain("private api response");
    expect(JSON.stringify(audit)).not.toContain(previewToken);
  });

  it("blocks external image requests until the exact prompt and cost are approved", async () => {
    const { policy, invoke, fetch, audit } = await fixture();
    policy.operations.export = "allow";
    const request = { operation: "generate", prompt: "private prompt" };
    expect((await invoke(true, "image", request)).ok).toBe(false);
    const approved = { ...request, allowExternal: true };
    const p = await invoke(true, "image", approved);
    expect(p.result.impact.mayIncurCost).toBe(true);
    expect(
      (
        await invoke(
          true,
          "image",
          { ...approved, prompt: "different" },
          { previewToken: p.result.previewToken, confirmed: true },
        )
      ).error.code,
    ).toBe("state_changed");
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(audit)).not.toContain("private prompt");
  });

  it("prevents rendering dynamic SQL/HTTP templates and directory escapes", async () => {
    const { invoke, post, fetch } = await fixture();
    post.mockResolvedValue([]);
    for (const content of [
      '.action{query "sql"}',
      '{{env "token"}}',
      '.action{get "https://example.com"}',
    ]) {
      const r = await invoke(true, "template", { operation: "create", name: "test", content });
      expect(r.error.code).toBe("invalid_request");
    }
    expect(
      (await invoke(true, "template", { operation: "create", name: "../bad", content: "abc" })).ok,
    ).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never returns staged bytes, checks byte order and requires an exact full digest", async () => {
    const { invoke, audit } = await fixture();
    const uploadId = "upload_0000123",
      body = "private attachment";
    const p = {
      operation: "part",
      offset: 0,
      uploadId,
      base64: Buffer.from(body).toString("base64"),
      fileName: "my.txt",
      expectedFileHash: hash(body),
      sha256: hash("different"),
    };
    const preview = await invoke(true, "attachment", p);
    expect(preview.result.writeExecuted).toBe(false);
    const stage = await invoke(true, "attachment", p, {
      previewToken: preview.result.previewToken,
      confirmed: true,
    });
    expect(stage.result.nextOffset).toBe(Buffer.byteLength(body));
    expect((await invoke(true, "attachment", p)).ok).toBe(false);
    expect((await invoke(true, "attachment", { operation: "finish", uploadId })).ok).toBe(false);
    expect((await invoke(false, "attachment", { operation: "status", uploadId })).result.byteLength).toBe(
      Buffer.byteLength(body),
    );
    expect(JSON.stringify([audit, stage, preview])).not.toContain(p.base64);
  });

  it("retains the failure stage when finishing a chunked upload", async () => {
    const { invoke, fetch } = await fixture();
    const uploadId = "test_parts_0123", fileName = "材料-01.txt", body = "a short test";
    const apply = async (params: Args) => {
      const preview = await invoke(true, "attachment", params);
      return invoke(true, "attachment", params, { previewToken: preview.result.previewToken, confirmed: true });
    };
    await apply({ operation: "part", uploadId, fileName, offset: 0, base64: Buffer.from(body).toString("base64"),
      expectedFileHash: hash(body), sha256: hash(body) });
    fetch.mockResolvedValueOnce({ok:true,json:async()=>({code:0,data:{succMap:{[fileName]:"../invalid"}}})});
    const result = await apply({operation:"finish",uploadId});
    expect(result.error).toMatchObject({code:"outcome_unknown",message:expect.stringContaining("receipt path")});
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("blocks cross-document history and unreferenced asset paths before content access", async () => {
    const { invoke, post, fetch } = await fixture();
    post.mockResolvedValue({ items: [{ id: other, notebook: hidden, path: "SECRET" }] });
    expect((await invoke(false, "history", { operation: "get", created: "123" })).ok).toBe(false);
    expect(
      (await invoke(false, "attachment", { operation: "read", path: `assets/file-${id(99)}.pdf` })).ok,
    ).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses out-of-scope linked rows and mixed mirrors before database writes", async () => {
    const { client, post, invoke, fetch } = await fixture();
    client.getBlock = vi.fn(async () => ({ id: carrier, box, root_id: doc, type: "av" }) as BlockRecord);
    post.mockImplementation(async (path) => {
      if (path.endsWith("/getBlockDOM")) return { id: carrier, dom: `<div data-av-id="${av}">` };
      if (path.endsWith("/getMirrorDatabaseBlocks")) return { refDefs: [{ refID: carrier }] };
      return {
        av: {
          id: av,
          views: [{ id: view }],
          keyValues: [
            { key: { id: key, type: "block" }, values: [{ blockID: block, block: { id: other } }] },
          ],
        },
      };
    });
    client.sql = vi.fn().mockResolvedValue([{ id: carrier, box, type: "av" }]);
    const p = await invoke(true, "database", {
      operation: "item_add",
      carrierId: carrier,
      detached: true,
      content: "local",
    });
    expect(p.error.code).toBe("operation_denied");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the built-in local transport and rejects missing payloads", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue({
        ok: true,
        json: async () => ({ id: 1, result: { structuredContent: { action: "get", data: { id: av } } } }),
      });
    const ctx = { api: { client: { fetch } }, recheck: async () => {} } as unknown as Extension;
    const result = await native(ctx, "database", "get", { id: av });
    expect(result.id).toBe(av);
    const [path, options] = fetch.mock.calls[0]!;
    expect(path).toBe("/mcp");
    expect(options.headers.Authorization).toBeUndefined();
    expect(JSON.parse(options.body).params).toMatchObject({
      name: "database",
      arguments: { action: "get", id: av },
    });
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 1, result: { isError: true } }) });
    await expect(native(ctx, "database", "item_add", {}, true)).rejects.toMatchObject({
      code: "outcome_unknown",
    });
  });

  it("allows bounded custom variables without passing variable contents into the native renderer", async () => {
    const { invoke, post } = await fixture();
    const path = `siyuanmaster-${box}-report.md`;
    post
      .mockResolvedValueOnce([{ path, isDir: false }])
      .mockResolvedValueOnce({
        revision: "a",
        content: 'Hi .action{.customer} in .action{.title} on .action{now | date "2006"}',
      })
      .mockResolvedValueOnce("2026");
    const response = await invoke(false, "template", {
      operation: "render",
      name: "report",
      variables: { customer: "{{unsafe}}" },
    });
    expect(response.result.content).toBe("Hi {{unsafe}} in Test on 2026");
    expect(post.mock.calls[2]).toEqual([
      "/api/template/renderSprig",
      { template: '{{now | date "2006"}}' },
    ]);
  });

  it("exports to a kernel-controlled path and never retries an unverifiable document", async () => {
    const { invoke, post, policy, fetch } = await fixture();
    policy.operations.export = "allow";
    post.mockImplementation(async (path) =>
      path.endsWith("Info")
        ? { workspaceDir: "D:\\lab" }
        : { path: "D:\\lab\\temp\\export\\sample.docx" },
    );
    fetch.mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array(50).buffer });
    const p = await invoke(true, "export_file", { operation: "docx" });
    const result = await invoke(
      true,
      "export_file",
      { operation: "docx" },
      { previewToken: p.result.previewToken, confirmed: true },
    );
    expect(result.error.code).toBe("verification_failed");
    expect(post.mock.calls.filter(([path]) => path.endsWith("exportDocx"))).toEqual([
      [
        "/api/export/exportDocx",
        { id: doc, savePath: "D:/lab/temp/export", merge: false, removeAssets: true },
      ],
    ]);
  });

  it("asks for a PDF revision and does not send a stale extraction request", async () => {
    const { invoke, client, fetch } = await fixture();
    const path = `assets/report-${id(99)}.pdf`;
    client.sql = vi.fn().mockResolvedValue([{ id: block }]);
    fetch.mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array(50).buffer });
    expect((await invoke(false, "pdf", { operation: "list", path, offset: 1 })).error.code).toBe(
      "invalid_request",
    );
    expect(
      (
        await invoke(true, "pdf", {
          operation: "extract",
          path,
          revision: "0".repeat(64),
          images: [{ page: 1, object: 5 }],
        })
      ).error.code,
    ).toBe("state_changed");
    expect(fetch.mock.calls.every(([url]) => url.startsWith("/assets/"))).toBe(true);
  });

  it("keeps privileged sync disabled on partial access and binds a full-scope preview to sync state", async () => {
    const { invoke, policy, fetch, post } = await fixture();
    policy.access.mode = "denylist";
    policy.access.selectedNotebookIds = [];
    policy.access.defaultDecision = "allow";
    for (const k of Object.keys(policy.operations) as Array<keyof typeof policy.operations>)
      policy.operations[k] = "allow";
    const data = { operation: "upload", allowExternal: true, wholeWorkspace: true };
    let synced = 1;
    post.mockImplementation(async (endpoint) =>
      endpoint.endsWith("Info") ? { synced } : { pending: false },
    );
    fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 1,
        result: {
          content: [{ type: "text", text: "Sync Status:\n  Enabled: true\n  Mode: 3" }],
        },
      }),
    });
    const preview = await invoke(true, "sync", data);
    expect(preview.result.writeExecuted).toBe(false);
    synced = 2;
    const rejected = await invoke(true, "sync", data, {
      previewToken: preview.result.previewToken,
      confirmed: true,
    });
    expect(rejected.error.code).toBe("state_changed");
    expect(
      fetch.mock.calls.every(
        ([, init]) => JSON.parse(String(init.body)).params.arguments.action === "status",
      ),
    ).toBe(true);
  });
});
