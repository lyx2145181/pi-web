import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { showSidebarFiles } from "./sidebar.mjs";

// A real sibling in the project, not part of the standalone document.
export const filePanelStylesheet = "body { background-color: rgb(1, 2, 3); }";

export const filePanelFixture = `<!doctype html><html><head><style>body { background-color: rgb(240, 245, 250); }</style><script>
localStorage.setItem("number", 42);
sessionStorage.setItem("flag", true);
localStorage.setItem("remove", "gone");
localStorage.removeItem("remove");
localStorage.named = "property value";
const named = localStorage.getItem("named");
delete localStorage.named;
document.documentElement.setAttribute("data-storage-result", JSON.stringify({
  local: localStorage.getItem("number"),
  session: sessionStorage.getItem("flag"),
  separate: sessionStorage.getItem("number"),
  removed: localStorage.getItem("remove"),
  length: localStorage.length,
  key: localStorage.key(0),
  named,
  origin: self.origin
}));
</script></head><body style="margin:20px;min-height:2400px">
<label>Notes <input id="notes"></label>
<label>Filter <select id="filter"><option>All</option><option>Pending</option></select></label>
<p>HTML preview state must survive layout changes.</p>
<a id="stylesheet" href="preview.css">Stylesheet</a>
<script>window.previewInstance = Math.random();</script></body></html>`;

// Over 256 KB: the source view loads its first chunk, while the preview loads
// the whole page from the preview route. The first script precedes any explicit head.
export const largeStorageFixture = `<!doctype html><!-- <head> in a comment --><html lang="en">
<script>
localStorage.setItem("large", "ready");
sessionStorage.named = "separate";
document.documentElement.dataset.largeStorage = JSON.stringify({
  value: localStorage.getItem("large"),
  session: sessionStorage.getItem("named"),
  mode: document.compatMode
});
</script><body><!--${"x".repeat(300 * 1024)}--><p>Large HTML preview ready</p></body></html>`;

// Use the browser-resolved fixture link without navigating the frame. A
// deliberate 404 should not require suppressing any page console errors.
async function expectSiblingDenied(page, frame, selector, name) {
  const href = await frame.locator(selector).evaluate(el => el.href);
  assert.ok(href === new URL(name, frame.url()).href, "the link resolves beside the open document");
  const url = new URL(href);
  assert.equal(url.origin, new URL(page.url()).origin);
  assert.match(url.pathname, /^\/api\/html-preview\/[^/]+\/[^/]+$/);
  assert.equal(url.pathname.split("/").at(-1), name);
  const response = await page.request.get(href, { maxRedirects: 0 });
  try {
    assert.equal(response.status(), 404, `${name} is outside the single-page handoff`);
    assert.equal(response.headers()["content-security-policy"], "sandbox allow-scripts");
  } finally {
    await response.dispose();
  }
}

