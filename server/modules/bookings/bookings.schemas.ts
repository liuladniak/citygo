import { z } from "zod";
import { dateString, email, id, phone, text } from "../../lib/schemas.js";
import { normalizeTourDate } from "../../lib/tourDate.js";

export const BOOKING_STATUSES = ["draft", "pending", "confirmed", "completed", "cancelled"] as const;

// The dashboard sends filters straight from its inputs. A filter that makes no sense is ignored
// rather than failing the whole page, as it always has been.
const lenient = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (schema.safeParse(v).success ? v : undefined), schema.optional());
const number = (fallback: number, min: number, max: number) =>
  z.preprocess((v) => {
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
  }, z.number());

const day = lenient(z.string().transform((v, ctx) => normalizeTourDate(v) ?? (ctx.issues.push({ code: "custom", message: "bad date", input: v }), z.NEVER)));
const searchText = lenient(text(100).pipe(z.string().min(1)));

export const listQuery = z.object({
  page: number(1, 1, 1_000_000),
  limit: number(20, 1, 100),
  search: searchText,
  status: lenient(z.enum(BOOKING_STATUSES)),
  dateFrom: day,
  dateTo: day,
});
export const guestsQuery = z.object({ page: number(1, 1, 1_000_000), limit: number(20, 1, 100), search: searchText });
export const analyticsQuery = z.object({ dateFrom: day, dateTo: day });

export type ListQuery = z.infer<typeof listQuery>;
export type GuestsQuery = z.infer<typeof guestsQuery>;
export type AnalyticsQuery = z.infer<typeof analyticsQuery>;

// --- Writes -------------------------------------------------------------------------------------

export const ASSIGNMENT_ROLES = ["lead_guide", "assistant_guide", "driver"] as const;
export const PAYMENT_STATUSES = ["paid", "pending", "failed", "refunded"] as const;

const time = z.string().trim().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Use a time like 09:00");
// The forms send "" for an empty box; that means "nothing".
const blank = (v: unknown) => (v === "" || v === null || v === undefined ? null : v);
const optionalText = (max: number) => z.preprocess(blank, text(max).nullable()).transform((v) => v || null);
const optionalTime = z.preprocess(blank, time.nullable());
const optionalEmail = z.preprocess(blank, email.nullable());
const optionalPhone = z.preprocess(blank, phone.nullable());
const money = z.coerce.number().min(0).max(1_000_000);
const slotId = z.preprocess((v) => (v === "" || Number.isNaN(v) ? null : v), id.nullable());

export const createBody = z.object({
  tour_id: slotId.default(null),
  is_custom_tour: z.boolean().default(false),
  tour_date: dateString,
  time_slot_id: slotId.default(null),
  start_time: optionalTime.default(null),
  end_time: optionalTime.default(null),
  meeting_point: optionalText(255).default(null),
  primary_contact_name: text(200, 1),
  primary_contact_email: optionalEmail.default(null),
  primary_contact_phone: optionalPhone.default(null),
  language: z.preprocess(blank, text(10, 1).nullable()).transform((v) => v ?? "en"),
  status: z.enum(BOOKING_STATUSES),
  source: z.preprocess(blank, text(32, 1).nullable()).transform((v) => v ?? "admin_dashboard"),
  notes: optionalText(5000).default(null),
  total_price: z.preprocess(blank, money.nullable()).default(null),
});

export const updateBody = z
  .object({
    tour_date: dateString,
    time_slot_id: slotId,
    start_time: optionalTime,
    end_time: optionalTime,
    meeting_point: optionalText(255),
    primary_contact_name: text(200, 1),
    primary_contact_email: optionalEmail,
    primary_contact_phone: optionalPhone,
    language: text(10, 1),
    notes: optionalText(5000),
    source: text(32, 1),
    status: z.enum(BOOKING_STATUSES),
  })
  .partial()
  .refine((b) => Object.values(b).some((v) => v !== undefined), "No valid fields to update");

const count = z.coerce.number().int().min(0).max(1000);
export const setGuestsBody = z.object({ adults: count.min(1, "At least 1 adult required").default(1), children: count.default(0), infants: count.default(0) });
export const patchGuestsBody = z
  .object({ adults: count.min(1, "At least 1 adult required"), children: count, infants: count })
  .partial()
  .refine((b) => Object.values(b).some((v) => v !== undefined), "No fields to update");
export const guestNamesBody = z.object({ names: z.array(text(200, 1)).min(1, "names array is required").max(50) });

export const paymentBody = z.object({
  method: z.preprocess(blank, text(32, 1).nullable()).transform((v) => v ?? "cash"),
  status: z.enum(PAYMENT_STATUSES).optional(),
  amount: z.coerce.number().refine((n) => n !== 0, "Amount cannot be zero").refine((n) => Math.abs(n) <= 1_000_000, "Amount is too large"),
  paid_at: z.iso.datetime({ offset: true }).optional(),
});

export const cancelBody = z.object({
  reason: z.preprocess(blank, text(100).nullable()).default(null),
  notes: z.preprocess(blank, text(2000).nullable()).default(null),
  refund_amount: z.preprocess(blank, money.nullable()).default(null),
});

export const assignBody = z.object({ guide_id: id, role: z.enum(ASSIGNMENT_ROLES, "Invalid role") });
export const assignmentParams = z.object({ id, assignmentId: id });

export type CreateBody = z.infer<typeof createBody>;
export type UpdateBody = z.infer<typeof updateBody>;
export type SetGuestsBody = z.infer<typeof setGuestsBody>;
export type PatchGuestsBody = z.infer<typeof patchGuestsBody>;
export type PaymentBody = z.infer<typeof paymentBody>;
export type CancelBody = z.infer<typeof cancelBody>;
