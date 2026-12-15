// Razorpay (test mode) as an alternative to the UPI-listener flow. The customer
// pays a checkout's amount through Razorpay Checkout; the API creates the order,
// then verifies the signed result and settles the checkout like a matched UPI
// credit. Talks to the REST API directly — no SDK needed for two calls.

import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma, type Prisma } from "@car-wash/db";
import { env } from "../env.js";
import { processRazorpayPayment } from "./payment.js";

const API_BASE = "https://api.razorpay.com/v1";
export const ORDER_EVENT = "razorpay_order_created";
const RECONCILE_EVERY_MS = 5_000;

export class RazorpayError extends Error {
  constructor(public code: string, message?: string) {
    super(message ?? code);
  }
}

export function isRazorpayEnabled(): boolean {
  return Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!isRazorpayEnabled()) throw new RazorpayError("razorpay_disabled");
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const data = (await res.json().catch(() => null)) as T & { error?: { description?: string } };
  if (!res.ok) {
    throw new RazorpayError("razorpay_api_error", data?.error?.description ?? `HTTP ${res.status}`);
  }
  return data;
}

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  receipt: string | null;
  status: "created" | "attempted" | "paid";
}

export interface RazorpayPayment {
  id: string;
  order_id: string;
  amount: number;
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
  method: string;
  vpa?: string | null;
  email?: string | null;
}

/** Creates an order for a checkout; the receipt ties it back to the checkout. */
export function createOrder(checkoutId: string, amountPaise: number): Promise<RazorpayOrder> {
  return call<RazorpayOrder>("/orders", {
    method: "POST",
    body: JSON.stringify({
      amount: amountPaise,
      currency: "INR",
      receipt: checkoutId,
      notes: { checkoutId },
    }),
  });
}

export async function fetchOrderPayments(orderId: string): Promise<RazorpayPayment[]> {
  const res = await call<{ items: RazorpayPayment[] }>(`/orders/${encodeURIComponent(orderId)}/payments`);
  return res.items ?? [];
}

/** Orders we created, as recorded by the razorpay_order_created event. */
async function ordersFor(where: Prisma.EventWhereInput) {
  const events = await prisma.event.findMany({
    where: { type: ORDER_EVENT, ...where },
    orderBy: { createdAt: "desc" },
  });
  return events.map((e) => e.data as { checkoutId: string; orderId: string; amountPaise: number });
}

/** Looks up which checkout (and amount) one of our orders was created for. */
export async function findOrder(orderId: string) {
  const [order] = await ordersFor({ data: { path: ["orderId"], equals: orderId } });
  return order ?? null;
}

const lastReconcile = new Map<string, number>();

/**
 * Fallback for a lost Checkout callback (e.g. the phone reloaded the tab while
 * the customer was in their UPI app): ask Razorpay whether any of this
 * checkout's orders got paid and settle it. Throttled per checkout.
 */
export async function reconcileCheckout(checkoutId: string): Promise<void> {
  if (!isRazorpayEnabled()) return;
  const now = Date.now();
  if (now - (lastReconcile.get(checkoutId) ?? 0) < RECONCILE_EVERY_MS) return;
  lastReconcile.set(checkoutId, now);
  for (const [id, at] of lastReconcile) if (now - at > 60 * 60_000) lastReconcile.delete(id);

  const orders = await ordersFor({ data: { path: ["checkoutId"], equals: checkoutId } });
  for (const order of orders) {
    const paid = (await fetchOrderPayments(order.orderId)).find(
      (p) => p.status === "captured" || p.status === "authorized",
    );
    if (paid) {
      await processRazorpayPayment(checkoutId, {
        paymentId: paid.id,
        amountPaise: paid.amount,
        method: paid.method,
        vpa: paid.vpa,
      });
      lastReconcile.delete(checkoutId);
      return;
    }
  }
}

/** Checkout success signature: HMAC-SHA256(`${orderId}|${paymentId}`, key secret). */
export function verifySignature(orderId: string, paymentId: string, signature: string): boolean {
  const expected = createHmac("sha256", env.RAZORPAY_KEY_SECRET ?? "")
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
