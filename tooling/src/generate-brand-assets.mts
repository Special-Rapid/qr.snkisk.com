// このmoduleが作る図形と既存pngjs API面を型付けする。新しいSVG検証は追加しない。
interface IconRectangle { x: number; y: number; width: number; height: number; fill: string | undefined }
interface ParsedIcon { size: number; layers: Record<"background" | "foreground" | "cutout", IconRectangle[]> }
type RasterSpec = { size: number; layers: "full" | "background" | "foreground" };
type AssetTarget = ({ file: string; kind: "svg" } | { file: string; kind: "android-vector"; layers: "foreground" } | ({ file: string; kind?: undefined } & RasterSpec));
interface PngImage { width: number; height: number; data: Buffer }
interface PngConstructor { new(options: { width: number; height: number }): PngImage; sync: { read(bytes: Buffer): PngImage; write(image: PngImage): Buffer } }

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let PNG: PngConstructor | undefined;
let resolutionError: unknown;
for (const require of [createRequire(import.meta.url), createRequire(path.join(root, "apps/extension/package.json")), createRequire(path.join(root, "apps/mobile/package.json"))]) {
  try { ({ PNG } = require("pngjs") as { PNG?: PngConstructor }); break; }
  catch (error) {
    if ((error as { code?: unknown }).code !== "MODULE_NOT_FOUND") throw error;
    resolutionError = error;
  }
}
if (!PNG) throw resolutionError;
const source = path.join(root, "assets/brand/qr-scan-icon.svg");
const targets: AssetTarget[] = [
  { file: "apps/mobile/assets/expo.icon/Assets/qr-scan-icon.svg", kind: "svg" },
  { file: "apps/extension/src/icon-128.png", size: 128, layers: "full" },
  { file: "apps/mobile/assets/images/icon.png", size: 1024, layers: "full" },
  { file: "apps/mobile/assets/images/favicon.png", size: 48, layers: "full" },
  { file: "apps/mobile/assets/images/splash-icon.png", size: 228, layers: "full" },
  { file: "apps/mobile/assets/images/android-icon-background.png", size: 512, layers: "background" },
  { file: "apps/mobile/assets/images/android-icon-foreground.png", size: 512, layers: "foreground" },
  { file: "apps/mobile/assets/images/android-icon-monochrome.png", size: 432, layers: "foreground" },
  { file: "apps/mobile/android/app/src/main/res/drawable/ic_qr_scan_tile.xml", kind: "android-vector", layers: "foreground" },
];

