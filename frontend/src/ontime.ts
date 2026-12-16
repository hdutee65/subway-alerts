// "Did it come when the app said?" Your own answers, per line, kept on this phone only.
// Other apps show everyone's ratings; we only have yours, so that's what we show.

const KEY = "on-time";
const KEEP = 20; // the last rides on each line: an old bad week shouldn't count forever
const ENOUGH = 3; // fewer answers than this don't say anything yet

export type CameWhen = "early" | "ok" | "late";
type Log = Record<string, CameWhen[]>;

const ANSWERS: readonly unknown[] = ["early", "ok", "late"];

function read(): Log {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!raw || typeof raw !== "object") return {};
    const log: Log = {};
    for (const [route, list] of Object.entries(raw))
      if (Array.isArray(list)) log[route] = list.filter((x): x is CameWhen => ANSWERS.includes(x));
    return log;
  } catch {
    return {}; // private mode, or something else wrote there
  }
}

export function rememberRide(route: string, came: CameWhen): void {
  const log = read();
  log[route] = [...(log[route] ?? []), came].slice(-KEEP);
  try {
    localStorage.setItem(KEY, JSON.stringify(log));
  } catch {
    /* private mode: nothing to keep it in */
  }
}

/** "On time for 4 of your last 5 rides", or null until there are enough answers. */
export function onTimeNote(route: string): string | null {
  const rides = read()[route] ?? [];
  if (rides.length < ENOUGH) return null;
  return `On time for ${rides.filter((r) => r === "ok").length} of your last ${rides.length} rides`;
}
