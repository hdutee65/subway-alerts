import { ApiError } from "../api";
import { h } from "../dom";

export function loading(message: string): HTMLElement {
  // Free hosting sleeps when idle, so the first request can take ~30 s. Say so.
  const slow = h("p", { class: "muted small", hidden: true }, "Waking up the server (free hosting), one moment…");
  const el = h("div", { class: "loading", role: "status" }, h("span", { class: "spinner" }), h("p", {}, message), slow);
  setTimeout(() => slow.removeAttribute("hidden"), 4000);
  return el;
}

export function problem(err: unknown, retry: () => void): HTMLElement {
  const message =
    err instanceof ApiError
      ? err.message
      : "Can't reach the server. Check your connection and try again.";
  return h(
    "div",
    { class: "problem", role: "alert" },
    h("p", {}, message),
    h("button", { class: "btn", type: "button", onclick: retry }, "Try again"),
  );
}
