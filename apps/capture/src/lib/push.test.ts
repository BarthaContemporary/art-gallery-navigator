// node --test apps/capture/src/lib/push.test.ts
// Runs the capture push against an in-memory stand-in for the Supabase client
// (only the calls lib/push.ts makes), with the database behaviour it relies
// on: stock numbers and financials rows created on insert, one statement at a
// time, and interleaving between concurrent requests at every await.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  attachInvoiceToPiece,
  attachPendingInvoice,
  pendingInvoiceAttachments,
  foldName,
  isEmptyWork,
  LEASE_MINUTES,
  londonDay,
  makerPattern,
  PURCHASE_CURRENCIES,
  purchaseCurrencyCode,
  pushBatch,
  // node --test needs the extension; the app's tsconfig does not allow it.
  // @ts-ignore
} from "./push.ts";

type Row = Record<string, unknown>;
type Pred = (r: Row) => boolean;

/** PostgREST (I)LIKE: % and * any run, _ one character, \ escapes. */
function likeRegex(pattern: string, flags: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\" && i + 1 < pattern.length) re += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else if (c === "%" || c === "*") re += ".*";
    else if (c === "_") re += ".";
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, flags);
}

class FakeDb {
  tables: Record<string, Row[]> = {};
  objects = new Map<string, Buffer>();
  /** Paths whose next download fails. */
  failDownloadOnce = new Set<string>();
  /** Paths whose download never finishes (the function is cut off there). */
  hang = new Map<string, () => void>();
  /** `${table}:${op}` that fail with an error. */
  failOps = new Set<string>();
  /**
   * Looks at each statement before it runs: "fail" answers with an error and
   * changes nothing, "lost" runs it and then answers with an error (the reply
   * never arrived), "hang" never answers (the function is cut off there).
   */
  intercept: ((table: string, op: string, payload: unknown) => "fail" | "lost" | "hang" | void) | null = null;
  private seq: Record<string, number> = {};

  rows(t: string) {
    return (this.tables[t] ??= []);
  }

  from(table: string) {
    return new Query(this, table);
  }

  storage = {
    from: (bucket: string) => ({
      download: async (path: string) => {
        await tick();
        const key = `${bucket}/${path}`;
        const reached = this.hang.get(key);
        if (reached) {
          reached();
          return new Promise(() => undefined);
        }
        if (this.failDownloadOnce.delete(key)) return { data: null, error: { message: "network" } };
        const buf = this.objects.get(key);
        return buf
          ? { data: { arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }, error: null }
          : { data: null, error: { message: "not found" } };
      },
      upload: async (path: string, bytes: Buffer, opts?: { upsert?: boolean }) => {
        await tick();
        const key = `${bucket}/${path}`;
        if (this.objects.has(key) && !opts?.upsert) return { data: null, error: { message: "exists" } };
        this.objects.set(key, Buffer.from(bytes));
        return { data: { path }, error: null };
      },
    }),
  };

  /** What the database does on insert. */
  onInsert(table: string, row: Row): Row {
    const r: Row = { id: randomUUID(), created_at: new Date().toISOString(), ...row };
    if (table === "pieces" || table === "external_pieces") {
      const n = (this.seq[table] = (this.seq[table] ?? 0) + 1);
      r.stock_number = `${table === "pieces" ? "" : "X-"}2026-${String(n).padStart(4, "0")}`;
      this.rows("piece_ref").push({ id: r.id, ledger: table === "pieces" ? "jvb" : "external" });
      this.rows("piece_financials").push({
        piece_id: r.id,
        purchase_date: null,
        purchase_cost: null,
        purchase_currency: "GBP",
        purchase_invoice_document_id: null,
      });
    }
    return r;
  }
}

const tick = () => new Promise<void>((r) => setImmediate(r));

class Query {
  private op: "select" | "insert" | "update" | "delete" = "select";
  private payload: unknown;
  private preds: Pred[] = [];
  private returning = false;
  private countOpt = false;
  private head = false;
  private orders: { col: string; asc: boolean }[] = [];
  private lim: number | null = null;
  private skip = 0;
  private mode: "many" | "single" | "maybe" = "many";
  private db: FakeDb;
  private table: string;

