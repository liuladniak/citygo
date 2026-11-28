import type { Request } from "express";
import { requireInternalUserId } from "../../lib/currentUser.js";
import { asyncHandler } from "../../lib/asyncHandler.js";
import { createPaymentIntent, quoteCart } from "./payment.service.js";

export const quote = asyncHandler(async (req, res) => {
  res.json(await quoteCart(req.body));
});

// optionalClientAuth sets userId when the site sent its sign-in token.
export const intent = asyncHandler(async (req, res) => {
  const supabaseId = (req as Request & { userId?: string }).userId;
  res.json(await createPaymentIntent(req.body, supabaseId ? await requireInternalUserId(supabaseId) : null));
});
