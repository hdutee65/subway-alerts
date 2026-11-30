// Home, Work and recent searches, for one-tap trips. Kept on this phone only
// (localStorage): never sent to the server, and Settings can clear them.

const KEY = "subway-alerts:places";
const MAX_RECENT = 5;

/** A trip end as the rider typed it: a station (by its list label) or a point. */
export interface SavedPlace {
  name: string; // what goes in the box
  station?: string; // station id, for stations
  lat?: number;
  lon?: number;
}

interface Store {
  home?: SavedPlace;
  work?: SavedPlace;
  recent: SavedPlace[];
}

function read(): Store {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Store> | null;
    return { home: raw?.home, work: raw?.work, recent: Array.isArray(raw?.recent) ? raw.recent : [] };
  } catch {
    return { recent: [] };
  }
}

function write(store: Store): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* private mode: nothing is remembered, the app still works */
  }
}

const same = (a: SavedPlace, b: SavedPlace) =>
  a.station ? a.station === b.station : a.name === b.name && a.lat === b.lat && a.lon === b.lon;

export function savedPlaces(): Store {
  return read();
}

/** Put a searched place at the front of the recents. */
export function addRecent(place: SavedPlace): void {
  const store = read();
  store.recent = [place, ...store.recent.filter((p) => !same(p, place))].slice(0, MAX_RECENT);
  write(store);
}

export function setFavorite(kind: "home" | "work", place: SavedPlace | undefined): void {
  const store = read();
  store[kind] = place;
  write(store);
}

export function clearPlaces(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing stored */
  }
}