  constructor(db: FakeDb, table: string) {
    this.db = db;
    this.table = table;
  }

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === "select") {
      this.countOpt = Boolean(opts?.count);
      this.head = Boolean(opts?.head);
    } else this.returning = true;
    return this;
  }
  insert(rows: Row | Row[]) {
    this.op = "insert";
    this.payload = rows;
    return this;
  }
  update(patch: Row) {
    this.op = "update";
    this.payload = patch;
    return this;
  }
  delete() {
    this.op = "delete";
    return this;
  }
  eq(c: string, v: unknown) {
    this.preds.push((r) => r[c] === v);
    return this;
  }
  is(c: string, v: null) {
    this.preds.push((r) => (r[c] ?? null) === v);
    return this;
  }
  lt(c: string, v: string) {
    this.preds.push((r) => r[c] != null && String(r[c]) < v);
    return this;
  }
  in(c: string, vs: unknown[]) {
    this.preds.push((r) => vs.includes(r[c]));
    return this;
  }
  like(c: string, p: string) {
    const re = likeRegex(p, "");
    this.preds.push((r) => re.test(String(r[c] ?? "")));
    return this;
  }
  ilike(c: string, p: string) {
    const re = likeRegex(p, "i");
    this.preds.push((r) => re.test(String(r[c] ?? "")));
    return this;
  }
  order(col: string, o?: { ascending?: boolean }) {
    this.orders.push({ col, asc: o?.ascending !== false });
    return this;
  }
  limit(n: number) {
    this.lim = n;
    return this;
  }
  range(from: number, to: number) {
    this.skip = from;
    this.lim = to - from + 1;
    return this;
  }
  single() {
    this.mode = "single";
    return this;
  }
  maybeSingle() {
    this.mode = "maybe";
    return this;
  }

  then<T>(resolve: (v: { data: unknown; error: unknown; count?: number | null }) => T, reject?: (e: unknown) => T) {
    return tick()
      .then(() => {
        const how = this.db.intercept?.(this.table, this.op, this.payload);
        if (how === "hang") return new Promise<never>(() => undefined);
        if (how === "fail") return { data: null, error: { message: `${this.op} failed` }, count: null };
        const out = this.run();
        if (how === "lost") return { data: null, error: { message: "connection reset" }, count: null };
        return out;
      })
      .then(resolve, reject);
  }

  private run(): { data: unknown; error: unknown; count?: number | null } {
    if (this.db.failOps.has(`${this.table}:${this.op}`)) return { data: null, error: { message: `${this.op} failed` }, count: null };
    const all = this.db.rows(this.table);
    const match = (r: Row) => this.preds.every((p) => p(r));
    let out: Row[] = [];
    if (this.op === "select") {
      out = all.filter(match);
      for (const o of [...this.orders].reverse()) {
        out.sort((a, b) => {
          const x = String(a[o.col] ?? "");
          const y = String(b[o.col] ?? "");
          return (x < y ? -1 : x > y ? 1 : 0) * (o.asc ? 1 : -1);
        });
      }
      if (this.skip || this.lim !== null) out = out.slice(this.skip, this.lim === null ? undefined : this.skip + this.lim);
      if (this.head) return { data: null, error: null, count: out.length };
    } else if (this.op === "insert") {
      const rows = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
      // The primary key: the whole statement is refused, nothing is numbered.
      if (rows.some((r) => r.id != null && all.some((a) => a.id === r.id)))
        return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" }, count: null };
      out = rows.map((r) => this.db.onInsert(this.table, r));
      all.push(...out);
      if (!this.returning) return { data: null, error: null };
    } else if (this.op === "update") {
      out = all.filter(match);
      for (const r of out) Object.assign(r, this.payload);
      if (!this.returning) return { data: null, error: null };
    } else {
      out = all.filter(match);
      this.db.tables[this.table] = all.filter((r) => !match(r));
      return { data: null, error: null };
    }
    const copies = out.map((r) => ({ ...r }));
    if (this.mode === "single") return copies.length === 1 ? { data: copies[0], error: null } : { data: null, error: { message: "not one row" } };
    if (this.mode === "maybe") return { data: copies[0] ?? null, error: null };
    return { data: copies, error: null, count: this.countOpt ? copies.length : null };
  }
}

const IMG = Buffer.from("jpeg-bytes");

/** A batch with its works and photos, files in the captures bucket. */
function seed(
  db: FakeDb,
  works: { fields?: Row; photos?: { label?: boolean }[] }[],
  batch: Row = {},
) {
  const batchId = randomUUID();
  db.rows("capture_batches").push({
    id: batchId,
    captured_at: "2026-07-14T23:30:00Z",
    source_name: "Galerie Example",
    source_type: "gallery",
    ledger: "jvb",
    status: "draft",
    ...batch,
  });
  const ids: string[] = [];
  works.forEach((w, i) => {
    const id = randomUUID();
    ids.push(id);
    db.rows("capture_works").push({ id, batch_id: batchId, sort_order: i, status: "draft", pushed_at: null, pushed_piece_id: null, ...w.fields });
    (w.photos ?? []).forEach((p, j) => {
      const pid = randomUUID();
      const path = `works/${batchId}/${id}/${randomUUID()}.jpg`;
      db.rows("capture_photos").push({ id: pid, work_id: id, batch_id: batchId, storage_path: path, is_label: Boolean(p.label), sort_order: j });
      db.objects.set(`captures/${path}`, IMG);
    });
  });
  return { batchId, workIds: ids };
}

function run(db: FakeDb, batchId: string, now?: Date, callerIsAdmin = true) {
  // @ts-ignore - the stand-in has only the methods push.ts calls
  return pushBatch({ rls: db, db, batchId, userId: "u1", callerIsAdmin, now });
}
// Admin and staff pushes follow the same rule (push.ts point 5); the role
// only changes what the result says about a record the push did not insert.
const runAsStaff = (db: FakeDb, batchId: string, now?: Date) => run(db, batchId, now, false);

test("helpers", () => {
  // 23:30 UTC on 14 July is 00:30 on 15 July in London.
  assert.equal(londonDay("2026-07-14T23:30:00Z"), "2026-07-15");
  assert.equal(londonDay("2026-01-14T23:30:00Z"), "2026-01-14");
  assert.equal(foldName("  Unno   Shōmin "), "unno shomin");
  assert.equal(makerPattern("Unno Shomin"), "_nn_ Sh_m_n");
  assert.equal(makerPattern("Lacquer_Box 100%*"), "L_cq__r\\_B_x 100\\%_");
  assert.equal(isEmptyWork({ title: "  ", notes: null }, 0), true);
  assert.equal(isEmptyWork({ title: "Inro" }, 0), false);
  assert.equal(isEmptyWork({}, 1), false);
});

