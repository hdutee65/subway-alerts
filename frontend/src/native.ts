// Small touches that only apply inside the native iPhone app (Capacitor). On the web
// every function here is a no-op, and the plugins are loaded only when native, so the
// website doesn't download them.
import { isNativeApp } from "./push";

const native = isNativeApp();

/** Call once the first screen has drawn: matches the status bar to the theme and refreshes on resume. */
export async function nativeReady(onResume: () => void): Promise<void> {
  if (!native) return;
  const [{ StatusBar, Style }, { App }] = await Promise.all([
    import("@capacitor/status-bar"),
    import("@capacitor/app"),
  ]);
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const setBar = () =>
    void StatusBar.setStyle({ style: dark.matches ? Style.Dark : Style.Light }).catch(() => undefined);
  setBar();
  dark.addEventListener("change", setBar);
  // Coming back to the app after a while: redraw so line status and train times are fresh.
  void App.addListener("resume", onResume);
}

/** A light tap you can feel, e.g. when a route is found. */
export function haptic(kind: "light" | "success" = "light"): void {
  if (!native) return;
  void import("@capacitor/haptics").then(({ Haptics, ImpactStyle, NotificationType }) =>
    kind === "success"
      ? Haptics.notification({ type: NotificationType.Success })
      : Haptics.impact({ style: ImpactStyle.Light }),
  );
}
