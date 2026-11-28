import { Router } from "express";
import type Stripe from "stripe";
import { env } from "../../config/env.js";
import { getStripe } from "../../lib/stripe.js";
import { MetadataError } from "./metadata.js";
import { recordPaidBookings } from "./webhook.service.js";

// index.js mounts this with express.raw() in front: Stripe signs the raw body.
const router = Router();

router.post("/", async (req, res) => {
  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(req.body, req.headers["stripe-signature"] as string, env.STRIPE_WEBHOOK_SECRET ?? "");
  } catch (err) {
    console.error("Stripe signature check failed:", (err as Error).message);
    return res.status(400).send("Webhook Error: invalid signature");
  }

  if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object;
    try {
      const recorded = await recordPaidBookings({ id: intent.id, amount: intent.amount, metadata: intent.metadata });
      if (!recorded) console.log(`Stripe ${intent.id} already recorded, ignoring repeat`);
    } catch (err) {
      if (err instanceof MetadataError) {
        // Retrying cannot fix this, so tell Stripe we got it, and make it loud: a customer has paid.
        console.error(`PAID BUT NOT BOOKED: Stripe ${intent.id}: ${err.message}`);
        return res.json({ received: true });
      }
      // The database was unavailable or similar: nothing was saved, so let Stripe deliver it again.
      console.error(`Stripe ${intent.id} not saved, Stripe will retry:`, err);
      return res.status(500).send("Could not save the booking");
    }
  }
  res.json({ received: true });
});

export default router;
