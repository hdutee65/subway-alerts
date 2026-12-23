import type { Entrance } from "./api";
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

/** Unix seconds -> "7:52 PM" in New York time, where the trains are. */
const NEW_YORK = "America/New_York";
let zone = NEW_YORK;

/** Show times on the clock of the place they're about: the last trip or stops looked up. */
export function setClock(timezone: string | null | undefined): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone ?? NEW_YORK });
    zone = timezone ?? NEW_YORK;
  } catch {
    zone = NEW_YORK; // a zone this phone doesn't know
  }
}

export function clockTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
  });
}

/** One label per station for a search box, e.g. "125 St (A B C D)". Labels are unique
 * so typing or picking one maps back to exactly one station id. */
export function stationLabels(
  stations: Record<string, { name: string; routes: string[] }>,
  label: (route: string) => string = (r) => r,
): Map<string, string> {
  const byLabel = new Map<string, string>();
  const ids = Object.keys(stations).sort((a, b) =>
    (stations[a]?.name ?? a).localeCompare(stations[b]?.name ?? b, "en", { numeric: true }),
  );
  for (const id of ids) {
    const s = stations[id];
    if (!s) continue;
    const routes = [...new Set(s.routes.map(label))].join(" ");
    let text = routes ? `${s.name} (${routes})` : s.name;
    if (byLabel.has(text)) text = `${text} · ${id}`;
    byLabel.set(text, id);
  }
  return byLabel;
}

/** A search label back in parts, to draw its lines as bullets: "125 St (A B C D)". */
export function stationParts(label: string): { name: string; routes: string[] } {
  const found = /^(.*) \(([^()]+)\)(?: · \w+)?$/.exec(label);
  return found ? { name: found[1] ?? label, routes: (found[2] ?? "").split(" ") } : { name: label, routes: [] };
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

/** "Go in by the stairs on the northeast side." / "Leave by the elevator on the south side (step-free)." */
export function entranceText(door: Entrance, leaving: boolean): string {
  const what = door.kind === "station house" ? "the station house" : `the ${door.kind}`;
  const where = door.side ? ` on the ${door.side} side` : "";
  const stepFree = door.kind === "elevator" || door.kind === "ramp" ? " (step-free)" : "";
  return `${leaving ? "Leave" : "Go in"} by ${what}${where}${stepFree}.`;
}
