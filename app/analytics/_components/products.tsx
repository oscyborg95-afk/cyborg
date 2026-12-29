"use client";

import { useState } from "react";
import type { ReorderItem } from "@/lib/metrics";
import type { Product } from "@/lib/types";
import { useConfirm } from "../../components/confirm-dialog";
import { Button } from "../../components/ui";
import { Block, ErrorNote, FOCUS_RING, HowItWorks, INPUT, LABEL, plural, reasonOf, rs, sendJson } from "./shared";

/** What a request changed, so the list can update before the numbers reload. */
export type ProductChange = { saved: Product } | { deletedId: string };

export type ProductPanel = { id: string; mode: "buy" | "edit" } | null;

export const coverText = (item: ReorderItem) =>
  item.coverDays === null ? null : item.coverDays < 1 ? "less than a day left" : `${plural(Math.round(item.coverDays), "day")} left`;

export function Products({
  products,
  reorder,
  panel,
  onPanel,
  onChanged,
}: {
  products: Product[];
  reorder: ReorderItem[];
  panel: ProductPanel;
  onPanel: (panel: ProductPanel) => void;
  onChanged: (change: ProductChange) => void;
}) {
  const [adding, setAdding] = useState(false);
  const showForm = adding || products.length === 0;
  return (
    <Block
      title="Products and stock"
      aside={
        products.length > 0 && (
          <Button tone={adding ? "ghost" : "frog"} aria-expanded={adding} onClick={() => setAdding((v) => !v)} className={`min-h-11 !px-4 !py-0 text-sm ${adding ? "!bg-surface-soft" : ""}`}>
            {adding ? "Close" : "Add product"}
          </Button>
        )
      }
    >
      {showForm && (
        <AddProduct
          first={products.length === 0}
          onAdded={(product) => {
            setAdding(false);
            onChanged({ saved: product });
          }}
        />
      )}
      <ul className="divide-y-2 divide-cardline/50">
        {products.map((product) => (
          <ProductRow
            key={product.id}
            product={product}
            runway={reorder.find((r) => r.productId === product.id)}
            mode={panel?.id === product.id ? panel.mode : null}
            onMode={(mode) => onPanel(mode && { id: product.id, mode })}
            onChanged={onChanged}
          />
        ))}
      </ul>
      <HowItWorks label="How stock moves">
        <p>Booking an order takes one off the shelf. A courier return puts it back. You only correct it by hand with − and +.</p>
        <p>
          When you restock, use Buy stock. It mixes the new price with what you already have, so your unit cost stays a true average.
          Days left come from the last 14 days of shipping.
        </p>
      </HowItWorks>
    </Block>
  );
}

