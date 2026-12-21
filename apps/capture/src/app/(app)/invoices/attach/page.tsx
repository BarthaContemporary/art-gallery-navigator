import Link from "next/link";
import { getSession, getSupabase, hasRole } from "@/lib/supabase";
import { capturePath, pendingInvoiceAttachments } from "@/lib/push";
import { AttachInvoiceList, type AttachItem } from "@/components/attach-invoice-list";

export const metadata = { title: "Invoices to attach" };
export const dynamic = "force-dynamic";

type Db = Parameters<typeof pendingInvoiceAttachments>[0];

/**
 * Invoices captured for an existing stock record that only an admin may put
 * on it (lib/push.ts point 5): an admin sees each invoice beside the record
 * it was linked to, and attaches or dismisses it.
 */
export default async function AttachInvoicesPage() {
  const session = await getSession();
  const admin = session ? hasRole(session.roles, "admin") : false;

  const header = (
    <div className="flex items-center justify-between">
      <h1 className="text-[20px] font-bold tracking-[-0.01em] text-ink-strong">Invoices to attach</h1>
      <Link href="/" className="text-[12px] text-ink-soft">Home</Link>
    </div>
  );

  if (!admin) {
    return (
      <div className="pt-1">
        {header}
        <p className="mt-3 text-[13px] text-ink-muted">
          Only an admin can put a purchase invoice and its figures on an existing inventory record.
        </p>
      </div>
    );
  }

  // The admin's own client: row policies let an admin read all of it.
  const supabase = await getSupabase();
  let pending: Awaited<ReturnType<typeof pendingInvoiceAttachments>>;
  try {
    pending = await pendingInvoiceAttachments(supabase as unknown as Db);
  } catch {
    return (
      <div className="pt-1">
        {header}
        <p className="mt-3 text-[13px] text-danger">The waiting invoices could not be read. Reload the page.</p>
      </div>
    );
  }

  const invoiceIds = [...new Set(pending.map((p) => p.invoiceId))];
  const pieceIds = [...new Set(pending.map((p) => p.pieceId))];
  const pageIds = [...new Set(pending.map((p) => p.pageId))];
  const [{ data: invoices }, { data: pieces }, { data: pages }] = await Promise.all([
    invoiceIds.length
      ? supabase.from("capture_invoices").select("id, vendor, reference, invoice_date, total, currency").in("id", invoiceIds)
      : Promise.resolve({ data: [] }),
    pieceIds.length
      ? supabase.from("vw_pieces_list").select("id, stock_number, title").in("id", pieceIds)
      : Promise.resolve({ data: [] }),
    pageIds.length
      ? supabase.from("capture_invoice_pages").select("id, invoice_id, storage_path, squared_path").in("id", pageIds)
      : Promise.resolve({ data: [] }),
  ]);
  const invoiceBy = new Map(
    ((invoices ?? []) as { id: string; vendor: string | null; reference: string | null; invoice_date: string | null; total: number | null; currency: string | null }[]).map((i) => [i.id, i]),
  );
  const pieceBy = new Map(((pieces ?? []) as { id: string; stock_number: string | null; title: string | null }[]).map((p) => [p.id, p]));
  const pageBy = new Map(
    ((pages ?? []) as { id: string; invoice_id: string; storage_path: string | null; squared_path: string | null }[]).map((p) => [p.id, p]),
  );

  const items: AttachItem[] = await Promise.all(
    pending.map(async (p) => {
      const inv = invoiceBy.get(p.invoiceId);
      const piece = pieceBy.get(p.pieceId);
      const page = pageBy.get(p.pageId);
      // Only a page of this invoice, where the upload route put it.
      const dir = `invoices/${p.invoiceId}`;
      const path = page ? (capturePath(page.squared_path, dir) ?? capturePath(page.storage_path, dir)) : null;
      const { data: signed } = path
        ? await supabase.storage.from("captures").createSignedUrl(path, 60 * 60)
        : { data: null };
      return {
        invoiceId: p.invoiceId,
        pieceId: p.pieceId,
        pageId: p.pageId,
        // What the document will be labelled with, which Attach checks is unchanged.
        vendor: inv?.vendor ?? null,
        invoiceDate: inv?.invoice_date ?? null,
        invoice:
          [inv?.vendor || inv?.reference || "Invoice", inv?.invoice_date, inv?.total != null ? `${inv?.currency ?? ""} ${inv?.total}`.trim() : null]
            .filter(Boolean)
            .join(" · "),
        record: piece ? [piece.stock_number, piece.title].filter(Boolean).join(" — ") || "Untitled record" : "A record in the trash",
        pageUrl: signed?.signedUrl ?? null,
      };
    }),
  );

  return (
    <div className="pt-1">
      {header}
      <p className="mt-1 text-[13px] text-ink-muted">
        Captured invoices linked to a record that already existed. Check that each invoice belongs to the record
        before attaching it: its first page goes on the record as a purchase-invoice document. Enter the purchase
        date and cost in the studio from that document.
      </p>
      <AttachInvoiceList items={items} />
    </div>
  );
}
