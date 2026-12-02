import type { Order, OrderItem, Product } from "./types";

// What a repeat order can safely take from the customer's previous one.
// Delivery details are copied; money is not — prices come from today's
// product list and the shipping fee from today's district rate. Payment
// always restarts as COD: copying a past bank transfer would book the new
// parcel with nothing for the courier to collect.
export interface ReorderDetails {
  source_order_id: string;
  source_order_no: string | null;
  source_created_at: string;
  sales_account_id: string;
  customer_name: string;
  phone_number: string;
  phone_2: string;
  parsed_address: string;
  city: string;
  city_id: number | null;
  district: string;
  items: OrderItem[];
}

// The newest order worth copying: it must have an address, and a cancelled
// order or a free replacement parcel is only used when nothing better exists.
export function pickReorderSource(orders: Order[]): Order | null {
  const withAddress = orders
    .filter((order) => order.parsed_address?.trim() && order.district?.trim())
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  return (
    withAddress.find((order) => order.order_status !== "cancelled" && !order.replaces_order_id) ??
    withAddress[0] ??
    null
  );
}

export function reorderDetails(order: Order): ReorderDetails {
  const items: OrderItem[] =
    order.items && order.items.length > 0
      ? order.items.map((item) => ({ ...item }))
      : order.item_name
        ? [{ product_id: order.product_id, name: order.item_name, qty: 1, price: order.product_price }]
        : [];
  return {
    source_order_id: order.id,
    source_order_no: order.order_no ?? null,
    source_created_at: order.created_at,
    sales_account_id: order.sales_account_id,
    customer_name: order.customer_name,
    phone_number: order.phone_number,
    phone_2: order.phone_2 ?? "",
    parsed_address: order.parsed_address,
    city: order.city ?? "",
    city_id: order.city_id ?? null,
    district: order.district,
    items,
  };
}

// Re-price copied lines from the current product list. A product that no
// longer exists keeps its old name and price but loses the stock link.
export function repriceItems(items: OrderItem[], products: Product[]): OrderItem[] {
  const byId = new Map(products.map((product) => [product.id, product]));
  return items.map((item) => {
    const product = item.product_id ? byId.get(item.product_id) : undefined;
    if (!product) return { ...item, product_id: null };
    return { ...item, name: product.name, price: product.price };
  });
}
