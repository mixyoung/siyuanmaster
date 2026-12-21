import { changed, contentPage, exactId, requireInput, unavailable } from "./native-reads";
import {
  deny,
  digest,
  integer,
  native,
  object,
  params,
  requireWorkspace,
  str,
  verified,
  waitReadback,
  type Args,
  type Extension,
  type Prepared,
} from "./extension-contract";
import { computeContentHash } from "./write-transaction";

function templateSyntax(body: string) {
  // Resolve only local, deterministic substitutions. Do not hand arbitrary
  // functions (SQL, HTTP, environment, scripts) to a privileged renderer.
  const other = body.replace(
    /\.action\{(?:now \| date "[0-9 :/.-]{1,40}"|\.[\p{L}_][\p{L}\p{N}_]{0,39})\}/gu,
    "",
  );
  requireInput(
    !/\.action\s*\{|\{\{|\}\}/i.test(other),
    "Only simple variables and now | date are supported",
  );
}
async function render(ctx: Extension, body: string, variables: Args) {
  templateSyntax(body);
  const tokens = [...new Set(body.match(/\.action\{now \| date "[0-9 :/.-]{1,40}"\}/g) ?? [])];
  requireInput(tokens.length <= 10, "Too many date formats");
  const dates = await Promise.all(
    tokens.map((token) =>
      ctx.client.post<string>("/api/template/renderSprig", {
        template: "{{" + token.slice(8, -1) + "}}",
      }),
    ),
  );
  const rendered = body.replace(/\.action\{([^}]+)\}/g, (token, expr) => {
    if (expr === ".title") return ctx.doc.content;
    if (expr === ".id") return ctx.doc.id;
    if (expr.startsWith(".")) {
      const key = expr.slice(1);
      requireInput(Object.prototype.hasOwnProperty.call(variables, key), "Missing a template variable");
      return str(variables[key], 2048, true);
    }
    return dates[tokens.indexOf(token)]!;
  });
  return str(rendered, 150000, true);
}

export async function templates(ctx: Extension): Promise<Prepared> {
  const { op, write, client, doc } = ctx;
  const prefix = `siyuanmaster-${doc.box}-`;
  const names = async () => {
    const files = await client.post<Array<{ path: string; isDir: boolean }> | null>(
      "/api/template/manage",
      { action: "list" },
    );
    return (files ?? [])
      .filter((f) => !f.isDir && f.path.startsWith(prefix) && f.path.endsWith(".md"))
      .map((f) => f.path.slice(prefix.length, -3))
      .sort();
  };
  if (!write && op === "search") {
    const p = params(ctx, "keyword", "offset");
    const query = str(p.keyword ?? "", 256, true);
    const offset = integer(p.offset, 0, 100000, 0);
    const list = (await names()).filter((n) => n.includes(query));
    return {
      read: {
        names: list.slice(offset, offset + 50),
        nextOffset: list.length > offset + 50 ? offset + 50 : null,
      },
    };
  }
  const p = params(
    ctx,
    "name",
    ...(op === "create" || op === "update" ? ["content"] : op === "render" ? ["variables"] : []),
  );
  const name = str(p.name, 80);
  requireInput(/^[\p{L}\p{N} _-]+$/u.test(name) && name.trim() === name, "Use a simple template name");
  const path = prefix + name + ".md";
  const source = () =>
    client.post<{ content: string; revision: string }>("/api/template/manage", { action: "read", path });
  const exists = (await names()).includes(name);
  const prior = exists ? await source() : undefined;
  if (!write) {
    requireInput(prior && ["get", "render"].includes(op), "Select a template in this notebook");
    const content = str(prior.content, 100000, true);
    const variables = p.variables === undefined ? {} : object(p.variables);
    requireInput(Object.keys(variables).length <= 32, "Use up to 32 variables");
    return {
      read: {
        name,
        revision: prior.revision,
        content: op === "get" ? content : await render(ctx, content, variables),
        writeExecuted: false,
      },
    };
  }
  requireInput(["create", "save_as", "remove", "update"].includes(op), "Invalid template operation");
  if (op === "remove") ctx.check("delete");
  else if (op !== "update") ctx.check("create");
  if (op === "save_as") ctx.check("export");
  requireInput(
    Boolean(prior) === (op === "update" || op === "remove"),
    "Template state does not match the requested action",
  );
  const body =
    op === "remove"
      ? ""
      : op === "save_as"
        ? (await client.exportMarkdown(doc.id)).content
        : str(p.content, 100000);
  if (op !== "remove") {
    str(body, 100000);
    templateSyntax(body);
  }
  return {
    state: [prior?.revision, await computeContentHash(body)],
    impact: { name, operation: op, characters: body.length },
    run: async () => {
      if (op === "remove") {
        await native(ctx, "template", "remove", { path }, true);
        verified(!(await names()).includes(name));
        return { removed: true, verified: true };
      }
      if (prior)
        await client.post("/api/template/manage", {
          action: "write",
          path,
          content: body,
          revision: prior.revision,
        });
      else
        await native(
          ctx,
          "template",
          "create",
          { name: prefix + name, content: body, overwrite: false },
          true,
        );
      const result = await source();
      verified(result.content === body);
      return { name, revision: result.revision, verified: true };
    },
  };
}

