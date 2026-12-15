// Customer-facing endpoints: scan landing, checkout, checkout status, session
// view + control, and issue reporting. No login — control via session cookie.

import { prisma, BayStatus, CheckoutState, SessionState, SETTING_KEYS } from "@car-wash/db";
import { createCheckoutSchema, issueSchema } from "@car-wash/shared";
import { Router } from "express";
import { z } from "zod";
import { env } from "../env.js";
import { getCookieId, getOrCreateCookieId } from "../lib/cookies.js";
import { recordEvent } from "../lib/events.js";
import { getNumber } from "../lib/settings.js";
import { isBayReady } from "../services/bay.js";
import { CheckoutError, createCheckout } from "../services/checkout.js";
import { processRazorpayPayment } from "../services/payment.js";
import {
  createOrder,
  findOrder,
  isRazorpayEnabled,
  ORDER_EVENT,
  RazorpayError,
  reconcileCheckout,
  verifySignature,
} from "../services/razorpay.js";
import {
  beginSession,
  computeRemainingSec,
  SessionError,
} from "../services/session.js";
import { isTokenValid } from "../services/token.js";

export const customerRouter: Router = Router();

// Razorpay lookups must never break status polling or the landing page.
async function reconcileQuietly(checkoutId: string) {
  try {
    await reconcileCheckout(checkoutId);
  } catch (e) {
    console.warn(`Razorpay reconcile failed for ${checkoutId}:`, (e as Error).message);
  }
}

