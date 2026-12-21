"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { jsonBody, messageOf, requestJson } from "@/lib/request";

export type AttachItem = {
  invoiceId: string;
  pieceId: string;
  /** What Attach checks is still as shown: the first page, the invoice's last change, the page's file. */
  pageId: string;
  invoiceUpdatedAt: string;
  pagePath: string;
  /** Whether attaching also fills the purchase date and cost (one invoice for the work). */
  figures: boolean;
  /** Vendor or reference, date and total, as one line. */
  invoice: string;
  /** Stock number and title of the record it was linked to. */
  record: string;
  /** A signed link to the invoice's first page, when it could be made. */
  pageUrl: string | null;
};

/** The admin's list on Invoices to attach: attach or dismiss each pair. */
export function AttachInvoiceList({ items }: { items: AttachItem[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(item: AttachItem, action: "attach" | "dismiss") {
    const key = `${item.invoiceId}|${item.pieceId}`;
    setBusy(key);
    setError(null);
    try {
      await requestJson(
        "/api/capture/invoices/pending",
        jsonBody("POST", {
          action,
          invoiceId: item.invoiceId,
          pieceId: item.pieceId,
          pageId: item.pageId,
          invoiceUpdatedAt: item.invoiceUpdatedAt,
          pagePath: item.pagePath,
        }),
      );
      router.refresh();
    } catch (e) {
      setError(messageOf(e, action === "attach" ? "The invoice could not be attached." : "The link could not be removed."));
    } finally {
      setBusy(null);
    }
  }

  if (items.length === 0) {
    return <p className="mt-8 text-center text-[13px] text-ink-soft">No invoices are waiting.</p>;
  }

  return (
    <div className="mt-4">
      {error ? <p className="mb-3 text-[12.5px] text-danger">{error}</p> : null}
      <ul className="space-y-3">
        {items.map((item) => {
          const key = `${item.invoiceId}|${item.pieceId}`;
          return (
            <li key={key} className="rounded-2xl border border-line bg-cell p-4">
              <div className="flex gap-3">
                {item.pageUrl ? (
                  <a href={item.pageUrl} target="_blank" rel="noreferrer" className="shrink-0">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={item.pageUrl} alt="First page of the invoice" className="h-20 w-16 rounded-md border border-line object-cover" />
                  </a>
                ) : null}
                <div className="min-w-0 text-[13px]">
                  <p className="font-semibold text-ink-strong">{item.invoice}</p>
                  <p className="mt-1 text-ink-muted">for {item.record}</p>
                  {!item.figures ? (
                    <p className="mt-1 text-[12px] text-ink-soft">
                      One of several invoices for this work: the document only, figures left for the studio.
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <button
                  onClick={() => act(item, "attach")}
                  disabled={busy !== null}
                  className="tap flex-1 rounded-xl bg-primary font-semibold text-primary-fg disabled:opacity-50"
                >
                  {busy === key ? "Attaching…" : "Attach"}
                </button>
                <button
                  onClick={() => act(item, "dismiss")}
                  disabled={busy !== null}
                  className="tap rounded-xl border border-line-control bg-control px-4 font-medium text-ink-body disabled:opacity-50"
                >
                  Dismiss
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
