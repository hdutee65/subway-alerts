// "When?" as a sheet from the bottom: Leave at or Arrive by, then a day, hour, minute and
// AM/PM on scroll wheels, like a phone's clock. One button plans the trip at that time.
import { h } from "../dom";
import { haptic } from "../native";

const ROW = 38; // px per wheel row; the CSS uses the same number

export interface Wheel {
  el: HTMLElement;
  index(): number;
  set(i: number, smooth?: boolean): void;
}

/** A scroll wheel: snaps to a row, the middle one is the choice. Rows are also buttons. */
export function wheel(label: string, rows: string[], start: number): Wheel {
  const list = h("div", { class: "wheel", role: "listbox", "aria-label": label, tabindex: 0 });
  let current = -1;
  const items = rows.map((text, i) =>
    h(
      "button",
      {
        type: "button",
        class: "wheel-row",
        role: "option",
        "aria-selected": "false",
        tabindex: -1,
        onclick: () => set(i, true),
      },
      text,
    ),
  );
  list.append(h("span", { class: "wheel-pad" }), ...items, h("span", { class: "wheel-pad" }));
  const mark = (i: number) => {
    if (i === current) return;
    items[current]?.setAttribute("aria-selected", "false");
    items[i]?.setAttribute("aria-selected", "true");
    if (current !== -1) haptic(); // a little tick per row, like a real wheel
    current = i;
  };
  const set = (i: number, smooth = false) => {
    const k = Math.max(0, Math.min(rows.length - 1, i));
    list.scrollTo({ top: k * ROW, behavior: smooth ? "smooth" : "auto" });
    mark(k);
  };
  let settle = 0;
  list.addEventListener("scroll", () => {
    mark(Math.round(list.scrollTop / ROW));
    clearTimeout(settle);
    settle = window.setTimeout(() => mark(Math.round(list.scrollTop / ROW)), 80);
  });
  list.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      set(current + (e.key === "ArrowDown" ? 1 : -1), true);
    }
  });
  // The rows only have a size once the sheet is on screen.
  requestAnimationFrame(() => set(start));
  mark(start);
  return { el: list, index: () => current, set };
}

export interface TimePick {
  mode: "leave" | "arrive";
  at: number | null; // ms; null means now
}

/** Open the sheet. `onPick` gets the choice when Find trips (or Now) is tapped. */
export function openTimeSheet(initial: TimePick, onPick: (p: TimePick) => void): void {
  const now = new Date();
  const base = initial.at ? new Date(initial.at) : now;
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Array.from({ length: 7 }, (_, i) => new Date(midnight(now) + i * 86_400_000 + 3_600_000 * 2));
  const dayNames = days.map((d, i) =>
    i === 0
      ? "Today"
      : i === 1
        ? "Tomorrow"
        : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }),
  );
  const dayIndex = Math.max(0, Math.min(6, Math.round((midnight(base) - midnight(now)) / 86_400_000)));
  const hours = Array.from({ length: 12 }, (_, i) => String(i + 1));
  const minutes = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, "0"));
  const h24 = base.getHours();

  const day = wheel("Day", dayNames, dayIndex);
  const hour = wheel("Hour", hours, ((h24 + 11) % 12) as number);
  const minute = wheel("Minute", minutes, base.getMinutes());
  const half = wheel("AM or PM", ["AM", "PM"], h24 >= 12 ? 1 : 0);

  let mode = initial.mode;
  const seg = (value: "leave" | "arrive", text: string) =>
    h(
      "button",
      {
        type: "button",
        class: "seg-btn",
        role: "radio",
        "aria-checked": String(mode === value),
        onclick: (e: Event) => {
          mode = value;
          haptic();
          for (const b of (e.currentTarget as HTMLElement).parentElement?.children ?? [])
            b.setAttribute("aria-checked", String(b === e.currentTarget));
        },
      },
      text,
    );

  const picked = (): number => {
    const d = days[day.index()] ?? days[0] ?? now;
    const hr = ((hour.index() + 1) % 12) + (half.index() === 1 ? 12 : 0);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hr, minute.index()).getTime();
  };
  const quick = (min: number, text: string) =>
    h(
      "button",
      {
        type: "button",
        class: "chip",
        onclick: () => {
          const t = new Date(Date.now() + min * 60_000);
          day.set(Math.round((midnight(t) - midnight(now)) / 86_400_000), true);
          hour.set((t.getHours() + 11) % 12, true);
          minute.set(t.getMinutes(), true);
          half.set(t.getHours() >= 12 ? 1 : 0, true);
        },
      },
      text,
    );

  const sheet = h(
    "div",
    { class: "sheet time-sheet", role: "dialog", "aria-modal": "true", "aria-label": "When" },
    h("span", { class: "sheet-grip", "aria-hidden": "true" }),
    h(
      "div",
      { class: "seg", role: "radiogroup", "aria-label": "Leave at or arrive by" },
      seg("leave", "Leave at"),
      seg("arrive", "Arrive by"),
    ),
    h(
      "div",
      { class: "wheels" },
      h("span", { class: "wheel-band", "aria-hidden": "true" }),
      day.el,
      hour.el,
      minute.el,
      half.el,
    ),
    h("div", { class: "time-quick" }, quick(15, "+15 min"), quick(30, "+30 min"), quick(60, "+1 hour")),
    h(
      "div",
      { class: "time-actions" },
      h(
        "button",
        {
          type: "button",
          class: "btn btn-ghost",
          onclick: () => {
            close();
            onPick({ mode: "leave", at: null });
          },
        },
        "Leave now",
      ),
      h(
        "button",
        {
          type: "button",
          class: "btn btn-primary time-find",
          onclick: () => {
            haptic("success");
            close();
            onPick({ mode, at: picked() });
          },
        },
        "Find trips",
      ),
    ),
  );
  const backdrop = h("div", { class: "sheet-backdrop", onclick: () => close() }, sheet);
  sheet.addEventListener("click", (e) => e.stopPropagation());
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  function close() {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  }
  document.addEventListener("keydown", onKey);
  document.body.append(backdrop);
}
