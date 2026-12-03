// Home, Work and recent searches, for one-tap trips. Kept on this phone only
// (localStorage): never sent to the server, and Settings can clear them.

const KEY = "subway-alerts:places";
const MAX_RECENT = 5;
const MAX_TRIPS = 3;

/** A trip end as the rider typed it: a station (by its list label) or a point. */
export interface SavedPlace {
  name: string; // what goes in the box
  station?: string; // station id, for stations
  lat?: number;
  lon?: number;
}

/** A whole trip searched before, with what it looked like then, for one-tap replanning. */
export interface RecentTrip {
  from: SavedPlace | null; // null: from wherever you are (your position is never kept)
  to: SavedPlace;
  lines: string[]; // the lines of the fastest way, in order
  minutes: number;
}

interface Store {
  home?: SavedPlace;
  work?: SavedPlace;
  recent: SavedPlace[];
  trips: RecentTrip[];
}

function read(): Store {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Store> | null;
    return {
      home: raw?.home,
      work: raw?.work,
      recent: Array.isArray(raw?.recent) ? raw.recent : [],
      trips: Array.isArray(raw?.trips) ? raw.trips : [],
    };
  } catch {
    return { recent: [], trips: [] };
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

/** Put a trip at the front of the recent trips (the same two ends count once). */
export function addTrip(trip: RecentTrip): void {
  const store = read();
  const sameEnd = (a: SavedPlace | null, b: SavedPlace | null) => (a && b ? same(a, b) : a === b);
  store.trips = [trip, ...store.trips.filter((t) => !(sameEnd(t.from, trip.from) && same(t.to, trip.to)))].slice(
    0,
    MAX_TRIPS,
  );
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
