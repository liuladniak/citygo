import { and, inArray, ne } from "drizzle-orm";
import { db } from "../../db/index.js";
import {
  agencyRecurringUnavailabilities, agencyUnavailableDates, tourRecurringUnavailabilities, tourUnavailableDates, tours, tourTimeSlots,
} from "../../db/drizzle/schema.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { getStripe } from "../../lib/stripe.js";
import { getExchangeRate } from "./exchangeRates.js";
import { buildMetadata, splitMinorUnits } from "./metadata.js";
import { priceBooking, toMinorUnits } from "./pricing.js";
import type { IntentBody, QuoteBody } from "./payment.schemas.js";

type PricedTour = { id: number; name: string; price: number; featured: boolean };

/** One query for every tour in the cart. Draft tours cannot be bought. */
async function loadTours(ids: number[]): Promise<Map<number, PricedTour>> {
  const rows = await db
    .select({ id: tours.id, name: tours.tourName, price: tours.price, featured: tours.featured })
    .from(tours)
    .where(and(inArray(tours.id, [...new Set(ids)]), ne(tours.status, "draft")));
  return new Map(
    rows.map((r) => [r.id, { id: r.id, name: r.name, price: Number(r.price), featured: Boolean(r.featured) }]),
  );
}

const requireTour = (found: Map<number, PricedTour>, id: number) => {
  const tour = found.get(id);
  if (!tour) throw notFound(`Tour ID ${id} not found`);
  return tour;
};

export async function quoteCart({ bookings, selectedCurrency }: QuoteBody) {
  const found = await loadTours(bookings.map((b) => b.tour_id));
  const rate = await getExchangeRate(selectedCurrency);

  let totalUsd = 0;
  const breakdown = bookings.map((booking) => {
    const tour = requireTour(found, booking.tour_id);
    const priced = priceBooking(tour, booking);
    totalUsd += priced.total;
    return {
      tour_id: tour.id,
      tour_name: tour.name,
      featured: tour.featured,
      guests: { adults: booking.adults, children: booking.children, infants: booking.infants },
      base_price: tour.price * rate,
      adult_total: priced.adultTotal * rate,
      child_total: priced.childTotal * rate,
      infant_total: 0,
      discount: priced.discount * rate,
      subtotal: priced.total * rate,
    };
  });

  return {
    breakdown,
    // The amount that will actually be charged, rounded to the cent.
    grand_total: toMinorUnits(totalUsd, rate) / 100,
    currency: selectedCurrency,
    exchange_rate: rate,
  };
}

/** A tour cannot be booked on a day the tour or the agency is closed, whatever the browser's calendar showed. */
async function assertDaysOpen(bookings: IntentBody["bookings"]) {
  const tourIds = [...new Set(bookings.map((b) => b.tour_id))];
  const days = [...new Set(bookings.map((b) => b.tour_date))];
  const [tourDays, agencyDays, tourWeekdays, agencyWeekdays] = await Promise.all([
    db.select({ tourId: tourUnavailableDates.tourId, day: tourUnavailableDates.unavailableDate }).from(tourUnavailableDates)
      .where(and(inArray(tourUnavailableDates.tourId, tourIds), inArray(tourUnavailableDates.unavailableDate, days))),
    db.select({ day: agencyUnavailableDates.unavailableDate }).from(agencyUnavailableDates).where(inArray(agencyUnavailableDates.unavailableDate, days)),
    db.select({ tourId: tourRecurringUnavailabilities.tourId, weekday: tourRecurringUnavailabilities.dayOfWeek }).from(tourRecurringUnavailabilities).where(inArray(tourRecurringUnavailabilities.tourId, tourIds)),
    db.select({ weekday: agencyRecurringUnavailabilities.dayOfWeek }).from(agencyRecurringUnavailabilities),
  ]);
  const closedDays = new Set(agencyDays.map((d) => d.day));
  const closedWeekdays = new Set(agencyWeekdays.map((d) => d.weekday));
  for (const b of bookings) {
    const weekday = new Date(`${b.tour_date}T00:00:00Z`).getUTCDay(); // 0 is Sunday, as in the site's calendar
    const closed =
      closedDays.has(b.tour_date) || closedWeekdays.has(weekday) ||
      tourDays.some((d) => d.tourId === b.tour_id && d.day === b.tour_date) ||
      tourWeekdays.some((d) => d.tourId === b.tour_id && d.weekday === weekday);
    if (closed) throw badRequest("The selected date is not available for this tour.");
  }
}

/** `userId` is the signed-in guest. Only checkouts from clients that predate sign-in headers fall back to the body. */
export async function createPaymentIntent({ bookings, selectedCurrency }: IntentBody, userId: number | null) {
  const buyerId = userId ?? bookings[0].user_id;
  if (!buyerId) throw badRequest("Please sign in to pay.");
  const found = await loadTours(bookings.map((b) => b.tour_id));
  const rate = await getExchangeRate(selectedCurrency);

  // A time slot must belong to the tour it is booked for.
  const slots = await db
    .select({ id: tourTimeSlots.id, tourId: tourTimeSlots.tourId })
    .from(tourTimeSlots)
    .where(inArray(tourTimeSlots.id, [...new Set(bookings.map((b) => b.time_slot_id))]));
  const slotTour = new Map(slots.map((s) => [s.id, s.tourId]));

  const totals = bookings.map((booking) => {
    const tour = requireTour(found, booking.tour_id);
    if (slotTour.get(booking.time_slot_id) !== tour.id) {
      throw badRequest("The selected time slot is not available for this tour.");
    }
    return priceBooking(tour, booking).total;
  });
  await assertDaysOpen(bookings);

  const amounts = splitMinorUnits(totals, rate);
  const intent = await getStripe().paymentIntents.create({
    amount: amounts.reduce((sum, a) => sum + a, 0),
    currency: selectedCurrency.toLowerCase(),
    metadata: buildMetadata({
      userId: buyerId,
      rate,
      amounts,
      bookings: bookings.map((b) => ({
        tourId: b.tour_id, timeSlotId: b.time_slot_id, tourDate: b.tour_date, adults: b.adults, children: b.children, infants: b.infants,
        contactName: b.contact_name, contactEmail: b.contact_email, contactPhone: b.contact_phone, language: b.language, specialRequirements: b.special_requirements,
      })),
    }),
  });
  return { clientSecret: intent.client_secret };
}
