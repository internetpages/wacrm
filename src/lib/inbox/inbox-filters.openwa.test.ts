import { describe, expect, it } from "vitest";
import { INBOX_FILTERS, inboxFiltersFor, parseInboxFilter } from "./inbox-filters";

describe("inbox filters on an OpenWA account (no 24h window)", () => {
  it("hides the window filter for OpenWA and keeps every filter for Meta", () => {
    expect(inboxFiltersFor("meta")).toEqual(INBOX_FILTERS);
    expect(inboxFiltersFor("openwa")).not.toContain("expiring");
    expect(inboxFiltersFor("openwa")).toEqual(INBOX_FILTERS.filter((f) => f !== "expiring"));
  });

  it("falls back to all when a deep link asks an OpenWA inbox for the window filter", () => {
    expect(parseInboxFilter("expiring", "openwa")).toBe("all");
    expect(parseInboxFilter("waiting", "openwa")).toBe("waiting");
    expect(parseInboxFilter("expiring", "meta")).toBe("expiring");
    expect(parseInboxFilter("expiring")).toBe("expiring");
  });
});
