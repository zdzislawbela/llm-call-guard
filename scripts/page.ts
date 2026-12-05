// npm run page: builds the browser demo (the compiled library copied next to it) and serves it on localhost.
// npm run page:build only builds, for Vercel. The page is static: no server function, no API key, no model call.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const root = new URL("../", import.meta.url).pathname;
const demo = join(root, "demo");
const lib = join(demo, "lib");
rmSync(lib, { recursive: true, force: true });
mkdirSync(lib);
for (const f of readdirSync(join(root, "dist"))) if (f.endsWith(".js")) cpSync(join(root, "dist", f), join(lib, f));
if (process.argv.includes("--build")) process.exit(0);

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
const port = Number(process.env.PORT ?? 5174);
createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
  let file = join(demo, path);
  try {
    if (statSync(file).isDirectory()) file = join(file, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  } catch {
    res.writeHead(404).end("Not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`Demo page on http://localhost:${port}`));
