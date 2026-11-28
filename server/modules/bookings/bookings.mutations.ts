import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  bookingActivityLog, bookingAssignments, bookingGuestNames, bookingGuests, bookingPayments, bookings, employees, tourTimeSlots, tours,
} from "../../db/drizzle/schema.js";
import { nowInZone } from "../../lib/clock.js";
import { companyTimezone } from "../../lib/companyTimezone.js";
import { findEmployeeByEmail } from "../../lib/currentEmployee.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../../lib/errors.js";
import { guideAssignmentJob, guideUnassignmentJob, roleLabel } from "../../lib/guideEmail.js";
import { getRedis } from "../../lib/redis.js";
import { balanceDue, reminderBlockReason, REMINDER_BLOCK_MESSAGES } from "../../lib/reminder.js";
import { isoTimestamps, snakeColumns } from "../../lib/rows.js";
import { notificationQueue } from "../../queues/notificationQueue.js";
import { priceBooking } from "../payment/pricing.js";
import { getBookingDetail } from "./bookings.service.js";
import type { CancelBody, CreateBody, PatchGuestsBody, PaymentBody, SetGuestsBody, UpdateBody } from "./bookings.schemas.js";

export type Actor = { email: string | null; role: string | null };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, "insert">;

const REMINDER_COOLDOWN_SECONDS = 600;
const ASSOCIATE_FIELDS = ["primary_contact_name", "primary_contact_email", "primary_contact_phone", "meeting_point", "notes", "language"];
const bookingColumns = snakeColumns(bookings);
const present = (row: Record<string, unknown>) => isoTimestamps(bookings, row);
const refOf = (b: { bookingReference: string | null; id: number }) => b.bookingReference ?? `#${b.id}`;
const euro = (n: number) => Math.abs(n).toFixed(2);

const logActivity = async (executor: Executor, bookingId: number, action: string, message: string, actor: number | null) => {
  await executor.insert(bookingActivityLog).values({ bookingId, action, message, actorType: "agent", actorId: actor });
};
const actorId = async (actor: Actor) => (await findEmployeeByEmail(db, actor.email))?.id ?? null;

/** Reads the booking and holds its row until the transaction ends, so two edits can't cross. */
async function lockBooking(tx: Tx, id: number) {
  const [booking] = await tx.select().from(bookings).where(eq(bookings.id, id)).for("update");
  if (!booking) throw notFound("Booking not found");
  return booking;
}

const paidSoFar = async (executor: Pick<typeof db, "select">, bookingId: number) => {
  const [row] = await executor
    .select({ total: sql<string>`COALESCE(SUM(${bookingPayments.amount}), 0)` })
    .from(bookingPayments)
    .where(and(eq(bookingPayments.bookingId, bookingId), eq(bookingPayments.status, "paid")));
  return Number(row.total);
};

// --- Emails: queued only after the booking is saved, and a queue problem never fails the request ---

const queueJob = (name: string, data: unknown) =>
  notificationQueue.add(name, data as Record<string, unknown>).catch((err: unknown) => console.error(`Queue ${name} failed:`, err));

/** The booking fields the emails and the reminder rules read. */
type BookingView = {
  status: string;
  primary_contact_email: string | null;
  primary_contact_name: string;
  booking_reference: string | null;
  tour_date: string;
  meeting_point: string | null;
  total_price: string | null;
  tour_name: string | null;
  display_start_time: string | null;
  display_end_time: string | null;
  amount_paid: string;
  total_guests: number | null;
};

const withGuestCount = async (id: number): Promise<BookingView> => {
  const booking = await getBookingDetail(id);
  const d = booking.guest_distribution;
  return { ...booking, total_guests: d ? d.adults + d.children + d.infants : null } as unknown as BookingView;
};