test("a push files each work once, links the maker it names and skips empty works", async () => {
  const db = new FakeDb();
  const makerId = randomUUID();
  db.rows("makers").push({ id: makerId, display_name: "Unno Shōmin" }, { id: randomUUID(), display_name: "Unno Moritoshi" });
  const { batchId, workIds } = seed(db, [
    { fields: { maker: "unno shomin", title: "Vase" }, photos: [{}, { label: true }, {}] },
    { fields: {} },
  ]);

  const out = await run(db, batchId);
  assert.equal(out.found, true);
  if (!out.found) return;
  assert.equal(out.closed, true);
  assert.equal(out.results[0]!.stockNumber, "2026-0001");
  assert.equal(out.results[0]!.incomplete, undefined);
  assert.deepEqual(out.results[1], { workId: workIds[1], skipped: true });

  const pieces = db.rows("pieces");
  assert.equal(pieces.length, 1, "no stock record for the empty work");
  assert.equal(pieces[0]!.id, workIds[0], "the record takes the work's id");
  assert.equal(pieces[0]!.maker_id, makerId);
  assert.equal(db.rows("makers").length, 2, "capture creates no maker");
  assert.deepEqual(
    db.rows("piece_images").map((i) => i.role),
    ["front", "document", "detail"],
  );
  assert.equal(db.rows("piece_financials")[0]!.purchase_date, "2026-07-15");
  const [w0, w1] = db.rows("capture_works");
  assert.equal(w0!.status, "pushed");
  assert.equal(w0!.pushed_piece_id, pieces[0]!.id);
  assert.equal(w1!.status, "skipped");
  assert.equal(db.rows("capture_batches")[0]!.status, "pushed");

  // Pushing again adds nothing.
  const again = await run(db, batchId);
  assert.ok(again.found && again.results.length === 0);
  assert.equal(db.rows("pieces").length, 1);
});

test("an unmatched or ambiguous maker is kept in the comments, never created", async () => {
  const db = new FakeDb();
  db.rows("makers").push(
    { id: randomUUID(), display_name: "Shibata Zeshin" },
    { id: randomUUID(), display_name: "Shibata Zéshin" },
    { id: randomUUID(), display_name: "LacquerXBoxYZ" },
  );
  const { batchId } = seed(db, [
    { fields: { maker: "Attributed to Unno Shomin" } },
    { fields: { maker: "Shibata Zeshin" } },
    { fields: { maker: "Lacquer_Box%" } },
  ]);
  const out = await run(db, batchId);
  assert.ok(out.found && out.results.every((r) => r.stockNumber));
  const pieces = db.rows("pieces");
  assert.deepEqual(pieces.map((p) => p.maker_id), [null, null, null]);
  assert.match(String(pieces[0]!.comments), /^Maker \(from capture\): Attributed to Unno Shomin$/m);
  assert.match(String(pieces[1]!.comments), /Maker \(from capture\): Shibata Zeshin/);
  assert.match(String(pieces[2]!.comments), /Maker \(from capture\): Lacquer_Box%/);
  assert.equal(db.rows("makers").length, 3);
});

test("two pushes at once create each stock record once", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [
    { fields: { title: "A" }, photos: [{}, {}] },
    { fields: { title: "B" }, photos: [{}] },
    { fields: { title: "C" }, photos: [{}, {}, {}] },
  ]);
  const [a, b] = await Promise.all([run(db, batchId), run(db, batchId)]);
  assert.equal(db.rows("pieces").length, 3);
  assert.equal(db.rows("piece_images").length, 6);
  const all = [...(a.found ? a.results : []), ...(b.found ? b.results : [])];
  assert.equal(all.filter((r) => r.stockNumber && !r.incomplete).length, 3);
  assert.ok(all.filter((r) => r.busy).length + all.filter((r) => r.stockNumber).length >= 3);
  assert.ok(db.rows("capture_works").every((w) => w.status === "pushed"));
});

test("a photo that fails to copy keeps the work to push again, on the same record", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Inro" }, photos: [{}, {}] }]);
  const second = db.rows("capture_photos")[1]!;
  db.failDownloadOnce.add(`captures/${second.storage_path}`);

  const first = await run(db, batchId);
  assert.ok(first.found);
  if (!first.found) return;
  assert.equal(first.results[0]!.incomplete, true);
  assert.equal(first.results[0]!.photosFailed, 1);
  assert.equal(first.closed, false);
  const work = db.rows("capture_works")[0]!;
  assert.equal(work.status, "draft");
  assert.equal(work.pushed_at, null, "the claim is released");
  assert.ok(work.pushed_piece_id);

  const retry = await run(db, batchId);
  assert.ok(retry.found && retry.results[0]!.stockNumber === "2026-0001" && !retry.results[0]!.incomplete);
  assert.equal(db.rows("pieces").length, 1);
  assert.equal(db.rows("piece_images").length, 2);
  assert.equal(db.rows("capture_works")[0]!.status, "pushed");
  assert.equal(db.rows("capture_batches")[0]!.status, "pushed");
});

test("a push cut off part way is resumed after the claim lapses, not duplicated", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Netsuke" }, photos: [{}, {}] }]);
  const photo = db.rows("capture_photos")[1]!;
  const t0 = new Date("2026-07-15T10:00:00Z");
  const reached = new Promise<void>((r) => db.hang.set(`captures/${photo.storage_path}`, r));
  void run(db, batchId, t0); // never finishes: the platform cut it off
  await reached;
  db.hang.clear();
  assert.equal(db.rows("pieces").length, 1);

  // While the claim holds, another push leaves the work alone.
  const during = await run(db, batchId, new Date(t0.getTime() + 60_000));
  assert.ok(during.found && during.results[0]!.busy === true);

  const later = await run(db, batchId, new Date(t0.getTime() + (LEASE_MINUTES + 1) * 60_000));
  assert.ok(later.found && later.results[0]!.stockNumber === "2026-0001");
  assert.equal(db.rows("pieces").length, 1);
  assert.equal(db.rows("piece_images").length, 2);
  assert.equal(db.rows("capture_works")[0]!.status, "pushed");
});

test("a failed piece insert leaves the work free to push again", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Tsuba" }, photos: [{}] }]);
  db.failOps.add("pieces:insert");
  const out = await run(db, batchId);
  assert.ok(out.found && out.results[0]!.error);
  const work = db.rows("capture_works")[0]!;
  assert.equal(work.status, "draft");
  assert.equal(work.pushed_at, null);
  db.failOps.clear();
  const retry = await run(db, batchId);
  assert.ok(retry.found && retry.results[0]!.stockNumber);
  assert.equal(db.rows("pieces").length, 1);
});

/** The write that records the new stock record on the capture work. */
const recordsPiece = (table: string, op: string, payload: unknown) =>
  table === "capture_works" && op === "update" && "pushed_piece_id" in (payload as Row) && !("status" in (payload as Row));

