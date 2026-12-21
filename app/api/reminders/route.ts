import { NextResponse } from "next/server";
import { colomboToday, listReminders } from "@/lib/order-notes";

// Open reminders up to a week ahead; the page splits them into overdue,
// today and coming up.
export async function GET() {
  const today = colomboToday();
  const weekAhead = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
  try {
    const reminders = await listReminders(weekAhead);
    return NextResponse.json({
      today,
      due: reminders.filter((r) => (r.remind_on ?? "") <= today).length,
      reminders,
    });
  } catch (err) {
    console.error("List reminders failed", err);
    return NextResponse.json({ error: "Could not load reminders." }, { status: 500 });
  }
}
