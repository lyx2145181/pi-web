import assert from "node:assert/strict";

export async function checkBranchPanelTouchEdge({ browser, base, sessionId, lastAnswer }) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    locale: "en-US", reducedMotion: "reduce",
  });
  try {
    const page = await context.newPage();
    const writes = [];
    const operation = (request) => {
      if (request.method() !== "POST" || !request.url().endsWith(`/api/agent/${sessionId}`)) return;
      const body = request.postDataJSON();
      if (body?.type === "branch_action" && ["mark", "create"].includes(body.action?.kind)) return body.action.kind;
    };
    await page.route(`**/api/agent/${sessionId}`, (route) => {
      const kind = operation(route.request());
      if (!kind) return route.continue();
      writes.push(kind);
      // Observe the actual write request without mutating the shared history fixture.
      return route.fulfill({ json: { success: false, error: "Branch panel touch fixture" } });
    });
    await page.goto(`${base}/?session=${sessionId}`, { waitUntil: "domcontentloaded" });
    await page.getByText(lastAnswer, { exact: true }).waitFor();
    const openPanel = async () => {
      await page.locator("[data-mobile-toolbar-more]").tap();
      await page.locator('[data-top-panel-button="branches"]:visible').tap();
    };
    const panel = page.locator(".branch-panel");
    const pin = panel.locator(".bp-panel-pin");
    const rowAtEdge = () => panel.evaluate(async (element) => {
      const chat = document.querySelector("[data-chat-scroll]");
      const edge = element.getBoundingClientRect();
      const row = [...chat.querySelectorAll(".branch-answer-actions")].reverse().find((row) => {
        const r = row.getBoundingClientRect();
        return row.querySelectorAll("button:enabled").length === 2 && r.width > 0
          && r.bottom <= edge.bottom + 6 && r.top > chat.getBoundingClientRect().top;
      });
      if (!row) throw Error("No transcript action row can be placed at the panel edge");
      // Make only the trailing six pixels of both actions peek out below the panel.
      chat.scrollTop += row.getBoundingClientRect().bottom - edge.bottom - 6;
      await new Promise(requestAnimationFrame);
      const actions = [...row.querySelectorAll("button")].map((button) => {
        const r = button.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = edge.bottom + 2;
        if (r.top >= edge.bottom || !button.contains(document.elementFromPoint(x, y))) {
          throw Error("The touch does not hit a partly covered action");
        }
        return { x, y, name: button.textContent.trim() };
      });
      return { actions, entryId: row.closest("[data-entry-id]").dataset.entryId };
    });
    const tapEdge = async (point, pinned) => {
      const before = writes.length;
      await page.touchscreen.tap(point.x, point.y);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(writes.slice(before), [], `${point.name}: the ${pinned ? "pinned" : "unpinned"} panel edge must not write`);
    };
    await openPanel();
    await pin.tap();
    const pinned = await rowAtEdge();
    for (const point of pinned.actions) await tapEdge(point, true);
    assert.equal(await pin.getAttribute("aria-pressed"), "true");
    await pin.tap();
    for (const [index, kind] of ["mark", "create"].entries()) {
      if (index > 0) await openPanel();
      const { actions, entryId } = await rowAtEdge();
      const point = actions[index];
      await tapEdge(point, false);
      await panel.waitFor({ state: "hidden" });
      const button = page.locator(`[data-entry-id="${entryId}"] .branch-answer-actions`)
        .getByRole("button", { name: point.name, exact: true });
      // Test keyboard activation immediately after the blocked touch, not after another pointerdown.
      for (const activate of [() => button.press("Enter"), () => button.tap()]) {
        const before = writes.length;
        const response = page.waitForResponse((response) => operation(response.request()) === kind);
        await activate();
        await response;
        assert.deepEqual(writes.slice(before), [kind]);
      }
    }
    console.log("PASS: touch edge blocks mark and fork; both work uncovered by touch and keyboard");
  } finally {
    await context.close();
  }
}