async function queueConfirmation(bookingId: number) {
  const b = await withGuestCount(bookingId);
  if (!b.primary_contact_email) return;
  await queueJob("booking-confirmation", {
    to: b.primary_contact_email,
    userName: b.primary_contact_name,
    tourName: b.tour_name,
    bookingReference: b.booking_reference,
    bookingDate: b.tour_date,
    bookingTime: b.display_start_time?.slice(0, 5) || "",
    endTime: b.display_end_time?.slice(0, 5) || "",
    meetingPoint: b.meeting_point || "",
    guests: b.total_guests || 1,
    totalPrice: b.total_price,
  });
}

// --- Creating and editing ---

/** The tour and time slot a booking points at have to exist and belong together. */
async function checkSlot(executor: Pick<typeof db, "select">, tourId: number | null, slotId: number | null) {
  if (tourId === null || slotId === null) throw badRequest("Pick a tour and a time slot");
  const [slot] = await executor
    .select({ id: tourTimeSlots.id })
    .from(tourTimeSlots)
    .innerJoin(tours, eq(tours.id, tourTimeSlots.tourId))
    .where(and(eq(tourTimeSlots.id, slotId), eq(tourTimeSlots.tourId, tourId)))
    .limit(1);
  if (!slot) throw badRequest("That time slot does not belong to this tour");
}

export async function createBooking(body: CreateBody, actor: Actor) {
  const custom = body.is_custom_tour;
  if (custom && (!body.start_time || !body.end_time)) throw badRequest("A custom tour needs a start and end time");
  const by = await actorId(actor);

  return db.transaction(async (tx) => {
    if (!custom) await checkSlot(tx, body.tour_id, body.time_slot_id);
    const [created] = await tx
      .insert(bookings)
      .values({
        tourId: body.tour_id, isCustomTour: custom, tourDate: body.tour_date,
        timeSlotId: custom ? null : body.time_slot_id,
        startTime: custom ? body.start_time : null, endTime: custom ? body.end_time : null,
        meetingPoint: body.meeting_point, primaryContactName: body.primary_contact_name,
        primaryContactEmail: body.primary_contact_email, primaryContactPhone: body.primary_contact_phone,
        language: body.language, status: body.status, source: body.source, notes: body.notes,
        totalPrice: custom && body.total_price !== null ? String(body.total_price) : null,
      })
      .returning({ id: bookings.id });
    // The number comes from the row id, so two bookings made at once can never share one.
    const reference = `BK-${1000 + created.id}`;
    const [booking] = await tx.update(bookings).set({ bookingReference: reference }).where(eq(bookings.id, created.id)).returning(bookingColumns);
    await logActivity(tx, created.id, "booking", `New booking ${reference} created for ${body.primary_contact_name}`, by);
    return present(booking);
  });
}

