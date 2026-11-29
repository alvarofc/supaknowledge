import { test } from "node:test";
import assert from "node:assert/strict";
import {
  diffSchemas,
  driftFlags,
  mentionsIdentifier,
  parseSchemaSnapshot,
  renderSchemaDocuments,
  schemaSnapshotSql,
  type SchemaSnapshot,
} from "../src/index.ts";

const col = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, type, nullable: true, default: null, comment: null, ...extra });

function snapshot(over: { orders?: unknown[]; policies?: unknown[]; rls?: boolean; extraTables?: unknown[]; functions?: unknown[] } = {}): SchemaSnapshot {
  return parseSchemaSnapshot({
    // deliberately unsorted: parse puts everything in canonical order
    functions: over.functions ?? [
      { schema: "public", name: "order_total", arguments: "p_order uuid", returns: "numeric", language: "sql", security_definer: false, comment: null },
    ],
    tables: [
      ...(over.extraTables ?? []),
      {
        schema: "public", name: "orders", kind: "table", comment: "One row per checkout.", rls_enabled: over.rls ?? true,
        columns: over.orders ?? [col("id", "uuid", { nullable: false, default: "gen_random_uuid()" }), col("customer_id", "uuid"), col("amount", "numeric(12,2)", { comment: "Order total in EUR | incl. VAT" }), col("status", "text")],
        primary_key: ["id"],
        foreign_keys: [{ name: "orders_customer_id_fkey", definition: "FOREIGN KEY (customer_id) REFERENCES customers(id)" }],
        policies: over.policies ?? [
          { name: "own orders", command: "select", permissive: true, roles: ["authenticated"], using: "(customer_id = auth.uid())", check: null },
        ],
        definition: null,
      },
      { schema: "public", name: "customers", kind: "table", comment: null, rls_enabled: false, columns: [col("id", "uuid"), col("email", "text")], primary_key: ["id"], foreign_keys: [], policies: [], definition: null },
    ],
  });
}

test("schema: the catalog query only accepts plain identifiers", () => {
  assert.match(schemaSnapshotSql(["public", "billing"]), /n\.nspname in \('public', 'billing'\)/);
  assert.throws(() => schemaSnapshotSql(["public'; drop table x; --"]));
  assert.throws(() => schemaSnapshotSql([]));
});

test("schema: documents are sorted, stable and cover columns, comments, keys and policies", () => {
  const a = renderSchemaDocuments(snapshot());
  assert.deepEqual(a.map((d) => d.externalId), ["schema:public", "table:public.customers", "table:public.orders"]);
  const orders = a.find((d) => d.externalId === "table:public.orders")!;
  assert.equal(orders.title, "public.orders (table)");
  assert.match(orders.content, /One row per checkout\./);
  assert.match(orders.content, /\| `amount` \| numeric\(12,2\) \| yes \|  \| Order total in EUR \\\| incl\. VAT \|/);
  assert.match(orders.content, /Primary key: `id`/);
  assert.match(orders.content, /`orders_customer_id_fkey`: `FOREIGN KEY \(customer_id\) REFERENCES customers\(id\)`/);
  assert.match(orders.content, /- `own orders` \(select, permissive, roles authenticated\)\n {2}- using `\(customer_id = auth\.uid\(\)\)`/);
  const customers = a.find((d) => d.externalId === "table:public.customers")!;
  assert.match(customers.content, /RLS is disabled/);
  const overview = a[0]!;
  assert.match(overview.content, /`public\.order_total\(p_order uuid\)` \| numeric \| sql \| invoker/);
  // same schema, different input order -> identical documents
  const raw = JSON.parse(JSON.stringify(snapshot()));
  raw.tables.reverse();
  assert.deepEqual(renderSchemaDocuments(parseSchemaSnapshot(raw)), a);
});

test("schema: identical snapshots have no changes", () => {
  assert.deepEqual(diffSchemas(snapshot(), snapshot()), []);
});

test("schema: one column dropped and one added with the same type is a likely rename", () => {
  const next = snapshot({ orders: [col("id", "uuid"), col("customer_id", "uuid"), col("amount_cents", "numeric(12,2)"), col("status", "text")] });
  assert.deepEqual(diffSchemas(snapshot(), next), [
    { kind: "column_removed", table: "public.orders", column: "amount", type: "numeric(12,2)", renamed_to: "amount_cents" },
  ]);
});

