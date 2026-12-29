"use client";

import { useState } from "react";
import type { CustomerInsights, DeliverySpeed, Metrics, OutcomeStat, SpeedStat } from "@/lib/metrics";
import type { Product } from "@/lib/types";
import { Button } from "../../components/ui";
import { Products, coverText, type ProductChange, type ProductPanel } from "./products";
import { Block, COLUMN, ErrorNote, Meter, Segmented, ShortList, TEXT_BUTTON, plural, rs } from "./shared";

export function ShopSection({
  metrics,
  products,
  onRetry,
  onProductChange,
}: {
  metrics: Metrics;
  /** Null when the list failed to load, which is not the same as having none. */
  products: Product[] | null;
  onRetry: () => void;
  onProductChange: (change: ProductChange) => void;
}) {
  const [panel, setPanel] = useState<ProductPanel>(null);

  const openBuy = (id: string) => {
    setPanel({ id, mode: "buy" });
    document.getElementById(`product-${id}`)?.scrollIntoView({ block: "center" });
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] lg:items-start lg:gap-5">
      <Attention metrics={metrics} products={products ?? []} onBuy={openBuy} />
      <div className={COLUMN}>
        {products ? (
          <Products products={products} reorder={metrics.reorder} panel={panel} onPanel={setPanel} onChanged={onProductChange} />
        ) : (
          <Block title="Products and stock">
            <ErrorNote>Your products didn&rsquo;t load. They are safe. Check your connection, then try again.</ErrorNote>
            <button type="button" onClick={onRetry} className={`mt-1 ${TEXT_BUTTON}`}>Try again</button>
          </Block>
        )}
        <Customers customers={metrics.customers} />
      </div>
      <div className={COLUMN}>
        <Returns metrics={metrics} />
        <Speed speed={metrics.speed} />
      </div>
    </div>
  );
}

const HIGH_RETURNS = 25;
/** Below this many finished parcels a rate says little, so it isn't an alarm. */
const ENOUGH_PARCELS = 5;

const isSlow = (d: SpeedStat, speed: DeliverySpeed) => speed.avgDays !== null && d.avgDays >= speed.avgDays * 1.5 && d.avgDays >= 3;

function Attention({ metrics, products, onBuy }: { metrics: Metrics; products: Product[]; onBuy: (id: string) => void }) {
  // Most urgent first already. A product that is out but no longer sells isn't urgent.
  const lowStock = metrics.reorder.flatMap((runway) => {
    const product = runway.urgent && products.find((p) => p.id === runway.productId);
    return product ? [{ product, runway }] : [];
  });
  const alarming = (stats: OutcomeStat[]) => stats.filter((s) => s.returnRatePct >= HIGH_RETURNS && s.shipped >= ENOUGH_PARCELS);
  const notes = [
    ...alarming(metrics.productStats).map((s) => ({
      key: `product-${s.name}`,
      title: `${s.name} comes back too often`,
      text: `${s.returnRatePct}% returned. Check the ad's promise and the quality.`,
    })),
    ...alarming(metrics.districtStats).map((s) => ({
      key: `district-${s.name}`,
      title: `${s.name} sends a lot back`,
      text: `${s.returnRatePct}% returned. Confirm these orders before you ship.`,
    })),
    ...metrics.speed.byDistrict.filter((d) => isSlow(d, metrics.speed)).map((d) => ({
      key: `slow-${d.name}`,
      title: `${d.name} is slow`,
      text: `${d.avgDays} days on average. Chase the courier there.`,
    })),
  ];
  const total = lowStock.length + notes.length;

  if (total === 0) {
    return (
      <section aria-label="Needs attention" className="rounded-[1.4rem] bg-pond px-4 py-3 lg:col-span-2">
        <p className="font-display text-base font-extrabold text-frog-dark">Nothing needs you here</p>
        <p className="text-sm font-semibold text-ink">Stock, returns and delivery speed all look fine.</p>
      </section>
    );
  }

  return (
    <section aria-labelledby="attention" className="card3d min-w-0 !border-flame !bg-flame-tint p-4 sm:p-5 lg:col-span-2">
      <h2 id="attention" className="font-display text-xl font-extrabold leading-tight text-ink">
        {plural(total, "thing needs", "things need")} attention
      </h2>
      <ShortList
        noun="things"
        className="lg:grid lg:grid-cols-2 lg:gap-x-10 lg:divide-y-0"
        items={[
          ...lowStock.map(({ product, runway }) => ({
            key: product.id,
            title: product.stock_units <= 0 ? `${product.name} is out of stock` : `${product.name} is running out`,
            text:
              (product.stock_units > 0 ? `${product.stock_units} in stock, ${coverText(runway)}. ` : "") +
              `Sells about ${perDay(runway.perDay)} a day.`,
            productId: product.id,
          })),
          ...notes.map((note) => ({ ...note, productId: null })),
        ]}
      >
        {(item) => (
          <li key={item.key} className="flex items-center gap-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="break-words font-display text-base font-extrabold leading-tight text-ink">{item.title}</p>
              <p className="mt-0.5 text-sm font-semibold text-ink-soft">{item.text}</p>
            </div>
            {item.productId && (
              <Button tone="flame" onClick={() => onBuy(item.productId!)} className="min-h-11 shrink-0 !px-3.5 !py-0 text-sm">
                Buy stock
              </Button>
            )}
          </li>
        )}
      </ShortList>
    </section>
  );
}