const shortDate = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export async function updateBooking(id: number, body: UpdateBody, actor: Actor) {
  if (actor.role === "associate") {
    const forbiddenKeys = Object.keys(body).filter((k) => !ASSOCIATE_FIELDS.includes(k));
    if (forbiddenKeys.length) throw forbidden(`Associates cannot update: ${forbiddenKeys.join(", ")}`);
  }
  const by = await actorId(actor);

  const result = await db.transaction(async (tx) => {
    const before = await lockBooking(tx, id);
    const ref = refOf(before);
    const custom = before.isCustomTour;
    // A regular booking takes its times from the slot; a custom one carries its own. Fields for the other kind are ignored.
    const timeSlotId = custom ? undefined : body.time_slot_id;
    const startTime = custom ? body.start_time : undefined;
    const endTime = custom ? body.end_time : undefined;
    if (!custom && timeSlotId === null) throw badRequest("A time slot is required");
    if (custom && (startTime === null || endTime === null)) throw badRequest("A custom tour needs a start and end time");
    if (timeSlotId) await checkSlot(tx, before.tourId, timeSlotId);

    const changes = {
      ...(body.tour_date !== undefined && { tourDate: body.tour_date }),
      ...(timeSlotId !== undefined && { timeSlotId }),
      ...(startTime !== undefined && { startTime }),
      ...(endTime !== undefined && { endTime }),
      ...(body.meeting_point !== undefined && { meetingPoint: body.meeting_point }),
      ...(body.primary_contact_name !== undefined && { primaryContactName: body.primary_contact_name }),
      ...(body.primary_contact_email !== undefined && { primaryContactEmail: body.primary_contact_email }),
      ...(body.primary_contact_phone !== undefined && { primaryContactPhone: body.primary_contact_phone }),
      ...(body.language !== undefined && { language: body.language }),
      ...(body.notes !== undefined && { notes: body.notes }),
      ...(body.source !== undefined && { source: body.source }),
      ...(body.status !== undefined && { status: body.status }),
    };
    if (Object.keys(changes).length === 0) throw badRequest("No valid fields to update");

    const [updated] = await tx.update(bookings).set({ ...changes, updatedAt: sql`CURRENT_TIMESTAMP` as unknown as string }).where(eq(bookings.id, id)).returning(bookingColumns);

    const notes: string[] = [];
    if (body.status && body.status !== before.status) notes.push(`Booking ${ref} status changed from ${before.status} to ${body.status}`);
    if (body.tour_date && body.tour_date !== before.tourDate) notes.push(`Booking date changed to ${shortDate(body.tour_date)}`);
    if (timeSlotId && timeSlotId !== before.timeSlotId) notes.push(`Time slot updated for booking ${ref}`);
    if (body.primary_contact_name && body.primary_contact_name !== before.primaryContactName) notes.push(`Primary contact updated to ${body.primary_contact_name}`);
    if (body.meeting_point && body.meeting_point !== before.meetingPoint) notes.push(`Meeting point set to "${body.meeting_point}"`);
    if ((startTime && startTime !== before.startTime) || (endTime && endTime !== before.endTime)) notes.push(`Tour time updated to ${startTime} – ${endTime}`);
    for (const message of notes) await logActivity(tx, id, "booking", message, by);

    return { updated: present(updated), confirmed: body.status === "confirmed" && body.status !== before.status };
  });

  if (result.confirmed && result.updated.primary_contact_email) await queueConfirmation(id);
  return result.updated;
}

// --- Guests and price ---

/** A regular tour is priced by party size; a custom tour keeps the price staff typed. */
async function repriceFromGuests(tx: Tx, booking: typeof bookings.$inferSelect, guests: { adults: number; children: number }) {
  if (booking.isCustomTour || !booking.tourId) return;
  const [tour] = await tx.select({ price: tours.price }).from(tours).where(eq(tours.id, booking.tourId)).limit(1);
  if (!tour) return;
  const { total } = priceBooking({ price: Number(tour.price), featured: false }, guests);
  await tx.update(bookings).set({ totalPrice: total.toFixed(2) }).where(eq(bookings.id, booking.id));
}

export async function setGuests(id: number, body: SetGuestsBody) {
  await db.transaction(async (tx) => {
    const booking = await lockBooking(tx, id);
    await tx
      .insert(bookingGuests)
      .values({ bookingId: id, adults: body.adults, children: body.children, infants: body.infants })
      .onConflictDoUpdate({ target: bookingGuests.bookingId, set: { adults: body.adults, children: body.children, infants: body.infants } });
    await repriceFromGuests(tx, booking, body);
  });
}

export async function changeGuests(id: number, body: PatchGuestsBody, actor: Actor) {
  const by = await actorId(actor);
  await db.transaction(async (tx) => {
    const booking = await lockBooking(tx, id);
    const [current] = await tx.select().from(bookingGuests).where(eq(bookingGuests.bookingId, id));
    const merged = {
      adults: body.adults ?? current?.adults ?? 1,
      children: body.children ?? current?.children ?? 0,
      infants: body.infants ?? current?.infants ?? 0,
    };
    await tx
      .insert(bookingGuests)
      .values({ bookingId: id, ...merged })
      .onConflictDoUpdate({ target: bookingGuests.bookingId, set: merged });
    await repriceFromGuests(tx, booking, merged);

    const parts = (["adults", "children", "infants"] as const).filter((k) => body[k] !== undefined).map((k) => `${body[k]} ${k}`);
    await logActivity(tx, id, "booking", `Party size updated to ${parts.join(", ")} for booking ${refOf(booking)}`, by);
  });
}

