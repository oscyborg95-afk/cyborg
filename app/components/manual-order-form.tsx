"use client";

import { useState } from "react";
import { DISTRICTS, shippingFeeFor } from "@/lib/districts";
import { itemsSubtotal } from "@/lib/items";
import { PAYMENT_METHODS, PAYMENT_METHOD_META, type PaymentMethod } from "@/lib/payments";
import { customerRisk, recentOrdersForPhone } from "@/lib/risk";
import type { Order, OrderItem, Product, SalesAccount } from "@/lib/types";
import { Button, Card } from "./ui";
import { CityPicker } from "./city-picker";
import { ItemsEditor } from "./items-editor";

interface ReviewForm {
  sales_account_id: string;
  customer_name: string;
  phone_number: string;
  phone_2: string;
  parsed_address: string;
  city: string;
  city_id: number | null; // exact courier city id from the picker; null → resolve by name
  district: string;
  items: OrderItem[]; // multi-product cart — subtotal feeds the COD total
  shipping_fee: string;
  discount: string;
  payment_method: PaymentMethod;
  replaces_order_id: string; // only meaningful for a replacement
}

const inputCls =
  "mt-1 min-h-11 w-full rounded-xl border-2 border-cardline bg-cream/60 px-3 py-2 font-display text-base font-bold text-ink outline-none focus:border-frog sm:min-h-0 sm:text-sm";

/**
 * Manual order entry: paste → parse → verify → save. Owns its own state so a
 * keystroke re-renders this form only, never the order list behind it.
 * Unmounting (closing the panel) discards the draft.
 */
