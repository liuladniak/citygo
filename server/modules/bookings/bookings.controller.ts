import type { Request } from "express";
import { asyncHandler } from "../../lib/asyncHandler.js";
import * as service from "./bookings.service.js";
import * as mutations from "./bookings.mutations.js";
import type { AnalyticsQuery, CancelBody, CreateBody, GuestsQuery, ListQuery, PatchGuestsBody, PaymentBody, SetGuestsBody, UpdateBody } from "./bookings.schemas.js";

const idOf = (req: Request) => Number(req.params.id);

export const list = asyncHandler(async (req, res) => {
  res.json(await service.listBookings(req.query as unknown as ListQuery));
});
export const dashboardStats = asyncHandler(async (_req, res) => {
  res.json(await service.dashboardStats());
});
export const analytics = asyncHandler(async (req, res) => {
  res.json(await service.analytics(req.query as unknown as AnalyticsQuery));
});
export const guests = asyncHandler(async (req, res) => {
  res.json(await service.listGuests(req.query as unknown as GuestsQuery));
});
export const detail = asyncHandler(async (req, res) => {
  res.json(await service.getBookingDetail(idOf(req)));
});
export const assignments = asyncHandler(async (req, res) => {
  res.json(await service.listAssignments(idOf(req)));
});
export const voucher = asyncHandler(async (req, res) => {
  res.json(await service.getVoucher(idOf(req)));
});

// requireAuth puts the Supabase user and the role (from user_roles) on the request.
const actorOf = (req: Request): mutations.Actor => {
  const { user, role } = req as Request & { user?: { email?: string | null }; role?: string | null };
  return { email: user?.email ?? null, role: role ?? null };
};

export const create = asyncHandler(async (req, res) => {
  res.status(201).json(await mutations.createBooking(req.body as CreateBody, actorOf(req)));
});
export const update = asyncHandler(async (req, res) => {
  res.json(await mutations.updateBooking(idOf(req), req.body as UpdateBody, actorOf(req)));
});
export const setGuests = asyncHandler(async (req, res) => {
  await mutations.setGuests(idOf(req), req.body as SetGuestsBody);
  res.status(201).json({ success: true });
});
export const changeGuests = asyncHandler(async (req, res) => {
  await mutations.changeGuests(idOf(req), req.body as PatchGuestsBody, actorOf(req));
  res.json({ success: true });
});
export const guestNames = asyncHandler(async (req, res) => {
  await mutations.addGuestNames(idOf(req), (req.body as { names: string[] }).names);
  res.status(201).json({ success: true });
});
export const addPayment = asyncHandler(async (req, res) => {
  res.status(201).json({ data: await mutations.addPayment(idOf(req), req.body as PaymentBody, actorOf(req)) });
});
export const cancel = asyncHandler(async (req, res) => {
  res.json(await mutations.cancelBooking(idOf(req), req.body as CancelBody, actorOf(req)));
});
export const reminder = asyncHandler(async (req, res) => {
  res.json(await mutations.sendReminder(idOf(req), actorOf(req)));
});
export const assign = asyncHandler(async (req, res) => {
  const { guide_id, role } = req.body as { guide_id: number; role: string };
  res.status(201).json(await mutations.assignGuide(idOf(req), guide_id, role, actorOf(req)));
});
export const unassign = asyncHandler(async (req, res) => {
  res.json(await mutations.unassignGuide(idOf(req), Number(req.params.assignmentId), actorOf(req)));
});
