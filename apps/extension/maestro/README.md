# Local QR handoff checks

Run the commands from the repository root. Use a clean checkout of the commit under test. The mobile copy comes from `git archive HEAD`. Keep profiles, screenshots, build logs and generated images out of Git.

## Browser and desktop

Use Node 22.23.4 and npm. The [Playwright extension test](https://playwright.dev/docs/chrome-extensions) loads the packaged Manifest V3 extension in a temporary Chromium profile. Its web origin is fulfilled in memory. External networking is disabled for the browser, and the bridge test stops at the readiness message. The popup must decode a synthetic file, reject a broken file, then decode a valid one again.

```sh
npm ci --ignore-scripts
npm --prefix apps/extension ci --ignore-scripts
npm --prefix apps/extension run check
(cd apps/extension && npx --no-install playwright install chromium)
npm --prefix apps/extension run qa:browser
```

The test peer executes the built background listener in a Node VM with synthetic storage, a notification recorder and a local replacement for fetch. A receipt stays pending until the listener acknowledges the same event. The browser test and this listener test exercise different boundaries. Neither creates a Push subscription, contacts a real receiver or opens a scanned URL.

## iOS simulator

Use an Apple silicon Mac, Xcode with the iOS 26.5 simulator, CocoaPods, Python 3, Java and the [Maestro CLI](https://docs.maestro.dev/maestro-cli/maestro-cli-commands-and-options). The flow uses Japanese labels and a disposable iPhone 16 with a Japanese locale. The fixture has its own bundle identifier. Never point this flow at a personal device or an existing app installation.

In a separate terminal, run `npm --prefix apps/extension run qa:mobile`. Wait for the message that the fixture is ready on `127.0.0.1:34971`. Stop if the port is busy. The command generates a test image and keeps the pairing state in memory. Restart it between independent runs. Responses use synthetic values and model no real authentication or release decisions.

The standard mode uses the default Vision request. Test this first. Some simulators cannot create the inference context or return no candidates. To isolate the rest of the flow, repeat in a new scratch copy with `cpu2`. This selects an older barcode request and an available [CPU compute device](https://developer.apple.com/documentation/vision/vnrequest/supportedcomputestagedevices) only in the temporary copy. Record the two results separately. A fallback run does not verify normal device recognition, the physical camera, real Push delivery or the server.

```sh
set -e
npm run prepare:native-assets
export QR_ASSETS_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 CI=1
scratch="$(bash apps/extension/scripts/prepare-simulator.sh standard)"
(
  cd "$scratch"
  npm ci --ignore-scripts
  npm --prefix apps/mobile ci
  cd apps/mobile/ios
  COCOAPODS_DISABLE_STATS=true pod install --deployment
)
device="$(xcrun simctl create 'QR isolated QA' com.apple.CoreSimulator.SimDeviceType.iPhone-16 com.apple.CoreSimulator.SimRuntime.iOS-26-5)"
xcrun simctl bootstatus "$device" -b
xcodebuild -workspace "$scratch/apps/mobile/ios/QRScan.xcworkspace" -scheme QRScan \
  -configuration Release -destination "platform=iOS Simulator,id=$device" \
  -derivedDataPath "$scratch/build" CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= \
  AD_HOC_CODE_SIGNING_ALLOWED=YES QR_ASSETS_OFFLINE=1 EXPO_NO_DOTENV=1 \
  EXPO_NO_TELEMETRY=1 build
app="$scratch/build/Build/Products/Release-iphonesimulator/QRScan.app"
test "$(plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")" = invalid.example.qr228.client
xcrun simctl install "$device" "$app"
bash apps/extension/maestro/seed-gallery.sh "$device"
```

The seed helper checks the app bundle for the loopback URL, verifies the image digest, and installs a simulator-only app with permission to add one test image. Wait for **Synthetic QR added**. The fixture should be the newest image in the dedicated gallery. Keep the simulator and the fixture server running. The test grants the simulated camera permission, selects the first [iOS photo grid item](https://docs.maestro.dev/examples/recipes/choose-images-from-the-gallery) and checks its exact contents before tapping send.

```sh
maestro --platform=ios --device="$device" test \
  --test-output-dir="$scratch/results" --debug-output="$scratch/debug" \
  apps/extension/maestro/handoff.yaml
```

Expect an expired code first. Then the correct code shows a phrase, a pending confirmation and one paired PC. The phone should display a receipt after the peer logs `sent`, `pending desktop-ack` and `acknowledged`. Removing the PC should leave no devices. On any failure, stop and review the local output. Stop the peer with Control+C. Shut down the disposable simulator with `xcrun simctl shutdown "$device"`. Keep the scratch directory and the test device only as long as needed to review the run.
