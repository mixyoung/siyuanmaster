import { describe, it, expect, vi } from "vitest";
import type * as kernel from "siyuan/kernel";
import { clonePolicy, DEFAULT_POLICY, normalizePolicy } from "../src/config";
import { actionName, officialArgs, runOfficial, type Runtime } from "../src/official-dispatch";
import {
  actions,
  describe as contract,
  domainNames,
  domainSchema,
  domainTools,
  domains,
  stockTools,
  type Field,
  type StockTool,
} from "../src/official-contract";
import type { BlockRecord, KernelApiClient } from "../src/kernel-api";

const box = "20261221000000-aaaaaaa",
  doc = "20261221000000-bbbbbbb",
  hidden = "20261221000000-ccccccc";
function sample(field: Field): unknown {
  if (field.enum) return field.enum[0];
  if (field.type === "object")
    return Object.fromEntries(Object.entries(field.properties ?? {}).map(([k, v]) => [k, sample(v)]));
  if (field.type === "array") return field.items ? [sample(field.items)] : [];
  if (field.type === "boolean") return false;
  if (field.type === "integer" || field.type === "number") return 1;
  return "sample";
}
function mock() {
  const policy = clonePolicy(DEFAULT_POLICY);
  policy.access.selectedNotebookIds = [box];
  const snapshots = new Map<string, string>();
  const source = {
    id: doc,
    root_id: doc,
    box,
    path: "/" + doc + ".sy",
    content: "Allowed",
    type: "d",
    updated: "1",
  } as BlockRecord;
  const fetch = vi.fn(async (_path: string, init: kernel.IRequestInit) => {
    const { params } = JSON.parse(String(init.body));
    return {
      ok: true,
      json: async () => ({ id: 1, result: { content: [{ type: "text", text: params.name }] } }),
    };
  });
  const client = {
    listNotebooks: async () => [
      { id: box, name: "Allowed" },
      { id: hidden, name: "SECRET" },
    ],
    getBlock: async (id: string) => ({ ...source, id, root_id: doc, box: id === hidden ? hidden : box }),
    getBlockAttrs: async () => ({ "custom-key": "approved" }),
    post: async (_path: string, body: Record<string, unknown>) => ({
      id: body.id,
      kramdown: source.content,
    }),
  } as unknown as KernelApiClient;
  const runtime: Runtime = {
    policy,
    version: "3.9.0",
    api: { client: { fetch } } as unknown as kernel.ISiyuan,
    client,
    check(op, preview) {
      if (policy.operations[op] === "deny") throw Error("denied");
    },
    save(fingerprint) {
      snapshots.set("once", fingerprint);
      return { token: "once", expiresAt: 9999999999999 };
    },
    consume(token) {
      const v = snapshots.get(token);
      if (!v) throw Error("expired");
      snapshots.delete(token);
      return v;
    },
  };
  return { policy, source, runtime, fetch };
}
function tool(name: string): StockTool {
  return stockTools("3.9.0").find((t) => t.name === name)!;
}

describe.each([
  ["3.8.12", 177, 219],
  ["3.9.0", 182, 223],
] as const)("official %s", (version, total, fields) => {
  const catalog = stockTools(version);
  it("has an explicit policy and version-specific input schema for each domain", () => {
    expect(catalog.map((t) => t.name).sort()).toEqual(domainNames);
    expect(domainTools).toHaveLength(32);
    expect(catalog.reduce((sum, t) => sum + actions(t).length, 0)).toBe(total);
    expect(catalog.reduce((sum, t) => sum + Object.keys(t.inputSchema.properties).length, 0)).toBe(
      fields,
    );
    for (const t of catalog) {
      const schema = domainSchema(t);
      for (const [key, field] of Object.entries(t.inputSchema.properties))
        expect(schema.inputSchema.properties?.[key]).toMatchObject(field);
      expect(schema.inputSchema.required).toEqual(t.inputSchema.required);
    }
  });
  for (const t of catalog)
    for (const a of actions(t)) {
      it(`${t.name}.${a} forwards only this version's documented parameters`, () => {
        const spec = contract(t, a);
        expect(spec.returns).toBeTruthy();
        expect(spec.failure).toBeTruthy();
        expect(spec.permission in DEFAULT_POLICY.operations).toBe(true);
        const input: Record<string, unknown> = Object.fromEntries(
          Object.entries(spec.fields).map(([k, f]) => [k, sample(f)]),
        );
        if ("parentID" in input && "path" in input && ["document", "inbox"].includes(t.name))
          delete input.path;
        if (a !== "direct") input.action = a;
        const request = {
          ...input,
          confirmed: true,
          allowExternal: true,
          wholeWorkspace: true,
          previewToken: "not-forwarded",
        };
        expect(actionName(t, request)).toBe(a);
        expect(officialArgs(t, a, request)).toEqual(input);
        expect(() => officialArgs(t, a, { ...request, mcpServer: "not-allowed" })).toThrow();
        for (const k of domains[t.name]!.operations[a]!.required) {
          const copy: Record<string, unknown> = { ...input };
          delete copy[k];
          expect(() => officialArgs(t, a, copy)).toThrow();
        }
        if (t.name === "database" && a === "render" && version === "3.8.12")
          expect(spec.fields.nested).toBeUndefined();
      });
    }
});

