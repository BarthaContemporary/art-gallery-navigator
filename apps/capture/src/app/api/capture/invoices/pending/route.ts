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
 *   { action: "attach", invoiceId, pieceId }            the invoice goes on the record
 *   { action: "dismiss", invoiceId, pieceId, workId? }  the link is removed, nothing attached
 *
 * Admin only, checked before the service client is used: staff may not put
 * a purchase invoice or figures on a stock record. The pair must still be a
 * waiting one; the record is never taken from the request alone.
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
    workId?: unknown;
  };
  const invoiceId = id(body.invoiceId);
  const pieceId = id(body.pieceId);
  if (!invoiceId || !pieceId) return NextResponse.json({ error: "Missing invoice or record" }, { status: 400 });

  if (body.action === "attach") {
    let outcome: Awaited<ReturnType<typeof attachPendingInvoice>>;
    try {
      outcome = await attachPendingInvoice(createServiceClient(), { invoiceId, pieceId });
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Could not attach the invoice" }, { status: 500 });
    }
    if (outcome === "not pending") {
      return NextResponse.json({ error: "This invoice is no longer waiting for that record. Reload the page." }, { status: 409 });
    }
    if (outcome === "failed") {
      return NextResponse.json({ error: "The invoice could not be attached. Try again." }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "dismiss") {
    // The link that put the pair on the list: to the record itself, or to
    // the captured work pushed onto it. The admin's own client (row policies).
    const supabase = await getSupabase();
    const workId = id(body.workId);
    const del = supabase.from("capture_invoice_links").delete().eq("invoice_id", invoiceId);
    const { error } = await (workId ? del.eq("work_id", workId) : del.eq("piece_id", pieceId));
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
