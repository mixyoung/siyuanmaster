// No writes, no note bodies. Compare stock and published schemas against
// the captured baselines and query each domain's own contract.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertLoopbackUrl, buildAgentCapabilityToolName, runMcpSmoke } from "./mcp-smoke.mjs";
const snapshots = JSON.parse(
  await readFile(new URL("../catalog/official-schemas.json", import.meta.url), "utf8"),
);

export function shape(value) {
  return JSON.parse(JSON.stringify(value, (k, v) => (k === "description" ? undefined : v)));
}
export function checkShape(stock, plugin) {
  const mismatch = [];
  for (const [key, field] of Object.entries(stock.inputSchema.properties)) {
    const actual = plugin.inputSchema.properties?.[key];
    if (!actual || !isDeepStrictEqual(shape(field), shape(actual))) mismatch.push(key);
  }
  if (!isDeepStrictEqual(stock.inputSchema.required ?? [], plugin.inputSchema.required ?? []))
    mismatch.push("required");
  return mismatch;
}

export async function compareHost({ list, call }) {
  const published = await list();
  const policy = await call("get_policy", {});
  const nb = await call("list_accessible_notebooks", {});
  if (nb?.ok !== true) throw new Error("Notebook policy unavailable");
  const version = policy.capabilities?.officialDomains?.kernel;
  const baseline = snapshots[version];
  if (!baseline) throw new Error("No matching release baseline");
  const index = new Map(published.map((t) => [t.name, t]));
  const missing = [],
    different = [];
  let operations = 0,
    fields = 0;
  for (const tool of baseline) {
    const native = index.get(tool.name);
    const wrapper = index.get(buildAgentCapabilityToolName("siyuanmaster", "official_" + tool.name));
    if (!native || !wrapper) {
      missing.push(tool.name);
      continue;
    }
    if (
      !isDeepStrictEqual(shape(native.inputSchema), tool.inputSchema) ||
      !isDeepStrictEqual(native.outputSchema ? shape(native.outputSchema) : undefined, tool.outputSchema)
    )
      different.push({ tool: tool.name, kind: "stock schema drift" });
    for (const [kind, actual] of [
      ["native", native],
      ["plugin", wrapper],
    ]) {
      const diff = checkShape(tool, actual);
      if (diff.length) different.push({ tool: tool.name, kind, fields: diff });
    }
    const expected = tool.inputSchema.properties.action?.enum ?? ["direct"];
    const guide = await call("operation_guide", { domain: tool.name });
    if (
      !guide.ok ||
      !guide.result.nativeExposed ||
      !isDeepStrictEqual(
        expected,
        guide.result.operations.map((o) => o.action),
      )
    )
      different.push({ tool: tool.name, kind: "guide" });
    operations += expected.length;
    fields += Object.keys(tool.inputSchema.properties).length;
  }
  const unknown = published
    .filter((t) => !t.name.startsWith("plugin__") && !baseline.some((b) => b.name === t.name))
    .map((t) => t.name);
  return {
    version,
    groups: baseline.length,
    operations,
    fields,
    missing,
    different,
    unknown,
    matched: missing.length + different.length + unknown.length === 0,
  };
}

export async function verifyOfficial(url, token) {
  const base = assertLoopbackUrl(url).toString();
  const summary = await runMcpSmoke({ url: base, token, log: () => {}, readSmoke: true });
  const version = "2026-07-28";
  const rpc = async (method, params) => {
    const response = await fetch(base, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: "Token " + token,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": version,
        "MCP-Method": method,
        ...(params.name ? { "MCP-Name": params.name } : {}),
      },
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/clientInfo": { name: "siyuanmaster-audit", version: "1" },
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    if (!response.ok) throw new Error("MCP HTTP " + response.status);
    const value = await response.json();
    if (value.error || value.result?.isError) throw new Error("MCP contract check failed");
    return value.result;
  };
  const result = await compareHost({
    list: async () => {
      const all = [];
      let cursor;
      do {
        const r = await rpc("tools/list", { cursor });
        all.push(...r.tools);
        cursor = r.nextCursor;
      } while (cursor);
      return all;
    },
    call: async (tool, args) => {
      const r = await rpc("tools/call", {
        name: buildAgentCapabilityToolName("siyuanmaster", tool),
        arguments: args,
      });
      return r.structuredContent ?? JSON.parse(r.content[0].text);
    },
  });
  return { ...result, pluginTools: summary.catalog.actual };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await verifyOfficial(
    process.argv.slice(2).find(arg=>arg!=="--") ?? "http://127.0.0.1:6806/mcp",
    process.env.SIYUAN_API_TOKEN,
  );
  console.log(JSON.stringify(result, null, 2));
  if (!result.matched) process.exitCode = 1;
}
