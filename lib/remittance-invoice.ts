export type InvoiceCell = string | number | boolean | Date | null;

export interface CourierInvoiceLine {
  order_date: string;
  waybill_id: string;
  invoice_no: string;
  order_no: string;
  vat_rate: number;
  commission_rate: number;
  cod: number;
  collected_cod: number;
  vat: number;
  commission: number;
  delivery_charge: number;
  payable: number;
  weight_kg: number;
  status: string;
}

export interface ParsedCourierInvoice {
  invoice_no: string;
  lines: CourierInvoiceLine[];
  gross_cod: number;
  collected_cod: number;
  vat: number;
  commission: number;
  delivery_charges: number;
  payable: number;
}

export interface OwnedWaybillMatch {
  waybill_id: string;
  order_id: string;
  order_status: string;
  remitted_at?: string | null;
  sales_account_id: string;
}

const isReturnedLine = (line: CourierInvoiceLine) => /^returned\b/i.test(line.status);

/** The courier says it delivered a COD parcel but reports no cash for it. */
const isUncollectedLine = (line: CourierInvoiceLine) =>
  !isReturnedLine(line) && line.cod > 0 && line.collected_cod === 0;

export function filterInvoiceToOwnedWaybills(
  source: ParsedCourierInvoice,
  matches: OwnedWaybillMatch[]
) {
  const byWaybill = new Map(matches.map((match) => [match.waybill_id, match]));
  let alreadyRemittedCount = 0;
  const ignored: Array<{ waybill_id: string; order_no: string; reason: string }> = [];
  const uncollected: Array<{ waybill_id: string; order_no: string; cod: number }> = [];
  let returnCount = 0;
  const lines = source.lines.flatMap((line) => {
    const match = byWaybill.get(line.waybill_id);
    const returned = isReturnedLine(line);
    const owned = match ? { matched_order_id: match.order_id, sales_account_id: match.sales_account_id } : null;
    // The courier deducts its fee for these, but no customer money arrived. The
    // fee counts towards the payout; the order must not be marked as paid.
    if (
      match && owned && !match.remitted_at &&
      ["booked", "delivered", "returned"].includes(match.order_status) &&
      ((returned && line.payable < 0) || isUncollectedLine(line))
    ) {
      if (returned) returnCount++;
      else uncollected.push({ waybill_id: line.waybill_id, order_no: line.order_no, cod: line.cod });
      return [{ ...line, ...owned, marks_paid: false }];
    }
    // An order we hold as returned is payable only when the courier's own line
    // says it was delivered: it was sent out again after the return.
    const deliveredAfterReturn =
      match?.order_status === "returned" && /^(?:partially[\s_-]*)?delivered$/i.test(line.status);
    if (
      match && owned && !returned &&
      (match.order_status === "booked" || match.order_status === "delivered" || deliveredAfterReturn) &&
      !match.remitted_at
    ) {
      return [{ ...line, ...owned, marks_paid: true }];
    }
    if (match?.remitted_at) alreadyRemittedCount++;
    ignored.push({
      waybill_id: line.waybill_id,
      order_no: line.order_no,
      reason: match
        ? match.remitted_at
          ? "This waybill was already paid out"
          : returned
            ? "The courier returned this parcel, so it is not payable"
            : `Your order is ${match.order_status}, so it is not payable`
        : "Waybill does not belong to your stored shipments",
    });
    return [];
  });
  return {
    invoice: summarizeCourierInvoiceLines(source.invoice_no, lines),
    lines,
    source_line_count: source.lines.length,
    matched_count: lines.length,
    already_remitted_count: alreadyRemittedCount,
    ignored,
    uncollected,
    return_count: returnCount,
  };
}

// The invoice number is not listed here: since December 2026 it appears only in
// the file name, e.g. "invoice-TRA-26-12-638155-orders.xlsx".
const REQUIRED_HEADERS = [
  "WAYBILL ID",
  "ORDER NO",
  "COD",
  "COLLECTED COD",
  "DELIVERY CHARGE",
  "PAYABLE",
] as const;

const roundMoney = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const asText = (value: InvoiceCell | undefined) => String(value ?? "").trim();
const asNumber = (value: InvoiceCell | undefined, label: string, row: number) => {
  // The newer invoice stores money as text ("1340.00").
  const parsed = typeof value === "number" ? value : Number(asText(value).replace(/,/g, ""));
  if (!Number.isFinite(parsed)) throw new Error(`${label} is not a number on invoice row ${row}`);
  return parsed;
};

/** "21/12/2026" becomes "2026-12-21" so stored dates keep sorting correctly. */
const asInvoiceDate = (value: InvoiceCell | undefined) =>
  asText(value).replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, "$3-$2-$1");

