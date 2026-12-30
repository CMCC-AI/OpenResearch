import { syncDailyArxivPool } from "./paper-tracking-arxiv.mjs";
import { runTrackingFunnelForSubscription } from "./paper-tracking-funnel.mjs";
import { ALL_DEFAULT_SYNC_CATEGORIES } from "./paper-tracking-presets.mjs";
import { parseLocaleTag, runWithRequestLocale } from "./i18n.mjs";

const SCHEDULER_LOCK_KEY = 721988;

function shanghaiClock(now = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(now).map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

export function startPaperTrackingScheduler({ pool, getAiClient }) {
  if (process.env.PAPER_TRACKING_SCHEDULER === "false") {
    return { stop() {} };
  }
  const executedSlots = new Set();
  let stopped = false;

  async function tick() {
    if (stopped) return;
    const clock = shanghaiClock();
    // Run on weekdays at 08:30 (primary) and 10:00 (supplemental) Beijing time
    if (["Sat", "Sun"].includes(clock.weekday)) return;
    const slotKey =
      clock.hour === 8 && clock.minute >= 30 && clock.minute < 45
        ? `${clock.date}:0830`
        : clock.hour === 10 && clock.minute < 15
          ? `${clock.date}:1000`
          : null;
    if (!slotKey || executedSlots.has(slotKey)) return;

    const client = await pool.connect();
    let locked = false;
    try {
      const lockRes = await client.query(
        "SELECT pg_try_advisory_lock($1) AS locked",
        [SCHEDULER_LOCK_KEY],
      );
      locked = Boolean(lockRes.rows[0]?.locked);
      if (!locked) return;
      executedSlots.add(slotKey);

      const subsRes = await pool.query(
        `SELECT s.id, s.arxiv_categories, s.language, u.locale AS user_locale
         FROM track_subscriptions s
         LEFT JOIN platform_users u ON u.id = s.user_id
         WHERE s.track_status = 'active'`,
      );
      if (!subsRes.rows.length) return;
      const categories = Array.from(
        new Set([
          ...ALL_DEFAULT_SYNC_CATEGORIES,
          ...subsRes.rows.flatMap((r) => r.arxiv_categories || []),
        ]),
      );
      const aiClient = await getAiClient();
      await syncDailyArxivPool({
        pool,
        aiClient,
        categories,
        batchDate: clock.date,
      });
      for (const sub of subsRes.rows) {
        const locale =
          parseLocaleTag(sub.language) ||
          parseLocaleTag(sub.user_locale) ||
          "zh-CN";
        await runWithRequestLocale(locale, () =>
          runTrackingFunnelForSubscription({
            pool,
            aiClient,
            subscriptionId: sub.id,
            batchDate: clock.date,
            locale,
          }),
        ).catch(() => {});
      }
    } finally {
      if (locked) {
        await client
          .query("SELECT pg_advisory_unlock($1)", [SCHEDULER_LOCK_KEY])
          .catch(() => {});
      }
      client.release();
    }
  }

  const timer = setInterval(() => {
    void tick().catch(() => {});
  }, 60 * 1000);
  if (typeof timer.unref === "function") timer.unref();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