const perDay = (n: number) => (n >= 10 ? Math.round(n) : Number(n.toFixed(1))).toLocaleString("en-LK");

const RETURN_VIEWS = [
  ["product", "Product"],
  ["district", "District"],
] as const;

function Returns({ metrics }: { metrics: Metrics }) {
  const [view, setView] = useState<"product" | "district">("product");
  const stats = view === "product" ? metrics.productStats : metrics.districtStats;
  return (
    <Block title="Returns" aside={<Segmented label="Show returns by" value={view} options={RETURN_VIEWS} onChange={setView} />}>
      {stats.length === 0 ? (
        <p className="text-sm font-semibold text-ink-soft">No finished deliveries yet. Return rates show up after the first ones.</p>
      ) : (
        <ShortList key={view} noun={view === "product" ? "products" : "districts"} items={stats}>
          {(s) => {
            const high = s.returnRatePct >= HIGH_RETURNS;
            return (
              <li key={s.name} className="py-2">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 break-words text-sm font-bold text-ink">{s.name}</span>
                  <span className="shrink-0 text-xs font-semibold text-ink-soft">
                    {s.returned.toLocaleString("en-LK")} of {s.shipped.toLocaleString("en-LK")}
                    <strong className={`ml-2 inline-block min-w-9 text-right font-display text-base font-extrabold tabular-nums ${high ? "text-flame-dark" : "text-ink"}`}>
                      {s.returnRatePct}%
                    </strong>
                  </span>
                </div>
                <Meter pct={Math.max(s.returnRatePct, s.returned > 0 ? 3 : 0)} color={high ? "var(--color-flame)" : "var(--color-disabled-ink)"} className="mt-1 h-1.5" />
              </li>
            );
          }}
        </ShortList>
      )}
      <p className="mt-2 text-xs font-semibold text-ink-soft">Counts finished journeys only: delivered or returned.</p>
    </Block>
  );
}

function Speed({ speed }: { speed: DeliverySpeed }) {
  return (
    <Block title="Delivery speed">
      {speed.avgDays === null ? (
        <p className="text-sm font-semibold text-ink-soft">Needs at least one tracked delivery to measure.</p>
      ) : (
        <>
          <p className="mb-1 flex items-baseline gap-2">
            <span className="font-display text-3xl font-extrabold leading-none text-ink">{speed.avgDays}</span>
            <span className="text-sm font-bold text-ink">days on average</span>
            <span className="ml-auto text-xs font-semibold text-ink-soft">{plural(speed.measured, "parcel")}</span>
          </p>
          <ShortList noun="districts" items={speed.byDistrict}>
            {(d) => {
              const slow = isSlow(d, speed);
              return (
                <li key={d.name} className="flex items-baseline gap-3 py-2">
                  <span className="min-w-0 flex-1 break-words text-sm font-bold text-ink">{d.name}</span>
                  <span className="shrink-0 text-xs font-semibold text-ink-soft">{plural(d.count, "parcel")}</span>
                  <span className={`w-16 shrink-0 text-right font-display text-base font-extrabold tabular-nums ${slow ? "text-flame-dark" : "text-ink"}`}>
                    {d.avgDays} d
                  </span>
                </li>
              );
            }}
          </ShortList>
          <p className="mt-2 text-xs font-semibold text-ink-soft">From dispatch to doorstep, slowest first. Slow parcels get refused more.</p>
        </>
      )}
    </Block>
  );
}

function Customers({ customers }: { customers: CustomerInsights }) {
  return (
    <Block title="Customers" className="max-lg:order-1">
      {customers.buyers === 0 ? (
        <p className="text-sm font-semibold text-ink-soft">No delivered orders yet. Customers show up after the first parcel lands.</p>
      ) : (
        <>
          <dl className="grid grid-cols-3 gap-2">
            {[
              ["Buyers", customers.buyers.toLocaleString("en-LK")],
              [`Bought again (${customers.repeatBuyers.toLocaleString("en-LK")})`, `${customers.repeatRatePct}%`],
              ["Of revenue is repeat", `${customers.repeatRevenuePct}%`],
            ].map(([label, value]) => (
              <div key={label} className="flex min-w-0 flex-col-reverse justify-end">
                <dt className="text-xs font-bold leading-tight text-ink-soft">{label}</dt>
                <dd className="font-display text-2xl font-extrabold leading-tight text-ink">{value}</dd>
              </div>
            ))}
          </dl>
          <h3 className="mt-3 border-t-2 border-cardline/50 pt-3 font-display text-sm font-extrabold text-ink">Best customers</h3>
          <ol className="divide-y-2 divide-cardline/50">
            {customers.topCustomers.map((c, i) => (
              <li key={c.phone} className="flex items-baseline gap-2.5 py-2">
                <span className={`font-display text-sm font-extrabold ${i === 0 ? "text-gold-dark" : "text-ink-soft"}`}>{i + 1}</span>
                <span className="min-w-0 flex-1 truncate text-sm font-bold text-ink" title={c.name}>{c.name}</span>
                <span className="shrink-0 text-xs font-semibold text-ink-soft">{plural(c.orders, "order")}</span>
                <span className="shrink-0 font-display text-sm font-extrabold tabular-nums text-ink">{rs(c.revenue)}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </Block>
  );
}