for (const ledger of ["jvb", "external"] as const) {
  test(`a work whose record was created but not recorded gets no second record (${ledger})`, async () => {
    const db = new FakeDb();
    const table = ledger === "jvb" ? "pieces" : "external_pieces";
    const { batchId, workIds } = seed(db, [{ fields: { title: "Inro" }, photos: [{}, {}] }], { ledger });
    const t0 = new Date("2026-07-15T10:00:00Z");
    // Writes to the capture work fail after the insert: recording the record
    // and letting go of the claim both, so the claim has to lapse.
    let broken = true;
    db.intercept = (t, op, payload) => {
      if (!broken) return;
      if (recordsPiece(t, op, payload)) return "fail";
      if (t === "capture_works" && op === "update" && (payload as Row).pushed_at === null) return "fail";
    };
    const first = await run(db, batchId, t0);
    broken = false;
    assert.ok(first.found);
    if (!first.found) return;
    assert.ok(first.results[0]!.error);
    assert.equal(first.results[0]!.incomplete, true);
    assert.match(String(first.results[0]!.stockNumber), /2026-0001$/);
    const work = db.rows("capture_works")[0]!;
    assert.equal(work.status, "draft");
    assert.equal(work.pushed_piece_id, null, "the record was never written down");
    assert.equal(db.rows(table).length, 1);

    const during = await run(db, batchId, new Date(t0.getTime() + 60_000));
    assert.ok(during.found && during.results[0]!.busy === true);

    const later = await run(db, batchId, new Date(t0.getTime() + (LEASE_MINUTES + 1) * 60_000));
    assert.ok(later.found && !later.results[0]!.incomplete && !later.results[0]!.error);
    assert.match(String(later.results[0]!.stockNumber), /2026-0001$/);
    assert.equal(db.rows(table).length, 1, "one stock record");
    assert.equal(db.rows("pieces").length + db.rows("external_pieces").length, 1);
    assert.equal(db.rows("piece_images").length, 2);
    assert.equal(work.status, "pushed");
    assert.equal(work.pushed_piece_id, workIds[0]);
  });
}

test("a failed record write is released, and pushing again at once continues on the record", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Inro" }, photos: [{}] }]);
  let failures = 1;
  db.intercept = (t, op, payload) => (recordsPiece(t, op, payload) && failures-- > 0 ? "fail" : undefined);
  const first = await run(db, batchId);
  assert.ok(first.found && first.results[0]!.error && first.results[0]!.incomplete);
  assert.equal(db.rows("capture_works")[0]!.pushed_at, null);
  const retry = await run(db, batchId);
  assert.ok(retry.found && retry.results[0]!.stockNumber === "2026-0001" && !retry.results[0]!.error);
  assert.equal(db.rows("pieces").length, 1);
  assert.equal(db.rows("capture_works")[0]!.status, "pushed");
});

test("a push cut off between creating the record and recording it is resumed, not duplicated", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Netsuke" }, photos: [{}] }]);
  const t0 = new Date("2026-07-15T10:00:00Z");
  let cut: () => void = () => undefined;
  const reached = new Promise<void>((r) => (cut = r));
  db.intercept = (t, op, payload) => {
    if (!recordsPiece(t, op, payload)) return;
    cut();
    return "hang";
  };
  void run(db, batchId, t0);
  await reached;
  db.intercept = null;
  assert.equal(db.rows("pieces").length, 1);

  const later = await run(db, batchId, new Date(t0.getTime() + (LEASE_MINUTES + 1) * 60_000));
  assert.ok(later.found && later.results[0]!.stockNumber === "2026-0001" && !later.results[0]!.incomplete);
  assert.equal(db.rows("pieces").length, 1);
  assert.equal(db.rows("piece_images").length, 1);
  assert.equal(db.rows("capture_works")[0]!.status, "pushed");
});

test("an insert whose reply was lost is found on the next push", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Tsuba" }, photos: [{}] }]);
  let lost = 1;
  db.intercept = (t, op) => (t === "pieces" && op === "insert" && lost-- > 0 ? "lost" : undefined);
  const first = await run(db, batchId);
  assert.ok(first.found && first.results[0]!.error);
  assert.equal(db.rows("pieces").length, 1, "the insert did reach the database");
  assert.equal(db.rows("capture_works")[0]!.pushed_at, null);

  const retry = await run(db, batchId);
  assert.ok(retry.found && retry.results[0]!.stockNumber === "2026-0001" && !retry.results[0]!.error);
  assert.equal(db.rows("pieces").length, 1);
  assert.equal(db.rows("capture_works")[0]!.status, "pushed");
});

test("an insert that runs into a record created meanwhile is refused and that record is used", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Kogo" } }, { fields: { title: "Kogai" } }]);
  let once = true;
  db.intercept = (t, op, payload) => {
    if (t !== "pieces" || op !== "insert" || !once) return;
    once = false;
    // An earlier run's insert, still on its way, lands first.
    db.rows("pieces").push(db.onInsert("pieces", { ...(payload as Row) }));
  };
  const out = await run(db, batchId);
  assert.ok(out.found && out.results.every((r) => !r.error && !r.incomplete));
  if (!out.found) return;
  assert.equal(out.results[0]!.stockNumber, "2026-0001");
  assert.equal(out.results[1]!.stockNumber, "2026-0002", "the refused insert used no number");
  assert.deepEqual(db.rows("pieces").map((p) => p.id), workIds);
  assert.equal(db.rows("piece_financials").length, 2);
});

/** An invoice with one page (and its squared version) in the captures bucket. */
function seedInvoice(db: FakeDb, inv: Row) {
  const id = randomUUID();
  db.rows("capture_invoices").push({ id, vendor: "Dealer C", invoice_date: "2026-07-10", total: 1250, currency: "EUR", ...inv });
  const page = randomUUID();
  const original = `invoices/${id}/${randomUUID()}.jpg`;
  const squared = `invoices/${id}/${randomUUID()}.jpg`;
  db.rows("capture_invoice_pages").push({ id: page, invoice_id: id, storage_path: original, squared_path: squared, page_no: 1 });
  db.objects.set(`captures/${original}`, IMG);
  db.objects.set(`captures/${squared}`, Buffer.from("squared"));
  return { id, page };
}

