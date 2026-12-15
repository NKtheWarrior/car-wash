// Customer control is tied to a session cookie (no login). Reopening the
// browser restores control via this cookie (PRD §Customer flow, edge case 9).
//
// The same id also travels in the X-CW-Sid header: when web and api sit on
// different sites (or the phone blocks third-party cookies) the cookie never
// comes back, so the web client keeps the id in localStorage and sends it.

import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";

export const COOKIE_NAME = "cw_sid";
export const SID_HEADER = "X-CW-Sid";
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export function getCookieId(req: Request): string | undefined {
  return req.cookies?.[COOKIE_NAME] || req.get(SID_HEADER) || undefined;
}

export function getOrCreateCookieId(req: Request, res: Response): string {
  const id = getCookieId(req) ?? randomUUID();
  res.cookie(COOKIE_NAME, id, {
    httpOnly: true,
    sameSite: "lax",
    // Served over HTTPS in production (web + api share the same registrable
    // domain, so a Lax cookie is still sent on cross-subdomain requests).
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: ONE_YEAR_MS,
  });
  res.setHeader(SID_HEADER, id);
  return id;
}
