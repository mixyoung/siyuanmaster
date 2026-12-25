import type * as kernel from "siyuan/kernel";
import type { BlockRecord, KernelApiClient } from "./kernel-api";
import { assertSiyuanId } from "./kernel-api";
import { letterNumberEdges } from "./generated/attachment-ranges";
import { normalizeEditBlockReadback } from "./edit-block";
import { computeBytesHash, encodeUtf8 } from "./write-transaction";

type WriteCode = "invalid_request" | "verification_failed" | "outcome_unknown" | "state_changed";
export class NativeWriteError extends Error {
  constructor(readonly code: WriteCode, message: string) { super(message); }
}

function invalid(message: string): never {
  throw new NativeWriteError("invalid_request", message);
}

function uncertain(operation: string): never {
  throw new NativeWriteError("outcome_unknown", `${operation} result unknown. Inspect the destination; do not auto-retry`);
}

function mismatch(operation: string): never {
  throw new NativeWriteError("verification_failed", `${operation} accepted but readback differs. Do not auto-retry`);
}

// SiYuan's Goja misreads Unicode property escapes inside regex classes.
// An odd number of boundaries at or below cp means it lies inside a range.
function letterOrNumber(cp: number): boolean {
  let lo = 0, hi = letterNumberEdges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (letterNumberEdges[mid] <= cp) lo = mid + 1;
    else hi = mid;
  }
  return lo % 2 === 1;
}

function validFileName(name: string, maxStem: number): boolean {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot > 2 * maxStem ||
      !/^(?:pdf|txt|md|png|jpe?g|gif|webp|docx|xlsx|csv)$/i.test(name.slice(dot + 1))) return false;
  let count = 0;
  for (const char of name.slice(0, dot)) {
    if (++count > maxStem) return false;
    if (char !== " " && char !== "-" && char !== "_" && !letterOrNumber(char.codePointAt(0)!)) return false;
  }
  return true;
}

export function attachmentName(name:unknown):string {
  if (typeof name !== "string" || !validFileName(name, 96)) {
    invalid("Use a simple attachment name with a supported extension; paths are not accepted");
  }
  return name;
}

export function attachmentPayload(input: Record<string, unknown>) {
  const name = attachmentName(input.fileName);
  const base64 = input.base64;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (typeof base64 !== "string" || !base64 || base64.length > 699052 ||
      base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) invalid("Invalid base64 or attachment over 512 KiB");
  const text = base64.replace(/=+$/, "");
  const size = Math.floor(text.length * 6 / 8);
  if (!size || size > 524288) invalid("Attachment must contain 1 to 524288 bytes");
  const bytes = new Uint8Array(size);
  let bits = 0, buffer = 0, pos = 0;
  for (const char of text) {
    buffer = (buffer << 6) | alphabet.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[pos++] = (buffer >>> bits) & 255;
    }
  }
  if (buffer & ((1 << bits) - 1)) invalid("Invalid base64 padding");
  const sha256 = computeBytesHash(bytes);
  if (input.expectedFileHash !== sha256) invalid("expectedFileHash must match the supplied file bytes");
  return {name, bytes, sha256};
}

