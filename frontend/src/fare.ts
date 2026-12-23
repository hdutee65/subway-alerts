import { isElsewhere } from "./bullets";
import type { PlanOption } from "./api";

/**
 * What a trip costs, as far as we know it for sure (MTA fares from January 4, 2026):
 * subway and local buses are $3.00 a ride with OMNY, with one free transfer between them
 * within two hours; express buses are $7.25. LIRR tickets depend on the zones and the time
 * of day, and NICE's new fare isn't published in a form we've checked, so those are named,
 * not priced.
 */
export const BASE_FARE = 3;
export const EXPRESS_FARE = 7.25;

const EXPRESS = /^(BxM|BM|QM|SIM|X)\d/i;

export interface Fare {
  dollars: number; // what we can price: MTA subway and buses
  extras: string[]; // what we can't: "LIRR ticket", "NICE fare"
}

export function tripFare(option: PlanOption): Fare {
  let dollars = 0;
  let freeTransfer = false; // a paid local ride leaves one free transfer behind it
  let lastWasSubway = false;
  const extras = new Set<string>();
  for (const step of option.steps) {
    if (step.kind !== "ride") continue;
    const mode = step.mode ?? "subway";
    if (isElsewhere(step.route ?? "")) {
      extras.add(step.agency ? `${step.agency} fare` : "separate fare");
      lastWasSubway = false;
      continue;
    }
    if (mode === "lirr") {
      extras.add("LIRR ticket");
      lastWasSubway = false;
      continue;
    }
    if (mode === "bus" && step.agency === "NICE") {
      extras.add("NICE fare");
      lastWasSubway = false;
      continue;
    }
    if (mode === "bus" && EXPRESS.test(step.route ?? "")) {
      dollars += EXPRESS_FARE;
      freeTransfer = false;
      lastWasSubway = false;
      continue;
    }
    // Changing trains inside the subway costs nothing and doesn't use up the transfer.
    if (mode === "subway" && lastWasSubway) continue;
    lastWasSubway = mode === "subway";
    if (freeTransfer) {
      freeTransfer = false;
    } else {
      dollars += BASE_FARE;
      freeTransfer = true;
    }
  }
  return { dollars, extras: [...extras] };
}

/** "$3.00", "$3.00 + LIRR ticket", "LIRR ticket + NICE fare", or "" with no rides. */
export function fareLabel(fare: Fare): string {
  const parts = fare.dollars ? [`$${fare.dollars.toFixed(2)}`, ...fare.extras] : fare.extras;
  return parts.join(" + ");
}
