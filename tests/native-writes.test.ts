import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type * as kernel from "siyuan/kernel";
import { KernelApiClient, type BlockRecord } from "../src/kernel-api";
import { attachmentName, attachmentPayload, movedParagraphMatches, uploadAttachment } from "../src/native-writes";

const id = "20261220000000-doc0001";
const doc = {id} as BlockRecord;
const blob = Buffer.from("测试\x00附件");
const attachment = {
  fileName: "证据.txt", base64: blob.toString("base64"),
  expectedFileHash: createHash("sha256").update(blob).digest("hex"),
};

describe("scoped byte upload", () => {
  it("accepts Unicode letters and numbers, counting code points rather than UTF-16 units", () => {
    for (const name of ["PL.txt", "附件-１２_三 Ⅳ.md", "A_é-Ω９.JPG", "𠮷".repeat(96) + ".png"]) {
      expect(attachmentName(name)).toBe(name);
    }
    for (const name of ["𠮷".repeat(97) + ".png", "图🖼.png", ".txt", "a.md\n", "a.b.txt", "a%2Fb.txt"]) {
      expect(() => attachmentName(name)).toThrow();
    }
  });

  it("rejects malformed upload receipts before readback and never retries the POST", async () => {
    for (const path of ["assets/x/y.txt", "assets/../x.txt", "assets/x%2fy.txt", "assets/x.txt?abc",
        "assets/x.html", "assets/" + "x".repeat(121) + ".txt", "ASSETS/file.txt"]) {
      const fetch = vi.fn().mockResolvedValue({
        ok:true, json: async () => ({code:0,data:{succMap:{[attachment.fileName]:path}}}),
      });
      await expect(uploadAttachment({client:{fetch}} as unknown as kernel.ISiyuan, doc, attachmentPayload(attachment)))
        .rejects.toMatchObject({code:"outcome_unknown", message:expect.stringContaining("receipt path")});
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("distinguishes a missing mapping from a read failure after a successful upload", async () => {
    for (const [mapping,stage] of [[{}, "missing file mapping"], [{[attachment.fileName]:"assets/PL-" + id + ".txt"}, "readback"]] as const) {
      const fetch = vi.fn().mockResolvedValueOnce({
        ok:true, json:async()=>({code:0,data:{succMap:mapping}}),
      }).mockRejectedValueOnce(new Error("private response"));
      await expect(uploadAttachment({client:{fetch}} as unknown as kernel.ISiyuan,doc,attachmentPayload(attachment)))
        .rejects.toMatchObject({code:"outcome_unknown",message:expect.stringContaining(stage)});
      expect(fetch.mock.calls.filter(([,options])=>options.method==="POST")).toHaveLength(1);
    }
  });

  it("rejects paths, active HTML, oversized or malformed payloads and mismatched hashes", () => {
    for (const patch of [
      {fileName:"../file.txt"},{fileName:"report.html"},{fileName:"C:\\file.txt"},{fileName:"content\nheader.txt"},
      {base64:""},{base64:"A*=="},{base64:"A".repeat(699056)},{base64:"QR=="},{expectedFileHash:"0".repeat(64)},
    ]) expect(() => attachmentPayload({...attachment,...patch})).toThrow();
  });

  it("posts the original bytes once and verifies the exact server path and readback", async () => {
    const path = `assets/证据-${id}.txt`;
    const send = vi.fn(async (url:string, options:kernel.IRequestInit) => {
      if (options.method === "POST") {
        expect(url).toBe("/api/asset/upload");
        const body=Buffer.from(options.body as ArrayBuffer);
        expect(body.includes(blob)).toBe(true);
        expect(body.toString()).toContain('name="id"');
        expect(body.toString()).toContain(doc.id);
        return {ok:true,json:async()=>({code:0,data:{succMap:{[attachment.fileName]:path}}})};
      }
      expect(url).toBe(`/assets/${encodeURIComponent(path.slice(7))}`);
      return {ok:true,arrayBuffer:async()=>Uint8Array.from(blob).buffer};
    });
    const response=await uploadAttachment({client:{fetch:send}} as unknown as kernel.ISiyuan,doc,attachmentPayload(attachment));
    expect(response).toMatchObject({verified:true,sha256:attachment.expectedFileHash,linkInserted:false,assetPath:path});
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not retry or fetch a server-supplied non-asset path after write", async () => {
    for (const path of ["../unrelated", "assets/evidence.txt"]) {
      const send=vi.fn().mockResolvedValueOnce({ok:true,json:async()=>({
        code:0,data:{succMap:{[attachment.fileName]:path}},
      })}).mockResolvedValueOnce({ok:true,arrayBuffer:async()=>new ArrayBuffer(0)});
      await expect(uploadAttachment({client:{fetch:send}} as unknown as kernel.ISiyuan,doc,attachmentPayload(attachment)))
        .rejects.toMatchObject({code:path.startsWith("assets/") ? "verification_failed" : "outcome_unknown"});
      expect(send.mock.calls.filter(([,options])=>options.method==="POST")).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(path.startsWith("assets/") ? 2 : 1);
    }
  });
});

it("ignores only the timestamp in the moved paragraph's own final attributes",()=>{
  const raw=`body\n{: id="${id}" updated="20261220120000" foo="a"}`;
  const newer=raw.replace("120000","140000");
  expect(movedParagraphMatches(raw,newer,id)).toBe(true);
  for (const changed of [newer.replace("body","BODY"),newer.replace('foo="a"','foo="b"'),newer.replace(id,"wrong")]) {
    expect(movedParagraphMatches(raw,changed,id)).toBe(false);
  }
});

it("prevents reference footnote expansion and reads raw stored markup for query and database blocks",async()=>{
  const client = new KernelApiClient({} as kernel.ISiyuan);
  client.sql = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{id}]);
  const post = vi.fn().mockResolvedValueOnce({hPath:"/test",content:"[anchor]"})
    .mockResolvedValueOnce({id,kramdown:"stored markup"});
  client.post=post;
  await client.exportMarkdown(id);
  expect(post).toHaveBeenCalledWith("/api/export/exportMdContent",expect.objectContaining({refMode:2,embedMode:0}));
  expect(await client.exportMarkdown(id)).toMatchObject({content:"stored markup",format:"source_kramdown"});
  expect(post.mock.calls[1]?.[0]).toBe("/api/block/getBlockKramdown");
});