export function summarizeCourierInvoiceLines(
  invoiceNo: string,
  lines: CourierInvoiceLine[]
): ParsedCourierInvoice {
  const sum = (key: keyof CourierInvoiceLine) =>
    roundMoney(lines.reduce((total, line) => total + Number(line[key]), 0));
  return {
    invoice_no: invoiceNo,
    lines,
    gross_cod: sum("cod"),
    collected_cod: sum("collected_cod"),
    vat: sum("vat"),
    commission: sum("commission"),
    delivery_charges: sum("delivery_charge"),
    payable: sum("payable"),
  };
}

export function parseCourierInvoiceRows(rows: InvoiceCell[][], filename = ""): ParsedCourierInvoice {
  if (rows.length < 2) throw new Error("The invoice workbook has no delivery rows");
  const headers = rows[0].map((value) => asText(value).toUpperCase().replace(/\s+/g, " "))
    .map((header) => (header === "COD AMOUNT" ? "COD" : header));
  const column = new Map(headers.map((header, index) => [header, index]));
  for (const required of REQUIRED_HEADERS) {
    if (!column.has(required)) throw new Error(`Missing required invoice column: ${required}`);
  }
  // In the older layout COMMISSION is a percentage and TOTAL COMMISSION the
  // amount. The newer one has only COMMISSION, and it is already the amount.
  const hasCommissionRate = column.has("TOTAL COMMISSION");
  const filenameInvoiceNo = filename.match(/TRA-\d+-\d+-\d+/i)?.[0].toUpperCase() ?? "";
  if (!column.has("INVOICE NO") && !filenameInvoiceNo) {
    throw new Error(
      "This invoice has its number only in the file name. Keep the courier's original name, like invoice-TRA-26-12-638155-orders.xlsx"
    );
  }
  const at = (row: InvoiceCell[], name: string) => row[column.get(name) ?? -1];
  const lines: CourierInvoiceLine[] = [];

  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];
    if (!row || row.every((value) => value === null || asText(value) === "")) continue;
    const rowNo = index + 1;
    const cod = asNumber(at(row, "COD"), "COD", rowNo);
    const collected = asNumber(at(row, "COLLECTED COD"), "Collected COD", rowNo);
    const vat = asNumber(at(row, "TOTAL VAT"), "VAT", rowNo);
    // A returned parcel has a return charge in place of a delivery charge.
    const delivery =
      asNumber(at(row, "DELIVERY CHARGE"), "Delivery charge", rowNo) +
      asNumber(at(row, "RETURN CHARGE"), "Return charge", rowNo);
    const payable = asNumber(at(row, "PAYABLE"), "Payable", rowNo);
    const explicitCommission = asNumber(
      at(row, hasCommissionRate ? "TOTAL COMMISSION" : "COMMISSION"), "Commission", rowNo
    );
    // The supplied Trans Express invoice reports TOTAL COMMISSION as zero even
    // though PAYABLE includes the percentage in COMMISSION. Reconcile the row
    // from its cash equation when the explicit total is absent.
    const derivedCommission = Math.max(0, collected - vat - delivery - payable);
    const commission = explicitCommission > 0 ? explicitCommission : derivedCommission;
    const invoiceNo = column.has("INVOICE NO") ? asText(at(row, "INVOICE NO")) : filenameInvoiceNo;
    const waybill = asText(at(row, "WAYBILL ID"));
    if (!invoiceNo || !waybill) throw new Error(`Invoice number and waybill are required on row ${rowNo}`);
    lines.push({
      order_date: asInvoiceDate(at(row, "ORDER DATE")),
      waybill_id: waybill,
      invoice_no: invoiceNo,
      order_no: asText(at(row, "ORDER NO")),
      vat_rate: asNumber(at(row, "VAT %"), "VAT rate", rowNo),
      commission_rate: hasCommissionRate ? asNumber(at(row, "COMMISSION"), "Commission rate", rowNo) : 0,
      cod: roundMoney(cod),
      collected_cod: roundMoney(collected),
      vat: roundMoney(vat),
      commission: roundMoney(commission),
      delivery_charge: roundMoney(delivery),
      payable: roundMoney(payable),
      weight_kg: asNumber(at(row, "WEIGHT (KG)"), "Weight", rowNo),
      status: asText(at(row, "STATUS")),
    });
  }

  if (lines.length === 0) throw new Error("The invoice workbook has no usable delivery rows");
  const invoiceNumbers = new Set(lines.map((line) => line.invoice_no));
  if (invoiceNumbers.size !== 1) throw new Error("The workbook contains more than one invoice number");
  return summarizeCourierInvoiceLines(lines[0].invoice_no, lines);
}
