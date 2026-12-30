#!/usr/bin/env bash
# Create an isolated simulator source tree. Never edit the current checkout.
set -euo pipefail
case "${1-}" in
  standard|cpu2) ;;
  *) echo "Usage: bash apps/extension/scripts/prepare-simulator.sh standard|cpu2" >&2; exit 2 ;;
esac
root="$(git rev-parse --show-toplevel)"
cd "$root"
test -f apps/mobile/src/lib/handoff.ts
scratch="$(mktemp -d "${TMPDIR:-/tmp}/qr-local.XXXXXXXX")"
git archive HEAD assets tooling package.json package-lock.json apps/extension/package.json \
  apps/mobile/{ios,modules,src,assets,scripts,app.json,package.json,package-lock.json,tsconfig.json} \
  | tar -xf - -C "$scratch"
cd "$scratch"
node --input-type=module - "$1" <<'JS'
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

function patch(file, before, after) {
  const source = readFileSync(file, "utf8");
  assert.equal(source.split(before).length, 2, "Unexpected source in " + file);
  writeFileSync(file, source.replace(before, after));
}
patch("apps/mobile/src/lib/handoff.ts",
  "process.env.EXPO_PUBLIC_HANDOFF_ORIGIN ?? 'https://qr.snkisk.com'",
  "'http://127.0.0.1:34971'");
// Keep the flow from launching an installed copy of the real application.
const project = "apps/mobile/ios/QRScan.xcodeproj/project.pbxproj";
const settings = readFileSync(project, "utf8");
const product = "PRODUCT_BUNDLE_IDENTIFIER = com.snkisk.qrscan";
assert.equal(settings.split(product).length, 7);
writeFileSync(project, settings.replaceAll(product, "PRODUCT_BUNDLE_IDENTIFIER = invalid.example.qr228.client"));
const module = "apps/mobile/modules/qr-scan-ocr/ios/QrScanOcrModule.swift";
patch(module, "import Vision", `import Vision
#if targetEnvironment(simulator)
import CoreML
#else
#error("This copy is restricted to an iOS simulator")
#endif`);
if (process.argv[2] === "cpu2") {
  const request = "      let barcodeRequest = VNDetectBarcodesRequest()";
  patch(module, request, request + `
      barcodeRequest.revision = VNDetectBarcodesRequestRevision2
      if #available(iOS 17.0, *) {
        let devices = try barcodeRequest.supportedComputeStageDevices
        if let cpu = devices[.main]?.first(where: { if case .cpu = $0 { return true }; return false }) {
          barcodeRequest.setComputeDevice(cpu, for: .main)
        }
      }`);
}
JS
printf '%s\n' "$scratch"