test("a linked invoice is attached once; cost only when it covers one item", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
  const solo = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: solo.id, work_id: workIds[0], piece_id: null });

  await run(db, batchId);
  const piece = db.rows("pieces")[0]!;
  const docs = db.rows("piece_documents");
  assert.equal(docs.length, 1);
  assert.equal(docs[0]!.storage_path, `${piece.id}/${solo.page}.jpg`);
  assert.equal(db.objects.get(`piece-documents/${piece.id}/${solo.page}.jpg`)?.toString(), "squared");
  const fin = db.rows("piece_financials")[0]!;
  assert.equal(fin.purchase_invoice_document_id, docs[0]!.id);
  assert.equal(fin.purchase_date, "2026-07-10", "the invoice date wins over the batch day");
  assert.equal(fin.purchase_cost, 1250);
  assert.equal(fin.purchase_currency, "EUR");

  // Attaching again (a second Save on the link screen) changes nothing.
  // @ts-ignore - the stand-in
  assert.equal(await attachInvoiceToPiece(db, db.rows("capture_invoices")[0], piece.id, { prefill: true, setCost: true }), true);
  assert.equal(db.rows("piece_documents").length, 1);
});

test("an invoice's currency is written only as a code the studio knows; one it cannot read leaves the cost", async () => {
  const cases: [string | null, number | null, string][] = [
    ["usd", 1250, "USD"], // typed in lower case
    [" JPY ", 1250, "JPY"],
    ["Yen", null, "GBP"], // not a code: no cost under the GBP default
    ["£", null, "GBP"],
    ["", 1250, "GBP"], // no currency at all: the cost as before
    [null, 1250, "GBP"],
  ];
  for (const [currency, cost, code] of cases) {
    const db = new FakeDb();
    const { batchId, workIds } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
    const inv = seedInvoice(db, { currency });
    db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: workIds[0], piece_id: null });
    await run(db, batchId);
    const fin = db.rows("piece_financials")[0]!;
    assert.equal(fin.purchase_cost, cost, `cost for ${JSON.stringify(currency)}`);
    assert.equal(fin.purchase_currency, code, `currency for ${JSON.stringify(currency)}`);
    assert.equal(fin.purchase_date, "2026-07-10", "the invoice date is filled either way");
  }
});

test("the capture app's currency list is the studio's", async () => {
  // @ts-ignore TS5097 - test only, read-only
  const { RATE_CURRENCIES } = await import("../../../studio/src/lib/fx.ts");
  assert.deepEqual([...PURCHASE_CURRENCIES].sort(), [...(RATE_CURRENCIES as Set<string>)].sort());
  assert.equal(purchaseCurrencyCode("eur"), "EUR");
  assert.equal(purchaseCurrencyCode("Euro"), null);
  assert.equal(purchaseCurrencyCode(12), null);
});

test("an invoice covering a captured work and an existing record prefills no cost, and never replaces one", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Box" } }]);
  const existing = randomUUID();
  db.rows("piece_ref").push({ id: existing, ledger: "jvb" });
  db.rows("piece_financials").push({ piece_id: existing, purchase_date: null, purchase_cost: 900, purchase_currency: "GBP", purchase_invoice_document_id: null });
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push(
    { invoice_id: inv.id, work_id: workIds[0], piece_id: null },
    { invoice_id: inv.id, work_id: null, piece_id: existing },
  );

  await run(db, batchId);
  const fin = db.rows("piece_financials").find((f) => f.piece_id === db.rows("pieces")[0]!.id)!;
  assert.equal(fin.purchase_cost, null, "the total covers two items");
  assert.equal(fin.purchase_date, "2026-07-10");

  // @ts-ignore - the stand-in
  assert.equal(await attachInvoiceToPiece(db, db.rows("capture_invoices")[0], existing, { prefill: true, setCost: true }), true);
  const old = db.rows("piece_financials").find((f) => f.piece_id === existing)!;
  assert.equal(old.purchase_cost, 900, "a cost already entered stays");
  assert.equal(old.purchase_date, "2026-07-10");
  assert.ok(old.purchase_invoice_document_id);
});

test("several invoices on one work are all attached, with no figures guessed", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Box" } }]);
  const a = seedInvoice(db, { created_at: "2026-07-10T10:00:00Z" });
  const b = seedInvoice(db, { created_at: "2026-07-11T10:00:00Z", total: 80, invoice_date: "2026-07-11" });
  db.rows("capture_invoice_links").push(
    { invoice_id: a.id, work_id: workIds[0], piece_id: null },
    { invoice_id: b.id, work_id: workIds[0], piece_id: null },
  );
  await run(db, batchId);
  assert.equal(db.rows("piece_documents").length, 2);
  const fin = db.rows("piece_financials")[0]!;
  assert.equal(fin.purchase_cost, null);
  assert.equal(fin.purchase_invoice_document_id, null);
  assert.equal(fin.purchase_date, "2026-07-15", "the batch's London day");
});

test("the batch day goes on the fresh record even when a photo failed, and a retry leaves it", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
  db.failDownloadOnce.add(`captures/${db.rows("capture_photos")[0]!.storage_path}`);
  await run(db, batchId);
  const fin = db.rows("piece_financials")[0]!;
  assert.equal(fin.purchase_date, "2026-07-15");
  const retry = await run(db, batchId);
  assert.ok(retry.found && !retry.results[0]!.incomplete && !retry.results[0]!.adminToFinish);
  assert.equal(fin.purchase_date, "2026-07-15");
});

