/** A spot on the map, in degrees. */
export interface Point {
  lat: number;
  lon: number;
}

/** Ask the phone where it is. GPS works without a data connection. */
export function locate(timeout = 12000): Promise<Point> {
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
              : "Couldn't find your location. Try again, or pick a station.",
          ),
        ),
      { enableHighAccuracy: true, timeout, maximumAge: 30000 },
    );
  });
}

/** True when the user already said no to location, so we shouldn't ask again. */
export async function locationBlocked(): Promise<boolean> {
  try {
    const state = await navigator.permissions?.query({ name: "geolocation" });
    return state?.state === "denied";
  } catch {
    return false; // can't tell: asking is fine
  }
}