const razorpayVerifySchema = z.object({
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

function sessionView(s: {
  id: string;
  bayId: string;
  planId: string;
  state: SessionState;
  startedAt: Date | null;
  remainingSec: number;
  pauseUsedSec: number;
}) {
  return {
    id: s.id,
    bayId: s.bayId,
    planId: s.planId,
    state: s.state,
    remainingSec: computeRemainingSec(s),
    pauseUsedSec: s.pauseUsedSec,
  };
}

// Scan landing: what should the customer see for this bay right now?
customerRouter.get("/b/:bayId", async (req, res) => {
  const { bayId } = req.params;
  const token = typeof req.query.t === "string" ? req.query.t : "";
  const bay = await prisma.bay.findUnique({ where: { id: bayId } });
  if (!bay) {
    res.status(404).json({ state: "not_found" });
    return;
  }

  // Restore control if this browser already owns a live session on this bay.
  const cookieId = getCookieId(req);
  if (cookieId) {
    // A Razorpay payment whose callback was lost (tab reloaded) settles here.
    const pending = await prisma.checkout.findFirst({
      where: { bayId, cookieId, state: CheckoutState.awaiting },
      orderBy: { createdAt: "desc" },
    });
    if (pending) await reconcileQuietly(pending.id);

    const mine = await prisma.session.findFirst({
      where: {
        bayId,
        cookieId,
        state: { in: [SessionState.pending, SessionState.running, SessionState.paused] },
      },
    });
    if (mine) {
      res.json({ state: "in_session", session: sessionView(mine) });
      return;
    }
  }

  if (!isBayReady(bay)) {
    res.json({
      state: "out_of_service",
      reason: bay.online ? bay.status : "offline",
    });
    return;
  }

  // Ready but busy with someone else's session -> waiting page.
  const active = await prisma.session.findFirst({
    where: { bayId, state: { in: [SessionState.pending, SessionState.running, SessionState.paused] } },
  });
  if (active || bay.status !== BayStatus.ready) {
    res.json({
      state: "busy",
      remainingSec: active ? computeRemainingSec(active) : null,
    });
    return;
  }

  if (!isTokenValid(bay, token)) {
    res.json({ state: "invalid_token" });
    return;
  }

  const plans = await prisma.plan.findMany({
    where: { stationId: bay.stationId, active: true },
    orderBy: [{ vehicleType: "asc" }, { durationSec: "asc" }],
  });
  res.json({
    state: "ready",
    bay: { id: bay.id, name: bay.name },
    plans: plans.map((p) => ({
      id: p.id,
      name: p.name,
      vehicleType: p.vehicleType,
      durationSec: p.durationSec,
      pricePaise: p.pricePaise,
    })),
  });
});

// Create a checkout for a plan: returns the unique amount + UPI link.
customerRouter.post("/b/:bayId/checkout", async (req, res) => {
  const parsed = createCheckoutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() });
    return;
  }

  const bay = await prisma.bay.findUnique({ where: { id: req.params.bayId } });
  if (!bay) {
    res.status(404).json({ error: "bay_not_found" });
    return;
  }
  if (!isBayReady(bay)) {
    res.status(409).json({ error: "bay_not_ready" });
    return;
  }

  const plan = await prisma.plan.findFirst({
    where: { id: parsed.data.planId, stationId: bay.stationId, active: true },
  });
  if (!plan) {
    res.status(404).json({ error: "plan_not_found" });
    return;
  }

  const cookieId = getOrCreateCookieId(req, res);
  try {
    const result = await createCheckout(bay, plan, cookieId);
    res.json(result);
  } catch (e) {
    if (e instanceof CheckoutError) {
      res.status(409).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

// Poll checkout status (web waits here until the payment matches).
customerRouter.get("/checkout/:id", async (req, res) => {
  await reconcileQuietly(req.params.id);
  const checkout = await prisma.checkout.findUnique({
    where: { id: req.params.id },
    include: { session: true },
  });
  if (!checkout) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.json({
    id: checkout.id,
    state: checkout.state,
    amountPaise: checkout.amountPaise,
    sessionId: checkout.sessionId,
    session: checkout.session ? sessionView(checkout.session) : null,
  });
});

// Razorpay option: create an order for an awaiting checkout's amount.
customerRouter.post("/checkout/:id/razorpay/order", async (req, res) => {
  if (!isRazorpayEnabled()) {
    res.status(404).json({ error: "razorpay_disabled" });
    return;
  }
  const checkout = await prisma.checkout.findUnique({
    where: { id: req.params.id },
    include: { bay: { include: { station: true } }, plan: true },
  });
  if (!checkout) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  if (checkout.state !== CheckoutState.awaiting || checkout.expiresAt.getTime() < Date.now()) {
    res.status(409).json({ error: "checkout_not_awaiting" });
    return;
  }

  try {
    const order = await createOrder(checkout.id, checkout.amountPaise);
    // Give the customer a full window to finish in the Razorpay modal.
    const windowSec = getNumber(checkout.bay.stationId, SETTING_KEYS.checkoutMatchWindowSec, 300);
    await prisma.checkout.update({
      where: { id: checkout.id },
      data: { expiresAt: new Date(Date.now() + windowSec * 1000) },
    });
    await recordEvent(ORDER_EVENT, {
      bayId: checkout.bayId,
      data: { checkoutId: checkout.id, orderId: order.id, amountPaise: order.amount },
    });
    res.json({
      keyId: env.RAZORPAY_KEY_ID,
      orderId: order.id,
      amountPaise: order.amount,
      currency: order.currency,
      name: checkout.bay.station.name,
      description: `${checkout.plan.name} · ${checkout.bay.name}`,
    });
  } catch (e) {
    if (e instanceof RazorpayError) {
      res.status(502).json({ error: e.code, message: e.message });
      return;
    }
    throw e;
  }
});

// Razorpay option: verify the Checkout success callback and settle the checkout.
customerRouter.post("/checkout/:id/razorpay/verify", async (req, res) => {
  const parsed = razorpayVerifySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } =
    parsed.data;
  if (!isRazorpayEnabled() || !verifySignature(orderId, paymentId, signature)) {
    res.status(400).json({ error: "bad_signature" });
    return;
  }

  // The signature alone confirms the payment (Razorpay only signs successful
  // payments) — no webhook or extra API round-trip. Our own order record ties
  // the order to this checkout and its amount, so a cheaper order can't be
  // replayed against a pricier checkout.
  const order = await findOrder(orderId);
  if (!order || order.checkoutId !== req.params.id) {
    res.status(400).json({ error: "order_mismatch" });
    return;
  }
  const result = await processRazorpayPayment(req.params.id, {
    paymentId,
    amountPaise: order.amountPaise,
    method: "checkout",
  });
  res.json(result);
});

// View a session (live page).
customerRouter.get("/session/:id", async (req, res) => {
  const session = await prisma.session.findUnique({ where: { id: req.params.id } });
  if (!session) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const cookieId = getCookieId(req);
  res.json({ ...sessionView(session), controllable: cookieId === session.cookieId });
});

// Start the wash — only the controlling browser (cookie) may do this.
customerRouter.post("/session/:id/start", async (req, res) => {
  const cookieId = getCookieId(req) ?? "";
  try {
    const session = await beginSession(req.params.id, cookieId);
    res.json(sessionView(session));
  } catch (e) {
    if (e instanceof SessionError) {
      const status = e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : 409;
      res.status(status).json({ error: e.code });
      return;
    }
    throw e;
  }
});

// Report an issue (payment or service problem).
customerRouter.post("/issue", async (req, res) => {
  const parsed = issueSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() });
    return;
  }
  const issue = await prisma.issue.create({ data: parsed.data });
  await recordEvent("issue_reported", {
    bayId: parsed.data.bayId,
    data: { issueId: issue.id, kind: issue.kind },
  });
  res.status(201).json({ id: issue.id, status: issue.status });
});
