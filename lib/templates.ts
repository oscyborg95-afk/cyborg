// Outbound WhatsApp message templates.
//
// Each template is a plain string with {{placeholders}}. The operator can
// override any of them from the Quest page (stored in business_settings.templates);
// a missing override falls back to the defaults below.
//
// Rendering rules:
//   {{total}}    → COD amount (Rs., digits only)
//   {{tracking}} → courier tracking id
// A line whose placeholders are ALL unresolved is dropped entirely, so e.g.
// the tracking line disappears cleanly when there is no tracking id yet.

import type { AlertKind, MessageTemplates, TemplateKey } from "./types.ts";

export const TEMPLATE_META: Record<
  TemplateKey,
  { label: string; hint: string; placeholders: string[] }
> = {
  askAddress: {
    label: "📍 Ask for address",
    hint: "Sent when you tap “Ask for address” in the chat action bar. Also sent automatically after a new customer's “yes”, unless you write a separate message for that in the welcome section.",
    placeholders: [],
  },
  codConfirm: {
    label: "💰 COD confirmation",
    hint: "Asks the customer to confirm the order total before booking.",
    placeholders: ["{{total}}"],
  },
  shippedConfirmation: {
    label: "🚚 Shipped confirmation",
    hint: "Drafted after every COD dispatch — you review it before sending.",
    placeholders: ["{{business}}", "{{total}}", "{{tracking}}"],
  },
  shippedConfirmationPrepaid: {
    label: "🏦 Shipped confirmation (already paid)",
    hint: "Used instead of the COD version for bank transfers and replacements — says nothing is owed to the courier.",
    placeholders: ["{{business}}", "{{tracking}}"],
  },
  trackingAlert: {
    label: "📦 Tracking alert",
    hint: "Quick tracking-number nudge for SHIPPED customers.",
    placeholders: ["{{tracking}}"],
  },
  delayBonus: {
    label: "🎁 Delay apology bonus",
    hint: "Apology + discount offer for delayed deliveries.",
    placeholders: [],
  },
  followUpAddress: {
    label: "🔔 Address reminder",
    hint: "Nudge for chats stuck waiting on an address — sent from the follow-up queue.",
    placeholders: [],
  },
  followUpConfirm: {
    label: "🔔 Confirmation reminder",
    hint: "Nudge for chats that never replied OK to the COD confirmation.",
    placeholders: [],
  },
  outForDelivery: {
    label: "🛵 Out for delivery",
    hint: "Auto-sent when the courier marks the parcel out for delivery.",
    placeholders: ["{{tracking}}"],
  },
  rescheduledDelivery: {
    label: "📅 Rescheduled delivery",
    hint: "Auto-sent when the courier confirms that delivery has been rescheduled.",
    placeholders: ["{{tracking}}"],
  },
  deliveredThanks: {
    label: "💚 Delivered thank-you",
    hint: "Auto-sent when the courier confirms delivery.",
    placeholders: ["{{business}}"],
  },
  returnedApology: {
    label: "↩️ Return / redeliver offer",
    hint: "Auto-sent when a parcel comes back — asks the customer if they want a redelivery.",
    placeholders: [],
  },
  welcomeGreeting: {
    label: "👋 Greeting",
    hint: "The first thing a brand-new customer receives, e.g. “Hi dear 😊”.",
    placeholders: [],
  },
  welcome1: {
    label: "1️⃣ Welcome message 1",
    hint: "Sent right after the greeting.",
    placeholders: ["{{business}}"],
  },
  welcome2: {
    label: "2️⃣ Welcome message 2",
    hint: "Sent after message 1.",
    placeholders: ["{{business}}"],
  },
  welcome3: {
    label: "3️⃣ Welcome message 3",
    hint: "Sent last.",
    placeholders: ["{{business}}"],
  },
  welcomeNudge: {
    label: "🔔 Nudge if they don't reply",
    hint: "Sent once, 1–2 minutes after the welcome, only if the customer hasn't replied and you haven't replied by hand. Never repeated.",
    placeholders: ["{{business}}"],
  },
  welcomeAskAddress: {
    label: "📍 When they say yes",
    hint: "Sent automatically when a new customer's first reply is a clear “yes” (ow, ok, mata ekak ewanna, ඔව්…), e.g. asking for their name, address and phone. Leave blank to send your “Ask for address” message instead.",
    placeholders: ["{{business}}"],
  },
};

// The automatic welcome a brand-new customer gets, in send order. These ship
// blank on purpose: a blank box is never sent, so the welcome stays off until
// the owner types their own words in, and clearing every box turns it off.
export const WELCOME_KEYS = ["welcomeGreeting", "welcome1", "welcome2", "welcome3"] as const satisfies readonly TemplateKey[];
// The one-time nudge after the welcome. Also blank (off) until the owner writes it.
export const WELCOME_NUDGE_KEY = "welcomeNudge" as const satisfies TemplateKey;
// The reply to a new customer's "yes". Blank falls back to askAddress.
export const WELCOME_ASK_ADDRESS_KEY = "welcomeAskAddress" as const satisfies TemplateKey;

