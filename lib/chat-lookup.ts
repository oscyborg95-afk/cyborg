import { queryDatabase, usingSupabase } from "./db";
import { phoneToChatId } from "./phone";
import type { WaChat } from "./types";

// WhatsApp files many customers under a privacy ID (…@lid) instead of their
// phone number, so one person can have two chats: the phone one, where our
// parcel updates go, and the privacy one, where their own messages arrive.
// These helpers read the worker's tables directly to find the right one.

const intlPhone = (phone: string) => {
  const digits = phone.replace(/\D/g, "").slice(-9);
  return digits.length === 9 ? `94${digits}` : null;
};

/**
 * The chat to open for each phone number: whichever of the customer's chats has
 * their latest message. Numbers with no chat are left out of the map.
 */
export async function findChatIds(phones: string[]): Promise<Map<string, string>> {
  const byIntl = new Map<string, string[]>();
  for (const phone of new Set(phones)) {
    const intl = intlPhone(phone);
    if (intl) byIntl.set(intl, [...(byIntl.get(intl) ?? []), phone]);
  }
  if (byIntl.size === 0) return new Map();
  if (!usingSupabase) {
    return new Map([...byIntl].flatMap(([, list]) => list.map((phone) => [phone, phoneToChatId(phone)] as const)));
  }
  const { rows } = await queryDatabase<{ phone: string; jid: string }>(
    `with p as (select unnest($1::text[]) as phone),
          j as (
            select phone, phone || '@s.whatsapp.net' as jid from p
            union all
            select p.phone, trim(both '"' from a.data) || '@lid'
              from p join wa_auth a on a.id = 'lid-mapping-' || p.phone
          )
     select distinct on (j.phone) j.phone, j.jid
       from j
       join wa_chats c on c.jid = j.jid
       left join lateral (
         select ts from wa_messages m where m.jid = j.jid and not m.from_me order by ts desc limit 1
       ) theirs on true
      order by j.phone, theirs.ts desc nulls last, c.last_ts desc`,
    [[...byIntl.keys()]]
  );
  return new Map(rows.flatMap((row) => (byIntl.get(row.phone) ?? []).map((phone) => [phone, row.jid] as const)));
}

/** One chat by ID — for opening a chat too old to be in the worker's inbox list. */
export async function findChat(chatId: string): Promise<WaChat | null> {
  if (!usingSupabase) return null;
  const { rows } = await queryDatabase<{
    jid: string; name: string; unread: number; last_ts: string | number; last_message: string;
  }>("select jid, name, unread, last_ts, last_message from wa_chats where jid = $1", [chatId]);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.jid,
    name: row.name || row.jid.split("@")[0],
    lastMessage: row.last_message,
    timestamp: Number(row.last_ts),
    unreadCount: Number(row.unread),
  };
}
