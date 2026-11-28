import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  bookingActivityLog, bookingGuestNames, bookingGuests, bookingPayments, bookings, tours, users,
} from "../../db/drizzle/schema.js";
import { MetadataError, parseMetadata, type PaymentMeta } from "./metadata.js";
import { priceBooking } from "./pricing.js";

/** What Stripe tells us about a paid payment intent. */
export type PaidIntent = { id: string; amount: number; metadata: Record<string, string> | null };

const noteFor = (intentId: string) => `Stripe payment ${intentId}`;

/** What each booking cost in the charged currency, in cents, for payments made before the amounts were recorded in the metadata. */
async function fallbackAmounts(meta: PaymentMeta, charged: number) {
  const rows = await db.select({ id: tours.id, price: tours.price, featured: tours.featured }).from(tours);
  const byId = new Map(rows.map((t) => [t.id, t]));
  const totals = meta.bookings.map((b) => {
    const tour = byId.get(b.tourId);
    return tour ? priceBooking({ price: Number(tour.price), featured: Boolean(tour.featured) }, b).total : 0;
  });
  const sum = totals.reduce((a, b) => a + b, 0);
  const shares = totals.map((t) => (sum > 0 ? Math.round((t / sum) * charged) : Math.round(charged / totals.length)));
  shares[shares.length - 1] = charged - shares.slice(0, -1).reduce((a, b) => a + b, 0);
  return shares;
}

/**
 * Turns a paid intent into confirmed bookings, once. Stripe may deliver the same event again;
 * a lock on the intent id plus the payment note stops the second delivery from booking twice.
 * Returns false when this intent was already recorded.
 */
export async function recordPaidBookings(intent: PaidIntent): Promise<boolean> {
  const meta = parseMetadata(intent.metadata);
  const amounts = meta.amounts ?? (await fallbackAmounts(meta, intent.amount));
  if (amounts.reduce((a, b) => a + b, 0) !== intent.amount) throw new MetadataError("Booking amounts do not add up to the payment");

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${intent.id}))`);
    const [done] = await tx.select({ id: bookingPayments.id }).from(bookingPayments).where(eq(bookingPayments.notes, noteFor(intent.id))).limit(1);
    if (done) return false;

    const [user] = await tx.select().from(users).where(eq(users.id, meta.userId)).limit(1);
    if (!user) throw new MetadataError("Unknown user");
    const guestName = `${user.firstName} ${user.lastName}`.trim() || "Web Guest";

    for (const [i, b] of meta.bookings.entries()) {
      const [tour] = await tx.select({ id: tours.id }).from(tours).where(eq(tours.id, b.tourId)).limit(1);
      if (!tour) throw new MetadataError(`Unknown tour ${b.tourId}`);
      const name = b.contactName || guestName;
      const paid = (amounts[i] / 100).toFixed(2);

      const [created] = await tx
        .insert(bookings)
        .values({
          userId: meta.userId, tourId: b.tourId, timeSlotId: b.timeSlotId, tourDate: b.tourDate, status: "confirmed", source: "website",
          primaryContactName: name, primaryContactEmail: b.contactEmail || user.email || null,
          primaryContactPhone: b.contactPhone || user.phoneNumber || null, language: b.language, totalPrice: paid,
          isCustomTour: false, notes: b.specialRequirements || null,
        })
        .returning({ id: bookings.id });
      const reference = `BK-${1000 + created.id}`;
      await tx.update(bookings).set({ bookingReference: reference }).where(eq(bookings.id, created.id));
      await tx.insert(bookingGuests).values({ bookingId: created.id, adults: b.adults, children: b.children, infants: b.infants });
      await tx.insert(bookingGuestNames).values({ bookingId: created.id, fullName: name });
      await tx.insert(bookingPayments).values({ bookingId: created.id, method: "card", status: "paid", amount: paid, notes: noteFor(intent.id) });
      await tx.insert(bookingActivityLog).values({ bookingId: created.id, action: "booking", message: `Booking ${reference} paid online and confirmed`, actorType: "system" });
    }
    return true;
  });
}
