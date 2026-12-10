/**
 * Availability resolution, the second pure helper of the catalog
 * (docs/plan/01-catalog.md § Invariants): an item is orderable when it is
 * active, not 86'd (an expired sold_out_until counts as restocked), and the
 * current moment — interpreted in the workspace timezone — falls inside at
 * least one of its windows. An item with no windows is always available
 * time-wise.
 */

type AvailabilityWindowLike = {
  daysOfWeek: Array<number>;
  startTime: string;
  endTime: string;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
};

type AvailabilityItemLike = {
  isActive: boolean;
  isSoldOut: boolean;
  soldOutUntil: Date | null;
};

/**
 * The current moment pre-computed for one timezone: weekday (0 = Sunday ..
 * 6 = Saturday, matching JS Date.getDay), minutes since local midnight, and
 * the local calendar date as YYYY-MM-DD. Computing it once per menu read
 * keeps per-item resolution cheap.
 */
type ZonedNow = {
  weekday: number;
  minutes: number;
  date: string;
};

const WEEKDAY_BY_SHORT_NAME: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Projects an instant into a timezone: local weekday, local minutes since
 * midnight, and the local calendar date. Falls back to UTC parts when the
 * timezone is not understood by Intl (the workspace settings validate
 * timezones on write, so this is a defensive path).
 */
function toZonedNow(now: Date, timezone: string): ZonedNow {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);

    const byType = new Map(parts.map((part) => [part.type, part.value]));
    const hour = Number(byType.get("hour") ?? "0");
    const minute = Number(byType.get("minute") ?? "0");
    const weekday = WEEKDAY_BY_SHORT_NAME[byType.get("weekday") ?? ""] ?? -1;
    const year = byType.get("year") ?? "0000";
    const month = byType.get("month") ?? "01";
    const day = byType.get("day") ?? "01";

    // hour12: false still yields "24" for midnight in some ICU versions;
    // normalize to 0.
    const normalizedHour = hour === 24 ? 0 : hour;

    return {
      weekday,
      minutes: normalizedHour * 60 + minute,
      date: `${year}-${month}-${day}`,
    };
  } catch {
    const weekday = now.getUTCDay();
    const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
    const date = now.toISOString().slice(0, 10);

    return { weekday, minutes, date };
  }
}

/** Parses a pg time string ("11:30:00" / "11:30") into minutes since midnight. */
function toMinutesSinceMidnight(pgTime: string): number {
  const [hourRaw, minuteRaw] = pgTime.split(":");
  const hour = Number(hourRaw ?? "0");
  const minute = Number(minuteRaw ?? "0");

  return hour * 60 + minute;
}

/**
 * Whether a window covers the zoned moment: the effective date range is
 * inclusive on both ends, the day must be listed, and the time must fall in
 * the window's range — start inclusive, end exclusive. When end < start the
 * window wraps midnight with days_of_week naming the start day ("late
 * night": 22:00-02:00 on Friday covers Friday evening and Saturday small
 * hours).
 */
function windowMatches(
  window: AvailabilityWindowLike,
  zoned: ZonedNow,
): boolean {
  if (
    window.effectiveFrom !== null &&
    zoned.date < window.effectiveFrom
  ) {
    return false;
  }

  if (
    window.effectiveUntil !== null &&
    zoned.date > window.effectiveUntil
  ) {
    return false;
  }

  const start = toMinutesSinceMidnight(window.startTime);
  const end = toMinutesSinceMidnight(window.endTime);

  // start === end is a zero-length window and matches nothing (the
  // write path rejects it, this only guards reads).
  if (start === end) {
    return false;
  }

  if (start < end) {
    return (
      window.daysOfWeek.includes(zoned.weekday) &&
      zoned.minutes >= start &&
      zoned.minutes < end
    );
  }

  // Overnight wrap: the evening side runs on a listed day from start
  // until midnight; the morning side runs until end on the day after a
  // listed day.
  const eveningSide =
    zoned.minutes >= start && window.daysOfWeek.includes(zoned.weekday);
  const previousDay = (zoned.weekday + 6) % 7;
  const morningSide =
    zoned.minutes < end && window.daysOfWeek.includes(previousDay);

  return eveningSide || morningSide;
}

type ResolveItemAvailabilityProps = {
  item: AvailabilityItemLike;
  windows: Array<AvailabilityWindowLike>;
  /** Pre-computed for the workspace timezone; see toZonedNow. */
  zoned: ZonedNow;
  /** The absolute instant, for the 86 auto-expiry comparison. */
  now: Date;
};

/**
 * Whether the item may be ordered right now: active, not 86'd — and the 86
 * auto-expires: a sold_out_until in the past counts as restocked, so the
 * item is orderable again without any write — and inside at least one
 * window when windows exist. An item with no windows is always available
 * time-wise.
 */
function resolveItemAvailability(
  props: ResolveItemAvailabilityProps,
): boolean {
  if (!props.item.isActive) {
    return false;
  }

  const soldOut =
    props.item.isSoldOut &&
    (props.item.soldOutUntil === null || props.item.soldOutUntil > props.now);

  if (soldOut) {
    return false;
  }

  if (props.windows.length === 0) {
    return true;
  }

  return props.windows.some((window) =>
    windowMatches(window, props.zoned),
  );
}

export { resolveItemAvailability, toZonedNow, windowMatches };
export type {
  AvailabilityWindowLike,
  AvailabilityItemLike,
  ZonedNow,
  ResolveItemAvailabilityProps,
};
