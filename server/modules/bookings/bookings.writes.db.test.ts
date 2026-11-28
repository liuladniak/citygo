import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { startApp } from "../../test/app.js";
import { db, resetDb } from "../../test/db.js";
import { assignGuide, makeBooking, makeEmployee, makeTimeSlot, makeTour } from "../../test/fixtures.js";
import { bookingActivityLog, bookingAssignments, bookingGuests, bookingPayments, bookings } from "../../db/drizzle/schema.js";
import bookingsModule from "./bookings.routes.js";

const { queue, redisSet } = vi.hoisted(() => ({ queue: vi.fn().mockResolvedValue(undefined), redisSet: vi.fn() }));
vi.mock("../../queues/notificationQueue.js", () => ({ notificationQueue: { add: queue } }));
vi.mock("../../lib/redis.js", () => ({ getRedis: () => ({ set: redisSet }) }));

let manager: Awaited<ReturnType<typeof startApp>>;
let associate: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  manager = await startApp(bookingsModule, { role: "manager", email: "boss@example.test" });
  associate = await startApp(bookingsModule, { role: "associate", email: "desk@example.test" });
});
afterAll(async () => {
  await Promise.all([manager.close(), associate.close()]);
});
beforeEach(async () => {
  await resetDb();
  queue.mockClear();
  redisSet.mockReset();
});

const log = async (id: number) => (await db.select().from(bookingActivityLog).where(eq(bookingActivityLog.bookingId, id))).map((l) => l.message);
const regular = async (price = "100.00") => {
  const tour = await makeTour({ slug: `t-${Math.random().toString(36).slice(2, 8)}`, price });
  const slot = await makeTimeSlot(tour.id);
  return { tour, slot };
};

describe("creating a booking", () => {
  it("numbers it from its id and checks the tour, slot and times", async () => {
    const { tour, slot } = await regular();
    const other = await makeTour({ slug: "other-tour" });
    const body = { tour_id: tour.id, tour_date: "2099-05-01", time_slot_id: slot.id, primary_contact_name: "Ada", status: "pending" };

    const made = await manager.post("/admin", body);
    expect(made.status).toBe(201);
    expect(made.body.booking_reference).toBe(`BK-${1000 + made.body.id}`);
    expect(made.body.created_at).toMatch(/Z$/);
    expect(await log(made.body.id)).toEqual([`New booking BK-${1000 + made.body.id} created for Ada`]);
    expect((await manager.post("/admin", body)).body.booking_reference).not.toBe(made.body.booking_reference);

    expect((await manager.post("/admin", { ...body, tour_id: other.id })).status).toBe(400); // slot belongs to another tour
    expect((await manager.post("/admin", { ...body, time_slot_id: null })).status).toBe(400);
    expect((await manager.post("/admin", { ...body, is_custom_tour: true, time_slot_id: null })).status).toBe(400); // no times
    expect((await manager.post("/admin", { ...body, status: "bogus" })).status).toBe(400);
    const custom = await manager.post("/admin", { tour_date: "2099-05-02", is_custom_tour: true, start_time: "10:00", end_time: "14:00", primary_contact_name: "Grace", status: "draft", total_price: "300" });
    expect(custom.body).toMatchObject({ total_price: "300.00", time_slot_id: null });
  });
});

describe("party size sets the price of a regular tour", () => {
  it("charges adults in full and children at half, and leaves custom prices alone", async () => {
    const { tour, slot } = await regular("100.00");
    const bk = await makeBooking({ tourId: tour.id, isCustomTour: false, timeSlotId: slot.id, startTime: null, endTime: null, totalPrice: null });
    expect((await manager.post(`/${bk.id}/guests`, { adults: 2, children: 1, infants: 1 })).status).toBe(201);
    expect((await db.select().from(bookings).where(eq(bookings.id, bk.id)))[0].totalPrice).toBe("250.00");

    expect((await manager.patch(`/${bk.id}/guests`, { children: 3 })).status).toBe(200);
    expect((await db.select().from(bookings).where(eq(bookings.id, bk.id)))[0].totalPrice).toBe("350.00");
    expect((await db.select().from(bookingGuests).where(eq(bookingGuests.bookingId, bk.id)))[0]).toMatchObject({ adults: 2, children: 3, infants: 1 });
    expect((await log(bk.id)).at(-1)).toContain("Party size updated to 3 children");

    const custom = await makeBooking({ totalPrice: "500.00" });
    await manager.post(`/${custom.id}/guests`, { adults: 4 });
    expect((await db.select().from(bookings).where(eq(bookings.id, custom.id)))[0].totalPrice).toBe("500.00");

    expect((await manager.patch(`/${bk.id}/guests`, { adults: 0 })).status).toBe(400);
    expect((await manager.post("/999999/guests", { adults: 1 })).status).toBe(404);
    expect((await associate.patch(`/${bk.id}/guests`, { adults: 3 })).status).toBe(403);
  });
});