export async function checkFilePanel(page, filePath) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const hostStorage = () => page.evaluate(() => [
    localStorage.getItem("number"), sessionStorage.getItem("flag"), localStorage.getItem("ephemeral"),
  ]);
  const before = await hostStorage();
  // The explorer lives in the sidebar's files: below the sessions, or its tab.
  await showSidebarFiles(page);
  // The DOM title normalizes Windows paths to forward slashes
  // (lib/file-paths.ts normalizeFilePathSlashes), so match in that form.
  await page.getByTitle(filePath.replace(/\\/g, "/"), { exact: true }).click();
  const panel = page.locator("#file-panel");
  const iframe = panel.locator("iframe:visible");
  await iframe.waitFor();
  let frame = await (await iframe.elementHandle()).contentFrame();
  await frame.locator("#notes").waitFor();
  assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts");
  const initialSrc = await iframe.getAttribute("src");
  assert.match(initialSrc, /^\/api\/html-preview\/[^/]+\/preview\.html$/);
  await expectSiblingDenied(page, frame, "#stylesheet", "preview.css");
  assert.equal(
    await frame.evaluate(() => getComputedStyle(document.body).backgroundColor),
    "rgb(240, 245, 250)",
    "standalone styles still render",
  );
  assert.deepEqual(JSON.parse(await frame.locator("html").getAttribute("data-storage-result")), {
    local: "42", session: "true", separate: null, removed: null, length: 1, key: "number",
    named: "property value", origin: "null",
  }, "the preview's first script can use both isolated storage objects in an opaque origin");
  await frame.evaluate(() => localStorage.setItem("ephemeral", "preview only"));
  await panel.getByRole("button", { name: "Source", exact: true }).click();
  assert.deepEqual(await hostStorage(), before, "preview storage never changes the host stores");
  const source = await panel.locator(".file-viewer-content:visible").innerText();
  assert.ok(source.includes('localStorage.setItem("number", 42)'));
  assert.ok(!source.includes("data-pi-web-polyfill"), "the source view must remain unchanged");
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  await iframe.waitFor();
  frame = await (await iframe.elementHandle()).contentFrame();
  await frame.locator("#notes").waitFor();
  const nextSrc = await iframe.getAttribute("src");
  assert.match(nextSrc, /^\/api\/html-preview\/[^/]+\/preview\.html$/);
  assert.ok(nextSrc !== initialSrc, "Source → Preview issues a new single-use ticket");
  assert.equal(await frame.evaluate(() => localStorage.getItem("ephemeral")), null, "a remounted preview gets fresh in-memory storage");
  await frame.locator("#notes").fill("Keep this note");
  await frame.locator("#filter").selectOption({ label: "Pending" });
  await frame.evaluate(() => scrollTo(0, 120));
  const instance = await frame.evaluate(() => window.previewInstance);
  const width = () => panel.evaluate(async el => {
    await new Promise(requestAnimationFrame);
    await Promise.all(el.getAnimations().map(animation => animation.finished.catch(() => {})));
    return el.getBoundingClientRect().width;
  });
  const storedWidths = () => page.evaluate(() => [
    localStorage.getItem("pi-sidebar-width"), localStorage.getItem("pi-right-panel-width"),
  ]);
  const toggle = panel.getByRole("button", { name: "Expand file panel", exact: true });
  if (page.viewportSize().width <= 640) {
    assert.equal(await toggle.isVisible(), false, "Mobile already uses full width");
  } else {
    // Include a manually resized split in the round trip.
    const separator = page.locator('[data-resize-handle="right-panel"]');
    if (await separator.isVisible()) await separator.press("ArrowLeft");
    const originalWidth = await width();
    const originalStored = await storedWidths();
    const sessionInfo = page.getByRole("button", { name: "Session info", exact: true });
    const sessionPopover = page.locator(".session-info-popover");
    for (let i = 0; i < 2; i++) {
      await sessionInfo.click();
      await sessionPopover.waitFor();
      await toggle.click();
      assert.equal(await sessionPopover.count(), 0, "Full-width mode dismisses inert top-bar menus");
      assert.equal(await panel.getByRole("button", { name: "Restore file panel width", exact: true }).getAttribute("aria-pressed"), "true");
      assert.equal(Math.round(await width()), page.viewportSize().width);
      assert.equal(await page.locator("#session-sidebar").evaluate(el => el.inert), true);
      assert.equal(await frame.evaluate(() => window.previewInstance), instance);
      assert.equal(await frame.evaluate(() => scrollY), 120);
      assert.equal(await frame.locator("#notes").inputValue(), "Keep this note");
      assert.equal(await frame.locator("#filter").inputValue(), "Pending");
      await panel.getByRole("button", { name: "Restore file panel width", exact: true }).press("Enter");
      assert.equal(await width(), originalWidth);
      assert.deepEqual(await storedWidths(), originalStored);
      assert.equal(await page.locator("#session-sidebar").evaluate(el => el.inert), false);
    }
    await toggle.click();
    await panel.getByRole("button", { name: "Hide file panel", exact: true }).click();
    await page.getByRole("button", { name: "Show file panel", exact: true }).click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false", "Reopening returns to the split layout");
    assert.equal(await width(), originalWidth);
    assert.equal(await frame.evaluate(() => window.previewInstance), instance);
  }
  await panel.getByRole("button", { name: "Hide file panel", exact: true }).click();
  console.log(`PASS: file panel width and preview state at ${page.viewportSize().width}px`);
}

export async function checkLargeHtmlStorage(page, filePath) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await showSidebarFiles(page);
  const served = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.startsWith("/api/html-preview/") && url.pathname.endsWith("/large-storage.html");
  });
  await page.getByTitle(filePath.replace(/\\/g, "/"), { exact: true }).click();
  assert.equal((await served).status(), 200);
  const panel = page.locator("#file-panel");
  const iframe = panel.locator('iframe[src*="/api/html-preview/"]:visible');
  await iframe.waitFor();
  const frame = await (await iframe.elementHandle()).contentFrame();
  await frame.getByText("Large HTML preview ready", { exact: true }).waitFor();
  assert.deepEqual(JSON.parse(await frame.locator("html").getAttribute("data-large-storage")), {
    value: "ready", session: "separate", mode: "CSS1Compat",
  });
  await panel.getByRole("button", { name: "Hide file panel", exact: true }).click();
  console.log(`PASS: full-file sandboxed HTML storage preview at ${page.viewportSize().width}px`);
}

