import { escapeSqlLiteral } from "./kernel-api";
import { exactId, requireInput } from "./native-reads";
import { params, str, type Extension } from "./extension-contract";

const columns: Record<string, string[]> = {
  blocks:
    "id parent_id root_id box path hpath type subtype name alias memo tag content markdown length sort created updated".split(
      " ",
    ),
  assets: "id block_id root_id box docpath path name title".split(" "),
  refs: "block_id def_block_id".split(" "),
};
const aggregates = ["count", "min", "max", "sum", "avg"];

// Parse to a small closed grammar, then render tokens from the allowlists.
// Do not splice an unparsed predicate, expression, table name or suffix.
export function compileScopedSelect(statement: string, notebooks: string[], documentId?: string) {
  requireInput(notebooks.length > 0, "Empty notebook selection");
  const boxes = notebooks.map((n) => `'${exactId(n)}'`).join(",");
  const source = str(statement, 4096);
  const tokens: string[] = [];
  const lex = /\s+|'(?:''|[^'])*'|[a-zA-Z_][a-zA-Z_0-9]*|[0-9]+|<>|!=|>=|<=|[(),*=<>]/gy;
  for (let i = 0; i < source.length; ) {
    lex.lastIndex = i;
    const match = lex.exec(source);
    requireInput(match && tokens.length < 240, "Unsupported query syntax");
    i = lex.lastIndex;
    if (!/^\s/.test(match[0])) tokens.push(match[0].startsWith("'") ? match[0] : match[0].toLowerCase());
  }
  let pos = 0;
  const take = (word: string) => tokens[pos] === word && Boolean(++pos);
  function need(word: string) {
    requireInput(take(word), "Expected a supported SELECT clause");
  }
  const table = tokens[tokens.indexOf("from") + 1] ?? "";
  requireInput(
    Object.prototype.hasOwnProperty.call(columns, table),
    "Only blocks, assets or refs are supported",
  );
  function column() {
    const col = tokens[pos++];
    requireInput(col && columns[table]!.includes(col), "Field is not queryable");
    return `s.${col}`;
  }
  const many = (fn: () => string) => {
    const parts = [fn()];
    while (take(",")) parts.push(fn());
    return parts.join(", ");
  };
  const projections = new Set<string>();
  need("select");
  const projection = many(() => {
    const aggregate = tokens[pos]!;
    let expr: string;
    if (aggregates.includes(aggregate)) {
      pos++;
      need("(");
      const field = aggregate === "count" && take("*") ? "*" : column();
      need(")");
      expr = `${aggregate}(${field})`;
    } else expr = column();
    const alias = take("as")
      ? tokens[pos++]
      : expr
          .replace(/^s\./, "")
          .replace(/[^a-z_0-9]+/g, "_")
          .replace(/_$/, "");
    requireInput(
      alias &&
        /^[a-z][a-z_0-9]{0,47}$/.test(alias) &&
        !["constructor", "prototype"].includes(alias) &&
        !projections.has(alias),
      "Choose distinct result column names",
    );
    projections.add(alias);
    return `${expr} AS "${alias}"`;
  });
  need("from");
  need(table);
  const owner = table === "blocks" ? "s" : "b";
  let from = `${table} s`;
  if (table !== "blocks") from += " JOIN blocks b ON b.id=s.block_id";
  if (table === "assets") from += " AND b.box=s.box AND b.root_id=s.root_id";
  if (table === "refs") from += ` JOIN blocks dest ON dest.id=s.def_block_id AND dest.box IN (${boxes})`;
  const where = [`${owner}.box IN (${boxes})`];
  if (documentId) where.push(`${owner}.root_id='${exactId(documentId)}'`);
  if (take("where"))
    do {
      const name = column(),
        op = tokens[pos++]!,
        value = tokens[pos++]!;
      requireInput(
        ["=", "!=", "<>", ">", "<", ">=", "<=", "like"].includes(op) &&
          value &&
          (value.startsWith("'") || /^\d{1,15}$/.test(value)),
        "Only comparisons with strings or integers are supported",
      );
      const literal = value.startsWith("'")
        ? `'${escapeSqlLiteral(value.slice(1, -1).replaceAll("''", "'"))}'`
        : value;
      where.push(`${name} ${op} ${literal}`);
    } while (take("and"));
  let suffix = "";
  if (take("group")) {
    need("by");
    suffix += ` GROUP BY ${many(column)}`;
  }
  if (take("order")) {
    need("by");
    suffix +=
      " ORDER BY " +
      many(() => {
        const expr = projections.has(tokens[pos]!) ? `"${tokens[pos++]}"` : column();
        return expr + (take("desc") ? " DESC" : take("asc") ? " ASC" : "");
      });
  }
  function number(max: number) {
    const v = tokens[pos++];
    requireInput(v && /^\d{1,7}$/.test(v) && Number(v) <= max, "Invalid page bound");
    return Number(v);
  }
  const limit = take("limit") ? number(50) : 20;
  const offset = take("offset") ? number(1000000) : 0;
  requireInput(limit > 0 && pos === tokens.length, "Unsupported clause or trailing input");
  return {
    sql: `SELECT ${projection} FROM ${from} WHERE ${where.join(" AND ")}${suffix} LIMIT ${limit + 1} OFFSET ${offset}`,
    limit,
    offset,
  };
}

export async function query(ctx: Extension) {
  ctx.check("search");
  if (ctx.op === "schema") {
    params(ctx);
    return { read: { columns, aggregates, where: "comparisons joined by AND", maxRows: 50 } };
  }
  requireInput(ctx.op === "select", "Choose schema or select");
  const p = params(ctx, "statement", "scope");
  const scope = p.scope ?? "document";
  requireInput(
    ["document", "notebook", "authorized"].includes(String(scope)) && typeof scope === "string",
    "Invalid scope",
  );
  const { sql, limit, offset } = compileScopedSelect(
    str(p.statement, 4096),
    scope === "authorized" ? ctx.allowed : [ctx.doc.box],
    scope === "document" ? ctx.doc.id : undefined,
  );
  const data = await ctx.client.sql<Record<string, unknown>>(sql);
  let clipped = false;
  const rows = data.slice(0, limit).map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, v]) => {
        if (typeof v === "string" && v.length > 1024) {
          clipped = true;
          return [key, v.slice(0, 1024)];
        }
        return [key, v];
      }),
    ),
  );
  return {
    read: {
      scope,
      rows,
      clipped,
      truncated: data.length > limit,
      nextOffset: data.length > limit ? offset + limit : null,
    },
  };
}
