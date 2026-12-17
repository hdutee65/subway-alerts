import { type Commute, type CommuteIn, type Leg, type StationsResponse, api } from "../api";
import { bullet, routeLabel } from "../bullets";
import { clear, h, toast } from "../dom";
import { DAY_LABELS } from "../format";

let stationsCache: Promise<StationsResponse> | null = null;
export function stations(): Promise<StationsResponse> {
  stationsCache ??= api.stations().catch((err) => {
    stationsCache = null;
    throw err;
  });
  return stationsCache;
}

function legEditor(data: StationsResponse, leg: Leg, onRemove: (() => void) | null): HTMLElement {
  const routeOrder = Object.keys(data.routes);
  const routeSelect = h(
    "select",
    { class: "route-select" },
    routeOrder.map((r) =>
      h("option", { value: r, selected: r === leg.route }, `${routeLabel(r)} – ${data.routes[r]?.name ?? ""}`),
    ),
  );
  const origin = h("select", {});
  const destination = h("select", {});
  const preview = h("span", { class: "leg-bullet" });

  const fillStations = () => {
    const ids = data.route_stations[routeSelect.value] ?? [];
    // Sort by name so riders can find their stop; the server works out the order.
    const sorted = [...ids].sort((a, b) =>
      (data.stations[a]?.name ?? a).localeCompare(data.stations[b]?.name ?? b, "en", { numeric: true }),
    );
    for (const [select, current] of [
      [origin, leg.origin],
      [destination, leg.destination],
    ] as const) {
      clear(select);
      select.append(h("option", { value: "" }, "Choose a station"));
      for (const id of sorted) {
        select.append(h("option", { value: id, selected: id === current }, data.stations[id]?.name ?? id));
      }
    }
    clear(preview);
    preview.append(bullet(routeSelect.value, "md"));
  };
  routeSelect.addEventListener("change", () => {
    leg.route = routeSelect.value;
    leg.origin = "";
    leg.destination = "";
    fillStations();
  });
  origin.addEventListener("change", () => (leg.origin = origin.value));
  destination.addEventListener("change", () => (leg.destination = destination.value));
  fillStations();

  return h(
    "fieldset",
    { class: "leg-editor" },
    h("legend", {}, preview, " Train"),
    h("label", {}, "Line", routeSelect),
    h("label", {}, "Get on at", origin),
    h("label", {}, "Get off at", destination),
    onRemove
      ? h("button", { type: "button", class: "btn btn-ghost small", onclick: onRemove }, "Remove this train")
      : null,
  );
}

/** A new commute prefilled from a planned trip. */
export interface Draft {
  name: string;
  legs: Leg[];
}

