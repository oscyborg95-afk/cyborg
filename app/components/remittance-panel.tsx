"use client";

import { useEffect, useMemo, useState } from "react";
import type { CourierRemittance } from "@/lib/types";
import type { PayoutEstimate } from "@/lib/payout-estimate";
import { useConfirm } from "./confirm-dialog";
import { Button, Card } from "./ui";

interface InvoiceSummary {
  invoice_no: string;
  lines: unknown[];
  gross_cod: number;
  collected_cod: number;
  vat: number;
  commission: number;
  delivery_charges: number;
  payable: number;
}

interface InvoicePreview {
  invoice: InvoiceSummary;
  source_line_count: number;
  matched_count: number;
  already_remitted_count: number;
  ignored: Array<{ waybill_id: string; order_no: string; reason: string }>;
  uncollected: Array<{ waybill_id: string; order_no: string; cod: number }>;
  return_count: number;
  seller_breakdown: Array<{
    sales_account_id: string; name: string; color: string; is_default: boolean;
    order_count: number; collected_cod: number; deductions: number; payable: number;
  }>;
}

interface SellerPayout {
  sales_account: { id: string; name: string; color: string };
  line_count: number;
  amount_due: number;
  lines: Array<{ remittance_line_id: string; waybill_id: string; order_no: string; customer_name: string; amount: number }>;
}

interface SellerPayment {
  id: string;
  sales_account_name: string;
  line_count: number;
  amount_paid: number;
  paid_at: string;
  payment_reference: string;
  cash_applied: boolean;
}

interface PayoutSummary {
  total_paid_to_me: number;
  paid_this_month: number;
  total_invoice_expected: number;
  total_gross_cod: number;
  courier_costs_and_deductions: number;
  total_variance: number;
  settlement_count: number;
  last_payout: { amount: number; paid_at: string; invoice_no: string } | null;
  month_label: string;
}

