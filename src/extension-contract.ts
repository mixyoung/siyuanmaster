import type * as kernel from "siyuan/kernel";
import type { BlockRecord, KernelApiClient } from "./kernel-api";
import type { ControlledOperation } from "./policy-engine";
import { PRODUCT_VERSION } from "./generated/capabilities";
import { domainNames } from "./official-contract";
import { computeContentHash } from "./write-transaction";
import { requireInput, unavailable, changed } from "./native-reads";

export type Args = Record<string, unknown>;
export type Extension = {
  api: kernel.ISiyuan;
  client: KernelApiClient;
  doc: BlockRecord;
  allowed: string[];
  whole: boolean;
  write: boolean;
  params: Args;
  op: string;
  check(...permissions: ControlledOperation[]): void;
  recheck(): Promise<void>;
};
export interface Plan {
  state: unknown;
  impact: Args;
  run(): Promise<Args>;
}
export type Prepared = { read: Args } | Plan;

export class ExtensionFailure extends Error {
  constructor(
    readonly code:
      | "operation_denied"
      | "verification_failed"
      | "outcome_unknown"
      | "capability_unavailable",
    message: string,
  ) {
    super(message);
  }
}
export function deny(message: string): never {
  throw new ExtensionFailure("operation_denied", message);
}
export function verified(test: unknown): asserts test {
  if (!test)
    throw new ExtensionFailure(
      "verification_failed",
      "Result not verified. Inspect the target; do not auto-retry",
    );
}
export function object(value: unknown): Args {
  requireInput(value && typeof value === "object" && !Array.isArray(value), "An object is required");
  return value as Args;
}
export function only(args: Args, fields: readonly string[]) {
  requireInput(
    Object.keys(args).every((k) => fields.includes(k)),
    "Unexpected operation parameter",
  );
}
export function params(ctx: Extension, ...keys: string[]) {
  only(ctx.params, ["operation", ...keys]);
  return ctx.params;
}
export function str(value: unknown, max = 256, empty = false): string {
  requireInput(
    typeof value === "string" && value.length <= max && (empty || value.trim()) && !value.includes("\0"),
    "Invalid text parameter or length",
  );
  return value;
}
export function integer(value: unknown, from: number, to: number, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  requireInput(
    typeof value === "number" && Number.isSafeInteger(value) && value >= from && value <= to,
    "Invalid numeric parameter",
  );
  return value;
}
export function list<T>(value: unknown, max: number, parse: (v: unknown) => T, min = 1): T[] {
  requireInput(
    Array.isArray(value) && value.length >= min && value.length <= max,
    "Invalid collection size",
  );
  return value.map((v) => parse(v));
}
export function digest(value: unknown) {
  return computeContentHash(
    JSON.stringify(value, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  );
}
export function stableId(value: unknown) {
  const id = str(value, 96);
  requireInput(/^[a-zA-Z0-9_-]+$/.test(id), "Invalid identifier");
  return id;
}
export function requireWorkspace(ctx: Extension) {
  if (!ctx.whole)
    deny("This operation affects the workspace and cannot run under a partial notebook policy");
  ctx.check("export");
}

// Closed internal adapter. Only call sites below the controlled tool boundary
// can construct these requests. No URL, headers or credentials in caller input.
export type NativeName = "database" | "image" | "pdf" | "sync" | "template";
const protocol = "2026-07-28";
const requestMeta = {
  "io.modelcontextprotocol/protocolVersion":protocol,
  "io.modelcontextprotocol/clientCapabilities":{},
  "io.modelcontextprotocol/clientInfo":{name:"siyuanmaster",version:PRODUCT_VERSION},
};

export async function exposedStockTools(api:kernel.ISiyuan) {
  const result=new Map<string,{inputSchema:{properties:Record<string,{description?:string;enum?:string[]}>};outputSchema?:unknown}>();
  let cursor:string|undefined;
  do {
    const res=await api.client.fetch("/mcp",{method:"POST",
      headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",
        "MCP-Protocol-Version":protocol,"MCP-Method":"tools/list"},
      body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{_meta:requestMeta,cursor}}),
    });
    if(!res.ok)unavailable();
    const response=await res.json();
    if(!Array.isArray(response?.result?.tools))unavailable();
    for(const item of response.result.tools)if(domainNames.includes(item.name))result.set(item.name,item);
    const next=response.result.nextCursor;
    if(next && cursor===next)unavailable();
    cursor=next;
  }while(cursor);
  return result;
}

export async function native(
  ctx: Extension,
  name: NativeName,
  action: string,
  args: Args,
  mutation = false,
) {
  await ctx.recheck();
  const result = await callStockTool(ctx.api,name,{ ...args, action },mutation);
  const text = result.content?.find((c: Args) => c.type === "text")?.text;
  if (name === "sync" || name === "template") return { message: str(text, 2048) };
  const payload = object(result.structuredContent ?? JSON.parse(text));
  if (name !== "database") return payload;
  if (payload.action !== action) changed();
  return object(payload.data);
}

// Only the local, version-checked domain dispatcher and the controlled
// business paths above can reach the host transport.
export async function callStockTool(api:kernel.ISiyuan,name:string,args:Args,mutation:boolean) {
  if(!domainNames.includes(name))deny("Unknown native tool");
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      _meta: requestMeta,
    },
  };
  const response = await api.client.fetch("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocol,
      "MCP-Method": "tools/call",
      "MCP-Name": name,
    },
    body: JSON.stringify(request),
  });
  const envelope = await response.json();
  if (
    !response.ok ||
    envelope?.id !== 1 ||
    envelope?.error ||
    !envelope?.result ||
    envelope.result.isError
  ) {
    if (mutation)
      throw new ExtensionFailure(
        "outcome_unknown",
        "Native write unconfirmed. Check the target before retrying",
      );
    unavailable();
  }
  const {content,structuredContent}=envelope.result;
  return {content,structuredContent};
}

export async function waitReadback<T>(read: () => Promise<T>, valid: (value: T) => boolean) {
  for (let i = 0; i < 15; i++) {
    const observation = await read();
    if (valid(observation)) return observation;
    if (i < 14) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new ExtensionFailure("verification_failed", "Index did not converge. Do not repeat the write");
}
