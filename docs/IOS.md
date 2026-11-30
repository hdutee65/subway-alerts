# The iPhone app

The native app is the same web app bundled inside a WebView with [Capacitor](https://capacitorjs.com). Everything (planner, offline schedule, walking map, compass) is shared; only the shell is native.

## Build and run

Needs Xcode (free from the Mac App Store).

```bash
cd frontend
npm run build:ios        # builds the web app against the live API and copies it into ios/
npx cap open ios         # opens the project in Xcode
```

In Xcode: pick a simulator or your plugged-in iPhone and press Run.

### On your own iPhone, for free

1. Xcode → Settings → Accounts → add your Apple ID. This creates a free "Personal Team".
2. Select the **App** target → Signing & Capabilities → Team: your Personal Team.
3. Plug in the iPhone, trust the Mac, and turn on **Developer Mode** (Settings → Privacy & Security on the phone).
4. Run. The first time, approve the developer under Settings → General → VPN & Device Management on the phone.

Apps signed with a free team stop opening after 7 days; run again from Xcode to renew.

Without opening Xcode: `sh scripts/install-iphone.sh [device-id]` (from `frontend/`) builds, signs and
installs in one go (`xcrun devicectl list devices` shows the id; set `TEAM=` for another team).
Run it in a normal Terminal: the first time, macOS asks for your Mac password to let `codesign`
use the signing key, and "Always Allow" stops it asking again.

## How it differs from the web app

- **Offline:** the files ship inside the app, so it always opens offline. When the API can't be reached, the planner runs on the phone as in the web app.
- **Location and compass:** the same browser APIs; iOS asks with the text in `ios/App/App/Info.plist` (`NSLocationWhenInUseUsageDescription`, `NSMotionUsageDescription`).
- **API calls:** the app's origin is `capacitor://localhost`, which the API allows in its CORS list (`backend/app/main.py`).
- **Notifications:** not in the native app yet. Native push goes through Apple's Push Notification service, which needs the paid Apple Developer Program. Until then, the Home Screen web app gets alerts.

## Icons

`npm run ios-assets` renders the app icon (1024×1024, no transparency) and the launch image from `public/icon.svg`.
