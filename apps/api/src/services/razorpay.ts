// Razorpay (test mode) as an alternative to the UPI-listener flow. The customer
// pays a checkout's amount through Razorpay Checkout; the API creates the order,
// then verifies the signed result and settles the checkout like a matched UPI
// credit. Talks to the REST API directly — no SDK needed for two calls.

import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../env.js";

const API_BASE = "https://api.razorpay.com/v1";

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

export function fetchOrder(orderId: string): Promise<RazorpayOrder> {
  return call<RazorpayOrder>(`/orders/${encodeURIComponent(orderId)}`);
}

export function fetchPayment(paymentId: string): Promise<RazorpayPayment> {
  return call<RazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`);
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