test("the batch stays open when the remaining count cannot be read", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "A" } }]);
  const original = db.from.bind(db);
  // The final head-count select fails; everything else works.
  db.from = (table: string) => {
    const q = original(table);
    if (table !== "capture_works") return q;
    const select = q.select.bind(q);
    q.select = (cols?: string, opts?: { count?: string; head?: boolean }) =>
      opts?.head ? (Object.assign(select(cols, opts), { then: (res: (v: unknown) => unknown) => Promise.resolve(res({ data: null, error: { message: "timeout" }, count: null })) }) as never) : select(cols, opts);
    return q;
  };
  const out = await run(db, batchId);
  assert.ok(out.found && out.closed === false);
  assert.equal(db.rows("capture_batches")[0]!.status, "draft");
});

// ---------------------------------------------------------------------------
// Figures only on the record a push inserts (push.ts point 5), and
// Invoices to attach (pendingInvoiceAttachments / attachPendingInvoice)
// ---------------------------------------------------------------------------

const NOW = new Date("2026-12-01T10:00:00Z");

/** An existing stock record with nothing entered yet: a target for a forged capture work. */
function seedExisting(db: FakeDb): string {
  const piece = db.onInsert("pieces", { title: "Sold long ago" });
  db.rows("pieces").push(piece);
  return piece.id as string;
}

/** What the list shows for a pair, which Attach sends back. */
function shown(db: FakeDb, invoiceId: string, pieceId: string, pageId: string) {
  const inv = db.rows("capture_invoices").find((i) => i.id === invoiceId)!;
  return { invoiceId, pieceId, pageId, vendor: (inv.vendor ?? null) as string | null, invoiceDate: (inv.invoice_date ?? null) as string | null };
}

const fileOf = (db: FakeDb, pieceId: string) => db.rows("piece_financials").find((f) => f.piece_id === pieceId)!;

test("a staff push fills the figures of the record it creates, as an admin's does", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: workIds[0], piece_id: null });
  const out = await runAsStaff(db, batchId, NOW);
  assert.ok(out.found && !out.results[0]!.incomplete && !out.results[0]!.continuedRecord);
  const fin = db.rows("piece_financials")[0]!;
  assert.equal(fin.purchase_cost, 1250);
  assert.equal(fin.purchase_date, "2026-07-10");
  assert.ok(fin.purchase_invoice_document_id);
});

for (const forged of ["work id", "pushed_piece_id"] as const) {
  for (const admin of [false, true]) {
    test(`a${admin ? "n admin's" : " staff"} push never writes figures or invoices on an existing record named by the ${forged}`, async () => {
      const db = new FakeDb();
      const target = seedExisting(db);
      const { batchId, workIds } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
      const work = db.rows("capture_works")[0]!;
      if (forged === "work id") {
        work.id = target;
        for (const p of db.rows("capture_photos")) {
          const old = p.storage_path as string;
          const moved = old.replace(workIds[0]!, target);
          db.objects.set(`captures/${moved}`, db.objects.get(`captures/${old}`)!);
          p.storage_path = moved;
          p.work_id = target;
        }
      } else {
        work.pushed_piece_id = target;
      }
      const inv = seedInvoice(db, { total: 50, currency: "GBP" });
      db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: work.id, piece_id: null });

      const out = await run(db, batchId, NOW, admin);
      assert.ok(out.found);
      if (!out.found) return;
      const r = out.results[0]!;
      assert.ok(!r.error && !r.incomplete, "the work is finished, not left to push for ever");
      assert.equal(r.continuedRecord, true);
      // Only an admin is told what is left (it reads what staff may not see).
      assert.equal(Boolean(r.adminToFinish), admin);
      assert.equal(Boolean(r.purchaseDateMissing), admin);
      const fin = fileOf(db, target);
      assert.deepEqual([fin.purchase_cost, fin.purchase_date, fin.purchase_invoice_document_id], [null, null, null]);
      assert.equal(db.rows("piece_documents").length, 0);
      assert.equal(db.rows("pieces").length, 1, "no second record");
      assert.equal(db.rows("piece_images").length, 1, "the photos still go on (staff may add images)");
      assert.equal(db.rows("capture_works")[0]!.status, "pushed");

      // Listed for an admin beside the record it names; confirming files the
      // page as a purchase-invoice document and writes no figures.
      // @ts-ignore - the stand-in
      const pending = await pendingInvoiceAttachments(db);
      assert.deepEqual(pending, [{ invoiceId: inv.id, pieceId: target, workId: work.id, pageId: inv.page }]);
      // @ts-ignore - the stand-in
      assert.equal(await attachPendingInvoice(db, shown(db, inv.id, target, inv.page)), "attached");
      assert.deepEqual(db.rows("piece_documents").map((d) => [d.doc_type, d.storage_path]), [["purchase_invoice", `${target}/${inv.page}.jpg`]]);
      assert.deepEqual([fin.purchase_cost, fin.purchase_date, fin.purchase_invoice_document_id], [null, null, null]);
      // @ts-ignore - the stand-in
      assert.deepEqual(await pendingInvoiceAttachments(db), []);
    });
  }
}

test("a push that ran into an existing record's id on insert writes no figures there", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Kogo" } }]);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: workIds[0], piece_id: null });
  let once = true;
  db.intercept = (t, op, payload) => {
    if (t !== "pieces" || op !== "insert" || !once) return;
    once = false;
    db.rows("pieces").push(db.onInsert("pieces", { ...(payload as Row) }));
  };
  const out = await run(db, batchId, NOW);
  assert.ok(out.found && out.results[0]!.continuedRecord && out.results[0]!.adminToFinish && !out.results[0]!.incomplete);
  assert.equal(db.rows("piece_financials")[0]!.purchase_cost, null);
  assert.equal(db.rows("piece_documents").length, 0);
});

