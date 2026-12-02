// Where the phone is. Inside the iPhone app this goes through the native Geolocation plugin,
// so iOS asks once for the app; the web view's own location API would ask again for
// "localhost" on every launch, and a timer could run out while that question waits.
// On the website it's the browser's API.
import { isNativeApp } from "./push";

/** A spot on the map, in degrees. */
export interface Point {
  lat: number;
  lon: number;
}

const native = isNativeApp();
// Hand back the module, never the plugin itself through a promise: Capacitor plugins answer
// to any method name, `then` included, so a promise resolving to one never settles.
const plugin = () => import("@capacitor/geolocation");

const DENIED = "Location is off for this app. Turn it on in Settings to use where you are.";
const LOST = "Couldn't find your location. Try again, or pick a station.";

/**
 * Ask the phone where it is. GPS works without a data connection.
 * `precise: false` is quicker (Wi-Fi and cell towers): enough to know which lines are near.
 */
export async function locate(timeout = 12000, precise = true): Promise<Point> {
  const options = { enableHighAccuracy: precise, timeout, maximumAge: precise ? 30000 : 120000 };
  if (native) {
    const geo = (await plugin()).Geolocation;
    try {
      // The first time, this shows iOS's own question; the timer starts after the answer.
      const asked = await geo.requestPermissions({ permissions: ["location"] });
      if (asked.location === "denied") throw new Error(DENIED);
      const pos = await geo.getCurrentPosition(options);
      return { lat: pos.coords.latitude, lon: pos.coords.longitude };
    } catch (err) {
      throw err instanceof Error && err.message === DENIED ? err : new Error(LOST);
    }
  }
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("This browser can't share your location."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) =>
        reject(
          new Error(
            err.code === err.PERMISSION_DENIED
              ? "Location is off for this site. Turn it on in your browser settings."
              : LOST,
          ),
        ),
      options,
    );
  });
}

/** Follow the phone as it moves. Returns a function that stops following. */
export function watchLocation(onMove: (p: Point) => void, maximumAge = 5000): () => void {
  if (native) {
    let id: string | null = null;
    let stopped = false;
    void plugin().then(({ Geolocation: geo }) =>
      geo
        .watchPosition({ enableHighAccuracy: true, maximumAge }, (pos) => {
          if (pos) onMove({ lat: pos.coords.latitude, lon: pos.coords.longitude });
        })
        .then((watchId) => {
          if (stopped) void geo.clearWatch({ id: watchId });
          else id = watchId;
        })
        .catch(() => undefined),
    );
    return () => {
      stopped = true;
      if (id) void plugin().then(({ Geolocation }) => Geolocation.clearWatch({ id: id ?? "" }));
    };
  }
  if (!navigator.geolocation) return () => undefined;
  const id = navigator.geolocation.watchPosition(
    (pos) => onMove({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
    () => undefined,
    { enableHighAccuracy: true, maximumAge },
  );
  return () => navigator.geolocation.clearWatch(id);
}

async function permission(): Promise<string> {
  try {
    if (native) return (await (await plugin()).Geolocation.checkPermissions()).location;
    return (await navigator.permissions?.query({ name: "geolocation" }))?.state ?? "prompt";
  } catch {
    return "prompt"; // can't tell: asking is fine
  }
}

/** True when the user already said no to location, so we shouldn't ask again. */
export async function locationBlocked(): Promise<boolean> {
  return (await permission()) === "denied";
}

/** True when location is already allowed, so using it won't pop up a question. */
export async function locationAllowed(): Promise<boolean> {
  return (await permission()) === "granted";
}
