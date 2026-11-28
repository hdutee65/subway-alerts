// Small pure helpers, unit tested in tests/unit/format.test.ts.

export const DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

export function describeDays(days: number[]): string {
  const set = [...new Set(days)].sort((a, b) => a - b);
  const key = set.join(",");
  if (key === "0,1,2,3,4") return "Weekdays";
  if (key === "5,6") return "Weekends";
  if (set.length === 7) return "Every day";
  return set.map((d) => DAY_LABELS[d] ?? "?").join(", ");
}

/** "07:30" -> "7:30 AM" */
export function formatTime(hhmm: string): string {
  const [hStr = "0", m = "00"] = hhmm.split(":");
  const h = Number(hStr);
  const suffix = h < 12 ? "AM" : "PM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m} ${suffix}`;
}

export function formatWindow(start: string, end: string): string {
  return `${formatTime(start)} – ${formatTime(end)}`;
}

export function minutesLabel(minutes: number): string {
  return minutes <= 0 ? "now" : `${minutes} min`;
}

export function directionLabel(direction: string): string {
  return direction === "N" ? "Uptown / northbound" : direction === "S" ? "Downtown / southbound" : "";
}

/** Rough "how long ago" for feed timestamps (unix seconds). */
export function agoLabel(unixSeconds: number, nowMs = Date.now()): string {
  const secs = Math.max(0, Math.round(nowMs / 1000 - unixSeconds));
  if (secs < 60) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  return `${Math.round(mins / 60)} h ago`;
}

export const SEVERITY_CLASS = ["good", "planned", "delays", "suspended"] as const;

export function severityClass(severity: number): string {
  return SEVERITY_CLASS[Math.max(0, Math.min(3, severity))] ?? "good";
}

/** MTA alert text marks lines as [F] or [SIR]; return the pieces so the UI can draw bullets. */
export function splitBullets(text: string): (string | { route: string })[] {
  const parts: (string | { route: string })[] = [];
  const re = /\[([A-Z0-9]{1,3})\]/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push({ route: m[1] === "SIR" ? "SI" : (m[1] ?? "") });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Web Push wants the VAPID public key as bytes; the server gives it as base64url. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = (value + "=".repeat((4 - (value.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
