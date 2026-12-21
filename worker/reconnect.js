// Schedules WhatsApp reconnects and keeps retrying when an attempt fails before
// Baileys has a socket of its own to report the close.
//
// Once a socket exists, its "close" event schedules the next attempt. But
// connectToWhatsApp can throw earlier, e.g. when Supabase times out while
// loading the saved session. On 2026-12-21 that left WhatsApp unlinked for
// 67 minutes until a manual restart, because nothing scheduled another try.
function createReconnector({
  connect,
  nextDelayMs,
  onFailure,
  isStale = () => false,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let timer = null;

  function schedule(delay) {
    clearTimer(timer);
    timer = setTimer(async () => {
      timer = null;
      try {
        await connect();
      } catch (err) {
        // A session reset or another attempt started a newer connection:
        // that one owns the retries now.
        if (isStale()) return;
        const next = nextDelayMs();
        onFailure(err, next);
        schedule(next);
      }
    }, delay);
  }

  function cancel() {
    clearTimer(timer);
    timer = null;
  }

  return { schedule, cancel };
}

module.exports = { createReconnector };
