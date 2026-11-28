import { describe, expect, it } from "vitest";
import { buildMetadata, MetadataError, parseMetadata, splitMinorUnits } from "./metadata.js";

const booking = { tourId: 7, timeSlotId: 3, tourDate: "2099-06-01", adults: 2, children: 1, infants: 0, contactName: "Ayse", contactEmail: "a@example.test", contactPhone: "", language: "tr", specialRequirements: "" };

describe("payment metadata", () => {
  it("reads back what the checkout wrote, within Stripe's 50 keys at the cart limit", () => {
    const meta = buildMetadata({ userId: 5, rate: 0.9, amounts: [100, 200, 300, 400], bookings: [booking, booking, booking, booking] });
    expect(Object.keys(meta).length).toBeLessThanOrEqual(50);
    expect(parseMetadata(meta)).toMatchObject({ userId: 5, rate: 0.9, amounts: [100, 200, 300, 400], bookings: [booking, booking, booking, booking] });
  });

  it("still understands payments made before amounts and the single user_id existed", () => {
    const old = { booking_1_user_id: "9", booking_1_tour_id: "7", booking_1_time_slot_id: "3", booking_1_tour_date: "2099-06-01", booking_1_adults: "2", conversion_rate: "0.9" };
    expect(parseMetadata(old)).toMatchObject({ userId: 9, amounts: null, bookings: [{ tourId: 7, adults: 2, children: 0, language: "en" }] });
  });

  it("refuses details it cannot book", () => {
    const ok = buildMetadata({ userId: 5, rate: 1, amounts: [100], bookings: [booking] });
    for (const bad of [{ ...ok, user_id: "abc" }, { ...ok, booking_1_tour_date: "soon" }, { ...ok, booking_1_adults: "0" }, { ...ok, amounts: "1,2" }, {}]) {
      expect(() => parseMetadata(bad)).toThrow(MetadataError);
    }
  });
});

describe("splitMinorUnits", () => {
  it("always adds up to the charged amount", () => {
    // Three 10.005 USD tours at 1.0: each rounds up on its own, the cart total rounds once.
    const shares = splitMinorUnits([10.005, 10.005, 10.005], 1);
    expect(shares.reduce((a, b) => a + b, 0)).toBe(Math.round(30.015 * 100));
    expect(splitMinorUnits([100], 0.9)).toEqual([9000]);
  });
});
