import { describe, expect, it } from "bun:test";
import { resolveItemAvailability, toZonedNow } from "../itemAvailability";

/** A winter Friday noon in America/New_York (EST, UTC-5). */
const fridayNoonUtc = new Date("2026-12-11T17:00:00.000Z"); // Fri 12:00 EST

const est = toZonedNow(fridayNoonUtc, "America/New_York");

const activeItem = {
  isActive: true,
  isSoldOut: false,
  soldOutUntil: null,
};

function window(
  overrides: Partial<{
    daysOfWeek: Array<number>;
    startTime: string;
    endTime: string;
    effectiveFrom: string | null;
    effectiveUntil: string | null;
  }> = {},
) {
  return {
    daysOfWeek: [1, 2, 3, 4, 5],
    startTime: "11:00:00",
    endTime: "14:00:00",
    effectiveFrom: null,
    effectiveUntil: null,
    ...overrides,
  };
}

describe("toZonedNow", () => {
  it("projects the instant into the workspace timezone", () => {
    expect(est.weekday).toBe(5); // Friday
    expect(est.minutes).toBe(12 * 60); // 12:00 local
    expect(est.date).toBe("2026-12-11");
  });

  it("differs from UTC for a non-UTC timezone", () => {
    const utc = toZonedNow(fridayNoonUtc, "UTC");

    expect(utc.minutes).toBe(17 * 60); // 17:00 UTC
  });
});

describe("resolveItemAvailability", () => {
  it("keeps inactive items unorderable regardless of windows", () => {
    const orderable = resolveItemAvailability({
      item: { ...activeItem, isActive: false },
      windows: [],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(false);
  });

  it("treats a sold-out item without expiry as unorderable", () => {
    const orderable = resolveItemAvailability({
      item: { ...activeItem, isSoldOut: true },
      windows: [],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(false);
  });

  it("treats a sold-out item with a future expiry as unorderable", () => {
    const orderable = resolveItemAvailability({
      item: {
        ...activeItem,
        isSoldOut: true,
        soldOutUntil: new Date("2026-12-11T20:00:00.000Z"),
      },
      windows: [],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(false);
  });

  it("auto-restocks a sold-out item whose expiry has passed", () => {
    const orderable = resolveItemAvailability({
      item: {
        ...activeItem,
        isSoldOut: true,
        soldOutUntil: new Date("2026-12-11T16:59:00.000Z"),
      },
      windows: [],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(true);
  });

  it("treats an item without windows as always available", () => {
    const orderable = resolveItemAvailability({
      item: activeItem,
      windows: [],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(true);
  });

  it("matches a window that covers the zoned moment", () => {
    const orderable = resolveItemAvailability({
      item: activeItem,
      windows: [window()],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(true);
  });

  it("rejects when the time falls outside every window", () => {
    const orderable = resolveItemAvailability({
      item: activeItem,
      windows: [window({ startTime: "15:00:00", endTime: "17:00:00" })],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(false);
  });

  it("rejects when the day is not listed", () => {
    const orderable = resolveItemAvailability({
      item: activeItem,
      windows: [window({ daysOfWeek: [0, 6] })],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(false);
  });

  it("treats the start time as inclusive and the end as exclusive", () => {
    const atStart = resolveItemAvailability({
      item: activeItem,
      windows: [window({ startTime: "12:00:00", endTime: "14:00:00" })],
      zoned: est,
      now: fridayNoonUtc,
    });

    const justBeforeEnd = resolveItemAvailability({
      item: activeItem,
      windows: [window({ startTime: "11:00:00", endTime: "12:01:00" })],
      zoned: toZonedNow(
        new Date("2026-12-11T17:00:30.000Z"),
        "America/New_York",
      ),
      now: new Date("2026-12-11T17:00:30.000Z"),
    });

    const atEnd = resolveItemAvailability({
      item: activeItem,
      windows: [window({ startTime: "11:00:00", endTime: "12:00:00" })],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(atStart).toBe(true);
    expect(justBeforeEnd).toBe(true);
    expect(atEnd).toBe(false);
  });

  it("wraps overnight windows with the start day naming the day", () => {
    // Late night Friday 22:00-02:00: matches at 23:00 Friday...
    const lateFriday = toZonedNow(
      new Date("2026-12-11T23:00:00.000Z"),
      "UTC",
    );
    // ...and at 01:00 "Saturday" (the wrap side) when the window names Friday.
    const earlyWrapSide = toZonedNow(
      new Date("2026-12-12T01:00:00.000Z"),
      "UTC",
    );
    // ...but not at 21:00 Friday.
    const beforeStart = toZonedNow(
      new Date("2026-12-11T21:00:00.000Z"),
      "UTC",
    );

    const overnight = window({
      daysOfWeek: [5],
      startTime: "22:00:00",
      endTime: "02:00:00",
    });

    for (const zoned of [lateFriday, earlyWrapSide]) {
      expect(
        resolveItemAvailability({
          item: activeItem,
          windows: [overnight],
          zoned,
          now: new Date(),
        }),
      ).toBe(true);
    }

    expect(
      resolveItemAvailability({
        item: activeItem,
        windows: [overnight],
        zoned: beforeStart,
        now: new Date(),
      }),
    ).toBe(false);
  });

  it("honors the inclusive effective date range", () => {
    const effective = window({
      effectiveFrom: "2026-12-11",
      effectiveUntil: "2026-12-11",
    });

    const onRange = resolveItemAvailability({
      item: activeItem,
      windows: [effective],
      zoned: est,
      now: fridayNoonUtc,
    });

    const afterRange = resolveItemAvailability({
      item: activeItem,
      windows: [effective],
      zoned: toZonedNow(new Date("2026-12-12T17:00:00.000Z"), "America/New_York"),
      now: new Date("2026-12-12T17:00:00.000Z"),
    });

    expect(onRange).toBe(true);
    expect(afterRange).toBe(false);
  });

  it("matches when at least one of several windows covers the moment", () => {
    const orderable = resolveItemAvailability({
      item: activeItem,
      windows: [
        window({ daysOfWeek: [0, 6] }),
        window({ startTime: "12:00:00", endTime: "13:00:00" }),
      ],
      zoned: est,
      now: fridayNoonUtc,
    });

    expect(orderable).toBe(true);
  });

  it("interprets windows in the workspace timezone, not UTC", () => {
    // 17:00 UTC = 12:00 America/New_York. The 12:00-13:00 lunch window
    // matches when read in the workspace's New York timezone and misses
    // when the same moment is read as 17:00 UTC.
    const utc = toZonedNow(fridayNoonUtc, "UTC");
    const lunch = window({ startTime: "12:00:00", endTime: "13:00:00" });

    expect(
      resolveItemAvailability({
        item: activeItem,
        windows: [lunch],
        zoned: est,
        now: new Date(),
      }),
    ).toBe(true);

    expect(
      resolveItemAvailability({
        item: activeItem,
        windows: [lunch],
        zoned: utc,
        now: new Date(),
      }),
    ).toBe(false);
  });
});