function ProductRow({
  product,
  runway,
  mode,
  onMode,
  onChanged,
}: {
  product: Product;
  runway?: ReorderItem;
  mode: "buy" | "edit" | null;
  onMode: (mode: "buy" | "edit" | null) => void;
  onChanged: (change: ProductChange) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function setStock(stock_units: number) {
    setBusy(true);
    setError(null);
    try {
      const { product: saved } = await sendJson<{ product: Product }>(`/api/products/${product.id}`, "PATCH", { stock_units });
      onChanged({ saved });
    } catch (err) {
      setError(`Stock not changed. ${reasonOf(err)}`);
    } finally {
      setBusy(false);
    }
  }

  const empty = product.stock_units <= 0;
  const cover = runway && coverText(runway);
  const stepper = `h-11 w-11 shrink-0 rounded-xl bg-surface-soft font-display text-xl font-extrabold text-ink transition-colors hover:bg-pond disabled:opacity-50 ${FOCUS_RING}`;
  const tab = (key: "buy" | "edit", label: string) => (
    <button
      type="button"
      aria-expanded={mode === key}
      aria-label={`${mode === key ? "Close" : label} ${product.name}`}
      onClick={() => onMode(mode === key ? null : key)}
      className={`min-h-11 rounded-xl px-3 font-display text-sm font-extrabold ${FOCUS_RING} ${
        mode === key ? "text-ink-soft hover:text-ink" : "text-sky-dark hover:bg-surface-soft"
      }`}
    >
      {mode === key ? "Close" : label}
    </button>
  );

  return (
    <li id={`product-${product.id}`} className="scroll-mt-24 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 sm:gap-x-3">
        <div className="min-w-0 basis-full sm:flex-1 sm:basis-40">
          <h3 className="break-words font-display text-base font-extrabold leading-tight text-ink">{product.name}</h3>
          <p className="text-sm font-semibold text-ink-soft">
            {rs(product.price)}, costs {rs(product.unit_cost)}
          </p>
          {(cover || empty) && (
            <p className={`text-sm font-bold ${empty || runway?.urgent ? "text-flame-dark" : "text-ink-soft"}`}>
              {empty ? "Out of stock" : cover}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1" role="group" aria-label={`${product.name} stock`}>
          <button type="button" aria-label={`Remove one ${product.name} from stock`} disabled={busy || empty} onClick={() => void setStock(Math.max(0, product.stock_units - 1))} className={stepper}>
            −
          </button>
          <span className={`min-w-11 text-center font-display text-xl font-extrabold tabular-nums ${empty ? "text-danger-ink" : "text-ink"}`} aria-live="polite">
            {product.stock_units}
          </span>
          <button type="button" aria-label={`Add one ${product.name} to stock`} disabled={busy} onClick={() => void setStock(product.stock_units + 1)} className={stepper}>
            +
          </button>
        </div>
        <div className="-mr-3 ml-auto flex sm:mr-0 sm:ml-0">
          {tab("buy", "Buy stock")}
          {tab("edit", "Edit")}
        </div>
      </div>
      {error && <ErrorNote className="mt-2">{error}</ErrorNote>}
      {mode === "buy" && (
        <BuyStock
          product={product}
          onDone={(saved) => {
            onMode(null);
            onChanged({ saved });
          }}
        />
      )}
      {mode === "edit" && (
        <EditProduct
          product={product}
          onSaved={(saved) => {
            onMode(null);
            onChanged({ saved });
          }}
          onDeleted={() => {
            onMode(null);
            onChanged({ deletedId: product.id });
          }}
        />
      )}
    </li>
  );
}

function BuyStock({ product, onDone }: { product: Product; onDone: (saved: Product) => void }) {
  const [quantity, setQuantity] = useState("");
  const [cost, setCost] = useState(product.unit_cost ? String(product.unit_cost) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const q = Number(quantity || 0);
  const c = Number(cost || 0);
  const ready = q > 0 && c >= 0;
  const stock = product.stock_units + q;
  const average = stock > 0 ? (product.stock_units * product.unit_cost + q * c) / stock : c;

  async function save() {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { product: saved } = await sendJson<{ product: Product }>(`/api/products/${product.id}/receive`, "POST", { quantity: q, unit_cost: c });
      onDone(saved);
    } catch (err) {
      setError(`Stock not added. ${reasonOf(err)}`);
      setBusy(false);
    }
  }

  return (
    <form
      className="mt-2 rounded-2xl bg-surface-soft p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <NumberBox label="How many" value={quantity} onChange={setQuantity} placeholder="e.g. 50" autoFocus />
        <NumberBox label="Cost of one (Rs.)" value={cost} onChange={setCost} />
      </div>
      {ready && (
        <p className="mt-2 text-sm font-semibold text-ink" role="status">
          You will have <strong className="font-extrabold">{plural(stock, "unit")}</strong> at an average cost of{" "}
          <strong className="font-extrabold">Rs. {average.toFixed(2)}</strong>
          {Math.abs(c - product.unit_cost) > 0.001 && ` (now Rs. ${Number(product.unit_cost).toFixed(2)})`}.
        </p>
      )}
      {error && <ErrorNote className="mt-2">{error}</ErrorNote>}
      <Button type="submit" disabled={busy || !ready} className="mt-3 min-h-12 w-full sm:w-auto">
        {busy ? "Adding…" : "Add stock"}
      </Button>
    </form>
  );
}

function EditProduct({ product, onSaved, onDeleted }: { product: Product; onSaved: (saved: Product) => void; onDeleted: () => void }) {
  const { confirm, confirmDialog } = useConfirm();
  const [name, setName] = useState(product.name);
  const [price, setPrice] = useState(String(product.price));
  const [cost, setCost] = useState(String(product.unit_cost));
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ready = name.trim() !== "" && isAmount(price) && isAmount(cost);

  async function save() {
    if (!ready || busy) return;
    setBusy("save");
    setError(null);
    try {
      const { product: saved } = await sendJson<{ product: Product }>(`/api/products/${product.id}`, "PATCH", {
        name: name.trim(),
        price: Number(price),
        unit_cost: Number(cost),
      });
      onSaved(saved);
    } catch (err) {
      setError(`Not saved. ${reasonOf(err)}`);
      setBusy(null);
    }
  }

  async function remove() {
    const ok = await confirm({
      title: `Delete “${product.name}”?`,
      message: "Past orders keep their history.",
      confirmLabel: "Delete product",
      cancelLabel: "Keep it",
      danger: true,
    });
    if (!ok) return;
    setBusy("delete");
    setError(null);
    try {
      await sendJson(`/api/products/${product.id}`, "DELETE");
      onDeleted();
    } catch (err) {
      setError(`Not deleted. ${reasonOf(err)}`);
      setBusy(null);
    }
  }

  return (
    <form
      className="mt-2 rounded-2xl bg-surface-soft p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {confirmDialog}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[2fr_1fr_1fr]">
        <label className={`${LABEL} col-span-2 sm:col-span-1`}>
          Name
          <input type="text" className={`${INPUT} mt-1 !bg-surface`} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <NumberBox label="Price (Rs.)" value={price} onChange={setPrice} />
        <NumberBox label="Unit cost (Rs.)" value={cost} onChange={setCost} />
      </div>
      {error && <ErrorNote className="mt-2">{error}</ErrorNote>}
      <div className="mt-3 flex items-center gap-3">
        <Button type="submit" disabled={busy !== null || !ready} className="min-h-12 flex-1 sm:flex-none">
          {busy === "save" ? "Saving…" : "Save product"}
        </Button>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void remove()}
          className={`min-h-12 rounded-xl px-4 font-display text-sm font-extrabold text-danger-ink hover:bg-danger-bg disabled:opacity-60 ${FOCUS_RING}`}
        >
          {busy === "delete" ? "Deleting…" : "Delete"}
        </button>
      </div>
    </form>
  );
}

const EMPTY = { name: "", price: "", cost: "", stock: "" };

function AddProduct({ first, onAdded }: { first: boolean; onAdded: (product: Product) => void }) {
  const [draft, setDraft] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    if (!draft.name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { product } = await sendJson<{ product: Product }>("/api/products", "POST", {
        name: draft.name.trim(),
        price: Number(draft.price || 0),
        unit_cost: Number(draft.cost || 0),
        stock_units: Number(draft.stock || 0),
      });
      setDraft(EMPTY);
      onAdded(product);
    } catch (err) {
      setError(`Not added. ${reasonOf(err)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="mb-2 rounded-2xl bg-surface-soft p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void add();
      }}
    >
      {first && <p className="mb-3 text-sm font-semibold text-ink">Add what you sell. Products become one-tap choices when you dispatch an order.</p>}
      <div className="grid grid-cols-3 gap-3 sm:grid-cols-[2fr_1fr_1fr_1fr]">
        <label className={`${LABEL} col-span-3 sm:col-span-1`}>
          Name
          <input
            type="text"
            className={`${INPUT} mt-1 !bg-surface`}
            placeholder="e.g. Posture Corrector"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        <NumberBox label="Price" value={draft.price} onChange={(price) => setDraft({ ...draft, price })} />
        <NumberBox label="Unit cost" value={draft.cost} onChange={(cost) => setDraft({ ...draft, cost })} />
        <NumberBox label="In stock" value={draft.stock} onChange={(stock) => setDraft({ ...draft, stock })} />
      </div>
      {error && <ErrorNote className="mt-2">{error}</ErrorNote>}
      <Button type="submit" disabled={busy || !draft.name.trim()} className="mt-3 min-h-12 w-full sm:w-auto">
        {busy ? "Adding…" : "Add product"}
      </Button>
    </form>
  );
}

const isAmount = (text: string) => text.trim() !== "" && Number(text) >= 0;

function NumberBox({
  label,
  value,
  onChange,
  placeholder,
  autoFocus,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  return (
    <label className={LABEL}>
      {label}
      <input
        type="number"
        inputMode="decimal"
        min={0}
        step="any"
        autoFocus={autoFocus}
        placeholder={placeholder}
        className={`${INPUT} mt-1 !bg-surface tabular-nums`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
