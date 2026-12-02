import { readdir, readFile, stat } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const html = await readFile(resolve(root, "ui/dist/index.html"), "utf8");
const entry = html.match(/<script[^>]*src=["'](?:\.\/|\/)?(assets\/[^"']+\.js)["']/)?.[1];
if (!entry) throw Error("UI entry bundle is missing");
const content = await readFile(resolve(root, "ui/dist", entry));
const compressed = gzipSync(content).length;
// Keep tight ceilings so regressions in the entry or main App workbench chunk are caught early.
if (content.length > 700_000 || compressed > 220_000) {
  throw Error(`UI entry budget exceeded: ${content.length} raw / ${compressed} gzip bytes`);
}
const assetFiles = await readdir(resolve(root, "ui/dist/assets"));
const appChunk = assetFiles.find((name) => /^App-[^/]+\.js$/.test(name));
let appReport = null;
if (appChunk) {
  const appPath = resolve(root, "ui/dist/assets", appChunk);
  const appContent = await readFile(appPath);
  const appCompressed = gzipSync(appContent).length;
  if (appContent.length > 1_150_000 || appCompressed > 360_000) {
    throw Error(`UI App chunk budget exceeded: ${appContent.length} raw / ${appCompressed} gzip bytes`);
  }
  appReport = { chunk: `assets/${appChunk}`, bytes: (await stat(appPath)).size, gzipBytes: appCompressed };
}
let imageBytes = 0;
for (const name of assetFiles) {
  if (/\.(png|webp|jpe?g|svg)$/i.test(name)) {
    imageBytes += (await stat(resolve(root, "ui/dist/assets", name))).size;
  }
}
if (imageBytes > 4_300_000) {
  throw Error(`UI image asset budget exceeded: ${imageBytes} bytes`);
}
console.log(JSON.stringify({
  entry,
  bytes: (await stat(resolve(root, "ui/dist", entry))).size,
  gzipBytes: compressed,
  app: appReport,
  imageBytes,
}));
