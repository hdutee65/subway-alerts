import { describe, expect, it } from "vitest";
import { type Street, streetBeside, turnText, turnsOf, walkProgress } from "../../src/turns";
import { walkPlan } from "../../src/views/walkthere";
import { goLegs } from "../../src/views/go";

// Meters east and north of a corner in Brooklyn.
const at = (x: number, y: number): [number, number] => [
  -73.99 + x / (111_320 * Math.cos((40.69 * Math.PI) / 180)),
  40.69 + y / 111_320,
];
const spot = (x: number, y: number) => ({ lon: at(x, y)[0], lat: at(x, y)[1] });
const streets: Street[] = [
  { name: "Smith Street", line: [at(0, -50), at(0, 500)] },
  { name: "Fulton Street", line: [at(-200, 300), at(600, 300)] },
  { name: "Jay Street", line: [at(400, 100), at(400, 700)] },
];
// North up Smith on the east sidewalk, crossing over to the west one on the way, then right
// along Fulton, then left up Jay.
const path = [at(12, 0), at(12, 100), at(-12, 102), at(-12, 290), at(390, 290), at(390, 600)];

describe("turns of a walk", () => {
  const turns = turnsOf(path, streets);

  it("names each stretch after the street beside it, and skips the crossing", () => {
    expect(turns.map((t) => t.street)).toEqual(["Smith Street", "Fulton Street", "Jay Street"]);
    expect(turns.slice(1).map(turnText)).toEqual(["Turn right on Fulton Street", "Turn left on Jay Street"]);
  });

  it("says only which way when the map has no name", () => {
    expect(turnsOf(path, []).slice(1).map(turnText)).toEqual(["Turn right", "Turn left"]);
    // A street crossing the path isn't the street you're on.
    expect(
      streetBeside([at(12, 0), at(12, 100)], [{ name: "Atlantic Avenue", line: [at(-99, 50), at(99, 50)] }]),
    ).toBeNull();
  });

  it("counts down to the next turn, then to the end", () => {
    const early = walkProgress(path, turns, spot(14, 50));
    expect(early?.next?.street).toBe("Fulton Street");
    expect(early?.in).toBeGreaterThan(240);
    expect(early?.in).toBeLessThan(280);
    const last = walkProgress(path, turns, spot(392, 500));
    expect(last?.next).toBeNull();
    expect(last?.on.street).toBe("Jay Street");
    expect(Math.round(last?.left ?? 0)).toBe(100);
  });

  it("says nothing once you've wandered off the path", () => {
    expect(walkProgress(path, turns, spot(150, 100))).toBeNull();
  });
});

it("Walk there is a trip of one walk, to the stop itself", () => {
  const plan = walkPlan("Jay St", spot(0, 0), spot(0, 800), 1000);
  const [leg, ...rest] = goLegs(plan, plan.options[0]!, { ...spot(0, 800), name: "Jay St" });
  expect(rest).toEqual([]);
  expect(leg).toMatchObject({ kind: "walk", target: { name: "Jay St", ...spot(0, 800) } });
  expect(leg!.end - leg!.start).toBeGreaterThan(600);
});
