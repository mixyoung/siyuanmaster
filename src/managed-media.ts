import { attachmentName, attachmentPayload, NativeWriteError, uploadAttachment } from "./native-writes";
import { computeBytesHash } from "./write-transaction";
import { changed, exactId, requireInput } from "./native-reads";
import {
  deny,
  ExtensionFailure,
  integer,
  list,
  native,
  object,
  only,
  params,
  str,
  verified,
  requireWorkspace,
  type Extension,
  type Prepared,
} from "./extension-contract";
import { escapeSqlLiteral } from "./kernel-api";

const sizeLimit = 16 * 1024 * 1024;
const binaryPage = 48 * 1024;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(body: Uint8Array) {
  let output = "";
  for (let i = 0; i < body.length; i += 3) {
    const word = (body[i]! << 16) | ((body[i + 1] ?? 0) << 8) | (body[i + 2] ?? 0);
    output +=
      alphabet[word >>> 18]! +
      alphabet[(word >>> 12) & 63]! +
      (i + 1 < body.length ? alphabet[(word >>> 6) & 63] : "=") +
      (i + 2 < body.length ? alphabet[word & 63] : "=");
  }
  return output;
}
function filePath(value: unknown) {
  const path = str(value, 512);
  requireInput(
    /^assets\/[^\/\\:%?#\x00-\x1f]+-\d{14}-[a-z0-9]{7}\.[a-z0-9]{1,16}$/i.test(path),
    "Use a canonical referenced asset path",
  );
  return path;
}
async function referenced(ctx: Extension, path: string) {
  const refs = await ctx.client.sql<{ id: string }>(`SELECT a.id FROM assets a JOIN blocks b
    ON b.id=a.block_id AND b.root_id=a.root_id AND a.box=b.box
    WHERE a.box='${exactId(ctx.doc.box)}' AND a.root_id='${exactId(ctx.doc.id)}'
      AND a.path='${escapeSqlLiteral(path)}' LIMIT 1`);
  if (!refs[0]) deny("Asset is not referenced by this document");
}
async function bytes(ctx: Extension, path: string) {
  const response = await ctx.api.client.fetch(`/assets/${encodeURIComponent(filePath(path).slice(7))}`, {
    method: "GET",
  });
  requireInput(response.ok, "Asset unavailable");
  const result = new Uint8Array(await response.arrayBuffer());
  requireInput(result.length > 0 && result.length <= 64 * 1024 * 1024, "Asset must be 1 byte to 64 MiB");
  return result;
}
async function artifact(ctx: Extension, raw: unknown) {
  const item = object(raw);
  verified(item.documentId === ctx.doc.id);
  const path = filePath(item.path);
  const data = await bytes(ctx, path);
  return { path, byteLength: data.length, sha256: computeBytesHash(data) };
}

type Upload = {
  parts: Uint8Array[];
  length: number;
  expires: number;
  hash: string;
  name: string;
  owner: string;
};
export class UploadStore {
  private active = new Map<string, Upload>();
  clear() {
    this.active.clear();
  }
  async prepare(ctx: Extension): Promise<Prepared> {
    const { doc, op } = ctx;
    const owner = doc.box + "/" + doc.id;
    const now = Date.now();
    for (const [k, v] of this.active) if (v.expires <= now) this.active.delete(k);
    const p = params(
      ctx,
      "uploadId",
      ...(op === "part" ? ["offset", "fileName", "base64", "expectedFileHash", "sha256"] : []),
    );
    const id = str(p.uploadId, 64);
    requireInput(/^[a-zA-Z0-9_-]{12,64}$/.test(id), "Use a unique uploadId of 12 to 64 safe characters");
    const active = this.active.get(id);
    if (active && active.owner !== owner) deny("Upload is unavailable");
    const state = active
      ? { hash: active.hash, length: active.length, owner, expires: active.expires }
      : null;
    const impact = { uploadId: id, byteLength: active?.length ?? 0 };
    if (!ctx.write) {
      requireInput(op === "status" && active, "Unknown upload");
      return { read: { ...impact, expires: active.expires } };
    }
    ctx.check("append");
    if (op === "part") {
      const chunk = attachmentPayload(p);
      const hash = str(p.sha256, 64);
      const offset = integer(p.offset, 0, sizeLimit - 1);
      const session = active ?? {
        parts: [],
        length: 0,
        owner,
        name: chunk.name,
        hash,
        expires: now + 15 * 60_000,
      };
      requireInput(
        /^[0-9a-f]{64}$/.test(hash) &&
          hash === session.hash &&
          chunk.name === session.name &&
          offset === session.length,
        "File, hash or byte offset mismatch",
      );
      requireInput(
        (active || this.active.size < 2) &&
          session.length + chunk.bytes.length <= sizeLimit &&
          session.parts.length < 128,
        "Staging capacity exceeded",
      );
      return {
        state,
        impact: { ...impact, partBytes: chunk.bytes.length },
        run: async () => {
          if (this.active.get(id) !== active || session.length !== offset) changed();
          session.parts.push(chunk.bytes);
          session.length += chunk.bytes.length;
          this.active.set(id, session);
          return {
            uploadId: id,
            nextOffset: session.length,
            expires: session.expires,
            staged: true,
            fileWritten: false,
          };
        },
      };
    }
    requireInput(
      active && (op === "finish" || op === "abort"),
      "Unknown upload operation or expired session",
    );
    if (op === "abort") return { state, impact, run: async () => ({ aborted: this.active.delete(id) }) };
    const body = new Uint8Array(active.length);
    let n = 0;
    for (const part of active.parts) {
      body.set(part, n);
      n += part.length;
    }
    requireInput(computeBytesHash(body) === active.hash, "Full file digest mismatch; do not finalize");
    return {
      state,
      impact: { ...impact, fileName: active.name },
      run: async () => {
        if (this.active.get(id) !== active || active.length !== n || !this.active.delete(id)) changed();
        try {
          return await uploadAttachment(ctx.api, doc, {
            name: attachmentName(active.name),
            bytes: body,
            sha256: active.hash,
          });
        } catch (error) {
          if (error instanceof NativeWriteError &&
              (error.code === "outcome_unknown" || error.code === "verification_failed")) {
            throw new ExtensionFailure(error.code, error.message);
          }
          throw error;
        }
      },
    };
  }
}

export async function media(ctx: Extension, action: string, uploads: UploadStore): Promise<Prepared> {
  const { doc, op, write } = ctx;
  if (action === "attachment") {
    if ((!write && op === "unused") || (write && op === "clean")) {
      requireWorkspace(ctx);
      const unused = async () => {
        const entries = await ctx.client.post<Array<{ item: string }> | null>(
          "/api/asset/getUnusedAssets",
          {},
        );
        return (entries ?? [])
          .map((row) => row.item)
          .filter((p) => typeof p === "string" && p.startsWith("assets/"))
          .sort();
      };
      const paths = await unused();
      if (!write) {
        const offset = integer(params(ctx, "offset").offset, 0, 1000000, 0);
        return {
          read: {
            paths: paths.slice(offset, offset + 50),
            nextOffset: paths.length > offset + 50 ? offset + 50 : null,
          },
        };
      }
      ctx.check("delete");
      const path = filePath(params(ctx, "path").path);
      requireInput(paths.includes(path), "Select one currently unused attachment");
      const content = await bytes(ctx, path);
      return {
        state: computeBytesHash(content),
        impact: { path, byteLength: content.length, removesFile: true },
        run: async () => {
          await ctx.client.post("/api/asset/removeUnusedAsset", { path });
          verified(!(await unused()).includes(path));
          return { path, verified: true };
        },
      };
    }
    if (write || op === "status") return uploads.prepare(ctx);
    requireInput(op === "read" || op === "stat", "Choose read, stat or status");
    const p = params(ctx, "path", "offset", "sha256");
    const path = filePath(p.path);
    await referenced(ctx, path);
    const data = await bytes(ctx, path);
    await referenced(ctx, path);
    const sha256 = computeBytesHash(data);
    const offset = integer(p.offset, 0, data.length - 1, 0);
    if ((offset || p.sha256 !== undefined) && p.sha256 !== sha256) changed();
    return {
      read: {
        path,
        byteLength: data.length,
        sha256,
        ...(op === "stat"
          ? {}
          : {
              base64: base64(data.subarray(offset, offset + binaryPage)),
              offset,
              nextOffset: offset + binaryPage < data.length ? offset + binaryPage : null,
            }),
      },
    };
  }
  const documentID = doc.id;
  if (action === "image") {
    if (write) {
      ctx.check("append", "export");
      const p = params(ctx, "prompt", "size", "quality", "outputFormat", "allowExternal");
      requireInput(
        op === "generate" && p.allowExternal === true,
        "Image generation requires explicit provider and cost consent",
      );
      const args = {
        documentID,
        prompt: str(p.prompt, 4000),
        size: str(p.size ?? "1024x1024", 40),
        quality: str(p.quality ?? "auto", 24),
        outputFormat: str(p.outputFormat ?? "png", 12),
      };
      requireInput(["png", "jpeg", "webp"].includes(args.outputFormat), "Unsupported image format");
      return {
        state: documentID,
        impact: { externalProvider: true, mayIncurCost: true, size: args.size },
        run: async () => {
          const result = await native(ctx, "image", "generate", args, true);
          return { asset: await artifact(ctx, result.artifact), verified: true, linkInserted: false };
        },
      };
    }
    if (op === "list") {
      params(ctx);
      const data = await native(ctx, "image", "list", { documentID });
      if (data.documentId !== doc.id) changed();
      const images = list(data.images, 2000, (x) => filePath(object(x).path), 0);
      return { read: { images } };
    }
    if (op === "ocr") {
      const path = filePath(params(ctx, "path").path);
      requireInput(/\.(gif|png|jpe?g|webp|bmp)$/i.test(path), "Choose a referenced raster image");
      await referenced(ctx, path);
      const result = await ctx.client.post<{ text: string; failed?: boolean }>(
        "/api/asset/getImageOCRText",
        { path },
      );
      await referenced(ctx, path);
      return {
        read: {
          path,
          text: result.text.slice(0, 50000),
          truncated: result.text.length > 50000,
          failed: result.failed === true,
          cachedTextAvailable: Boolean(result.text),
        },
      };
    }
    requireInput(op === "analyze", "Choose list or analyze");
    const p = params(ctx, "path", "detail");
    const assetPath = filePath(p.path);
    await referenced(ctx, assetPath);
    const info = await native(ctx, "image", "analyze", {
      documentID,
      assetPath,
      detail: str(p.detail ?? "auto", 20),
    });
    const data = await bytes(ctx, assetPath);
    await referenced(ctx, assetPath);
    return {
      read: {
        path: assetPath,
        width: info.width,
        height: info.height,
        sha256: computeBytesHash(data),
        byteLength: data.length,
        base64: data.length <= binaryPage ? base64(data) : undefined,
        continuation: data.length > binaryPage ? "attachment.read" : undefined,
        analysisRequired: true,
      },
    };
  }
  const p = params(
    ctx,
    "path",
    "revision",
    ...(write ? ["images"] : op === "list" ? ["pages", "offset", "limit"] : ["page", "object"]),
  );
  const path = filePath(p.path);
  requireInput(path.toLowerCase().endsWith(".pdf"), "Choose a PDF");
  await referenced(ctx, path);
  const source = { documentID, path };
  if (op === "list" && !write) {
    if (p.offset)
      requireInput(
        typeof p.revision === "string" && /^[a-f0-9]{64}$/.test(p.revision),
        "Continuation needs a PDF revision",
      );
    const args = {
      ...source,
      offset: integer(p.offset, 0, 10000, 0),
      limit: integer(p.limit, 1, 100, 20),
      ...(p.pages ? { pages: list(p.pages, 100, (v) => integer(v, 1, 100000)) } : {}),
      ...(p.revision ? { revision: str(p.revision, 64) } : {}),
    };
    const result = await native(ctx, "pdf", "list", args);
    await referenced(ctx, path);
    return {
      read: {
        revision: result.revision,
        pageCount: result.pageCount,
        total: result.total,
        images: result.images ?? [],
        offset: result.offset,
        hasMore: result.hasMore,
      },
    };
  }
  const revision = str(p.revision, 64);
  requireInput(/^[0-9a-f]{64}$/.test(revision), "Pass the PDF revision returned by list");
  if (!write) {
    requireInput(op === "preview", "Choose list or preview");
    const result = await native(ctx, "pdf", "preview", {
      ...source,
      revision,
      page: integer(p.page, 1, 100000),
      object: integer(p.object, 1, 10000000),
    });
    await referenced(ctx, path);
    return {
      read: {
        page: result.page,
        object: result.object,
        width: result.width,
        height: result.height,
        pageLink: `/assets/${encodeURIComponent(path.slice(7))}#page=${integer(result.page, 1, 100000)}`,
        imageBytesAttached: false,
        forImageBytes: "Use pdf.extract with approval",
      },
    };
  }
  ctx.check("append");
  requireInput(op === "extract", "Choose extract");
  const images = list(p.images, 20, (v) => {
    const img = object(v);
    only(img, ["page", "object"]);
    return { revision, page: integer(img.page, 1, 100000), object: integer(img.object, 1, 10000000) };
  });
  if (computeBytesHash(await bytes(ctx, path)) !== revision) changed();
  return {
    state: revision,
    impact: { path, images: images.length },
    run: async () => {
      const response = await native(
        ctx,
        "pdf",
        "extract",
        { ...source, id: documentID, images, revision },
        true,
      );
      const results = list(response.images, 20, object);
      verified(results.length === images.length);
      const saved = [];
      for (const item of results) {
        const file = await artifact(ctx, item.artifact);
        const preview = file.byteLength <= binaryPage ? base64(await bytes(ctx, file.path)) : undefined;
        saved.push({ ...file, page: item.page, object: item.object, base64: preview });
      }
      return { images: saved, verified: true, linkInserted: false };
    },
  };
}

// Export only the exact source and only into SiYuan's managed temporary
// export directory. Caller-controlled file system paths are never accepted.
export async function fileExport(ctx: Extension): Promise<Prepared> {
  const { op, doc, client } = ctx;
  ctx.check("export");
  params(ctx);
  requireInput(["docx", "md-zip", "sy"].includes(op), "Choose docx, md-zip or sy");
  const id = exactId(doc.id);
  const inspect = async () => {
    const unsafe = await client.sql<{ id: string }>(`SELECT b.id FROM blocks b WHERE b.root_id='${id}' AND
      (b.type IN ('av','query_embed','iframe','widget','html') OR EXISTS(SELECT 1 FROM refs r WHERE r.block_id=b.id))
      LIMIT 1`);
    if (unsafe.length) deny("Export requires a self-contained document");
    if (op !== "docx" && (await client.countDocumentTree(doc)) !== 1)
      deny("ZIP export requires a leaf document to avoid unreviewed child documents");
  };
  await inspect();
  return {
    state: doc.path,
    impact: { format: op, managedTemporaryFile: true },
    run: async () => {
      await inspect();
      let path: string;
      if (op === "docx") {
        const info = await client.post<{ workspaceDir: string }>("/api/system/getWorkspaceInfo", {});
        const directory =
          str(info.workspaceDir, 4096).replaceAll("\\", "/").replace(/\/$/, "") + "/temp/export";
        const result = await client.post<{ path: string }>("/api/export/exportDocx", {
          id,
          savePath: directory,
          removeAssets: true,
          merge: false,
        });
        const target = result.path.replaceAll("\\", "/");
        verified(target.startsWith(directory + "/"));
        path = "/export/" + target.slice(directory.length + 1);
      } else {
        const result = await client.post<{ zip: string }>(
          op === "sy" ? "/api/export/exportSY" : "/api/export/exportMd",
          { id, refMode: 2, embedMode: 0 },
        );
        path = decodeURIComponent(result.zip);
      }
      verified(/^\/export\/[^\/\\?#%]+\.(docx|zip)$/i.test(path));
      const url = `/export/${encodeURIComponent(path.slice(8))}` as const;
      const response = await ctx.api.client.fetch(url, { method: "GET" });
      verified(response.ok);
      const data = new Uint8Array(await response.arrayBuffer());
      verified(data.length > 22 && data[0] === 80 && data[1] === 75 && data[2] === 3 && data[3] === 4);
      return {
        format: op,
        downloadPath: url,
        byteLength: data.length,
        sha256: computeBytesHash(data),
        verifiedContainer: true,
      };
    },
  };
}
