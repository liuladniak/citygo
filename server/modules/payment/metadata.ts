// What the checkout writes into the Stripe payment, and what the webhook reads back out of it.
// Both sides live here so they cannot drift. Stripe allows 50 metadata keys.
import { normalizeTourDate } from "../../lib/tourDate.js";
import { toMinorUnits } from "./pricing.js";

export type BookingMeta = {
  tourId: number;
  timeSlotId: number;
  tourDate: string;
  adults: number;
  children: number;
  infants: number;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  language: string;
  specialRequirements: string;
};

export type PaymentMeta = {
  userId: number;
  rate: number;
  /** What each booking cost in the charged currency's smallest unit, or null on payments made before this was recorded. */
  amounts: number[] | null;
  bookings: BookingMeta[];
};

/** A payment whose details we cannot turn into bookings. Retrying will not help. */
export class MetadataError extends Error {}

const FIELDS: [keyof BookingMeta, string][] = [
  ["tourId", "tour_id"], ["timeSlotId", "time_slot_id"], ["tourDate", "tour_date"], ["adults", "adults"], ["children", "children"],
  ["infants", "infants"], ["contactName", "contact_name"], ["contactEmail", "contact_email"], ["contactPhone", "contact_phone"],
  ["language", "language"], ["specialRequirements", "special_requirements"],
];

export function buildMetadata(payment: Omit<PaymentMeta, "amounts"> & { amounts: number[] }): Record<string, string> {
  const meta: Record<string, string> = {
    user_id: String(payment.userId),
    conversion_rate: String(payment.rate),
    amounts: payment.amounts.join(","),
  };
  payment.bookings.forEach((booking, i) => {
    for (const [key, name] of FIELDS) meta[`booking_${i + 1}_${name}`] = String(booking[key]);
  });
  return meta;
}

const whole = (value: string | undefined, label: string, { min = 0, fallback }: { min?: number; fallback?: number } = {}) => {
  const raw = value === undefined || value === "" ? fallback : Number(value);
  if (raw === undefined || !Number.isInteger(raw) || raw < min) throw new MetadataError(`Invalid ${label}`);
  return raw;
};

export function parseMetadata(meta: Record<string, string> | null | undefined): PaymentMeta {
  if (!meta) throw new MetadataError("No metadata");
  // Payments made before the single user_id key carried it on every booking.
  const userId = whole(meta.user_id ?? meta.booking_1_user_id, "user_id", { min: 1 });
  const rate = Number(meta.conversion_rate ?? 1);
  if (!(rate > 0)) throw new MetadataError("Invalid conversion_rate");

  const indices = [...new Set(Object.keys(meta).map((k) => /^booking_(\d+)_/.exec(k)?.[1]).filter((n): n is string => !!n))].sort((a, b) => Number(a) - Number(b));
  if (indices.length === 0) throw new MetadataError("No bookings");

  const bookings = indices.map((n) => {
    const get = (name: string) => meta[`booking_${n}_${name}`];
    const tourDate = normalizeTourDate(get("tour_date"));
    if (!tourDate) throw new MetadataError(`Booking ${n}: invalid tour_date`);
    return {
      tourId: whole(get("tour_id"), `booking ${n} tour_id`, { min: 1 }),
      timeSlotId: whole(get("time_slot_id"), `booking ${n} time_slot_id`, { min: 1 }),
      tourDate,
      adults: whole(get("adults"), `booking ${n} adults`, { min: 1, fallback: 1 }),
      children: whole(get("children"), `booking ${n} children`, { fallback: 0 }),
      infants: whole(get("infants"), `booking ${n} infants`, { fallback: 0 }),
      contactName: get("contact_name") ?? "",
      contactEmail: get("contact_email") ?? "",
      contactPhone: get("contact_phone") ?? "",
      language: get("language") || "en",
      specialRequirements: get("special_requirements") ?? "",
    };
  });

  let amounts: number[] | null = null;
  if (meta.amounts) {
    amounts = meta.amounts.split(",").map((a) => Number(a));
    if (amounts.length !== bookings.length || amounts.some((a) => !Number.isInteger(a) || a < 0)) throw new MetadataError("Invalid amounts");
  }
  return { userId, rate, amounts, bookings };
}

/**
 * The charge is rounded once, on the whole cart. Each booking gets its own rounded share and the last one
 * takes whatever is left, so the shares always add up to exactly what the customer paid.
 */
export function splitMinorUnits(totalsUsd: number[], rate: number): number[] {
  const charge = toMinorUnits(totalsUsd.reduce((sum, t) => sum + t, 0), rate);
  const shares = totalsUsd.map((t) => toMinorUnits(t, rate));
  const others = shares.slice(0, -1).reduce((sum, s) => sum + s, 0);
  shares[shares.length - 1] = charge - others;
  return shares;
}