describe("official policy and call contracts", () => {
  it("rejects unknown names, non-integer search modes and unauthorized actions", async () => {
    const { runtime, fetch } = mock();
    expect(actionName(tool("http_request"), {})).toBe("get");
    expect(actionName(tool("attr"), { action: "upgrade" })).toBeUndefined();
    expect(() => officialArgs(tool("search"), "fulltext", { query: "x", method: 2.5 })).toThrow();
    await expect(
      runOfficial(runtime, tool("search"), "fulltext", { query: "x", method: 2 }),
    ).rejects.toThrow();
    await expect(
      runOfficial(runtime, tool("attr"), "set", { id: doc, attrs: { a: "b" } }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("filters notebook discovery and denies mixed batches and global operations before dispatch", async () => {
    const { runtime, fetch, policy } = mock();
    const listed = await runOfficial(runtime, tool("notebook"), "list", {});
    expect(JSON.stringify(listed)).not.toContain("SECRET");
    await expect(
      runOfficial(runtime, tool("attr"), "batch-get", { ids: doc + "," + hidden }),
    ).rejects.toThrow();
    policy.officialActions = ["notebook.random_icon", "file.list", "workspace.info", "sync.upload"];
    for (const [name, a, args] of [
      ["file", "list", { path: "temp" }],
      ["notebook", "random_icon", {}],
      ["workspace", "info", {}],
      ["sync", "upload", {}],
    ] as const)
      await expect(
        runOfficial(runtime, tool(name), a, { ...args, confirmed: true, wholeWorkspace: true }),
      ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps the original search result scope when not specifying notebooks", async () => {
    const { runtime, fetch } = mock();
    await runOfficial(runtime, tool("search"), "fulltext", {
      query: "exact",
      type: "heading",
      method: 3,
    });
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/mcp");
    expect(JSON.parse(String(init.body)).params.arguments).toEqual({
      action: "fulltext",
      query: "exact",
      type: "heading",
      method: 3,
      notebook: box,
    });
  });
  it("binds request, policy and source to a consumed one-time approval", async () => {
    const { runtime, fetch, policy, source } = mock();
    policy.officialActions = ["attr.set"];
    const args = { id: doc, attrs: { "custom-key": "approved" } };
    const apply = { ...args, confirmed: true, previewToken: "once" };
    const execute = (input: Record<string, unknown>) => runOfficial(runtime, tool("attr"), "set", input);
    await execute(args);
    source.content = "new source";
    await expect(execute(apply)).rejects.toThrow();
    await execute(args);
    await expect(execute({ ...apply, attrs: { "custom-key": "different" } })).rejects.toThrow();
    await execute(args);
    policy.safety.blockEdit.defaultConfirm = false;
    await expect(execute(apply)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await execute(args);
    expect(await execute(apply)).toMatchObject({
      readback: "fields_checked",
      verifiedFields: ["attributes"],
    });
    await expect(execute(apply)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("does not turn invalid or duplicated grant strings into broader permissions", () => {
    const p = normalizePolicy({
      officialActions: ["*", "file.*", "attr.set", "attr.set", "constructor.set", "bad", 1, "file.list"],
    });
    expect(p.officialActions).toEqual(["attr.set", "file.list"]);
    expect(normalizePolicy({}).officialActions).toEqual([]);
  });
});