// Picking an element in the preview (lib/html-preview-pick.ts). Line numbers
// below are this page's: keep them in step when editing it.
export const elementPickFixture = `<!doctype html>
<html>
<head>
  <title>Pick test</title>
</head>
<body>
  <!-- <div class="card">commented out</div> -->
  <div class="card" id="first" style="padding:12px">
    <p id="p1">First card</p>
    <button id="press" onclick="document.title='clicked'">Press</button>
  </div>
  <p id="loose">loose
  <div id="mount"></div>
  <a id="link" href="pick-other.html">other</a>
  <script>
    var made = document.createElement("button");
    made.id = "made"; made.textContent = "Made by a script";
    document.getElementById("mount").appendChild(made);
    window.sawLineAttributes = document.querySelectorAll("[data-pi-l]").length;
  </script>
</body>
</html>
`;

export const elementPickOtherFixture = `<!doctype html>
<html><body>
<h1 id="other">Other page</h1>
</body></html>
`;

export async function checkElementPick(page, filePath) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  await showSidebarFiles(page);
  await page.getByTitle(filePath.replace(/\\/g, "/"), { exact: true }).click();
  const panel = page.locator("#file-panel");
  const iframe = panel.locator('iframe[src*="/api/html-preview/"]:visible');
  await iframe.waitFor();
  const frame = await (await iframe.elementHandle()).contentFrame();
  await frame.locator("#first").waitFor();
  assert.equal(await frame.evaluate(() => window.sawLineAttributes), 0, "the page's scripts never see the line attributes");
  assert.equal(await frame.evaluate(() => document.querySelectorAll("[data-pi-l]").length), 0);

  const pick = panel.getByRole("button", { name: "Pick an element", exact: true });
  const composer = page.locator(".chat-input-textarea");
  const pressed = () => pick.getAttribute("aria-pressed");
  const startPicking = async () => {
    await pick.click();
    assert.equal(await pressed(), "true");
    // The frame arms asynchronously after the toolbar changes state.
    await frame.locator("pi-web-pick").waitFor({ state: "visible" });
  };
  // A pick reaches the composer through a message from the frame, a task after the click.
  const expectComposer = async (value, message) => {
    await page.waitForFunction((expected) => document.querySelector(".chat-input-textarea")?.value === expected, value, { timeout: 5_000 })
      .catch(() => {});
    assert.equal(await composer.inputValue(), value, message);
  };
  await composer.fill("");
  await startPicking();

  if (page.viewportSize().width <= 640) {
    // A phone has no hover: a tap picks, and the panel gives way to the chat.
    await frame.locator("#p1").click();
    await expectComposer("pick.html:9 ");
    await pick.waitFor({ state: "hidden" });
    await composer.waitFor({ state: "visible" });
    await composer.fill("");
    console.log(`PASS: HTML preview element pick at ${page.viewportSize().width}px`);
    return;
  }

  await frame.locator("#press").click();
  assert.equal(await frame.evaluate(() => document.title), "Pick test", "the page never sees a click while picking");
  await expectComposer("pick.html:10 ");
  await composer.waitFor({ state: "visible" });
  assert.equal(await pressed(), "false", "one pick ends picking");

  await composer.fill("");
  await startPicking();
  await frame.locator("#made").click();
  await expectComposer("pick.html:13 ", "a script-made element names its nearest tagged ancestor");

  await composer.fill("");
  await startPicking();
  await frame.locator("#p1").click({ modifiers: ["Shift"] });
  await expectComposer("pick.html:9 ");
  assert.equal(await pressed(), "true", "Shift keeps picking");
  await frame.locator("#first").click({ position: { x: 3, y: 3 } });
  await expectComposer("pick.html:9 pick.html:8-11 ");
  assert.equal(await pressed(), "false");

  await composer.fill("");
  await startPicking();
  await frame.locator("#loose").click();
  await expectComposer("pick.html:12 ", "an implied end tag ends on the element's own line");

  // Escape in the page and in Pi Web both leave picking.
  await startPicking();
  await frame.locator("body").press("Escape");
  await page.waitForFunction(() => document.querySelector('#file-panel [aria-label="Pick an element"]')?.getAttribute("aria-pressed") === "false");
  await startPicking();
  await page.locator("body").press("Escape");
  assert.equal(await pressed(), "false");

  // Picking an ordinary link quotes its own line. It must not navigate
  // the iframe, switch the host tab or grant access to the linked page.
  const hostUrl = page.url();
  const frameUrl = frame.url();
  await expectSiblingDenied(page, frame, "#link", "pick-other.html");
  await composer.fill("");
  await startPicking();
  await frame.locator("#link").click();
  await expectComposer("pick.html:14 ");
  assert.ok(frame.url() === frameUrl && page.url() === hostUrl, "picking keeps both documents in place");
  assert.equal(await frame.locator("#first").isVisible(), true);
  assert.equal(await pressed(), "false");
  await composer.fill("");

  await panel.getByRole("button", { name: "Source", exact: true }).click();
  // The key goes a frame after the click, with the preview's address: a count
  // taken at once could still find it.
  await pick.waitFor({ state: "detached" });
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  await pick.waitFor({ state: "visible" });
  assert.equal(await pressed(), "false", "the remounted page completes a fresh picker handshake");
  await panel.getByRole("button", { name: "Hide file panel", exact: true }).click();
  console.log(`PASS: HTML preview element pick at ${page.viewportSize().width}px`);
}