export const DEFAULT_TEMPLATES: Record<TemplateKey, string> = {
  askAddress: `ස්තූතියි! 🙏 Order එක process කරන්න මේ විස්තර එවන්න:\n\n1. නම\n2. Address එක (district එකත් එක්ක)\n3. Phone number`,

  codConfirm: `ඔබගේ order එක confirm කරන්නම්ද? 📦\n\nගෙදරටම delivery — ලැබෙනකොට ගෙවන්න (COD).\nමුළු මුදල: රු. {{total}}\n\nOK කියලා reply කරන්න ✅`,

  shippedConfirmation:
    `🌿 *{{business}}*\n\n` +
    `ආයුබෝවන්! 🙏 ඔබගේ ඇණවුම සාර්ථකව තහවුරු කර, delivery සඳහා යොමු කර ඇත. ✅\n\n` +
    `📦 Tracking අංකය: *{{tracking}}*\n` +
    `💰 ලැබීමේදී ගෙවීමට ඇති මුදල (COD): *රු. {{total}}*\n` +
    `🚚 සාමාන්‍යයෙන් වැඩ කරන දින 1–3ක් ඇතුළත ඔබ වෙත ලැබෙනු ඇත.\n\n` +
    `ඔබගේ ඇණවුමට බොහෝම ස්තූතියි! 💚 ඕනෑම ගැටලුවක් ඇත්නම් මෙම chat එකට reply කරන්න.\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `ⓘ මෙය {{business}} පද්ධතියෙන් ස්වයංක්‍රීයව (automatically) ජනනය කරන ලද පණිවිඩයකි.`,

  shippedConfirmationPrepaid:
    `🌿 *{{business}}*\n\n` +
    `ආයුබෝවන්! 🙏 ඔබගේ ඇණවුම සාර්ථකව තහවුරු කර, delivery සඳහා යොමු කර ඇත. ✅\n\n` +
    `📦 Tracking අංකය: *{{tracking}}*\n` +
    `✅ ගෙවීම දැනටමත් ලැබී ඇත — courier ට ගෙවීමට කිසිවක් නැත.\n` +
    `🚚 සාමාන්‍යයෙන් වැඩ කරන දින 1–3ක් ඇතුළත ඔබ වෙත ලැබෙනු ඇත.\n\n` +
    `ඔබගේ ඇණවුමට බොහොම ස්තූතියි! 💚 ඕනෑම ගැටලුවක් ඇත්නම් මෙම chat එකට reply කරන්න.\n\n` +
    `━━━━━━━━━━━━━━\n` +
    `ⓘ මෙය {{business}} පද්ධතියෙන් ස්වයංක්‍රීයව (automatically) ජනනය කරන ලද පණිවිඩයකි.`,

  trackingAlert: `ඔබේ පැකේජය courier වෙත භාර දුන්නා 📦\nTracking අංකය: {{tracking}}\nදවස් 1–2ක් ඇතුළත ලැබෙයි!`,

  delayBonus: `Delivery එක ටිකක් delay වුණා, සමාවෙන්න 🙏\nඒ වෙනුවෙන් ඔබේ ඊළඟ order එකට 10% discount එකක් දෙනවා! 🎁`,

  followUpAddress: `පොඩි reminder එකක් 🙏 ඔබගේ order එක process කරන්න මේ විස්තර තාම බලාපොරොත්තුවෙන් ඉන්නවා:\n\n1. නම\n2. Address එක (district එකත් එක්ක)\n3. Phone number\n\nවිස්තර එවපු ගමන් delivery යවන්නම්! 🚚`,

  followUpConfirm: `ඔබගේ order එක confirm කරන්න තාම බලාපොරොත්තුවෙන් ඉන්නවා 😊\nOK කියලා reply කළොත් අදම process කරන්නම් ✅\nප්‍රශ්නයක් තියෙනවා නම් මෙතනින්ම අහන්න!`,

  outForDelivery: `🛵 ඔබගේ පැකේජය අද delivery සඳහා පිටත් වෙලා!\n📦 Tracking: {{tracking}}\nකරුණාකර phone එක ළඟ තියාගන්න — courier ඔබට call කරයි. 📞`,

  rescheduledDelivery: `ඔබගේ පැකේජය අද deliver කිරීමට නොහැකි වූ නිසා නැවත delivery සඳහා reschedule කර ඇත. 🙏\nකරුණාකර phone එක ළඟ තබාගන්න. Courier නැවත ඔබව සම්බන්ධ කරයි. 📞\n📦 Tracking: {{tracking}}`,

  deliveredThanks: `ඔබගේ පැකේජය ලැබුණා! 🎉\n{{business}} එක්ක order කළාට බොහෝම ස්තූතියි 💚\nමොනවා හරි ප්‍රශ්නයක් තියෙනවා නම් මේ chat එකට reply කරන්න.`,

  returnedApology: `ඔබගේ පැකේජය deliver කරන්න බැරි වුණා 😔\nතවමත් ඕන නම් නැවත යවන්න පුළුවන් — *OK* කියලා reply කරන්න, අපි redeliver කරන්නම්! 🚚`,

  welcomeGreeting: "",
  welcome1: "",
  welcome2: "",
  welcome3: "",
  welcomeNudge: "",
  welcomeAskAddress: "",
};

type Vars = { business?: string; total?: number; tracking?: string };

// Substitute {{placeholders}}, then drop any line that still contains an
// unresolved one (e.g. no tracking id yet → no tracking line).
export function renderTemplate(source: string, vars: Vars): string {
  const substituted = source
    .replaceAll("{{business}}", vars.business?.trim() || "Your Store")
    .replaceAll("{{total}}", vars.total !== undefined ? String(vars.total) : "{{total}}")
    .replaceAll("{{tracking}}", vars.tracking ? vars.tracking : "{{tracking}}");
  return substituted
    .split("\n")
    .filter((line) => !/\{\{(business|total|tracking)\}\}/.test(line))
    .join("\n");
}

// Build the callable template set, with operator overrides layered over the
// defaults. Call with no argument for pure defaults (offline fallback).
export function makeTemplates(overrides: MessageTemplates = {}, businessName = "Daily Cart") {
  const src = (key: TemplateKey) => overrides[key]?.trim() || DEFAULT_TEMPLATES[key];
  const vars = (values: Vars = {}): Vars => ({ business: businessName, ...values });
  return {
    askAddress: () => renderTemplate(src("askAddress"), vars()),
    codConfirm: (totalCod: number) => renderTemplate(src("codConfirm"), vars({ total: totalCod })),
    // A prepaid parcel ships at total_cod 0; sending the COD wording would tell
    // the customer to pay "Rs. 0", so the prepaid variant is used instead.
    shippedConfirmation: (totalCod: number, trackingId?: string, prepaid = false) =>
      prepaid
        ? renderTemplate(src("shippedConfirmationPrepaid"), vars({ tracking: trackingId }))
        : renderTemplate(src("shippedConfirmation"), vars({ total: totalCod, tracking: trackingId })),
    trackingAlert: (trackingId: string) =>
      renderTemplate(src("trackingAlert"), vars({ tracking: trackingId })),
    delayBonus: () => renderTemplate(src("delayBonus"), vars()),
    followUpAddress: () => renderTemplate(src("followUpAddress"), vars()),
    followUpConfirm: () => renderTemplate(src("followUpConfirm"), vars()),
    outForDelivery: (trackingId: string) =>
      renderTemplate(src("outForDelivery"), vars({ tracking: trackingId })),
    rescheduledDelivery: (trackingId: string) =>
      renderTemplate(src("rescheduledDelivery"), vars({ tracking: trackingId })),
    deliveredThanks: () => renderTemplate(src("deliveredThanks"), vars()),
    returnedApology: () => renderTemplate(src("returnedApology"), vars()),
    // Every welcome box in send order, "" for a blank one (its photo, if any,
    // can still go out on its own).
    welcomeBoxes: () => WELCOME_KEYS.map((key) => renderTemplate(src(key), vars()).trim()),
    // The one-time "still interested?" nudge, "" when blank (off).
    welcomeNudge: () => renderTemplate(src(WELCOME_NUDGE_KEY), vars()).trim(),
    // What a new customer gets after a clear "yes": the owner's own text for
    // it, else the "Ask for address" button's message.
    welcomeAskAddress: () =>
      renderTemplate(src(WELCOME_ASK_ADDRESS_KEY), vars()).trim() || renderTemplate(src("askAddress"), vars()).trim(),
    // Only the boxes the owner filled in, in order.
    welcomeMessages: () =>
      WELCOME_KEYS.map((key) => renderTemplate(src(key), vars()).trim()).filter(Boolean),
  };
}

// The customer message for a given tracking alert kind. Shared by the auto
// sweep and the manual "send alert" endpoint so both send identical text.
// (outForDelivery drops its tracking line cleanly when no id is available.)
export function alertBodyFor(
  t: ReturnType<typeof makeTemplates>,
  kind: AlertKind,
  trackingId?: string
): string {
  switch (kind) {
    case "out_for_delivery":
      return t.outForDelivery(trackingId ?? "");
    case "delivered":
      return t.deliveredThanks();
    case "returned":
      return t.returnedApology();
  }
}

// Default-only instance, kept for call sites that haven't loaded settings yet.
export const templates = makeTemplates();