export function openEditor(existing: Commute | null, onSaved: () => void, draft?: Draft): void {
  const dialog = h("dialog", { class: "sheet", "aria-labelledby": "editor-title" });
  document.body.append(dialog);
  const close = () => {
    dialog.close();
    dialog.remove();
  };
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  dialog.append(h("p", { class: "muted" }, "Loading stations…"));
  dialog.showModal();

  stations()
    .then((data) => build(data))
    .catch(() => {
      clear(dialog);
      dialog.append(
        h("p", {}, "Couldn't load the station list."),
        h("button", { class: "btn", type: "button", onclick: close }, "Close"),
      );
    });

  function build(data: StationsResponse): void {
    const legs: Leg[] = existing
      ? existing.legs.map(({ route, origin, destination }) => ({ route, origin, destination }))
      : draft
        ? draft.legs.slice(0, 4).map((leg) => ({ ...leg }))
        : [{ route: "A", origin: "", destination: "" }];
    const days = new Set(existing?.days ?? [0, 1, 2, 3, 4]);

    const name = h("input", {
      type: "text",
      required: true,
      maxlength: 60,
      value: existing?.name ?? draft?.name ?? "Morning commute",
      autocomplete: "off",
    });
    const start = h("input", { type: "time", required: true, value: existing?.start ?? "07:30" });
    const end = h("input", { type: "time", required: true, value: existing?.end ?? "08:30" });
    const lead = h(
      "select",
      {},
      [0, 10, 15, 30, 45, 60].map((m) =>
        h(
          "option",
          { value: m, selected: m === (existing?.lead_minutes ?? 15) },
          m ? `${m} min before` : "At start time",
        ),
      ),
    );
    const gaps = h("input", { type: "checkbox", checked: existing?.gap_alerts ?? true });
    const error = h("p", { class: "form-error", role: "alert" });

    const legsBox = h("div", { class: "legs-box" });
    const drawLegs = () => {
      clear(legsBox);
      legs.forEach((leg, i) => {
        legsBox.append(
          legEditor(
            data,
            leg,
            legs.length > 1
              ? () => {
                  legs.splice(i, 1);
                  drawLegs();
                }
              : null,
          ),
        );
      });
      if (legs.length < 4) {
        legsBox.append(
          h(
            "button",
            {
              type: "button",
              class: "btn btn-ghost small",
              onclick: () => {
                const prev = legs[legs.length - 1];
                legs.push({ route: prev?.route ?? "A", origin: "", destination: "" });
                drawLegs();
              },
            },
            "+ Add a transfer",
          ),
        );
      }
    };
    drawLegs();

    const dayChips = h(
      "div",
      { class: "chips day-chips", role: "group", "aria-label": "Days" },
      DAY_LABELS.map((label, d) => {
        const chip = h(
          "button",
          {
            type: "button",
            class: "chip",
            "aria-pressed": String(days.has(d)),
            onclick: () => {
              if (days.has(d)) days.delete(d);
              else days.add(d);
              chip.setAttribute("aria-pressed", String(days.has(d)));
            },
          },
          label,
        );
        return chip;
      }),
    );

    const form = h(
      "form",
      { method: "dialog", class: "editor" },
      h("h2", { id: "editor-title" }, existing ? "Edit commute" : "New commute"),
      h("label", {}, "Name", name),
      legsBox,
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Days"), dayChips),
      h("div", { class: "row" }, h("label", {}, "From", start), h("label", {}, "To", end)),
      h("label", {}, "Start alerting", lead),
      h("label", { class: "check" }, gaps, h("span", {}, "Also alert me about unusually long waits for my train")),
      error,
      h(
        "div",
        { class: "form-actions" },
        existing
          ? h(
              "button",
              {
                type: "button",
                class: "btn btn-danger",
                onclick: async () => {
                  if (!confirm(`Delete "${existing.name}"?`)) return;
                  await api.deleteCommute(existing.id);
                  toast("Commute deleted");
                  close();
                  onSaved();
                },
              },
              "Delete",
            )
          : null,
        h("span", { class: "spacer" }),
        h("button", { type: "button", class: "btn", onclick: close }, "Cancel"),
        h("button", { type: "submit", class: "btn btn-primary" }, "Save"),
      ),
    );

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      error.textContent = "";
      if (legs.some((l) => !l.origin || !l.destination)) {
        error.textContent = "Pick where you get on and off for each train.";
        return;
      }
      if (!days.size) {
        error.textContent = "Pick at least one day.";
        return;
      }
      const body: CommuteIn = {
        name: name.value.trim() || "Commute",
        legs,
        days: [...days].sort((a, b) => a - b),
        start: start.value,
        end: end.value,
        lead_minutes: Number(lead.value),
        gap_alerts: gaps.checked,
        enabled: existing?.enabled ?? true,
      };
      const submit = form.querySelector<HTMLButtonElement>("button[type=submit]");
      if (submit) submit.disabled = true;
      try {
        if (existing) await api.updateCommute(existing.id, body);
        else await api.createCommute(body);
        toast("Commute saved");
        close();
        onSaved();
      } catch (err) {
        error.textContent = err instanceof Error ? err.message : "Could not save";
      } finally {
        if (submit) submit.disabled = false;
      }
    });

    clear(dialog);
    dialog.append(form);
  }
}
