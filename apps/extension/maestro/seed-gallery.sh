#!/usr/bin/env bash
# Use only a disposable simulator with the isolated QR build already installed.
set -euo pipefail
cd "$(dirname "$0")"
device="${1:?Pass the UDID of the disposable test simulator}"
[[ "$device" =~ ^[A-Fa-f0-9]{8}(-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$ ]]
client="$(xcrun simctl get_app_container "$device" invalid.example.qr228.client app)"
node --input-type=module - "$client/main.jsbundle" ../output/synthetic.png <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const client = readFileSync(process.argv[2]);
assert.ok(client.includes("http://127.0.0.1:34971") && !client.includes("qr.snkisk.com"));
assert.equal(createHash("sha256").update(readFileSync(process.argv[3])).digest("hex"),
  "3b0da1e92ee97e2d3fbcad12c8484b5e7f5324a254a24cae2e80287a71728cc1");
JS

dir="$(mktemp -d "${TMPDIR:-/tmp}/qr-photo.XXXXXXXX")"
app="$dir/QRFixture.app"
mkdir "$app"
cp ../output/synthetic.png "$app/synthetic.png"
python3 - "$app/Info.plist" <<'PY'
import plistlib, sys
with open(sys.argv[1], "xb") as out:
    plistlib.dump(dict(CFBundleIdentifier="invalid.example.qr228.fixture",
        CFBundleName="QRFixture", CFBundleExecutable="QRFixture", CFBundlePackageType="APPL",
        CFBundleVersion="1", CFBundleShortVersionString="1.0.0", MinimumOSVersion="16.4",
        CFBundleSupportedPlatforms=["iPhoneSimulator"], UIDeviceFamily=[1], UILaunchScreen={},
        NSPhotoLibraryAddUsageDescription="Add one synthetic test image to this disposable simulator."), out)
PY
xcrun --sdk iphonesimulator swiftc -parse-as-library -target arm64-apple-ios16.4-simulator \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" PhotoFixture.swift -o "$app/QRFixture"
codesign --sign - "$app"
codesign --verify "$app"
xcrun simctl install "$device" "$app"
xcrun simctl privacy "$device" grant photos-add invalid.example.qr228.fixture
xcrun simctl launch "$device" invalid.example.qr228.fixture
printf 'Check for “Synthetic QR added” on the simulator. Temporary build: %s\n' "$dir"