test("a retry after a failed photo finishes the work; what the first run attached stays", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: workIds[0], piece_id: null });
  db.failDownloadOnce.add(`captures/${db.rows("capture_photos")[0]!.storage_path}`);

  const first = await runAsStaff(db, batchId, NOW);
  assert.ok(first.found && first.results[0]!.incomplete && first.results[0]!.photosFailed === 1);
  const fin = db.rows("piece_financials")[0]!;
  assert.equal(fin.purchase_cost, 1250, "the fresh record's figures went on in the first run");

  const retry = await run(db, batchId, NOW);
  assert.ok(retry.found && !retry.results[0]!.incomplete && retry.results[0]!.continuedRecord && !retry.results[0]!.adminToFinish);
  assert.equal(db.rows("piece_images").length, 1);
  assert.equal(db.rows("piece_documents").length, 1);
  // @ts-ignore - the stand-in
  assert.deepEqual(await pendingInvoiceAttachments(db), []);
});

test("a staff push writes the batch day on its fresh record even when a photo failed", async () => {
  const db = new FakeDb();
  const { batchId } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
  db.failDownloadOnce.add(`captures/${db.rows("capture_photos")[0]!.storage_path}`);
  await runAsStaff(db, batchId, NOW);
  assert.equal(db.rows("piece_financials")[0]!.purchase_date, "2026-07-15");
});

test("a retry after the invoice failed leaves the invoice for an admin, who files it", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: workIds[0], piece_id: null });
  db.failDownloadOnce.add(`captures/${db.rows("capture_invoice_pages")[0]!.squared_path}`);

  const first = await runAsStaff(db, batchId, NOW);
  assert.ok(first.found && first.results[0]!.invoiceFailed);
  assert.equal(db.rows("piece_financials")[0]!.purchase_date, null, "no batch-day stand-in while the invoice is missing");
  const retry = await runAsStaff(db, batchId, NOW);
  assert.ok(retry.found && !retry.results[0]!.incomplete && retry.results[0]!.continuedRecord);
  assert.equal(retry.found && retry.results[0]!.adminToFinish, undefined, "staff are not told details");
  assert.equal(db.rows("capture_works")[0]!.status, "pushed");

  const piece = db.rows("pieces")[0]!.id as string;
  // @ts-ignore - the stand-in
  assert.deepEqual(await pendingInvoiceAttachments(db), [{ invoiceId: inv.id, pieceId: piece, workId: workIds[0], pageId: inv.page }]);
  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, shown(db, inv.id, piece, inv.page)), "attached");
  assert.equal(db.rows("piece_documents").length, 1);
  assert.equal(db.rows("piece_financials")[0]!.purchase_cost, null, "the figures are the studio's to enter");
});

test("a staff link to an existing record waits for an admin; a pair not waiting is refused", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  const other = seedExisting(db);
  const inv = seedInvoice(db, { total: 900, currency: "EUR", invoice_date: "2026-06-30" });
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: null, piece_id: target });

  // @ts-ignore - the stand-in
  assert.deepEqual(await pendingInvoiceAttachments(db), [{ invoiceId: inv.id, pieceId: target, workId: null, pageId: inv.page }]);
  // A record the invoice is not waiting for (one taken from a request) gets nothing.
  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, shown(db, inv.id, other, inv.page)), "not pending");
  assert.equal(db.rows("piece_documents").length, 0);

  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, shown(db, inv.id, target, inv.page)), "attached");
  assert.equal(db.rows("piece_documents").length, 1);
  assert.equal(fileOf(db, target).purchase_cost, null);
  // Once filed it is no longer listed; confirming again changes nothing.
  // @ts-ignore - the stand-in
  assert.deepEqual(await pendingInvoiceAttachments(db), []);
  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, shown(db, inv.id, target, inv.page)), "attached");
  assert.equal(db.rows("piece_documents").length, 1);
});

test("waiting pairs leave out draft works, records that are gone and invoices with no page", async () => {
  const db = new FakeDb();
  const { workIds } = seed(db, [{ fields: { title: "Draft" } }]);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push(
    // A draft work: its own push attaches the invoice.
    { invoice_id: inv.id, work_id: workIds[0], piece_id: null },
    // A record id with no record behind it.
    { invoice_id: inv.id, work_id: null, piece_id: randomUUID() },
  );
  const bare = randomUUID();
  db.rows("capture_invoices").push({ id: bare, vendor: "No pages", invoice_date: null, total: 5, currency: "GBP" });
  db.rows("capture_invoice_links").push({ invoice_id: bare, work_id: null, piece_id: seedExisting(db) });
  // @ts-ignore - the stand-in
  assert.deepEqual(await pendingInvoiceAttachments(db), []);
});

test("works pushed before 21 November (invoices filed under random names) are not listed again", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  const { workIds } = seed(db, [{ fields: { title: "Old" } }]);
  Object.assign(db.rows("capture_works")[0]!, { status: "pushed", pushed_piece_id: target, pushed_at: "2026-11-10T12:00:00Z" });
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: workIds[0], piece_id: null });
  // @ts-ignore - the stand-in
  assert.deepEqual(await pendingInvoiceAttachments(db), []);
  // Pushed on or after the day: listed.
  db.rows("capture_works")[0]!.pushed_at = "2026-11-21T09:00:00Z";
  // @ts-ignore - the stand-in
  assert.equal((await pendingInvoiceAttachments(db)).length, 1);
});

test("a document of another type planted at the page's path neither hides the invoice nor is reused", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: null, piece_id: target });
  // What staff may write: a non-invoice document at the path, with their own bytes.
  db.rows("piece_documents").push({ id: randomUUID(), piece_id: target, doc_type: "other", storage_path: `${target}/${inv.page}.jpg` });
  db.objects.set(`piece-documents/${target}/${inv.page}.jpg`, Buffer.from("staff bytes"));

  // @ts-ignore - the stand-in
  assert.equal((await pendingInvoiceAttachments(db)).length, 1);
  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, shown(db, inv.id, target, inv.page)), "attached");
  const invoiceDocs = db.rows("piece_documents").filter((d) => d.doc_type === "purchase_invoice");
  assert.equal(invoiceDocs.length, 1, "a purchase-invoice row of its own");
  assert.equal(db.objects.get(`piece-documents/${target}/${inv.page}.jpg`)?.toString(), "squared", "the captured page, not the planted bytes");
});

