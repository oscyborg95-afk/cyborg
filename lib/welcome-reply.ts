// The step after the welcome (and nudge): a new customer's first reply.
//
// If it is a clear "yes, I want to order", they get the owner's 📍 "Ask for
// address" message on its own and the chat moves to AWAITING_ADDRESS — exactly
// what the inbox's "Ask for address" button does — so the existing address
// reminder follow-up takes over if they never send it. A "no" opts them out of
// follow-ups. Anything else (a question, an address, a sticker, unclear) is
// left for the owner untouched.
//
// Read once per customer, only within a day of the welcome, and only while
// nobody has replied by hand: the worker tells us that, and when it cannot
// (e.g. it restarted since the welcome) nothing automatic happens.

import { getChatStateByPhoneKey, getSettings, upsertChatState } from "./db";
import { ensureCustomerProfile, getCustomerProfile, recordCustomerEvent, updateCustomerProfile } from "./crm-db";
import { FOLLOW_UP_OPT_OUT_TAG, optedOut } from "./followups";
import { chatIdToPhone } from "./phone";
import { classifyReply } from "./reply-intent";
import { REPLY_WINDOW_MS, type ReplyIntent } from "./reply-intent-policy";
import { phoneKey } from "./risk";
import { makeTemplates } from "./templates";
import { claimWelcomeReply, hasOrder, recordWelcomeReplyIntent } from "./welcome";
import { chooseWelcomeText, isPersonChat, NUDGE_SLOT } from "./welcome-policy";

export interface WelcomeReplyInbound {
  chatId: string;
  phoneChatId?: string | null;
  text: string;
  // From the worker: false only when it knows nobody on our side has written
  // since the welcome. Null when it cannot tell.
  ownerReplied: boolean | null;
}

export type WelcomeReplyResult =
  | { askAddress: string; intent: "yes" }
  | { intent: ReplyIntent; acted: "opted_out" | "none" }
  | { skipped: "owner_replied" | "not_a_person" | "not_after_welcome" | "not_new" | "opted_out" | "no_template" };

export async function handleWelcomeReply(inbound: WelcomeReplyInbound): Promise<WelcomeReplyResult> {
  const { chatId, text } = inbound;
  const phoneChatId = inbound.phoneChatId ?? null;
  // Anyone on our side writing by hand means a person is handling this chat.
  if (inbound.ownerReplied !== false) return { skipped: "owner_replied" };
  if (!isPersonChat(chatId)) return { skipped: "not_a_person" };

  const phoneSource = chatId.endsWith("@lid") ? phoneChatId : chatId;
  const key = phoneSource ? phoneKey(chatIdToPhone(phoneSource)) : "";
  const chatIds = [...new Set([chatId, phoneChatId].filter((c): c is string => Boolean(c)))];
  if (!(await claimWelcomeReply(chatIds, key.length === 9 ? key : "", REPLY_WINDOW_MS))) {
    return { skipped: "not_after_welcome" };
  }

  const settings = await getSettings();
  const templates = makeTemplates(settings.templates, settings.business_name);
  const customer = key || chatId;
  const sentMessages = [
    ...templates.welcomeBoxes().map((box, slot) => (box ? chooseWelcomeText(box, customer, slot) : "")),
    templates.welcomeNudge() ? chooseWelcomeText(templates.welcomeNudge(), customer, NUDGE_SLOT) : "",
  ].filter(Boolean);
  const { intent, source } = await classifyReply(text, { geminiApiKey: settings.gemini_api_key, sentMessages });
  await recordWelcomeReplyIntent(chatIds, key.length === 9 ? key : "", intent).catch(() => null);

  if (intent === "no") {
    if (key.length === 9) {
      const profile =
        (await getCustomerProfile(key)) ??
        (await ensureCustomerProfile({ phone_key: key, primary_phone: chatIdToPhone(phoneSource!) }));
      if (!optedOut(profile)) {
        await updateCustomerProfile(key, { tags: [...profile.tags, FOLLOW_UP_OPT_OUT_TAG] });
      }
      return { intent, acted: "opted_out" };
    }
    return { intent, acted: "none" };
  }
  if (intent !== "yes") return { intent, acted: "none" };

  // Re-checked now, not at welcome time: the owner may have moved the chat on
  // or booked an order from the dashboard in the meantime.
  if (key.length === 9) {
    const [profile, state, ordered] = await Promise.all([
      getCustomerProfile(key),
      getChatStateByPhoneKey(key),
      hasOrder(key),
    ]);
    if (profile && (!profile.ai_enabled || optedOut(profile))) return { skipped: "opted_out" };
    if (ordered || (state && state.state !== "NEW")) return { skipped: "not_new" };
  }

  // Same versions (---) and link guard as the welcome.
  const askAddress = chooseWelcomeText(templates.welcomeAskAddress(), customer, NUDGE_SLOT + 1);
  if (!askAddress) return { skipped: "no_template" };

  // Filed like the inbox's own button does (number of the chat they write
  // in), plus under the real number for a privacy-ID chat, so the address
  // reminder and returning-customer checks find it.
  await upsertChatState(chatIdToPhone(chatId), chatId, "AWAITING_ADDRESS");
  if (phoneSource && phoneSource !== chatId) {
    await upsertChatState(chatIdToPhone(phoneSource), chatId, "AWAITING_ADDRESS");
  }
  if (key.length === 9) {
    await recordCustomerEvent({
      phone_key: key,
      chat_id: chatId,
      kind: "message_out",
      source: "system",
      payload: { ask_address: true, after_welcome_reply: true, intent_source: source },
    }).catch(() => null);
  }
  return { askAddress, intent: "yes" };
}
