// The viewer's side of picking an element in the HTML preview. The page's
// frame runs `HTML_PREVIEW_PICK_SCRIPT` (lib/html-preview-pick.ts) and talks to
// the viewer with these messages; a pick becomes the same `@file:start-end`
// mention the Source view's line selection inserts. Kept free of server
// imports: the viewer bundles it.
import { getRelativeFilePath } from "./file-paths";
import { HTML_PREVIEW_PATH_PREFIX } from "./html-preview-sandbox";

/** Viewer → frame: answer with `PICK_READY` when the page can pick. */
export const PICK_HELLO = "pi-web/pick-hello";
/** Frame → viewer: the page carries the picker. */
export const PICK_READY = "pi-web/pick-ready";
/** Viewer → frame: `{ on }` turns picking on or off. */
export const PICK_SET = "pi-web/pick";
/** Frame → viewer: `{ lines, page, keep }` for a pick. */
export const PICK_DONE = "pi-web/picked";
/** Frame → viewer: Escape inside the page. */
export const PICK_CANCEL = "pi-web/pick-cancel";

/** The `start-end` (or `start`) a tagged element carries, as numbers. */
export function parsePickedLines(value: unknown): { startLine: number; endLine: number } | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,9})(?:-(\d{1,9}))?$/.exec(value);
  if (!match) return null;
  const startLine = Number(match[1]);
  const endLine = match[2] === undefined ? startLine : Number(match[2]);
  if (startLine < 1 || endLine < startLine) return null;
  return { startLine, endLine };
}

/** The iframe never supplies the mention path. Only the opened page can be picked. */
export function pickedPagePath(entryFile: string, entryUrl: string, pagePathname: unknown): string | null {
  if (pagePathname !== entryUrl || !entryUrl.startsWith(HTML_PREVIEW_PATH_PREFIX)) return null;
  if (!/\.html?$/i.test(entryFile) || /[\0-\x1f\x7f"]/.test(entryFile)) return null;
  return entryFile;
}

/** The picked page's path as the mention names it. */
export function pickedMentionPath(entryFile: string, entryUrl: string, pagePathname: unknown, cwd?: string): string | null {
  const page = pickedPagePath(entryFile, entryUrl, pagePathname);
  return page === null ? null : getRelativeFilePath(page, cwd);
}
