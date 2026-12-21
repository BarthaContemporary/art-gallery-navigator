import { NextResponse } from "next/server";
import { UUID_PATTERN } from "@jvb/db/storage-path";
import { createServiceClient, getSupabase, hasRole, requireCapture } from "@/lib/supabase";
import { attachPendingInvoice } from "@/lib/push";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Attaching copies the invoice page into the documents bucket.
export const maxDuration = 60;

const ID = new RegExp(`^${UUID_PATTERN}$`);
const id = (v: unknown): string | null => (typeof v === "string" && ID.test(v) ? v : null);

/**
 * Invoices to attach (lib/push.ts pendingInvoiceAttachments): an admin
 * confirms one captured invoice for one stock record, or dismisses it.
 *
 *   { action: "attach", invoiceId, pieceId, pageId, invoiceUpdatedAt, pagePath }
 *       the invoice goes on the record, if it is still as the page showed it
 *   { action: "dismiss", invoiceId, pieceId }
 *       every link that puts this invoice beside this record is removed
 *
 * Admin only, checked before the service client is used: staff may not put
 * a purchase invoice or figures on a stock record. The pair must still be
 * one the links make; the record is never taken from the request alone.
 */
export async function POST(req: Request) {
  const gate = await requireCapture();
  if ("error" in gate) return NextResponse.json({ error: gate.error }, { status: gate.status });
  if (!hasRole(gate.session.roles, "admin")) {
    return NextResponse.json({ error: "Only an admin can attach invoices to inventory records." }, { status: 403 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    action?: unknown;
    invoiceId?: unknown;
    pieceId?: unknown;
    pageId?: unknown;
    invoiceUpdatedAt?: unknown;
    pagePath?: unknown;
  };
  const invoiceId = id(body.invoiceId);
  const pieceId = id(body.pieceId);
  if (!invoiceId || !pieceId) return NextResponse.json({ error: "Missing invoice or record" }, { status: 400 });

  if (body.action === "attach") {
    const pageId = id(body.pageId);
    const invoiceUpdatedAt = typeof body.invoiceUpdatedAt === "string" ? body.invoiceUpdatedAt : null;
    const pagePath = typeof body.pagePath === "string" ? body.pagePath : null;
    if (!pageId || !invoiceUpdatedAt || !pagePath) {
      return NextResponse.json({ error: "Reload the page and try again." }, { status: 400 });
    }
    let outcome: Awaited<ReturnType<typeof attachPendingInvoice>>;
    try {
      outcome = await attachPendingInvoice(createServiceClient(), { invoiceId, pieceId, pageId, invoiceUpdatedAt, pagePath });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Could not attach the invoice" }, { status: 500 });
    }
    if (outcome === "not pending") {
      return NextResponse.json({ error: "This invoice is no longer waiting for that record. Reload the page." }, { status: 409 });
    }
    if (outcome === "changed") {
      return NextResponse.json(
        { error: "This invoice was changed after the page was loaded. Reload the page and check it again." },
        { status: 409 },
      );
    }
    if (outcome === "failed") {
      return NextResponse.json({ error: "The invoice could not be attached. Try again." }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "dismiss") {
    // Every link that puts this invoice beside this record: to the record
    // itself, and to each captured work pushed onto it. Worked out here,
    // not taken from the request. The admin's own client (row policies).
    const supabase = await getSupabase();
    const { data: works, error: wErr } = await supabase
      .from("capture_works")
      .select("id")
      .eq("pushed_piece_id", pieceId);
    if (wErr) return NextResponse.json({ error: wErr.message }, { status: 500 });
    const workIds = ((works ?? []) as { id: string }[]).map((w) => w.id);
    const direct = await supabase.from("capture_invoice_links").delete().eq("invoice_id", invoiceId).eq("piece_id", pieceId);
    if (direct.error) return NextResponse.json({ error: direct.error.message }, { status: 500 });
    if (workIds.length) {
      const viaWorks = await supabase
        .from("capture_invoice_links")
        .delete()
        .eq("invoice_id", invoiceId)
        .in("work_id", workIds);
      if (viaWorks.error) return NextResponse.json({ error: viaWorks.error.message }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