test("schema: ambiguous or differently typed replacements are drops plus additions", () => {
  const twoNew = snapshot({ orders: [col("id", "uuid"), col("customer_id", "uuid"), col("net", "numeric(12,2)"), col("gross", "numeric(12,2)"), col("status", "text")] });
  const changes = diffSchemas(snapshot(), twoNew);
  assert.deepEqual(changes.find((c) => c.kind === "column_removed"), { kind: "column_removed", table: "public.orders", column: "amount", type: "numeric(12,2)", renamed_to: null });
  assert.equal(changes.filter((c) => c.kind === "column_added").length, 2);

  const otherType = snapshot({ orders: [col("id", "uuid"), col("customer_id", "uuid"), col("amount_cents", "bigint"), col("status", "text")] });
  assert.deepEqual(diffSchemas(snapshot(), otherType).map((c) => c.kind), ["column_removed", "column_added"]);
});

test("schema: type changes, access changes, table renames and function signature changes", () => {
  const next = snapshot({
    orders: [col("id", "uuid"), col("customer_id", "uuid"), col("amount", "bigint"), col("status", "text")],
    policies: [{ name: "own orders", command: "select", permissive: true, roles: ["authenticated"], using: "(customer_id = auth.uid() and status <> 'void')", check: null }],
    functions: [{ schema: "public", name: "order_total", arguments: "p_order uuid, p_currency text", returns: "numeric", language: "sql", security_definer: false }],
  });
  assert.deepEqual(diffSchemas(snapshot(), next), [
    { kind: "column_type_changed", table: "public.orders", column: "amount", from: "numeric(12,2)", to: "bigint" },
    { kind: "access_changed", table: "public.orders", rls: null, policies_added: [], policies_removed: [], policies_changed: ["own orders"] },
    { kind: "function_removed", function: "public.order_total(p_order uuid)", schema: "public", name: "order_total", replaced_by: "public.order_total(p_order uuid, p_currency text)" },
  ]);

  const prev = snapshot();
  const renamed = parseSchemaSnapshot({ ...prev, tables: prev.tables.map((t) => (t.name === "customers" ? { ...t, name: "clients" } : t)) });
  assert.deepEqual(diffSchemas(prev, renamed), [{ kind: "table_removed", table: "public.customers", renamed_to: "public.clients" }]);

  const rlsOff = snapshot({ rls: false });
  assert.deepEqual(diffSchemas(prev, rlsOff), [{ kind: "access_changed", table: "public.orders", rls: "disabled", policies_added: [], policies_removed: [], policies_changed: [] }]);
});

test("schema: a table replaced by a view of the same name is a kind change", () => {
  const prev = snapshot();
  const view = parseSchemaSnapshot({
    ...prev,
    tables: prev.tables.map((t) => (t.name === "customers" ? { ...t, kind: "view", definition: "select id, email from legacy.customers" } : t)),
  });
  const changes = diffSchemas(prev, view);
  assert.deepEqual(changes, [{ kind: "table_kind_changed", table: "public.customers", from: "table", to: "view" }]);
  const flags = driftFlags(changes, [{ id: "c1", path: "data/customers", kind: "data_access", body: "Insert new rows into public.customers." }]);
  assert.deepEqual(flags.map((f) => [f.key, f.document]), [["table:public.customers", "table:public.customers"]]);
  assert.match(flags[0]!.observation, /public\.customers is now a view, no longer a table/);
});

test("schema: a function whose return type or security changed keeps its signature but is flagged", () => {
  const fn = (over: Record<string, unknown>) => snapshot({ functions: [{ schema: "public", name: "order_total", arguments: "p_order uuid", returns: "numeric", language: "sql", security_definer: false, comment: null, ...over }] });
  const definer = diffSchemas(snapshot(), fn({ security_definer: true }));
  assert.deepEqual(definer, [{ kind: "function_changed", function: "public.order_total(p_order uuid)", schema: "public", name: "order_total", returns: null, security: { from: "invoker", to: "definer" } }]);
  const retyped = diffSchemas(snapshot(), fn({ returns: "bigint" }));
  assert.deepEqual(retyped, [{ kind: "function_changed", function: "public.order_total(p_order uuid)", schema: "public", name: "order_total", returns: { from: "numeric", to: "bigint" }, security: null }]);
  assert.deepEqual(diffSchemas(snapshot(), fn({ comment: "now documented" })), [], "a comment is not drift");

  const concepts = [{ id: "c1", path: "data/totals", kind: "data_access", body: "Call `public.order_total(order_id)`; it only sees the caller's orders." }];
  const f = driftFlags(definer, concepts);
  assert.deepEqual(f.map((x) => [x.key, x.document]), [["function:public.order_total(p_order uuid)", "schema:public"]]);
  assert.match(f[0]!.observation, /now runs as security definer instead of invoker/);
  assert.match(driftFlags(retyped, concepts)[0]!.observation, /returns bigint instead of numeric/);
});