export async function addGuestNames(id: number, names: string[]) {
  await db.transaction(async (tx) => {
    await lockBooking(tx, id);
    await tx.insert(bookingGuestNames).values(names.map((fullName) => ({ bookingId: id, fullName })));
  });
}

// --- Money ---

export async function addPayment(id: number, body: PaymentBody, actor: Actor) {
  const by = await actorId(actor);
  const refund = body.amount < 0;

  const result = await db.transaction(async (tx) => {
    const booking = await lockBooking(tx, id);
    const ref = refOf(booking);
    const [payment] = await tx
      .insert(bookingPayments)
      .values({
        bookingId: id, method: body.method, amount: String(body.amount),
        status: refund ? "refunded" : (body.status ?? "paid"),
        paidAt: body.paid_at ? body.paid_at.replace("T", " ").replace(/(Z|[+-]\d\d:\d\d)$/, "") : sql`CURRENT_TIMESTAMP` as unknown as string,
      })
      .returning(snakeColumns(bookingPayments));
    await logActivity(tx, id, "payment", `${refund ? "Refund" : "Payment"} of €${euro(body.amount)} recorded for booking ${ref}`, by);

    let confirmed = false;
    if (!refund && booking.status === "pending" && booking.totalPrice !== null && (await paidSoFar(tx, id)) >= Number(booking.totalPrice)) {
      await tx.update(bookings).set({ status: "confirmed" }).where(eq(bookings.id, id));
      await logActivity(tx, id, "booking", `Booking ${ref} automatically confirmed after full payment`, by);
      confirmed = true;
    }
    return { payment: isoTimestamps(bookingPayments, payment), confirmed };
  });

  if (result.confirmed) await queueConfirmation(id);
  return result.payment;
}

export async function cancelBooking(id: number, body: CancelBody, actor: Actor) {
  const by = await actorId(actor);

  const booking = await db.transaction(async (tx) => {
    const before = await lockBooking(tx, id);
    if (before.status === "cancelled") throw badRequest("Booking is already cancelled");
    const refund = body.refund_amount ?? 0;
    if (refund > (await paidSoFar(tx, id))) throw badRequest("The refund is more than was paid");

    const [cancelled] = await tx
      .update(bookings)
      .set({ status: "cancelled", cancellationReason: body.reason, cancellationNotes: body.notes })
      .where(eq(bookings.id, id))
      .returning(bookingColumns);
    if (refund > 0) {
      await tx.insert(bookingPayments).values({ bookingId: id, method: "refund", amount: String(-refund), status: "paid", notes: "Refund on cancellation" });
    }
    await logActivity(tx, id, "booking", `Booking ${before.bookingReference} cancelled${body.reason ? ` — ${body.reason.replaceAll("_", " ")}` : ""}`, by);
    return { row: cancelled, before };
  });

  const { before, row } = booking;
  if (before.primaryContactEmail) {
    const [tour] = before.tourId ? await db.select({ name: tours.tourName }).from(tours).where(eq(tours.id, before.tourId)) : [];
    // Worker only: a direct send as well would email the customer twice.
    await queueJob("booking-cancellation", {
      to: before.primaryContactEmail,
      userName: before.primaryContactName,
      tourName: tour?.name || "Custom Tour",
      bookingReference: before.bookingReference,
      bookingDate: before.tourDate,
      refundAmount: body.refund_amount ?? 0,
    });
  }
  return present(row);
}

