import assert from "node:assert/strict";
import test from "node:test";
import QRCode from "qrcode";
import { PNG } from "pngjs";
import { decodeImageData, decodeImageFile, imageDimensions } from "../src/qr-decoder.ts";
import { toSafeHttpUrl } from "../src/safe-url.ts";

async function rasterize(value: string) {
  const dataUrl = await QRCode.toDataURL(value, { errorCorrectionLevel: "H", margin: 2, width: 300 });
  const encoded = dataUrl.split(",")[1];
  if (!encoded) throw new Error("Missing QR fixture data");
  const png = PNG.sync.read(Buffer.from(encoded, "base64"));
  return png;
}

test("rejects an out-of-budget import before using browser image APIs", async () => {
  const dataUrl = await QRCode.toDataURL("fixture", { errorCorrectionLevel: "H", margin: 2, width: 120 });
  const encoded = dataUrl.split(",")[1];
  if (!encoded) throw new Error("Missing QR fixture data");
  const png = Buffer.from(encoded, "base64");
  assert.deepEqual(imageDimensions(png), { width: 120, height: 120 });
  png.writeUInt32BE(100_000, 16);
  await assert.rejects(decodeImageFile(new File([new Uint8Array(png)], "large.png", { type: "image/png" })), /image_dimensions_unsupported/);
  await assert.rejects(decodeImageFile(new File([], "empty.png", { type: "image/png" })), /image_size_unsupported/);
});

test("decodes a generated QR code without camera input", async () => {
  const expected = "https://example.com/camera-free";
  const png = await rasterize(expected);
  const results = decodeImageData({ data: new Uint8ClampedArray(png.data), width: png.width, height: png.height });
  assert.deepEqual(results.map((result) => result.data), [expected]);
});

test("decodes arbitrary QR text for copy-only results", async () => {
  const expected = "WIFI:T:WPA;S:example;P:secret;;";
  const png = await rasterize(expected);
  const results = decodeImageData({ data: new Uint8ClampedArray(png.data), width: png.width, height: png.height });
  assert.deepEqual(results.map((result) => result.data), [expected]);
});

test("finds multiple QR codes by masking each detected code before the next pass", async () => {
  const values = ["https://example.com/one", "https://example.com/two"];
  const codes = await Promise.all(values.map(rasterize));
  assert.ok(codes[0] && codes[1]);
  const image = new PNG({ width: codes[0].width * 2, height: codes[0].height, fill: true });
  image.data!.fill(255);
  PNG.bitblt(codes[0], image, 0, 0, codes[0].width, codes[0].height, 0, 0);
  PNG.bitblt(codes[1], image, 0, 0, codes[1].width, codes[1].height, codes[0].width, 0);

  const results = decodeImageData({ data: new Uint8ClampedArray(image.data!), width: image.width, height: image.height });
  assert.deepEqual(new Set(results.map((result) => result.data)), new Set(values));
});

test("finds QR codes in every quadrant when a full-image pass cannot isolate them", async () => {
  const values = ["https://example.com/one", "https://example.com/two", "https://example.com/three", "https://example.com/four"];
  const codes = await Promise.all(values.map(rasterize));
  assert.ok(codes[0] && codes[1]);
  const image = new PNG({ width: codes[0].width * 2, height: codes[0].height * 2, fill: true });
  image.data!.fill(255);
  for (const [index, code] of codes.entries()) {
    PNG.bitblt(code, image, 0, 0, code.width, code.height, (index % 2) * code.width, Math.floor(index / 2) * code.height);
  }

  const results = decodeImageData({ data: new Uint8ClampedArray(image.data!), width: image.width, height: image.height });
  assert.deepEqual(new Set(results.map((result) => result.data)), new Set(values));
});

test("returns null for an image with no QR code", () => {
  const data = new Uint8ClampedArray(80 * 80 * 4).fill(255);
  assert.deepEqual(decodeImageData({ data, width: 80, height: 80 }), []);
});

test("normalizes safe scheme-less web URLs but never opens non-web payloads", () => {
  assert.equal(toSafeHttpUrl("https://example.com")?.toString(), "https://example.com/");
  assert.equal(toSafeHttpUrl("example.com/path")?.toString(), "https://example.com/path");
  assert.equal(toSafeHttpUrl("hello@example.com"), null);
  assert.equal(toSafeHttpUrl("javascript:alert(1)"), null);
  assert.equal(toSafeHttpUrl("not a url"), null);
});

test("reads both little-endian VP8X dimensions from a bounded view and rejects incomplete headers", () => {
  const view = new Uint8Array(40).subarray(5, 35);
  view.set(new TextEncoder().encode("RIFF"), 0);
  view.set(new TextEncoder().encode("WEBPVP8X"), 8);
  view.set([0x23, 0x01, 0x02, 0xff, 0, 0], 24);
  assert.deepEqual(imageDimensions(view), { width: 0x020124, height: 256 });
  assert.equal(imageDimensions(view.subarray(0, 29)), null);
  assert.equal(imageDimensions(new Uint8Array([0xff, 0xd8, 0xff, 0xff, 0xff, 0xff])), null);
});
