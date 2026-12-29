import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

// The home page is static files with no build, so nothing else notices a
// download link to a zip the release no longer has, an asset that is not
// there, or a line left untranslated.
const siteDir = dirname(fileURLToPath(import.meta.url));
const root = join(siteDir, "..");
const html = readFileSync(join(siteDir, "index.html"), "utf8");
const script = readFileSync(join(siteDir, "main.js"), "utf8");

test("static and generated download URLs target the upstream release's desktop archives", () => {
  const prefix = "https://github.com/agegr/pi-web/releases/latest/download/";
  const expected = new Map();
  for (const os of ["macos", "windows"]) {
    const build = readFileSync(join(root, "packaging", os, "build-app.sh"), "utf8");
    const output = build.match(/^zip="\$out\/([^"\n]+)"$/m)?.[1];
    assert.ok(output?.includes("$arch"), `${os} must name its archive by architecture`);
    for (const arch of ["arm64", "x64"]) {
      const key = `${os}-${arch}`;
      const archive = output.replace("$arch", arch);
      assert.equal(archive, `Pi-Web-${key}.zip`);
      expected.set(key, prefix + archive);
    }
  }

  const links = [...html.matchAll(/data-zip="([^"]+)" href="([^"]+)"/g)]
    .map(([, key, href]) => [key, href]);
  assert.deepEqual(links.sort(), [...expected].sort());
  const repo = script.match(/^const REPO = .+;$/m)?.[0];
  const zipUrl = script.match(/^const ZIP_URL = .+;$/m)?.[0];
  assert.ok(repo && zipUrl, "the page defines its download URL generator");
  const generateUrl = runInNewContext(`${repo}\n${zipUrl}\nZIP_URL`);
  for (const [key, href] of expected) assert.equal(generateUrl(key), href);
});

test("every local file the page links to exists", () => {
  const missing = [];
  for (const [, ref] of html.matchAll(/(?:href|src|srcset)="([^"#][^"]*)"/g)) {
    if (/^[a-z]+:/i.test(ref) || ref === "./") continue;
    // Upstream deploys the demo's static export beside the home page.
    if (ref === "demo/" || ref.startsWith("demo/?")) continue;
    if (!existsSync(join(siteDir, ref))) missing.push(ref);
  }
  assert.deepEqual(missing, []);
});

test("every line of the page has a Chinese translation", () => {
  const zhBlock = script.slice(script.indexOf("  zh: {"), script.indexOf("\n  },\n};"));
  const translated = new Set([...zhBlock.matchAll(/^\s+"?([\w.]+)"?:/gm)].map(([, key]) => key));
  const keys = [...html.matchAll(/data-i18n(?:-html)?="([^"]+)"/g)].map(([, key]) => key);
  assert.ok(keys.length > 20);
  assert.deepEqual(keys.filter((key) => !translated.has(key)), []);
});

test("the page imports the generated standalone scene and calls its exported mount", () => {
  const sceneDir = join(siteDir, "scene");
  const manifest = JSON.parse(readFileSync(join(sceneDir, "package.json"), "utf8"));
  assert.equal(manifest.scripts.build, "node build.mjs");
  const build = readFileSync(join(sceneDir, "build.mjs"), "utf8");
  assert.match(build, /\bbundle: true/);
  assert.match(build, /\bformat: "esm"/);
  const entry = build.match(/\bentryPoints: \["([^"]+)"\]/)?.[1];
  const bundle = build.match(/\boutfile: "dist\/([^"/]+)"/)?.[1];
  assert.ok(entry && bundle, "the scene build declares its entry and output");
  assert.ok(script.includes(`const { mount } = await import("./${bundle}")`));
  assert.match(readFileSync(join(sceneDir, entry), "utf8"), /^export function mount\(/m);
});

test("this fork keeps ordinary CI without upstream publishing workflows", () => {
  assert.match(html, /<script\b[^>]*\bsrc="(?:\.\/)?main\.js"/);
  assert.ok(existsSync(join(root, ".github", "workflows", "ci.yml")));
  for (const workflow of ["site-pages.yml", "demo-pages.yml", "macos-app.yml", "windows-app.yml", "publish.yml"]) {
    assert.equal(existsSync(join(root, ".github", "workflows", workflow)), false, workflow);
  }
});