test("a page put in front of the one the admin saw is refused", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: null, piece_id: target });
  db.rows("capture_invoice_pages").push({ id: randomUUID(), invoice_id: inv.id, storage_path: `invoices/${inv.id}/${randomUUID()}.jpg`, squared_path: null, page_no: 0 });
  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, shown(db, inv.id, target, inv.page)), "changed");
  assert.equal(db.rows("piece_documents").length, 0);
});

test("an admin's retry that finds no purchase date on the record says so; a staff one does not", async () => {
  for (const admin of [true, false]) {
    const db = new FakeDb();
    const { batchId } = seed(db, [{ fields: { title: "Box" }, photos: [{}] }]);
    // The insert lands but its reply is lost: the batch day never went on.
    let lost = 1;
    db.intercept = (t, op) => (t === "pieces" && op === "insert" && lost-- > 0 ? "lost" : undefined);
    await run(db, batchId, NOW, admin);
    db.intercept = null;
    const retry = await run(db, batchId, NOW, admin);
    assert.ok(retry.found && !retry.results[0]!.incomplete && retry.results[0]!.continuedRecord);
    assert.equal(retry.found && Boolean(retry.results[0]!.purchaseDateMissing), admin);
    assert.equal(db.rows("piece_financials")[0]!.purchase_date, null);
  }
});

test("the list reads every link, past the first thousand", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  for (let i = 0; i < 1005; i++) {
    db.rows("capture_invoice_links").push({ invoice_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, work_id: null, piece_id: randomUUID() });
  }
  const inv = seedInvoice(db, {});
  // Sorts after every filler link.
  const last = "ffffffff-ffff-4fff-bfff-ffffffffffff";
  for (const t of ["capture_invoices", "capture_invoice_pages"]) for (const r of db.rows(t)) if (r.id === inv.id || r.invoice_id === inv.id) r[t === "capture_invoices" ? "id" : "invoice_id"] = last;
  db.rows("capture_invoice_links").push({ invoice_id: last, work_id: null, piece_id: target });
  // @ts-ignore - the stand-in
  assert.deepEqual((await pendingInvoiceAttachments(db)).map((p: { invoiceId: string }) => p.invoiceId), [last]);
});

test("a fresh run files the invoice and dates before anything that can stop it", async () => {
  const db = new FakeDb();
  const { batchId, workIds } = seed(db, [{ fields: { title: "Box" }, photos: [{}, {}] }]);
  const inv = seedInvoice(db, { total: 50, currency: "GBP" });
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: workIds[0], piece_id: null });
  // Recording the record fails once, after the insert.
  let once = true;
  db.intercept = (t, op, payload) =>
    t === "capture_works" && op === "update" && once && (payload as Row)?.pushed_piece_id ? ((once = false), "fail") : undefined;
  const first = await run(db, batchId, NOW);
  db.intercept = null;
  assert.ok(first.found && first.results[0]!.error);
  const fin = db.rows("piece_financials")[0]!;
  assert.equal(fin.purchase_cost, 50, "filed by the run that inserted the record");
  assert.ok(fin.purchase_invoice_document_id);

  const retry = await run(db, batchId, NOW);
  assert.ok(retry.found && !retry.results[0]!.incomplete && !retry.results[0]!.adminToFinish && !retry.results[0]!.purchaseDateMissing);
  assert.equal(db.rows("piece_documents").length, 1);
});

test("Attach files the first page the list shows, also when two pages share a number", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  const inv = seedInvoice(db, {});
  const low = "00000000-0000-4000-8000-000000000001";
  db.rows("capture_invoice_pages")[0]!.page_no = 1;
  const path = `invoices/${inv.id}/${randomUUID()}.jpg`;
  db.rows("capture_invoice_pages").push({ id: low, invoice_id: inv.id, storage_path: path, squared_path: null, page_no: 1 });
  db.objects.set(`captures/${path}`, Buffer.from("low page"));
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: null, piece_id: target });
  // @ts-ignore - the stand-in
  const [pair] = await pendingInvoiceAttachments(db);
  assert.equal(pair?.pageId, low);
  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, shown(db, inv.id, target, low)), "attached");
  assert.deepEqual(db.rows("piece_documents").map((d) => d.storage_path), [`${target}/${low}.jpg`]);
  // @ts-ignore - the stand-in
  assert.deepEqual(await pendingInvoiceAttachments(db), []);
});

test("an invoice whose vendor or date changed after the admin saw it is refused", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  const inv = seedInvoice(db, { vendor: "Dealer C", invoice_date: "2026-07-10" });
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: null, piece_id: target });
  const seen = shown(db, inv.id, target, inv.page);
  Object.assign(db.rows("capture_invoices")[0]!, { vendor: "Someone else", invoice_date: "2020-01-01" });
  // @ts-ignore - the stand-in
  assert.equal(await attachPendingInvoice(db, seen), "changed");
  assert.equal(db.rows("piece_documents").length, 0);
});

test("two attaches of the same invoice at once file it once", async () => {
  const db = new FakeDb();
  const target = seedExisting(db);
  const inv = seedInvoice(db, {});
  db.rows("capture_invoice_links").push({ invoice_id: inv.id, work_id: null, piece_id: target });
  const both = await Promise.all([
    // @ts-ignore - the stand-in
    attachPendingInvoice(db, shown(db, inv.id, target, inv.page)),
    // @ts-ignore - the stand-in
    attachPendingInvoice(db, shown(db, inv.id, target, inv.page)),
  ]);
  assert.deepEqual(both, ["attached", "attached"]);
  assert.equal(db.rows("piece_documents").filter((d) => d.doc_type === "purchase_invoice").length, 1);
});