export function ManualOrderForm({
  orders,
  products,
  salesAccounts,
  onError,
  onSaved,
}: {
  orders: Order[];
  products: Product[];
  salesAccounts: SalesAccount[];
  onError: (message: string | null) => void;
  onSaved: () => Promise<void>;
}) {
  const [rawText, setRawText] = useState("");
  const [parsing, setParsing] = useState(false);
  const [form, setForm] = useState<ReviewForm | null>(null);
  const [saving, setSaving] = useState(false);

  async function handleParse() {
    setParsing(true);
    onError(null);
    try {
      const res = await fetch("/api/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw_text: rawText }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setForm({
        sales_account_id: salesAccounts.find((account) => account.is_default)?.id ?? "00000000-0000-4000-8000-000000000001",
        customer_name: data.name,
        phone_number: data.phone,
        phone_2: data.phone_2 || "",
        parsed_address: data.address,
        city: data.city ?? "",
        city_id: null, // parser returns a name only; operator picks the exact city
        district: data.district,
        items: [],
        shipping_fee: String(data.shipping_fee),
        discount: "",
        payment_method: "cod",
        replaces_order_id: "",
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : "Parsing failed");
    } finally {
      setParsing(false);
    }
  }

  async function handleSave() {
    if (!form) return;
    setSaving(true);
    onError(null);
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          raw_address: rawText,
          shipping_fee: Number(form.shipping_fee || 0),
          discount: Number(form.discount || 0),
          payment_method: form.payment_method,
          replaces_order_id: form.replaces_order_id || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      await onSaved();
    } catch (err) {
      onError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  const setField = (
    field: Exclude<keyof ReviewForm, "items" | "city_id" | "payment_method">,
    value: string
  ) => {
    setForm((f) => {
      if (!f) return f;
      const next = { ...f, [field]: value };
      if (field === "district") next.shipping_fee = String(shippingFeeFor(value));
      return next;
    });
  };

  // Order value vs. what the courier collects — identical for COD, and Rs. 0 to
  // collect on a bank transfer or a replacement.
  const orderTotal = form
    ? Math.max(
        0,
        itemsSubtotal(form.items) + Number(form.shipping_fee || 0) - Number(form.discount || 0)
      )
    : 0;
  const formPrepaid = form ? form.payment_method !== "cod" : false;
  const totalCod = formPrepaid ? 0 : orderTotal;

  return (
    <>
      <Card className="p-5">
        <h2 className="mb-2 font-display text-lg font-extrabold text-ink">
          Paste raw text
        </h2>
        <p className="mb-2 font-display text-xs font-bold text-ink-soft">
          For orders that didn&apos;t arrive on WhatsApp (a phone call, Instagram, a walk-in).
          WhatsApp chats parse automatically in the workspace — you don&apos;t need this for those.
        </p>
        <textarea
          className="h-32 w-full rounded-xl border-2 border-cardline bg-cream/60 p-3 text-base font-semibold text-ink outline-none focus:border-frog sm:text-sm"
          placeholder="Paste the customer's address message here…"
          value={rawText}
          onChange={(e) => setRawText(e.target.value)}
        />
        <Button
          tone="grape"
          onClick={handleParse}
          disabled={parsing || !rawText.trim()}
          className="mt-3"
        >
          {parsing ? "🤔 Parsing…" : "🪄 Parse with AI"}
        </Button>
      </Card>

      {form && (
        <Card className="animate-pop p-4 sm:p-5">
          <h2 className="mb-3 font-display text-lg font-extrabold text-ink">2 · Verify &amp; save</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="font-display text-xs font-bold text-ink-soft sm:col-span-2">
              Selling for
              <select
                className={inputCls}
                value={form.sales_account_id}
                onChange={(e) => setField("sales_account_id", e.target.value)}
              >
                {salesAccounts.map((account) => (
                  <option key={account.id} value={account.id}>{account.name}</option>
                ))}
              </select>
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Name
              <input
                className={inputCls}
                value={form.customer_name}
                onChange={(e) => setField("customer_name", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Phone
              <input
                className={inputCls}
                value={form.phone_number}
                onChange={(e) => setField("phone_number", e.target.value)}
              />
              {form.phone_number.replace(/\D/g, "").length >= 9 &&
                (() => {
                  const risk = customerRisk(orders, form.phone_number);
                  return (
                    <span
                      className={
                        "mt-1 inline-block rounded-full px-2 py-0.5 font-display text-xs font-extrabold " +
                        (risk.tier === "risky"
                          ? "bg-flame-tint text-flame-dark"
                          : risk.tier === "watch"
                            ? "bg-gold/25 text-gold-dark"
                            : risk.tier === "good"
                              ? "bg-pond text-frog-dark"
                              : "bg-[#f2ede3] text-ink-soft")
                      }
                    >
                      {risk.emoji} {risk.label}
                    </span>
                  );
                })()}
              {form.phone_number.replace(/\D/g, "").length >= 9 &&
                (() => {
                  const recent = recentOrdersForPhone(orders, form.phone_number);
                  if (recent.length === 0) return null;
                  const r = recent[0];
                  const ref = r.order_no || r.id.slice(0, 8);
                  return (
                    <div className="mt-1.5 rounded-lg border-2 border-flame/40 bg-flame-tint px-2.5 py-1.5 font-display text-xs font-bold text-flame-dark">
                      ⚠️ This number already has {recent.length} recent order
                      {recent.length > 1 ? "s" : ""} ({ref}
                      {recent.length > 1 ? " +more" : ""}, {r.order_status}). Make sure this isn&rsquo;t
                      the same order before saving.
                    </div>
                  );
                })()}
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Phone 2 (optional)
              <input
                className={inputCls}
                value={form.phone_2}
                onChange={(e) => setField("phone_2", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft sm:col-span-2">
              Address
              <input
                className={inputCls}
                value={form.parsed_address}
                onChange={(e) => setField("parsed_address", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              City / Town
              <CityPicker
                className={inputCls}
                value={form.city}
                onChange={(city, cityId) =>
                  setForm((f) => (f ? { ...f, city, city_id: cityId } : f))
                }
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              District
              <select
                className={inputCls}
                value={form.district}
                onChange={(e) => setField("district", e.target.value)}
              >
                {DISTRICTS.map((d) => (
                  <option key={d}>{d}</option>
                ))}
              </select>
            </label>
            <div className="sm:col-span-2">
              <ItemsEditor
                products={products}
                items={form.items}
                onChange={(items) => setForm((f) => (f ? { ...f, items } : f))}
              />
            </div>
            <label className="font-display text-xs font-bold text-ink-soft">
              Shipping (Rs.)
              <input
                type="number"
                className={inputCls}
                value={form.shipping_fee}
                onChange={(e) => setField("shipping_fee", e.target.value)}
              />
            </label>
            <label className="font-display text-xs font-bold text-ink-soft">
              Discount (Rs.)
              <input
                type="number"
                className={inputCls}
                value={form.discount}
                onChange={(e) => setField("discount", e.target.value)}
              />
            </label>
            <div className="flex flex-col justify-end rounded-xl bg-gold/15 px-3 py-2 font-display text-sm font-extrabold text-ink">
              <span>Courier collects: Rs. {totalCod}</span>
              {formPrepaid && (
                <span className="text-xs font-bold text-ink-soft">
                  Order value Rs. {orderTotal}{" "}
                  {form.payment_method === "bank_transfer" ? "(by bank transfer)" : "(our cost)"}
                </span>
              )}
            </div>
          </div>
          {/* How the customer settles — replaces the old habit of zeroing the
              parcel with a full-amount discount. */}
          <div className="mt-3">
            <p className="font-display text-xs font-bold text-ink-soft">Payment method</p>
            <div className="mt-1 flex flex-wrap gap-2">
              {PAYMENT_METHODS.map((m) => {
                const meta = PAYMENT_METHOD_META[m];
                const on = form.payment_method === m;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() =>
                      setForm((f) =>
                        f
                          ? {
                              ...f,
                              payment_method: m,
                              replaces_order_id:
                                m === "replacement" ? f.replaces_order_id : "",
                            }
                          : f
                      )
                    }
                    className={`rounded-xl border-2 px-3 py-1.5 font-display text-xs font-extrabold transition ${
                      on
                        ? "border-frog bg-frog/15 text-ink"
                        : "border-cardline bg-cream/60 text-ink-soft hover:border-frog/50"
                    }`}
                  >
                    {meta.emoji} {meta.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-1 text-xs font-semibold text-ink-soft">
              {PAYMENT_METHOD_META[form.payment_method].hint}
            </p>
          </div>
          <Button tone="frog" onClick={handleSave} disabled={saving} className="mt-4">
            {saving ? "Saving…" : "💾 Save order"}
          </Button>
        </Card>
      )}
    </>
  );
}
