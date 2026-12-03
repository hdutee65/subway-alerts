import { beforeEach, describe, expect, it } from "vitest";
import { addTrip, clearPlaces, savedPlaces } from "../../src/saved-places";

const bedford = { name: "Bedford Av (L)", station: "L08" };
const gct = { name: "Grand Central-42 St (4 5 6 7 S)", station: "631" };
const barclays = { name: "Barclays Center", lat: 40.6826, lon: -73.9754 };

describe("recent trips", () => {
  beforeEach(() => clearPlaces());

  it("keeps the newest first, counts the same two ends once, and keeps three", () => {
    addTrip({ from: bedford, to: gct, lines: ["L", "4"], minutes: 18 });
    addTrip({ from: null, to: barclays, lines: ["2"], minutes: 25 });
    addTrip({ from: bedford, to: gct, lines: ["L", "5"], minutes: 19 });
    expect(savedPlaces().trips.map((t) => [t.to.name, t.minutes])).toEqual([
      ["Grand Central-42 St (4 5 6 7 S)", 19],
      ["Barclays Center", 25],
    ]);
    addTrip({ from: gct, to: bedford, lines: ["7", "L"], minutes: 20 });
    addTrip({ from: null, to: gct, lines: ["L"], minutes: 22 });
    expect(savedPlaces().trips).toHaveLength(3);
    expect(savedPlaces().trips[0]?.from).toBeNull();
  });

  it("are cleared with the saved places", () => {
    addTrip({ from: bedford, to: gct, lines: ["L"], minutes: 18 });
    clearPlaces();
    expect(savedPlaces().trips).toEqual([]);
  });
});