type HistoryItem = { id: string; notebook: string; path: string; op: string; title: string };
export async function docHistory(ctx: Extension): Promise<Prepared> {
  const { client, doc, op, write } = ctx;
  const search = { notebook: doc.box, query: doc.id, type: 3 };
  if (!write && op === "list") {
    const p = params(ctx, "page");
    const page = integer(p.page, 1, 100000, 1);
    const groups = await client.post<{ histories: string[]; pageCount: number }>(
      "/api/history/searchHistory",
      { ...search, page },
    );
    return {
      read: { timestamps: groups.histories ?? [], nextPage: page < groups.pageCount ? page + 1 : null },
    };
  }
  if (write && op === "create") {
    params(ctx);
    return {
      state: doc.updated,
      impact: { operation: "createDocHistory" },
      run: async () => {
        await client.post("/api/history/createDocHistory", { id: doc.id });
        return { accepted: true, verified: false };
      },
    };
  }
  requireInput(write ? op === "rollback" : ["get", "diff"].includes(op), "Unsupported history operation");
  const p = params(ctx, "created", ...(write ? [] : ["offset", "expectedContentHash"]));
  const created = str(p.created, 14);
  requireInput(/^\d+$/.test(created), "Use a returned history timestamp");
  const data = await client.post<{ items: HistoryItem[] }>("/api/history/getHistoryItems", {
    ...search,
    created,
    page: 1,
  });
  const matches = (data.items ?? []).filter((row) => row.id === doc.id && row.notebook === doc.box);
  const paths = [...new Set(matches.map((x) => x.path))];
  const path = paths[0];
  requireInput(
    paths.length === 1 &&
      path &&
      /^\/?history\/[0-9-]+[a-zA-Z_-]+\/[0-9a-z/-]+\.sy$/.test(path) &&
      path.replace(/^\//, "").split("/")[2] === doc.box &&
      path.endsWith("/" + doc.id + ".sy"),
    "Missing or ambiguous version for this document",
  );
  const version = await client.post<{ id: string; rootID: string; content: string; isLargeDoc: boolean }>(
    "/api/history/getDocHistoryContent",
    { historyPath: path, highlight: false },
  );
  if (version.rootID !== doc.id || version.isLargeDoc || typeof version.content !== "string")
    unavailable();
  const dom = async () => {
    const d = await client.post<{ id: string; dom: string }>("/api/block/getBlockDOM", { id: doc.id });
    if (d.id !== doc.id || typeof d.dom !== "string") changed();
    return d.dom;
  };
  const normalize = (s: string) => s.replaceAll('contenteditable="true"', 'contenteditable="false"');
  if (!write && op === "get")
    return {
      read: {
        format: "untrusted_html",
        created,
        ...(await contentPage(
          version.content,
          integer(p.offset, 0, 10000000, 0),
          20000,
          p.expectedContentHash,
        )),
      },
    };
  const [before, after] = await Promise.all([
    dom().then(normalize),
    Promise.resolve(normalize(version.content)),
  ]);
  const summary = {
    created,
    identical: before === after,
    currentLength: before.length,
    historicalLength: after.length,
  };
  if (!write) {
    let prefix = 0;
    while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
    return {
      read: {
        ...summary,
        firstDifference: before === after ? null : prefix,
        format: "untrusted_html",
        current: before.slice(prefix, prefix + 2000),
        historical: after.slice(prefix, prefix + 2000),
      },
    };
  }
  ctx.check("delete");
  requireInput(
    before !== after && !/NodeAttributeView|NodeBlockQueryEmbed/.test(before + after),
    "Choose a different version without databases or query embeds",
  );
  const refs = await client.sql<{
    id: string;
  }>(`SELECT b.id FROM blocks b JOIN refs r ON r.def_block_id=b.id
    WHERE b.root_id='${exactId(doc.id)}' LIMIT 1`);
  if (refs.length) deny("Rollback would affect referenced blocks");
  return {
    state: await digest([path, before, after]),
    impact: { ...summary, replacesDocument: true },
    run: async () => {
      await client.post("/api/history/createDocHistory", { id: doc.id });
      await ctx.recheck();
      if (normalize(await dom()) !== before) changed();
      await client.post("/api/history/rollbackDocHistory", { historyPath: path });
      await waitReadback(dom, (v) => normalize(v) === after);
      return { restored: created, verified: true };
    },
  };
}

function snapshotId(value: unknown) {
  const id = str(value, 64);
  requireInput(/^[a-f0-9]{40,64}$/.test(id), "Use an exact snapshot ID");
  return id;
}

export async function workspace(ctx: Extension, action: string): Promise<Prepared> {
  const { op, write, client } = ctx;
  if (action === "sync") {
    const status = async () => {
      const info = await client.post<{ synced: number }>("/api/sync/getSyncInfo", {});
      const raw = await native(ctx, "sync", "status", {});
      const summary = String(raw.message);
      const enabled = /Enabled: (true|false)/.exec(summary)?.[1];
      if (!enabled) unavailable();
      return {
        enabled: enabled === "true",
        mode: Number(/Mode: (\d+)/.exec(summary)?.[1]),
        synced: info.synced,
      };
    };
    if (!write) {
      requireInput(op === "status", "Select status");
      params(ctx);
      return { read: await status() };
    }
    requireWorkspace(ctx);
    ctx.check("delete", "move", "create", "moveAcrossNotebooks");
    const p = params(ctx, "allowExternal", "wholeWorkspace");
    requireInput(
      ["perform", "upload", "download"].includes(op) &&
        p.allowExternal === true &&
        p.wholeWorkspace === true,
      "Only explicitly authorized workspace sync is allowed",
    );
    const current = await status();
    if (!current.enabled) unavailable();
    const preview = await client.post<Args>("/api/sync/getSyncSourceState", {});
    if (preview.pending) deny("Resolve the pending data-source selection inside SiYuan");
    return {
      state: [current, preview],
      impact: { ...current, direction: op, wholeWorkspace: true, external: true, mayOverwrite: true },
      run: async () => {
        await native(ctx, "sync", op, {}, true);
        return { accepted: true, verified: false, observed: await status() };
      },
    };
  }
  requireWorkspace(ctx);
  if (op.startsWith("file_")) {
    const readOps = ["file_list", "file_get", "file_open"];
    requireInput(
      write ? ["file_export", "file_rollback"].includes(op) : readOps.includes(op),
      "Unsupported snapshot file operation",
    );
    const p = params(
      ctx,
      "page",
      ...(op === "file_list" ? [] : ["fileID"]),
      ...(!write ? ["offset", "expectedContentHash"] : []),
    );
    const page = integer(p.page, 1, 10000, 1);
    const records = await client.post<{
      files: Array<{ fileID: string; title: string; updated: number; indexID: string }>;
      pageCount: number;
    }>("/api/repo/getRepoDocHistory", { id: ctx.doc.id, page });
    if (op === "file_list")
      return {
        read: {
          page,
          nextPage: records.pageCount > page ? page + 1 : null,
          versions: (records.files ?? []).map((f) => ({
            fileID: f.fileID,
            snapshotId: f.indexID,
            title: f.title,
            updated: f.updated,
          })),
        },
      };
    const id = snapshotId(p.fileID);
    if (!records.files?.some((f) => f.fileID === id))
      deny("Select a file from this document's snapshot history");
    if (op === "file_export") {
      return {
        state: id,
        impact: { fileID: id, temporaryFile: true },
        run: async () => {
          const result = await client.post<{ path: string }>("/api/repo/exportRepoFile", { id });
          verified(/^\/export\/repo\/[^/\\]+\.sy\.zip$/i.test(decodeURIComponent(result.path)));
          const file = await ctx.api.client.fetch(
            `/export/repo/${encodeURIComponent(decodeURIComponent(result.path.slice(13)))}`,
          );
          verified(file.ok);
          const data = new Uint8Array(await file.arrayBuffer());
          verified(data.length > 22 && data[0] === 80 && data[1] === 75);
          return { downloadPath: result.path, byteLength: data.length, verifiedContainer: true };
        },
      };
    }
    if (op === "file_get") {
      const res = await ctx.api.client.fetch("/api/repo/getRepoFile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) unavailable();
      const raw = await res.text();
      if (JSON.parse(raw)?.ID !== ctx.doc.id) changed();
      return {
        read: {
          format: "siyuan_json",
          ...(await contentPage(raw, integer(p.offset, 0, 10000000, 0), 20000, p.expectedContentHash)),
        },
      };
    }
    const entry = await client.post<{ content: string }>("/api/repo/openRepoSnapshotFile", { id });
    if (!write)
      return {
        read: {
          format: "untrusted_html",
          ...(await contentPage(
            entry.content,
            integer(p.offset, 0, 10000000, 0),
            20000,
            p.expectedContentHash,
          )),
        },
      };
    ctx.check("delete", "move");
    const current = () => client.post<{ dom: string }>("/api/block/getBlockDOM", { id: ctx.doc.id });
    const normalize = (s: string) => s.replaceAll('contenteditable="true"', 'contenteditable="false"');
    const prior = (await current()).dom;
    const references = await client.sql<{
      id: string;
    }>(`SELECT b.id FROM blocks b JOIN refs r ON r.def_block_id=b.id
      WHERE b.root_id='${exactId(ctx.doc.id)}' LIMIT 1`);
    if (references.length || /NodeAttributeView|NodeBlockQueryEmbed/.test(prior + entry.content))
      deny("Restore requires an unreferenced document with no dynamic blocks");
    requireInput(
      normalize(prior) !== normalize(entry.content),
      "Snapshot already matches the current document",
    );
    return {
      state: await digest([id, entry.content, prior]),
      impact: { fileID: id, replacesDocument: true },
      run: async () => {
        await client.post("/api/history/createDocHistory", { id: ctx.doc.id });
        await ctx.recheck();
        if ((await current()).dom !== prior) changed();
        await client.post("/api/repo/rollbackRepoSnapshotFile", { id });
        await waitReadback(current, (v) => normalize(v.dom) === normalize(entry.content));
        return { id, verified: true };
      },
    };
  }
  type Snapshot = { id: string; memo: string; created: number; tags?: string[] };
  const find = async (id: string) => {
    const reply = await client.post<{ snapshots: Snapshot[] }>("/api/repo/getRepoSnapshots", {
      id,
      page: 1,
      includeFiles: false,
    });
    const row = reply.snapshots?.find((s) => s.id === id);
    if (!row) unavailable();
    return row;
  };
  if (!write && (op === "list" || op === "search")) {
    const p = params(ctx, "page", "id");
    const page = integer(p.page, 1, 10000, 1);
    const r = await client.post<{ snapshots: Snapshot[]; pageCount: number }>(
      "/api/repo/getRepoSnapshots",
      {
        page,
        includeFiles: false,
        ...(op === "search" ? { id: snapshotId(p.id) } : {}),
      },
    );
    return {
      read: {
        snapshots: (r.snapshots ?? []).map((s) => ({
          id: s.id,
          memo: s.memo,
          created: s.created,
          tags: s.tags,
        })),
        nextPage: page < r.pageCount ? page + 1 : null,
      },
    };
  }
  if (!write && op === "diff") {
    const p = params(ctx, "left", "right");
    const r = await client.post<Record<string, Args[]>>("/api/repo/diffRepoSnapshots", {
      left: snapshotId(p.left),
      right: snapshotId(p.right),
    });
    const changes = {
      ...Object.fromEntries(
        ["addsLeft", "updatesLeft", "updatesRight", "removesRight"].map((k) => {
          const items = r[k] ?? [];
          return [
            k,
            {
              count: items.length,
              truncated: items.length > 50,
              items: items.slice(0, 50).map((f) => ({ id: f.fileID, path: f.path, title: f.title })),
            },
          ];
        }),
      ),
    };
    return { read: { changes } };
  }
  requireInput(
    write && ["create", "tag", "untag", "checkout"].includes(op),
    "Unsupported snapshot action",
  );
  const p = params(
    ctx,
    "wholeWorkspace",
    ...(op === "create" ? ["memo"] : op === "checkout" ? ["id"] : ["name", "id"]),
  );
  requireInput(p.wholeWorkspace === true, "Explicit workspace scope is required");
  if (op === "checkout") ctx.check("delete", "move", "create", "moveAcrossNotebooks");
  if (op === "untag") ctx.check("delete");
  if (op === "create") ctx.check("create");
  const id = op === "create" ? null : snapshotId(p.id);
  const selected = id ? await find(id) : null;
  const name = op === "tag" || op === "untag" ? str(p.name, 64) : "";
  if (name) requireInput(/^[\p{L}\p{N}_ -]+$/u.test(name), "Use a simple snapshot tag");
  if (op === "untag")
    requireInput(selected?.tags?.includes(name), "Tag must belong to the selected snapshot");
  return {
    state: selected,
    impact: { operation: op, wholeWorkspace: true, id, name, mayOverwrite: op === "checkout" },
    run: async () => {
      if (op === "create" || op === "checkout") {
        const snapshot = await client.post<{ id: string; created: boolean }>("/api/repo/createSnapshot", {
          memo:
            op === "create"
              ? str(p.memo ?? "SiYuanMaster snapshot", 512)
              : "Before confirmed workspace checkout",
          fullCheck: true,
        });
        const backup = snapshotId(snapshot.id);
        await find(backup);
        if (op === "create") return { id: backup, created: snapshot.created, verified: true };
        await ctx.recheck();
        await client.post("/api/repo/checkoutRepo", { id });
        return { requested: id, recoverySnapshot: backup, accepted: true, verified: false };
      }
      if (op === "tag") await client.post("/api/repo/tagSnapshot", { id, name });
      else await client.post("/api/repo/removeRepoTagSnapshot", { tag: name });
      const result = await find(id!);
      verified(!!result.tags?.includes(name) === (op === "tag"));
      return { id, name, verified: true };
    },
  };
}