const money = (value: number) =>
  `Rs. ${Number(value || 0).toLocaleString("en-LK", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const invoiceDay = (date: string) =>
  new Date(`${date}T12:00:00+05:30`).toLocaleDateString("en-LK", {
    timeZone: "Asia/Colombo",
    weekday: "short",
    day: "numeric",
    month: "short",
  });

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const inputCls =
  "mt-1 min-h-11 w-full rounded-xl border-2 border-cardline bg-white/70 px-3 py-2 font-display text-base font-bold text-ink outline-none focus:border-gold sm:min-h-0 sm:text-sm";

export function RemittancePanel({
  outstandingCount,
  outstandingGross,
  onRecorded,
}: {
  outstandingCount: number;
  outstandingGross: number;
  onRecorded: (message: string) => Promise<void>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<InvoicePreview | null>(null);
  const [history, setHistory] = useState<CourierRemittance[]>([]);
  const [summary, setSummary] = useState<PayoutSummary | null>(null);
  const { confirm, confirmDialog } = useConfirm();
  const [amountReceived, setAmountReceived] = useState("");
  const [additionalTax, setAdditionalTax] = useState("0");
  const [otherDeductions, setOtherDeductions] = useState("0");
  const [paidAt, setPaidAt] = useState(
    `${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" })}T00:00`
  );
  const [cashApplied, setCashApplied] = useState(true);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sellerPayouts, setSellerPayouts] = useState<SellerPayout[]>([]);
  const [sellerPayments, setSellerPayments] = useState<SellerPayment[]>([]);
  const [settlingId, setSettlingId] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<PayoutEstimate | null>(null);
  const [estimateFailed, setEstimateFailed] = useState(false);

  async function loadEstimate() {
    try {
      const res = await fetch("/api/remittance/estimate");
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setEstimate(data.estimate ?? null);
      setEstimateFailed(false);
    } catch {
      setEstimateFailed(true);
    }
  }

  // Re-estimate whenever the set of delivered, unsettled orders changes
  // (tracking sync, a new delivery, a recorded invoice).
  useEffect(() => {
    const timer = window.setTimeout(() => void loadEstimate(), 0);
    return () => window.clearTimeout(timer);
  }, [outstandingCount, outstandingGross]);

  async function loadSellerPayouts() {
    const res = await fetch("/api/seller-settlements");
    const data = await res.json();
    if (res.ok) {
      setSellerPayouts(data.outstanding ?? []);
      setSellerPayments(data.settlements ?? []);
    }
  }

  async function loadHistory() {
    const res = await fetch("/api/remittance");
    const data = await res.json();
    if (res.ok) {
      setHistory(data.remittances ?? []);
      setSummary(data.summary ?? null);
      setError(null);
      await loadSellerPayouts();
    } else {
      setError(data.error || "Could not load payout history");
    }
  }
  useEffect(() => {
    let alive = true;
    fetch("/api/remittance")
      .then(async (res) => ({ ok: res.ok, data: await res.json() }))
      .then(({ ok, data }) => {
        if (alive && ok) {
          setHistory(data.remittances ?? []);
          setSummary(data.summary ?? null);
          setError(null);
        } else if (alive) {
          setError(data.error || "Could not load payout history");
        }
      })
      .catch(() => {
        if (alive) setError("Could not load payout history");
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadSellerPayouts(), 0);
    return () => window.clearTimeout(timer);
  }, []); // load once; later refreshes happen after remittance/seller writes

  async function paySeller(payout: SellerPayout) {
    const ok = await confirm({
      title: `Mark ${money(payout.amount_due)} paid to ${payout.sales_account.name}?`,
      message: `This will settle ${payout.line_count} waybill${payout.line_count === 1 ? "" : "s"} and subtract it from bank cash.`,
      confirmLabel: "Mark paid",
      danger: true,
    });
    if (!ok) return;
    setSettlingId(payout.sales_account.id);
    setError(null);
    try {
      const res = await fetch("/api/seller-settlements", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sales_account_id: payout.sales_account.id,
          paid_at: new Date().toISOString(),
          cash_applied: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      await onRecorded(`💜 ${money(data.settlement.amount_paid)} marked paid to ${data.settlement.sales_account_name}.`);
      await loadSellerPayouts();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record seller payment");
    } finally {
      setSettlingId(null);
    }
  }

  const expectedNet = useMemo(
    () => Math.max(0, (preview?.invoice.payable ?? 0) - Number(additionalTax || 0) - Number(otherDeductions || 0)),
    [preview, additionalTax, otherDeductions]
  );
  const variance = Number(amountReceived || 0) - expectedNet;

  async function inspectInvoice(selected: File) {
    setFile(selected);
    setPreview(null);
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("invoice", selected);
      form.set("mode", "preview");
      const res = await fetch("/api/remittance", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setPreview(data);
      setAmountReceived(String(data.invoice.payable));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read invoice");
    } finally {
      setBusy(false);
    }
  }

  async function recordPayout() {
    if (!file || !preview || busy) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("invoice", file);
      form.set("mode", "commit");
      form.set("paid_at", new Date(paidAt).toISOString());
      form.set("amount_received", amountReceived);
      form.set("additional_tax", additionalTax);
      form.set("other_deductions", otherDeductions);
      form.set("cash_applied", String(cashApplied));
      form.set("notes", notes);
      const res = await fetch("/api/remittance", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      const batch = data.remittance as CourierRemittance;
      await onRecorded(
        `💵 ${batch.invoice_no} recorded — ${money(batch.amount_received)} received` +
          (batch.cash_applied ? " and added to bank cash." : " (bank balance was left unchanged).")
      );
      setFile(null);
      setPreview(null);
      setNotes("");
      await loadHistory();
      await loadEstimate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record payout");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="min-w-0 !border-gold bg-gold/10 p-4 sm:p-5">
      {confirmDialog}
      <section aria-labelledby="payout-summary-title">
        <div className="mb-3">
          <h2 id="payout-summary-title" className="font-display text-lg font-extrabold text-ink">Courier paid you {summary ? money(summary.total_paid_to_me) : "—"}</h2>
          <p className="text-xs font-bold text-ink-soft">Saved settlements use the actual cash received, not gross COD.</p>
        </div>
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {[
            ["Actual cash received", summary ? summary.total_paid_to_me : null, "text-frog-dark", summary ? "All recorded payouts" : "Payout history unavailable"],
            [`Paid in ${summary?.month_label ?? "this month"}`, summary ? summary.paid_this_month : null, "text-frog-dark", summary ? "Actual receipts this month" : "Payout history unavailable"],
            ["Last payout", summary ? (summary.last_payout?.amount ?? 0) : null, "text-grape-dark", summary?.last_payout ? `${new Date(summary.last_payout.paid_at).toLocaleDateString("en-LK", { timeZone: "Asia/Colombo" })} · ${summary.last_payout.invoice_no}` : summary ? "No payouts recorded" : "Payout history unavailable"],
            estimate
              ? ["Awaiting courier payout", estimate.total.net, "text-gold-dark", `Est. bank deposit · ${plural(estimate.total.count, "parcel")}`]
              : ["Awaiting courier payout", outstandingGross, "text-gold-dark", `${plural(outstandingCount, "delivered order")} · gross COD${estimateFailed ? " (estimate unavailable)" : ""}`],
          ].map(([label, value, color, note], index) => (
            <div
              key={String(label)}
              className={`rounded-xl border-2 bg-white/70 p-3 ${
                index === 0 ? "col-span-2 border-frog lg:col-span-1" : "border-cardline"
              }`}
            >
              <p className="font-display text-xs font-extrabold uppercase tracking-wide text-ink-soft">{label}</p>
              <p className={`mt-1 font-display font-extrabold ${index === 0 ? "text-3xl" : "text-xl"} ${color}`}>{value === null ? "—" : money(Number(value))}</p>
              <p className="mt-1 text-xs font-bold text-ink-soft">{note}</p>
            </div>
          ))}
        </div>
        {estimate && estimate.total.count > 0 && (
          <div className="mt-2 rounded-xl border-2 border-gold/50 bg-white/60 p-3 text-xs font-bold text-ink-soft">
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="rounded-lg bg-surface/60 px-3 py-2">
                <p className="font-display text-xs font-extrabold uppercase tracking-wide">
                  {estimate.next.overdue ? "Invoice due now" : "Next invoice"} · delivered to {invoiceDay(estimate.next.period_end)}
                </p>
                <p className="font-display text-lg font-extrabold text-frog-dark">{money(estimate.next.net)}</p>
                <p>
                  {plural(estimate.next.count, "parcel")} · {money(estimate.next.gross_cod)} COD − {money(estimate.next.delivery_charges + estimate.next.commission + estimate.next.vat)} courier fees
                </p>
              </div>
              <div className="rounded-lg bg-surface/60 px-3 py-2">
                <p className="font-display text-xs font-extrabold uppercase tracking-wide">Invoice after that</p>
                <p className="font-display text-lg font-extrabold text-ink">{money(estimate.later.net)}</p>
                <p>
                  {estimate.later.count === 0
                    ? `Nothing delivered after ${invoiceDay(estimate.next.period_end)} yet`
                    : `${plural(estimate.later.count, "parcel")} delivered after ${invoiceDay(estimate.next.period_end)}`}
                </p>
              </div>
            </div>
            {estimate.partial.length > 0 && (
              <p className="mt-2 rounded-lg bg-flame-tint px-3 py-2 text-flame-dark">
                ⚠️ {plural(estimate.partial.length, "partial delivery")}: courier collected {money(estimate.partial.reduce((sum, p) => sum + p.collected_cod, 0))} of {money(estimate.partial.reduce((sum, p) => sum + p.total_cod, 0))} COD
                {estimate.partial.some((p) => !p.amount_known) ? " (some amounts unknown — counted as Rs. 0)" : ""}.
              </p>
            )}
            <p className="mt-2">
              Estimate = COD collected − delivery charge (usually {money(estimate.base_charge)}, {estimate.learned_from_lines > 0 ? `learned per city from ${plural(estimate.learned_from_lines, "past invoice line")}` : "from your courier cost setting"}) − {Number((estimate.commission_rate * 100).toFixed(2))}% commission
              {estimate.vat_rate > 0 ? ` − ${Number((estimate.vat_rate * 100).toFixed(2))}% VAT on fees` : ""}
              {estimate.prepaid_count > 0 ? ` · includes ${plural(estimate.prepaid_count, "prepaid parcel")} that only cost delivery` : ""}
              {" "}· gross COD {money(estimate.total.gross_cod)}.
            </p>
          </div>
        )}
        <div className="mt-2 grid gap-1 rounded-xl border border-gold/40 bg-white/50 p-2 text-xs font-bold text-ink-soft sm:grid-cols-2 lg:grid-cols-4">
          <span className="flex items-center justify-between gap-3 rounded-lg bg-surface/60 px-2 py-1.5"><span>Invoice expected</span><strong className="text-ink">{summary ? money(summary.total_invoice_expected) : "—"}</strong></span>
          <span className="flex items-center justify-between gap-3 rounded-lg bg-surface/60 px-2 py-1.5"><span>Gross COD settled</span><strong className="text-ink">{summary ? money(summary.total_gross_cod) : "—"}</strong></span>
          <span className="flex items-center justify-between gap-3 rounded-lg bg-surface/60 px-2 py-1.5"><span>Courier deductions</span><strong className="text-gold-dark">{summary ? money(summary.courier_costs_and_deductions) : "—"}</strong></span>
          <span className="flex items-center justify-between gap-3 rounded-lg bg-surface/60 px-2 py-1.5"><span>Total variance</span><strong className={Math.abs(summary?.total_variance ?? 0) < 0.01 ? "text-frog-dark" : "text-flame-dark"}>{summary ? money(summary.total_variance) : "—"}</strong></span>
        </div>
      </section>

      <div className="my-4 border-t-2 border-gold/30" />
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1 sm:min-w-64">
          <p className="font-display text-sm font-extrabold text-ink">
            💵 Friday courier settlement
          </p>
          <p className="font-display text-xs font-bold text-ink-soft">
            Upload the weekly courier invoice, verify the expected amount, then record the actual cash received.
          </p>

        </div>
        <label className="flex min-h-11 w-full cursor-pointer items-center justify-center rounded-xl border-2 border-gold bg-white/70 px-4 py-2 text-center font-display text-sm font-extrabold text-ink transition hover:bg-white sm:w-auto sm:text-xs">
          {busy ? "Reading…" : "📎 Choose courier invoice (.xlsx)"}
          <input
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden"
            disabled={busy}
            onChange={(event) => {
              const selected = event.target.files?.[0];
              if (selected) void inspectInvoice(selected);
              event.target.value = "";
            }}
          />
        </label>
      </div>

      {error && <p className="mt-3 rounded-xl bg-flame-tint p-2 font-display text-xs font-bold text-flame-dark">{error}</p>}

      {preview && (
        <div className="mt-4 space-y-4 border-t-2 border-gold/30 pt-4">
          <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {[
              ["Gross COD", preview.invoice.gross_cod],
              ["Delivery", -preview.invoice.delivery_charges],
              ["Commission", -preview.invoice.commission],
              ["Invoice VAT", -preview.invoice.vat],
              ["Invoice payable", preview.invoice.payable],
              ["My orders", preview.invoice.lines.length],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-xl bg-white/70 p-2">
                <p className="font-display text-xs font-extrabold uppercase text-ink-soft">{label}</p>
                <p className="font-display text-sm font-extrabold text-ink">
                  {label === "My orders" ? value : money(Number(value))}
                </p>
              </div>
            ))}
          </div>

          <p className="font-display text-xs font-bold text-ink-soft">
            Invoice <span className="text-ink">{preview.invoice.invoice_no}</span> · {preview.matched_count} of {preview.source_line_count} rows belong to your shipped orders · {preview.ignored.length} ignored
            {preview.already_remitted_count ? ` · ${preview.already_remitted_count} already recorded` : ""}
            {preview.return_count ? ` · ${plural(preview.return_count, "return charge")} deducted` : ""}.
          </p>

          {preview.uncollected.length > 0 && (
            <details className="rounded-xl bg-flame-tint px-3 py-2">
              <summary className="min-h-11 cursor-pointer font-display text-xs font-extrabold text-flame-dark sm:min-h-0">
                ⚠️ {plural(preview.uncollected.length, "parcel")} marked delivered with no cash collected: {money(preview.uncollected.reduce((total, row) => total + row.cod, 0))} of COD is missing. Ask the courier about these. They stay unpaid when you record this payout.
              </summary>
              <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                {preview.uncollected.map((row) => (
                  <p key={row.waybill_id} className="font-mono text-xs text-flame-dark">
                    {row.waybill_id} — {row.order_no} — {money(row.cod)}
                  </p>
                ))}
              </div>
            </details>
          )}

          {preview.seller_breakdown?.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2">
              {preview.seller_breakdown.map((seller) => (
                <div key={seller.sales_account_id} className="rounded-xl border-2 border-cardline bg-white/70 p-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-display text-sm font-extrabold text-ink">{seller.name}</span>
                    <span className="font-display text-lg font-extrabold text-frog-dark">{money(seller.payable)}</span>
                  </div>
                  <p className="mt-1 text-xs font-bold text-ink-soft">
                    {seller.order_count} waybill{seller.order_count === 1 ? "" : "s"} · {money(seller.collected_cod)} collected · {money(seller.deductions)} courier deductions
                  </p>
                </div>
              ))}
            </div>
          )}

          {preview.matched_count === 0 && (
            <p className="rounded-xl bg-flame-tint p-3 font-display text-xs font-extrabold text-flame-dark">
              No invoice waybill matches your stored shipping manifests. Nothing from this invoice can be recorded.
            </p>
          )}

          {preview.ignored.length > 0 && (
            <details className="rounded-xl bg-white/60 px-3 py-2">
              <summary className="flex min-h-11 cursor-pointer items-center font-display text-sm font-extrabold text-ink-soft sm:min-h-0 sm:text-xs">
                View {preview.ignored.length} ignored invoice row{preview.ignored.length === 1 ? "" : "s"}
              </summary>
              <div className="mt-2 max-h-36 space-y-1 overflow-y-auto">
                {preview.ignored.map((row) => (
                  <p key={`${row.waybill_id}:${row.order_no}`} className="font-mono text-xs text-ink-soft">
                    {row.waybill_id} — {row.reason}
                  </p>
                ))}
              </div>
            </details>
          )}

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="font-display text-xs font-bold text-ink-soft">
              Actual cash received (Rs.)
              <input type="number" min="0" step="0.01" className={inputCls} value={amountReceived} onChange={(e) => setAmountReceived(e.target.value)} />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Extra tax / withholding (Rs.)
              <input type="number" min="0" step="0.01" className={inputCls} value={additionalTax} onChange={(e) => setAdditionalTax(e.target.value)} />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Other deductions (Rs.)
              <input type="number" min="0" step="0.01" className={inputCls} value={otherDeductions} onChange={(e) => setOtherDeductions(e.target.value)} />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Paid at
              <input type="datetime-local" className={inputCls} value={paidAt} onChange={(e) => setPaidAt(e.target.value)} />
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <label className="font-display text-xs font-bold text-ink-soft">
              Notes (optional)
              <input className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Bank reference, tax note, adjustment…" />
            </label>
            <label className="flex min-h-11 items-center gap-3 rounded-xl bg-white/70 px-3 py-2 font-display text-sm font-bold text-ink sm:text-xs">
              <input className="h-5 w-5" type="checkbox" checked={cashApplied} onChange={(e) => setCashApplied(e.target.checked)} />
              Add receipt to bank cash
            </label>
          </div>
          <p className="font-display text-xs font-bold text-ink-soft">
            Expected after extra deductions: <span className="text-ink">{money(expectedNet)}</span> · Variance: {" "}
            <span className={Math.abs(variance) < 0.01 ? "text-frog-dark" : "text-flame-dark"}>{money(variance)}</span>
            {!cashApplied && " · Bank cash will not change (use this if you already updated the balance manually)."}
          </p>
          <Button
            tone="gold"
            onClick={recordPayout}
            disabled={busy || preview.matched_count === 0 || !amountReceived || !paidAt}
            className="min-h-11 w-full sm:w-auto"
          >
            {busy ? "Recording…" : "✅ Record actual payout"}
          </Button>
        </div>
      )}

      <section className="mt-4 border-t-2 border-grape/30 pt-4" aria-labelledby="seller-payouts-title">
        <h3 id="seller-payouts-title" className="font-display text-sm font-extrabold text-ink">Seller payouts</h3>
        <p className="mb-3 text-xs font-bold text-ink-soft">Only courier-remitted waybills appear here. Paying locks each line against double payment.</p>
        <div className="space-y-2">
          {sellerPayouts.filter((payout) => payout.line_count > 0).length === 0 ? (
            <div className="rounded-xl border-2 border-dashed border-cardline bg-white/50 p-4 text-center text-xs font-bold text-ink-soft">No seller money is awaiting payout.</div>
          ) : sellerPayouts.filter((payout) => payout.line_count > 0).map((payout) => (
            <div key={payout.sales_account.id} className="rounded-xl border-2 border-grape/30 bg-grape-tint/30 p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-display text-sm font-extrabold text-ink">{payout.sales_account.name}</p>
                  <p className="text-xs font-bold text-ink-soft">{payout.line_count} unpaid waybill{payout.line_count === 1 ? "" : "s"}</p>
                </div>
                <div className="text-right">
                  <p className="font-display text-xl font-extrabold text-grape-dark">{money(payout.amount_due)}</p>
                  <Button tone="grape" className="mt-1 min-h-11 text-xs" disabled={settlingId === payout.sales_account.id} onClick={() => void paySeller(payout)}>
                    {settlingId === payout.sales_account.id ? "Recording…" : "Mark paid"}
                  </Button>
                </div>
              </div>
              <details className="mt-2 rounded-lg bg-white/60 px-3 py-2">
                <summary className="cursor-pointer font-display text-xs font-extrabold text-ink-soft">View waybills</summary>
                <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                  {payout.lines.map((line) => (
                    <p key={line.remittance_line_id} className="flex justify-between gap-3 font-mono text-xs text-ink-soft">
                      <span>{line.waybill_id} · {line.order_no || line.customer_name}</span><strong>{money(line.amount)}</strong>
                    </p>
                  ))}
                </div>
              </details>
            </div>
          ))}
        </div>
        {sellerPayments.length > 0 && (
          <details className="mt-3 rounded-xl border border-cardline bg-white/50 px-3 py-2">
            <summary className="cursor-pointer font-display text-xs font-extrabold text-ink-soft">Recent seller payments ({sellerPayments.length})</summary>
            <div className="mt-2 divide-y divide-cardline">
              {sellerPayments.slice(0, 10).map((payment) => (
                <div key={payment.id} className="flex items-center justify-between gap-3 py-2 text-xs">
                  <div>
                    <p className="font-display font-extrabold text-ink">{payment.sales_account_name} · {payment.line_count} waybill{payment.line_count === 1 ? "" : "s"}</p>
                    <p className="font-bold text-ink-soft">{new Date(payment.paid_at).toLocaleDateString("en-LK", { timeZone: "Asia/Colombo" })}{payment.payment_reference ? ` · ${payment.payment_reference}` : ""}</p>
                  </div>
                  <strong className="font-display text-sm text-grape-dark">{money(payment.amount_paid)}</strong>
                </div>
              ))}
            </div>
          </details>
        )}
      </section>

      <section className="mt-4 border-t-2 border-gold/30 pt-4" aria-labelledby="settlement-history-title">
        <div className="mb-2 flex items-end justify-between gap-3">
          <div>
            <h3 id="settlement-history-title" className="font-display text-sm font-extrabold text-ink">Recent courier settlements</h3>
            <p className="text-xs font-bold text-ink-soft">Actual receipt, expected amount and courier deductions.</p>
          </div>
          <span className="font-display text-xs font-extrabold text-ink-soft">{history.length} saved</span>
        </div>
        {history.length === 0 ? (
          <div className="rounded-xl border-2 border-dashed border-cardline bg-white/50 p-6 text-center text-xs font-bold text-ink-soft">No courier payouts have been recorded yet.</div>
        ) : (
          <>
          <div className="space-y-3 sm:hidden" aria-label="Recent courier settlements">
            {history.slice(0, 10).map((batch) => {
              const deductions =
                Number(batch.delivery_charges || 0) +
                Number(batch.commission || 0) +
                Number(batch.invoice_vat || 0) +
                Number(batch.additional_tax || 0) +
                Number(batch.other_deductions || 0);
              return (
                <article key={batch.id} className="rounded-2xl border-2 border-cardline bg-white/70 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="font-display text-base font-extrabold text-ink">{batch.invoice_no}</h4>
                      <p className="text-sm font-bold text-ink-soft">
                        Paid {new Date(batch.paid_at).toLocaleDateString("en-LK", { timeZone: "Asia/Colombo", day: "numeric", month: "short", year: "numeric" })}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-display text-lg font-extrabold text-frog-dark">{money(batch.amount_received)}</p>
                      {!batch.cash_applied && <p className="text-xs font-bold text-ink-soft">Bank unchanged</p>}
                    </div>
                  </div>
                  <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 rounded-xl bg-cream/60 p-3 text-sm">
                    <div><dt className="font-bold text-ink-soft">Expected</dt><dd className="font-extrabold text-ink">{money(batch.invoice_payable)}</dd></div>
                    <div><dt className="font-bold text-ink-soft">Gross COD</dt><dd className="font-extrabold text-ink">{money(batch.gross_cod)}</dd></div>
                    <div><dt className="font-bold text-ink-soft">Deductions</dt><dd className="font-extrabold text-gold-dark">{money(deductions)}</dd></div>
                    <div><dt className="font-bold text-ink-soft">Variance</dt><dd className={`font-extrabold ${Math.abs(batch.variance) < 0.01 ? "text-frog-dark" : "text-flame-dark"}`}>{money(batch.variance)}</dd></div>
                  </dl>
                  <a className="mt-3 flex min-h-11 items-center justify-center rounded-xl border-2 border-cardline bg-surface px-3 font-display text-sm font-extrabold text-sky-dark focus:outline-none focus:ring-2 focus:ring-sky" href={`/api/remittance/${batch.id}/invoice`}>
                    Download invoice file
                  </a>
                </article>
              );
            })}
          </div>
          <div className="hidden overflow-x-auto rounded-xl border-2 border-cardline bg-white/60 sm:block">
            <table className="w-full min-w-[720px] text-left font-display text-xs">
              <thead className="border-b-2 border-cardline bg-surface-soft text-xs uppercase text-ink-soft">
                <tr>
                  <th className="px-3 py-2">Paid date / invoice</th>
                  <th className="px-3 py-2">Actual cash received</th>
                  <th className="px-3 py-2">Invoice expected</th>
                  <th className="px-3 py-2">Gross COD</th>
                  <th className="px-3 py-2">Courier costs &amp; deductions</th>
                  <th className="px-3 py-2">Variance</th>
                  <th className="px-3 py-2">File</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-cardline">
                {history.slice(0, 10).map((batch) => {
                  const deductions =
                    Number(batch.delivery_charges || 0) +
                    Number(batch.commission || 0) +
                    Number(batch.invoice_vat || 0) +
                    Number(batch.additional_tax || 0) +
                    Number(batch.other_deductions || 0);
                  return (
                    <tr key={batch.id} className="text-ink">
                      <td className="px-3 py-3"><strong>{new Date(batch.paid_at).toLocaleDateString("en-LK", { timeZone: "Asia/Colombo" })}</strong><br /><span className="text-xs text-ink-soft">{batch.invoice_no}</span></td>
                      <td className="px-3 py-3 font-extrabold text-frog-dark">{money(batch.amount_received)}{!batch.cash_applied && <><br /><span className="text-xs text-ink-soft">bank unchanged</span></>}</td>
                      <td className="px-3 py-3">{money(batch.invoice_payable)}</td>
                      <td className="px-3 py-3">{money(batch.gross_cod)}</td>
                      <td className="px-3 py-3 text-gold-dark">{money(deductions)}</td>
                      <td className={`px-3 py-3 font-extrabold ${Math.abs(batch.variance) < 0.01 ? "text-frog-dark" : "text-flame-dark"}`}>{money(batch.variance)}</td>
                      <td className="px-3 py-3"><a className="text-sky-dark underline focus:outline-none focus:ring-2 focus:ring-sky" href={`/api/remittance/${batch.id}/invoice`}>Download</a></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
      </section>
    </Card>
  );
}