// Issue #2380: a Markdown preview lists its headings and jumps to the one chosen.
export async function checkMarkdownContents({ browser, base, project, sessionId, artifacts }) {
  const filler = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}.\n`).join("\n");
  const file = join(project, "contents.md");
  writeFileSync(file, [
    "# Guide", filler, "## Setup", filler, "```sh\n# not a heading\n```", "### With `npm` and $x^2$", filler,
    "## Setup", filler, "<details><summary>More</summary>\n\n### Folded\n\nHidden text.\n\n</details>", filler,
  ].join("\n\n"));
  writeFileSync(join(project, "contents-short.md"), "# One\n\n## Two\n");
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 800 }, locale: "en-US" });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    try {
      const openFile = async (path) => {
        const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
        if (await showSidebar.isVisible()) await showSidebar.click();
        await showSidebarFiles(page);
        await page.getByTitle(path.replace(/\\/g, "/"), { exact: true }).click();
      };
      await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
      await page.locator(".chat-input-textarea").waitFor();
      await openFile(file);
      const panel = page.locator("#file-panel");
      const contents = panel.getByRole("button", { name: "Table of contents", exact: true });
      const list = page.getByRole("menu", { name: "Table of contents" });
      const top = (heading) => heading.evaluate((el) => (
        el.getBoundingClientRect().top - el.closest(".file-viewer-content").getBoundingClientRect().top
      ));
      await contents.click();
      await panel.locator("h3 .katex").waitFor();
      assert.deepEqual(await list.getByRole("menuitem").allInnerTexts(), ["Guide", "Setup", "With npm and x2", "Setup", "Folded"]);
      const indents = await list.getByRole("menuitem").evaluateAll((items) => items.map((el) => parseFloat(getComputedStyle(el).paddingInlineStart)));
      assert.ok(indents[0] < indents[1] && indents[1] < indents[2] && indents[1] === indents[3], `Indents by level: ${indents}`);
      await page.waitForTimeout(400); // The opening motion.
      await page.screenshot({ path: join(artifacts, `markdown-contents-${width}.png`) });

      // The second of two headings with one name.
      await list.getByRole("menuitem", { name: "Setup", exact: true }).last().click();
      await list.waitFor({ state: "detached" });
      const second = panel.locator('[data-heading-anchor="setup-1"]');
      assert.ok(Math.abs(await top(second)) < 40, `The chosen heading is at the top: ${await top(second)}`);

      await contents.click();
      await list.getByRole("menuitem", { name: "Folded" }).click();
      await panel.getByText("Hidden text.").waitFor({ state: "visible" });

      await contents.click();
      await list.waitFor();
      await page.keyboard.press("Escape");
      await list.waitFor({ state: "detached" });
      assert.equal(await contents.evaluate((el) => el === document.activeElement), true, "Escape gives focus back to the button");
      await panel.getByRole("button", { name: "Source", exact: true }).click();
      assert.equal(await contents.count(), 0, "The source view has no contents");
      await panel.getByRole("button", { name: "Hide file panel", exact: true }).click();
      await openFile(join(project, "contents-short.md"));
      await panel.getByRole("heading", { name: "Two" }).waitFor();
      assert.equal(await contents.count(), 0, "Two headings need no contents");
    } finally {
      await context.close();
    }
  }
  console.log("PASS: a Markdown preview's table of contents");
}
