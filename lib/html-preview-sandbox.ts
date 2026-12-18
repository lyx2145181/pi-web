// The HTML preview's sandbox, shared by the viewer's iframe and the preview
// route's `Content-Security-Policy: sandbox`. Never `allow-same-origin`: the
// page must not run in Pi Web's origin, where it could call every /api route.
// Preserve the original script-only iframe policy, including on direct loads.
export const HTML_PREVIEW_SANDBOX = "allow-scripts";

/** One handoff per document: `<prefix><token>/<basename>`. */
export const HTML_PREVIEW_PATH_PREFIX = "/api/html-preview/";
