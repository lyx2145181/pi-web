import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const dir = mkdtempSync(join(tmpdir(), "update-feed-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the file beside a zip names its version, release URL and sha256", () => {
  const zip = join(dir, "Pi-Web-macos-arm64.zip");
  writeFileSync(zip, "abc");
  execFileSync(process.execPath, [join(root, "packaging/update-feed.mjs"), zip, "1.2.3"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "Pi-Web-macos-arm64.json"), "utf8")), {
    version: "1.2.3",
    url: "https://github.com/agegr/pi-web/releases/download/v1.2.3/Pi-Web-macos-arm64.zip",
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  });
});

// This fork builds locally without release workflows. Check the actual feed
// files produced for all four archive names against the launchers' URLs.
test("each app asks for the feed its build produces", () => {
  const asks = {
    macos: ["packaging/macos/launcher/updater.swift", 'releases/latest/download/Pi-Web-macos-\\(appArch).json"'],
    windows: ["packaging/windows/launcher/Support.cs", 'releases/latest/download/Pi-Web-windows-" + Arch + ".json"'],
  };
  for (const [os, [source, url]] of Object.entries(asks)) {
    assert.ok(read(source).includes(`https://github.com/agegr/pi-web/${url}`), source);
    const build = read(`packaging/${os}/build-app.sh`);
    assert.ok(build.includes(`zip="$out/Pi-Web-${os}-$arch.zip"`));
    assert.match(build, /update-feed\.mjs" "\$zip" "\$version"/);
    for (const arch of ["arm64", "x64"]) {
      const name = `Pi-Web-${os}-${arch}`;
      const zip = join(dir, `${name}.zip`);
      writeFileSync(zip, name);
      execFileSync(process.execPath, [join(root, "packaging/update-feed.mjs"), zip, "1.2.3"]);
      const feed = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
      assert.equal(feed.url, `https://github.com/agegr/pi-web/releases/download/v1.2.3/${name}.zip`);
    }
  }
});