describe("payments", () => {
  it("confirms a pending booking only when the paid payments cover the price", async () => {
    const bk = await makeBooking({ status: "pending", totalPrice: "100.00", primaryContactEmail: "ada@example.test" });
    await manager.post(`/${bk.id}/payments`, { amount: 100, status: "pending" }); // promised, not paid
    expect((await db.select().from(bookings).where(eq(bookings.id, bk.id)))[0].status).toBe("pending");
    expect(queue).not.toHaveBeenCalled();

    await manager.post(`/${bk.id}/payments`, { amount: 60 });
    expect((await db.select().from(bookings).where(eq(bookings.id, bk.id)))[0].status).toBe("pending");
    const last = await manager.post(`/${bk.id}/payments`, { amount: 40, method: "card" });
    expect(last.status).toBe(201);
    expect(last.body.data).toMatchObject({ amount: "40.00", status: "paid", method: "card" });
    expect((await db.select().from(bookings).where(eq(bookings.id, bk.id)))[0].status).toBe("confirmed");
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0][0]).toBe("booking-confirmation");
    expect(await log(bk.id)).toContain(`Booking ${bk.bookingReference} automatically confirmed after full payment`);
  });

  it("records a negative amount as a refund and rejects zero and non-numbers", async () => {
    const bk = await makeBooking({ totalPrice: "100.00" });
    const refund = await manager.post(`/${bk.id}/payments`, { amount: -25, method: "refund" });
    expect(refund.body.data).toMatchObject({ amount: "-25.00", status: "refunded" });
    expect((await manager.post(`/${bk.id}/payments`, { amount: 0 })).status).toBe(400);
    expect((await manager.post(`/${bk.id}/payments`, { amount: "lots" })).status).toBe(400);
    expect((await associate.post(`/${bk.id}/payments`, { amount: 10 })).status).toBe(403);
  });
});

describe("cancelling", () => {
  it("records the refund, tells the customer once, and refuses refunds above what was paid", async () => {
    const bk = await makeBooking({ primaryContactEmail: "ada@example.test", totalPrice: "100.00" });
    await db.insert(bookingPayments).values({ bookingId: bk.id, amount: "80.00", status: "paid", method: "card" });

    expect((await manager.post(`/${bk.id}/cancel`, { reason: "customer_request", refund_amount: 200 })).status).toBe(400);
    expect((await db.select().from(bookings).where(eq(bookings.id, bk.id)))[0].status).toBe("confirmed"); // nothing half-done

    const res = await manager.post(`/${bk.id}/cancel`, { reason: "customer_request", notes: "Changed plans", refund_amount: 50 });
    expect(res.body).toMatchObject({ status: "cancelled", cancellation_reason: "customer_request", cancellation_notes: "Changed plans" });
    const payments = await db.select().from(bookingPayments).where(eq(bookingPayments.bookingId, bk.id));
    expect(payments.map((p) => p.amount).sort()).toEqual(["-50.00", "80.00"]);
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0]).toMatchObject(["booking-cancellation", { to: "ada@example.test", refundAmount: 50, tourName: "Custom Tour" }]);
    expect((await manager.post(`/${bk.id}/cancel`, {})).status).toBe(400); // already cancelled
  });
});