function attributes(sourceText: string): Record<string, string | undefined> {
  const entries: [string, string][] = [];
  for (const [, key, value] of sourceText.matchAll(/([\w-]+)="([^"]*)"/gu)) {
    if (key !== undefined && value !== undefined) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

export function parseIcon(svg: string): ParsedIcon {
  const viewBox = svg.match(/viewBox="0 0 (\d+) (\d+)"/u);
  if (!viewBox || viewBox[1] !== viewBox[2]) throw new Error("Brand SVG must use a square 0 0 viewBox.");
  const layers: ParsedIcon["layers"] = { background: [], foreground: [], cutout: [] };
  for (const match of svg.matchAll(/<rect\s+([^>]+?)\/?>(?:<\/rect>)?/gu)) {
    if (match[1] === undefined) continue;
    const attribute = attributes(match[1]);
    const layer = attribute["data-layer"];
    if (layer !== "background" && layer !== "foreground" && layer !== "cutout") continue;
    const x = Number(attribute["x"]);
    const y = Number(attribute["y"]);
    const width = Number(attribute["width"]);
    const height = Number(attribute["height"]);
    if ([x, y, width, height].some((value) => !Number.isFinite(value) || value < 0)) throw new Error("Brand SVG contains an invalid rectangle.");
    layers[layer].push({ x, y, width, height, fill: attribute["fill"] });
  }
  if (layers.background.length !== 1 || layers.foreground.length === 0) throw new Error("Brand SVG must have one background and foreground rectangles.");
  return { size: Number(viewBox[1]), layers };
}

function color(fill: string | undefined): [number, number, number] {
  const parsed = /^#([\da-f]{6})$/iu.exec(fill ?? "");
  const hex = parsed?.[1];
  if (!hex) throw new Error(`Unsupported brand color: ${fill}`);
  const channel = (offset: number) => Number.parseInt(hex.slice(offset, offset + 2), 16);
  return [channel(0), channel(2), channel(4)];
}

function paint(png: PngImage, rectangle: IconRectangle, scale: number, rgba: [number, number, number, number]) {
  const startX = Math.round(rectangle.x * scale);
  const startY = Math.round(rectangle.y * scale);
  const endX = Math.round((rectangle.x + rectangle.width) * scale);
  const endY = Math.round((rectangle.y + rectangle.height) * scale);
  for (let y = startY; y < endY; y += 1) for (let x = startX; x < endX; x += 1) {
    const index = (y * png.width + x) * 4;
    png.data[index] = rgba[0];
    png.data[index + 1] = rgba[1];
    png.data[index + 2] = rgba[2];
    png.data[index + 3] = rgba[3];
  }
}

export function renderIcon(icon: ParsedIcon, target: RasterSpec) {
  const png = new PNG!({ width: target.size, height: target.size });
  const scale = target.size / icon.size;
  if (target.layers === "full" || target.layers === "background") {
    for (const rectangle of icon.layers.background) paint(png, rectangle, scale, [...color(rectangle.fill), 255]);
  }
  if (target.layers === "full" || target.layers === "foreground") {
    for (const rectangle of icon.layers.foreground) paint(png, rectangle, scale, [...color(rectangle.fill), 255]);
    for (const rectangle of icon.layers.cutout) paint(png, rectangle, scale, target.layers === "full" ? [...color(rectangle.fill), 255] : [0, 0, 0, 0]);
  }
  return PNG!.sync.write(png);
}

export function renderAndroidTileIcon(icon: ParsedIcon) {
  const rectanglePath = (rectangle: IconRectangle) => `M${rectangle.x},${rectangle.y}h${rectangle.width}v${rectangle.height}h-${rectangle.width}z`;
  const pathData = [...icon.layers.foreground, ...icon.layers.cutout].map(rectanglePath).join(" ");
  return Buffer.from(`<?xml version="1.0" encoding="utf-8"?>\n<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="24dp" android:height="24dp" android:viewportWidth="${icon.size}" android:viewportHeight="${icon.size}">\n  <path android:fillColor="#FFFFFFFF" android:fillType="evenOdd" android:pathData="${pathData}"/>\n</vector>\n`);
}

export async function generate({ check = false }: { check?: boolean } = {}) {
  const svg = await readFile(source, "utf8");
  const icon = parseIcon(svg);
  const mismatches = [];
  for (const target of targets) {
    const expected = target.kind === "svg" ? Buffer.from(svg) : target.kind === "android-vector" ? renderAndroidTileIcon(icon) : renderIcon(icon, target);
    const destination = path.join(root, target.file);
    if (check) {
      let currentBuffer;
      try { currentBuffer = await readFile(destination); } catch { mismatches.push(target.file); continue; }
      if (target.kind === "svg" || target.kind === "android-vector") {
        if (!currentBuffer.equals(expected)) mismatches.push(target.file);
        continue;
      }
      const current = PNG!.sync.read(currentBuffer);
      const rendered = PNG!.sync.read(expected);
      if (current.width !== rendered.width || current.height !== rendered.height || !current.data.equals(rendered.data)) mismatches.push(target.file);
    } else {
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, expected);
    }
  }
  if (mismatches.length) throw new Error(`Brand PNG assets are stale: ${mismatches.join(", ")}. Run npm run generate:brand-assets.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await generate({ check: process.argv.includes("--check") });
