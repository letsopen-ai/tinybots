import { describe, expect, it } from "vitest";
import {
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  compareHistoryKeys,
  decodeHistoryCursor,
  encodeHistoryCursor,
} from "../src/api";

describe("history keyset cursors (P1-3)", () => {
  it("round-trips ids with separators, unicode and reserved characters", () => {
    const ids = [
      "msg_123",
      "client:with:colons",
      "a/b?c=d&e=f",
      "100% sure",
      "消息_😀",
      "form_abc-DEF_123",
    ];
    for (const id of ids) {
      const cursor = encodeHistoryCursor(1_700_000_000_123, id);
      expect(decodeHistoryCursor(cursor)).toEqual({ createdAt: 1_700_000_000_123, id });
    }
    expect(decodeHistoryCursor(encodeHistoryCursor(0, "m0"))).toEqual({ createdAt: 0, id: "m0" });
  });

  it("rejects malformed cursors", () => {
    for (const bad of [
      "",
      "abc",
      ":id",
      "123:",
      "-1:id",
      "1.5:id",
      "1e3:id",
      "12 :id",
      "99999999999999999999999:id",
      "12:%E0%A4%A",
      "1:" + "x".repeat(300),
      "1:" + "x".repeat(600),
    ]) {
      expect(decodeHistoryCursor(bad), bad.slice(0, 24)).toBeNull();
    }
  });

  it("orders by createdAt first and id second (same-millisecond ties)", () => {
    const a = { createdAt: 100, id: "a" };
    const b = { createdAt: 100, id: "b" };
    const later = { createdAt: 101, id: "0" };
    const earlier = { createdAt: 99, id: "zzz" };
    expect(compareHistoryKeys(a, a)).toBe(0);
    expect(compareHistoryKeys(a, b)).toBeLessThan(0);
    expect(compareHistoryKeys(b, a)).toBeGreaterThan(0);
    expect(compareHistoryKeys(b, later)).toBeLessThan(0);
    expect(compareHistoryKeys(earlier, a)).toBeLessThan(0);
    const shuffled = [later, b, earlier, a];
    expect(shuffled.sort(compareHistoryKeys)).toEqual([earlier, a, b, later]);
  });

  it("keeps the documented page-size bounds", () => {
    expect(HISTORY_PAGE_DEFAULT).toBe(50);
    expect(HISTORY_PAGE_MAX).toBe(100);
    expect(HISTORY_PAGE_DEFAULT).toBeLessThanOrEqual(HISTORY_PAGE_MAX);
  });
});