export async function uploadAttachment(
  api: kernel.ISiyuan, doc: BlockRecord, file: ReturnType<typeof attachmentPayload>,
) {
  const boundary = "----SiYuanMaster" + file.sha256.slice(0, 24);
  const header = encodeUtf8(`--${boundary}\r\nContent-Disposition: form-data; name="id"\r\n\r\n${doc.id}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="file[]"; filename="${file.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = encodeUtf8(`\r\n--${boundary}--\r\n`);
  const bytes = new Uint8Array(header.length + file.bytes.length + tail.length);
  bytes.set(header);
  bytes.set(file.bytes,header.length);
  bytes.set(tail,header.length + file.bytes.length);
  let response;
  try {
    response = await api.client.fetch("/api/asset/upload",{
      method:"POST", headers:{"Content-Type":`multipart/form-data; boundary=${boundary}`}, body:bytes.buffer,
    });
  } catch { uncertain("Attachment upload transport"); }
  if (!response.ok) uncertain("Attachment upload HTTP response");
  let result;
  try {
    result = await response.json();
  } catch { uncertain("Attachment upload response decoding"); }
  if (result?.code !== 0) uncertain("Attachment upload kernel response");
  const path: unknown = result.data?.succMap?.[file.name];
  if (typeof path !== "string") uncertain("Attachment upload missing file mapping");
  if (!path.startsWith("assets/") || !validFileName(path.slice(7), 120)) {
    uncertain("Attachment upload receipt path validation");
  }
  let observed: Uint8Array;
  try {
    const readback = await api.client.fetch(`/assets/${encodeURIComponent(path.slice(7))}`,{method:"GET"});
    if (!readback.ok) uncertain("Attachment readback");
    observed = new Uint8Array(await readback.arrayBuffer());
  } catch { uncertain("Attachment readback"); }
  if (observed.length !== file.bytes.length || computeBytesHash(observed) !== file.sha256) mismatch("Attachment");
  return { assetPath:path, byteLength:observed.length, sha256:file.sha256, verified:true, linkInserted:false };
}

type Insert = "prepend" | "insert_before" | "insert_after" | "append_child";

// A real SiYuan move updates the final block attribute list's timestamp.
// Keep all body text, the block ID and every other attribute in the check.
export function movedParagraphMatches(before: string, after: string, id: string) {
  const withoutUpdate = (text: string) => text.replace(/\n\{: [^\r\n]*\}\n?$/, attrs =>
    attrs.includes(`id="${id}"`) ? attrs.replace(/ updated="\d{14}"/,"") : attrs);
  return withoutUpdate(before) === withoutUpdate(after);
}

export async function insertContent(
  client: KernelApiClient, doc: BlockRecord, action: Insert, anchor: string | undefined, markdown: string,
) {
  // Use the native transaction result as the source of the new ID. Never
  // approximate the target from a title, sort index or the last added block.
  const data = {dataType:"markdown",data:markdown};
  const target = action === "insert_before" ? {nextID:anchor} : action === "insert_after"
    ? {previousID:anchor} : {parentID:anchor ?? doc.id};
  const endpoint = action === "prepend" ? "/api/block/prependBlock" :
    action === "append_child" ? "/api/block/appendBlock" : "/api/block/insertBlock";
  let id: string;
  try {
    const response = await client.post<Array<{doOperations: Array<{id:string}>}>>(endpoint,{...data,...target});
    id = assertSiyuanId(response[0]?.doOperations?.[0]?.id,"inserted block");
  } catch { uncertain("Block insertion"); }
  try {
    const [original, children] = await Promise.all([
      client.getBlockKramdown(id),
      client.post<Array<{id:string}>>("/api/block/getChildBlocks",{id:action === "append_child" ? anchor : doc.id}),
    ]);
    const index = children.findIndex(row => row.id === id);
    const anchorIndex = children.findIndex(row => row.id === anchor);
    const placed = index >= 0 && (action === "prepend" ? index === 0 :
      action === "append_child" ? index === children.length - 1 :
      anchorIndex >= 0 && index === anchorIndex + (action === "insert_before" ? -1 : 1));
    if (!placed || normalizeEditBlockReadback(original, markdown, id) === null) mismatch(`Inserted block ${id}`);
    // The editor tree becomes visible before the SQL index. A subsequent
    // anchored operation needs both. Only retry the lookup, never the insert.
    const deadline = Date.now() + 5000;
    do {
      const rows = await client.sql<{box:string;root_id:string}>(`SELECT box,root_id FROM blocks
        WHERE id='${id}' LIMIT 1`);
      if (rows.length) {
        if (rows[0]?.box !== doc.box || rows[0]?.root_id !== doc.id) mismatch(`Inserted block ${id}`);
        return {blockId:id, verified:true, placementVerified:true};
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    uncertain(`Inserted block ${id} index`);
  } catch (error) {
    if (error instanceof NativeWriteError) throw error;
    uncertain(`Inserted block ${id}`);
  }
}