describe("editing", () => {
  it("lets an associate fix contact details but not the status, and logs what changed", async () => {
    const bk = await makeBooking({ status: "pending", primaryContactEmail: "ada@example.test" });
    expect((await associate.patch(`/${bk.id}`, { status: "confirmed" })).status).toBe(403);
    expect((await associate.patch(`/${bk.id}`, { notes: "Wheelchair user", primary_contact_name: "Ada L." })).body).toMatchObject({ notes: "Wheelchair user", primary_contact_name: "Ada L." });

    const res = await manager.patch(`/${bk.id}`, { status: "confirmed" });
    expect(res.body.status).toBe("confirmed");
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0][0]).toBe("booking-confirmation");
    expect(await log(bk.id)).toContain(`Booking ${bk.bookingReference} status changed from pending to confirmed`);
    expect((await manager.patch(`/${bk.id}`, {})).status).toBe(400);
    expect((await manager.patch(`/${bk.id}`, { status: "bogus" })).status).toBe(400);
    expect((await manager.patch("/999999", { notes: "x" })).status).toBe(404);
  });

  it("keeps a regular booking on its own tour's slots and ignores custom times", async () => {
    const { tour, slot } = await regular();
    const elsewhere = await makeTimeSlot((await makeTour({ slug: "elsewhere" })).id);
    const later = await makeTimeSlot(tour.id, { startTime: "14:00:00", endTime: "18:00:00" });
    const bk = await makeBooking({ tourId: tour.id, isCustomTour: false, timeSlotId: slot.id, startTime: null, endTime: null });

    expect((await manager.patch(`/${bk.id}`, { time_slot_id: elsewhere.id })).status).toBe(400);
    const moved = await manager.patch(`/${bk.id}`, { time_slot_id: later.id, tour_date: "2099-07-07", start_time: "01:00", end_time: "02:00" });
    expect(moved.body).toMatchObject({ time_slot_id: later.id, tour_date: "2099-07-07", start_time: null, end_time: null });
    expect(await log(bk.id)).toContain("Booking date changed to Jul 7, 2099");
  });
});

describe("guides", () => {
  it("assigns once per role, confirms a draft custom tour, and removes only from its own booking", async () => {
    const draft = await makeBooking({ status: "draft" });
    const other = await makeBooking();
    const guide = await makeEmployee({ firstName: "Mina", lastName: "Kaya" });

    const made = await manager.post(`/${draft.id}/assignments`, { guide_id: guide.id, role: "lead_guide" });
    expect(made.status).toBe(201);
    expect(made.body.data).toMatchObject({ booking_id: draft.id, guide_id: guide.id, status: "active" });
    expect((await db.select().from(bookings).where(eq(bookings.id, draft.id)))[0].status).toBe("confirmed");
    expect(queue.mock.calls.at(-1)?.[0]).toBe("guide-assignment");
    expect((await manager.post(`/${draft.id}/assignments`, { guide_id: guide.id, role: "lead_guide" })).status).toBe(409);
    expect((await manager.post(`/${draft.id}/assignments`, { guide_id: 999999, role: "driver" })).status).toBe(404);
    expect((await manager.post(`/${draft.id}/assignments`, { guide_id: guide.id, role: "pilot" })).status).toBe(400);

    expect((await manager.delete(`/${other.id}/assignments/${made.body.data.id}`)).status).toBe(404); // someone else's booking
    expect((await manager.delete(`/${draft.id}/assignments/${made.body.data.id}`)).body).toEqual({ success: true });
    expect((await db.select().from(bookingAssignments).where(eq(bookingAssignments.id, made.body.data.id)))[0].status).toBe("cancelled");
    expect(queue.mock.calls.at(-1)?.[0]).toBe("guide-unassignment");
  });
});

describe("reminders", () => {
  it("sends one, holds the next for the cooldown, and refuses a tour that has passed", async () => {
    const bk = await makeBooking({ status: "confirmed", primaryContactEmail: "ada@example.test", totalPrice: "100.00" });
    await db.insert(bookingPayments).values({ bookingId: bk.id, amount: "30.00", status: "paid" });

    redisSet.mockResolvedValueOnce("OK");
    expect((await manager.post(`/${bk.id}/reminder`)).body).toEqual({ sent: true });
    expect(queue.mock.calls[0]).toMatchObject(["booking-reminder-manual", { to: "ada@example.test", balanceDue: 70 }]);

    redisSet.mockResolvedValueOnce(null);
    expect((await manager.post(`/${bk.id}/reminder`)).status).toBe(429);
    redisSet.mockRejectedValueOnce(new Error("down"));
    expect((await manager.post(`/${bk.id}/reminder`)).status).toBe(503);

    const past = await makeBooking({ tourDate: "2000-01-01", primaryContactEmail: "ada@example.test" });
    expect((await manager.post(`/${past.id}/reminder`)).status).toBe(400);
    expect(redisSet).toHaveBeenCalledTimes(3); // the past tour never reached the cooldown
  });
});
