#!/bin/sh
# Build the iPhone app, sign it with the free Personal Team, and install it on a
# connected iPhone. Run from a normal Terminal: codesign may ask for your Mac password
# to use the signing key ("Always Allow" saves asking again). Free signing lasts 7 days;
# run this again to renew. Usage: sh scripts/install-iphone.sh [device-id]
set -e
DEVICE="${1:-00008150-00165CD20AF0401C}"
TEAM="${TEAM:-HYXY2X6Z79}"
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
cd "$(dirname "$0")/.."
npm run build:ios
# Not in $TMPDIR: macOS deletes old files there, which breaks the cached Swift packages.
OUT="$HOME/Library/Developer/Xcode/DerivedData/subway-alerts-device"
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug \
  -destination "id=$DEVICE" -derivedDataPath "$OUT" -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" -quiet build
# The signing pass inside the app can be left over from an earlier build: then the app would
# stop opening within days, or hours. Installing it is pointless, so say so instead.
APP="$OUT/Build/Products/Debug-iphoneos/App.app"
EXPIRES=$(security cms -D -i "$APP/embedded.mobileprovision" 2>/dev/null | plutil -extract ExpirationDate raw -)
LEFT=$(( ($(date -j -u -f %Y-%m-%dT%H:%M:%SZ "$EXPIRES" +%s) - $(date +%s)) / 86400 ))
if [ "$LEFT" -lt 5 ]; then
  echo "The signing pass runs out on $EXPIRES. Remove the old one in Xcode (Settings > Accounts >" >&2
  echo "Download Manual Profiles) or delete $APP, and run this again." >&2
  exit 1
fi
xcrun devicectl device install app --device "$DEVICE" "$OUT/Build/Products/Debug-iphoneos/App.app"
echo "Installed. Open Subway Alerts on the iPhone. It works until $EXPIRES."
