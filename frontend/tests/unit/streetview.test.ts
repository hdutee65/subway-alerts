import { describe, expect, it } from "vitest";
import { streetViewUrl } from "../../src/streetview";

describe("streetViewUrl", () => {
  it("points the Embed API at the spot, facing the map's way", () => {
    const url = new URL(streetViewUrl(40.748441, -73.985664, -30, "k"));
    expect(url.origin + url.pathname).toBe("https://www.google.com/maps/embed/v1/streetview");
    expect(url.searchParams.get("location")).toBe("40.748441,-73.985664");
    expect(url.searchParams.get("heading")).toBe("330");
    expect(url.searchParams.get("key")).toBe("k");
  });
});
