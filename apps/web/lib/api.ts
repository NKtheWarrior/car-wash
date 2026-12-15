// Thin client for the Express API. Uses credentials:"include" so the session
// cookie (set by the API) travels with every request. The same session id is
// mirrored in localStorage and sent as X-CW-Sid, because the cookie is dropped
// when the api is on another site or the browser blocks third-party cookies.

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

const SID_HEADER = "X-CW-Sid";
const SID_KEY = "cw_sid";

function readSid(): string | null {
  try {
    return localStorage.getItem(SID_KEY);
  } catch {
    return null;
  }
}

function saveSid(sid: string): void {
  try {
    localStorage.setItem(SID_KEY, sid);
  } catch {
    // Private mode etc. — the cookie may still work.
  }
}

export async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const sid = readSid();
  if (sid) headers.set(SID_HEADER, sid);

  const res = await fetch(`${API_URL}${path}`, {
    ...opts,
    credentials: "include",
    headers,
  });
  const issued = res.headers.get(SID_HEADER);
  if (issued) saveSid(issued);

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status, data });
  }
  return data as T;
}
