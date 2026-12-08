// Line icons drawn in SVG, in the same style as the tab bar, instead of emoji (which
// look different on every phone and read as clip art). Each one is aria-hidden: the
// button or text next to it says what it means.

const PATHS = {
  pin: '<path d="M12 21s-6-5.6-6-11a6 6 0 0 1 12 0c0 5.4-6 11-6 11z"/><circle cx="12" cy="10" r="2.2"/>',
  home: '<path d="M4 11 12 4l8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-5h4v5"/>',
  work: '<rect x="3.5" y="7.5" width="17" height="12" rx="2"/><path d="M9 7.5V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1.5M3.5 13h17"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  map: '<path d="M9 4 3.5 6v14L9 18l6 2 5.5-2V4L15 6z"/><path d="M9 4v14M15 6v14"/>',
  locate: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
  walk: '<circle cx="13" cy="4.5" r="1.6"/><path d="m10 21 2-6 2.5 2.5V21M8 12l2.5-4.5L14 8l2 3.5h2.5M10.5 7.5 9 14"/>',
  play: '<path d="M8 5.5v13l10-6.5z" fill="currentColor"/>',
  signal: '<path d="M4 20h0M8 20v-4M12 20v-8M16 20V8M20 20V4"/><path d="M3 3l18 18"/>',
  access: '<circle cx="12" cy="4.5" r="1.6"/><path d="M6 8.5h12M12 8.5v5l-3 7M12 13.5l3 7"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  tune: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  share: '<path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M6 11.5H5v9h14v-9h-1"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName, size = 18): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = `ico ico-${name}`;
  span.setAttribute("aria-hidden", "true");
  span.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${PATHS[name]}</svg>`;
  return span;
}
