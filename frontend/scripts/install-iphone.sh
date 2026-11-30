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
xcrun devicectl device install app --device "$DEVICE" "$OUT/Build/Products/Debug-iphoneos/App.app"
echo "Installed. Open Subway Alerts on the iPhone."
