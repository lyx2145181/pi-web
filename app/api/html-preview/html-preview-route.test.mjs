import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

const original = { password: process.env.PI_WEB_PASSWORD, agentDir: process.env.PI_CODING_AGENT_DIR };
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-html-preview-route-")));
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
test.after(() => {
  if (original.password === undefined) delete process.env.PI_WEB_PASSWORD;
  else process.env.PI_WEB_PASSWORD = original.password;
  if (original.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original.agentDir;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const files = await jiti.import("../files/[...path]/route.ts");
const preview = await jiti.import("./[token]/[...path]/route.ts");
const { proxy } = await jiti.import("../../../proxy.ts");
const { allowFileRoot } = await jiti.import("../../../lib/allowed-roots.ts");
const { HTML_PREVIEW_SANDBOX } = await jiti.import("../../../lib/html-preview-sandbox.ts");

const project = path.join(base, "project");
fs.mkdirSync(path.join(project, "site"), { recursive: true });
fs.writeFileSync(path.join(project, "site/index.html"), "<!doctype html><html><head><link rel=stylesheet href=style.css></head></html>");
fs.writeFileSync(path.join(project, "site/style.css"), "body{color:red}");
fs.writeFileSync(path.join(project, "site/pic.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><title>fixture</title></svg>");
fs.writeFileSync(path.join(project, ".env"), "SECRET=1");
fs.writeFileSync(path.join(base, "loose.html"), "<p>outside</p>");
allowFileRoot(project);

function segments(file) {
  return file.replace(/\\/g, "/").split("/").filter(Boolean);
}

async function grantUrl(file) {
  const response = await files.GET(new NextRequest("http://localhost/api/files/x?type=html-preview"), {
    params: Promise.resolve({ path: segments(file) }),
  });
  return { status: response.status, body: await response.json() };
}

function serve(url, init) {
  const [, , , token, ...rest] = new URL(url, "http://localhost").pathname.split("/");
  return preview.GET(new NextRequest(new URL(url, "http://localhost"), init), {
    params: Promise.resolve({ token, path: rest.map(decodeURIComponent) }),
  });
}

test("an HTML file in an allowed folder gets a page URL without the directory scope", async () => {
  const { status, body } = await grantUrl(path.join(project, "site/index.html"));
  assert.equal(status, 200);
  assert.match(body.url, /^\/api\/html-preview\/[A-Za-z0-9_-]+\/index\.html$/);
  assert.equal((await grantUrl(path.join(project, "site/style.css"))).status, 400);
  assert.equal((await grantUrl(path.join(base, "loose.html"))).status, 403);
});

test("only the page comes back, sandboxed and with the storage shim", async () => {
  const { body } = await grantUrl(path.join(project, "site/index.html"));
  const page = await serve(body.url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(page.headers.get("content-security-policy"), `sandbox ${HTML_PREVIEW_SANDBOX}`);
  assert.equal(HTML_PREVIEW_SANDBOX, "allow-scripts");
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.match(await page.text(), /^<!doctype html><html data-pi-l="1"><head data-pi-l="1"><script data-pi-web-polyfill="storage">[\s\S]*<script data-pi-web-polyfill="pick">[\s\S]*<link data-pi-l="1" rel=stylesheet href=style.css>/);
  assert.equal(fs.readFileSync(path.join(project, "site/index.html"), "utf8").includes("polyfill"), false);

  assert.equal((await serve(body.url)).status, 404);
});

test("fresh handoffs refuse other files, including existing siblings and range reads", async () => {
  for (const name of ["style.css", "pic.svg", ".env", "missing.css", "site"]) {
    const { body } = await grantUrl(path.join(project, "site/index.html"));
    const response = await serve(body.url.replace("index.html", name), { headers: { range: "bytes=0-3" } });
    assert.equal(response.status, 404, name);
    assert.equal(response.headers.get("content-security-policy"), "sandbox allow-scripts");
  }
  assert.equal((await serve("/api/html-preview/nope/index.html")).status, 404);
});

test("the lexical and canonical page must still agree when the handoff is taken", { skip: process.platform === "win32" }, async () => {
  const link = path.join(project, "site/current.html");
  fs.symlinkSync("index.html", link);
  const { body } = await grantUrl(link);
  assert.equal((await serve(body.url)).status, 200);
  const pending = await grantUrl(link);
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(base, "loose.html"), link);
  assert.equal((await grantUrl(link)).status, 403);
  assert.equal((await serve(pending.body.url)).status, 404);
});

test("the handoff cannot load a changed page", async () => {
  const file = path.join(project, "site/version.html");
  fs.writeFileSync(file, "<p>first</p>");
  const { body } = await grantUrl(file);
  fs.writeFileSync(file, "<p>second version</p>");
  assert.equal((await serve(body.url)).status, 404);
});

test("the proxy lets the sandboxed page's own requests through, Host check included", () => {
  process.env.PI_WEB_PASSWORD = "secret";
  try {
    const frameRequest = (url, init = {}) => new NextRequest(url, {
      ...init,
      headers: { host: new URL(url).host, "sec-fetch-site": "cross-site", origin: "null", ...init.headers },
    });
    // No cookie and cross-site, as the frame's module scripts and fetches arrive.
    assert.equal(proxy(frameRequest("http://localhost/api/html-preview/t/app.js")).status, 200);
    assert.equal(proxy(frameRequest("http://evil.example/api/html-preview/t/app.js")).status, 403);
    // Only reads: anything else, and any other route, goes through the usual checks.
    assert.equal(proxy(frameRequest("http://localhost/api/html-preview/t/x", { method: "POST" })).status, 403);
    assert.equal(proxy(frameRequest("http://localhost/api/files/x?type=read")).status, 403);
    assert.equal(proxy(new NextRequest("http://localhost/api/html-previewx/t", { headers: { host: "localhost" } })).status, 401);
  } finally {
    delete process.env.PI_WEB_PASSWORD;
  }
});
