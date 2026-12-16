import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import QRCode from "qrcode";
import { value } from "./fixture-desktop.mts";
import { createPeer } from "./fixture-mobile.mts";

const peer = createPeer();
const host = "127.0.0.1";
const port = 34971;
const endpoint = host + ":" + port;
const png = await QRCode.toDataURL(value, { errorCorrectionLevel: "H", margin: 5, width: 900 });
const encoded = png.split(",")[1];
if (!encoded) throw new Error("Missing QR fixture data");
await mkdir("output", { recursive: true });
await writeFile("output/synthetic.png", Buffer.from(encoded, "base64"));

const server = createServer(async (request, response) => {
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Cache-Control", "no-store");
  const reject = (status: number) => response.writeHead(status).end("{}");
  if (request.headers.host !== endpoint || request.headers.origin || request.headers.cookie ||
      !request.url?.startsWith("/api/v1/") || !request.method) {
    reject(403);
    return;
  }
  try {
    const headers = new Headers();
    for (const key of ["authorization", "x-qr-role", "x-qr-pair-attempt"]) {
      const header = request.headers[key];
      if (typeof header === "string") headers.set(key, header);
    }
    request.setEncoding("utf8");
    let text = "";
    for await (const part of request) {
      if (typeof part !== "string" || text.length + part.length > 4096) {
        reject(413);
        return;
      }
      text += part;
    }
    const data: unknown = text ? JSON.parse(text) : {};
    const start = peer.steps.length;
    const reply = await peer.handle(request.method, request.url, data, headers);
    response.writeHead(reply.status).end(await reply.text());
    // Never print headers, scanned content, device labels or request bodies.
    console.log(reply.status, ...peer.steps.slice(start));
  } catch {
    reject(400);
    console.error("Fixture rejected request");
  }
});
server.on("error", () => {
  console.error("Could not bind isolated loopback fixture.");
  process.exitCode = 1;
});
server.listen(port, host, () => console.log("Fixture ready at http://" + endpoint));