test("schema: mentionsIdentifier matches whole identifiers only", () => {
  assert.ok(mentionsIdentifier("select sum(amount) from public.orders", "amount"));
  assert.ok(mentionsIdentifier('from "public"."orders"', "public.orders"));
  assert.ok(mentionsIdentifier("`acme-prod.finance.revenue_daily`", "finance.revenue_daily"));
  assert.ok(!mentionsIdentifier("amount_cents is in cents", "amount"));
  assert.ok(!mentionsIdentifier("preorders", "orders"));
  assert.ok(mentionsIdentifier("The ORDERS table", "orders"));
});

test("schema: drift flags target data-access concepts that mention the changed identifier", () => {
  const next = snapshot({ orders: [col("id", "uuid"), col("customer_id", "uuid"), col("amount_cents", "numeric(12,2)"), col("status", "text")] });
  const changes = diffSchemas(snapshot(), next);
  const concepts = [
    { id: "c1", path: "data/orders", kind: "data_access", body: "Revenue: `select sum(amount) from public.orders`." },
    { id: "c2", path: "data/customers", kind: "data_access", body: "The amount of customers is in customers." },
    { id: "c3", path: "metrics/revenue", kind: "domain", body: "sum(amount) from orders" },
    { id: "c4", path: "data/orders-cents", kind: "data_access", body: "orders.amount_cents holds cents." },
  ];
  const flags = driftFlags(changes, concepts);
  assert.equal(flags.length, 1);
  const f = flags[0]!;
  assert.equal(f.concept_id, "c1");
  assert.equal(f.kind, "outdated");
  assert.equal(f.key, "column:public.orders.amount");
  assert.equal(f.document, "table:public.orders");
  assert.match(f.observation, /probably renamed to amount_cents/);
  assert.match(f.suggested_fix!, /public\.orders\.amount_cents/);

  // additions alone never flag; dropped tables cite the schema overview
  assert.deepEqual(driftFlags(diffSchemas(next, next), concepts), []);
  const prev = snapshot();
  const dropped = parseSchemaSnapshot({ ...prev, tables: prev.tables.filter((t) => t.name !== "customers") });
  const tf = driftFlags(diffSchemas(prev, dropped), concepts);
  assert.deepEqual(tf.map((x) => [x.concept_path, x.key, x.document]), [["data/customers", "table:public.customers", "schema:public"]]);
});

test("schema: one flag per concept and identifier, every one unless capped", () => {
  const next = snapshot({ orders: [col("id", "uuid"), col("customer_id", "uuid"), col("status", "bigint")] });
  const concepts = Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, path: `data/o${i}`, body: "orders: amount, status" }));
  const all = driftFlags(diffSchemas(snapshot(), next), concepts);
  assert.equal(all.length, 10); // amount dropped + status retyped, for 5 concepts
  assert.equal(new Set(all.map((f) => `${f.concept_id}|${f.key}`)).size, 10);
  assert.equal(driftFlags(diffSchemas(snapshot(), next), concepts, 3).length, 3);
  const many = Array.from({ length: 150 }, (_, i) => ({ id: `c${i}`, path: `data/o${String(i).padStart(3, "0")}`, body: "orders: amount, status" }));
  assert.equal(driftFlags(diffSchemas(snapshot(), next), many).length, 300, "no default cap: flags past one would never be recorded");
});

test("schema: parse rejects malformed snapshots", () => {
  assert.throws(() => parseSchemaSnapshot([]), /must be an object/);
  assert.throws(() => parseSchemaSnapshot({ tables: [{ name: "x" }], functions: [] }), /schema must be a non-empty string/);
  assert.deepEqual(parseSchemaSnapshot('{"tables":[],"functions":[]}'), { tables: [], functions: [] });
});