/** Staff-triggered reminder email. One per booking every 10 minutes so a double click can't spam a customer. */
export async function sendReminder(id: number, actor: Actor) {
  const booking = await withGuestCount(id);
  const today = nowInZone(await companyTimezone()).date;
  const blocked = reminderBlockReason(booking, today);
  if (blocked) throw badRequest(REMINDER_BLOCK_MESSAGES[blocked]);

  try {
    const first = await getRedis().set(`booking-reminder:${id}`, "1", "EX", REMINDER_COOLDOWN_SECONDS, "NX");
    if (!first) throw new HttpError(429, "A reminder was just sent. Try again in a few minutes");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.error("Reminder cooldown unavailable:", err);
    throw new HttpError(503, "Reminders are unavailable right now");
  }

  const by = await actorId(actor);
  await notificationQueue.add("booking-reminder-manual", {
    to: booking.primary_contact_email,
    userName: booking.primary_contact_name,
    tourName: booking.tour_name || "Custom Tour",
    bookingReference: booking.booking_reference,
    bookingDate: booking.tour_date,
    bookingTime: booking.display_start_time || "",
    meetingPoint: booking.meeting_point || "",
    balanceDue: balanceDue(booking.total_price ?? 0, booking.amount_paid ?? 0),
  });
  await logActivity(db, id, "reminder", `Reminder emailed to ${booking.primary_contact_email}`, by);
  return { sent: true };
}

// --- Guides ---

export async function assignGuide(bookingId: number, guideId: number, role: string, actor: Actor) {
  const by = await actorId(actor);

  const result = await db.transaction(async (tx) => {
    const booking = await lockBooking(tx, bookingId);
    const [guide] = await tx.select({ first: employees.firstName, last: employees.lastName, email: employees.email }).from(employees).where(eq(employees.id, guideId));
    if (!guide) throw notFound("Guide not found");

    const [taken] = await tx
      .select({ id: bookingAssignments.id })
      .from(bookingAssignments)
      .where(and(eq(bookingAssignments.bookingId, bookingId), eq(bookingAssignments.guideId, guideId), eq(bookingAssignments.role, role), eq(bookingAssignments.status, "active")))
      .limit(1);
    if (taken) throw conflict("Guide already assigned with this role");

    const [assignment] = await tx.insert(bookingAssignments).values({ bookingId, guideId, role, status: "active" }).returning(snakeColumns(bookingAssignments));
    if (booking.isCustomTour && booking.status === "draft") await tx.update(bookings).set({ status: "confirmed" }).where(eq(bookings.id, bookingId));
    await logActivity(tx, bookingId, "assignment", `${guide.first} ${guide.last} assigned as ${roleLabel(role)} to booking ${refOf(booking)}`, by);
    return { assignment: isoTimestamps(bookingAssignments, assignment), guide };
  });

  const { guide } = result;
  const job = guideAssignmentJob({ name: `${guide.first} ${guide.last}`, email: guide.email }, await withGuestCount(bookingId), role);
  if (job) await queueJob("guide-assignment", job);
  return { data: result.assignment };
}

export async function unassignGuide(bookingId: number, assignmentId: number, actor: Actor) {
  const by = await actorId(actor);

  const removed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ role: bookingAssignments.role, name: sql<string>`${employees.firstName} || ' ' || ${employees.lastName}`, email: employees.email })
      .from(bookingAssignments)
      .innerJoin(employees, eq(bookingAssignments.guideId, employees.id))
      .where(and(eq(bookingAssignments.id, assignmentId), eq(bookingAssignments.bookingId, bookingId), eq(bookingAssignments.status, "active")))
      .for("update", { of: bookingAssignments });
    if (!row) throw notFound("Assignment not found");
    await tx.update(bookingAssignments).set({ status: "cancelled" }).where(eq(bookingAssignments.id, assignmentId));
    await logActivity(tx, bookingId, "unassignment", `${row.name} removed as ${roleLabel(row.role ?? "")}`, by);
    return row;
  });

  const job = guideUnassignmentJob({ name: removed.name, email: removed.email }, await withGuestCount(bookingId));
  if (job) await queueJob("guide-unassignment", job);
  return { success: true };
}
