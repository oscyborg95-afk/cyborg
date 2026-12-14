import { NextRequest, NextResponse } from "next/server";
import { findChat } from "@/lib/chat-lookup";
import {
  workerFetch,
  WorkerOfflineError,
  WorkerResponseError,
  WorkerTimeoutError,
} from "@/lib/wa";
import type { WaChat } from "@/lib/types";

// `?include=<chatId>` adds that chat even when it is too old for the worker's
// list (the newest 1,000), so a link to an old customer's chat still opens.
export async function GET(req: NextRequest) {
  const include = req.nextUrl.searchParams.get("include");
  try {
    const chats = await workerFetch<WaChat[]>("/chats");
    if (include && !chats.some((chat) => chat.id === include)) {
      const older = await findChat(include).catch(() => null);
      if (older) chats.push(older);
    }
    return NextResponse.json({ chats });
  } catch (err) {
    // An unlinked worker has no chats yet; that is a valid empty inbox, not a
    // server failure. Connection status and the QR are served separately.
    if (err instanceof WorkerResponseError && err.status === 503) {
      return NextResponse.json({ chats: [] });
    }
    const offline =
      err instanceof WorkerOfflineError || err instanceof WorkerTimeoutError;
    const message = err instanceof Error ? err.message : "Failed to load chats";
    const status =
      err instanceof WorkerResponseError ? err.status : offline ? 503 : 500;
    return NextResponse.json({ error: message, offline }, { status });
  }
}