test("schema: a partial snapshot is rejected, never read as an empty or weaker schema", () => {
  // each of these, read leniently, would delete stored documents or flag drift that did not happen
  const good = JSON.parse(JSON.stringify(snapshot())) as { tables: Record<string, unknown>[]; functions: Record<string, unknown>[] };
  const orders = () => good.tables.findIndex((t) => t.name === "orders");
  const cases: [string, (s: typeof good) => unknown, RegExp][] = [
    ["no tables", (s) => ({ functions: s.functions }), /tables must be an array/],
    ["no functions", (s) => ({ tables: s.tables }), /functions must be an array/],
    ["tables is not a list", (s) => ({ ...s, tables: {} }), /tables must be an array/],
    ["no columns", (s) => ({ ...s, tables: s.tables.map((t, i) => (i === orders() ? { ...t, columns: undefined } : t)) }), /columns must be an array/],
    ["no policies", (s) => ({ ...s, tables: s.tables.map((t, i) => (i === orders() ? { ...t, policies: null } : t)) }), /policies must be an array/],
    ["no RLS state", (s) => ({ ...s, tables: s.tables.map((t, i) => (i === orders() ? { ...t, rls_enabled: undefined } : t)) }), /rls_enabled must be a boolean/],
    ["unknown kind", (s) => ({ ...s, tables: s.tables.map((t, i) => (i === orders() ? { ...t, kind: "index" } : t)) }), /kind must be one of/],
    ["no security", (s) => ({ ...s, functions: s.functions.map((f) => ({ ...f, security_definer: undefined })) }), /security_definer must be a boolean/],
  ];
  for (const [what, make, err] of cases) assert.throws(() => parseSchemaSnapshot(make(good)), err, what);
  // a procedure has no result type: pg_get_function_result() is null
  const proc = parseSchemaSnapshot({ ...good, functions: [{ ...good.functions[0], returns: null }] });
  assert.equal(proc.functions[0]!.returns, "");
});

test("schema: triage only follows the schema document of system-opened drift flags", async () => {
  const { schemaDriftDocument, schemaDriftDocuments } = await import("../src/curator/engine.ts");
  const base = {
    id: "f1", space_id: "s", created_by: null, trace_id: null, kind: "outdated" as const, concept_id: "c1", concept_path: "data/orders",
    query: null, observation: "x", suggested_fix: null, audience: [], status: "open" as const, synthetic: false, created_at: "",
    evidence: { schema_drift: { key: "column:public.orders.amount", source_id: "src-1", document_id: "doc-1" } },
  };
  assert.deepEqual(schemaDriftDocument(base), { documentId: "doc-1", sourceId: "src-1" });
  assert.equal(schemaDriftDocument({ ...base, created_by: "user-1" }), null, "a flag someone raised cannot pull in documents");
  assert.equal(schemaDriftDocument({ ...base, trace_id: "t1" }), null);
  assert.equal(schemaDriftDocument({ ...base, synthetic: true }), null);
  assert.equal(schemaDriftDocument({ ...base, evidence: { schema_drift: { source_id: "src-1", document_id: 7 } } }), null);
  assert.equal(schemaDriftDocument({ ...base, evidence: { schema_drift: { document_id: "doc-1" } } }), null, "the system always records the source");
  assert.equal(schemaDriftDocument({ ...base, evidence: {} }), null);

  // a flag whose author was deleted (created_by set null) passes the predicate, so the document itself is checked
  const doc = (id: string, source_id: string, source_kind: string | null, space_id = "s") =>
    ({ id, source_id, space_id, external_id: id, title: null, url: null, content: "", audience: [], author: null, changed_at: "", source_kind });
  const docs = [doc("doc-1", "src-1", "schema"), doc("doc-2", "src-2", "notion"), doc("doc-3", "src-1", "schema", "other-space"), doc("doc-4", "src-9", "schema")];
  const store = { getDocuments: async (ids: string[]) => docs.filter((d) => ids.includes(d.id)) };
  const flag = (id: string, document_id: string, source_id: string) => ({ ...base, id, evidence: { schema_drift: { key: "k", source_id, document_id } } });
  const got = await schemaDriftDocuments(store, "s", [
    flag("ok", "doc-1", "src-1"),
    flag("not-schema", "doc-2", "src-2"),
    flag("other-space", "doc-3", "src-1"),
    flag("wrong-source", "doc-4", "src-1"),
    flag("missing", "doc-x", "src-1"),
  ]);
  assert.deepEqual([...got], [["ok", "doc-1"]]);
});
