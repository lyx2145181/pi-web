import fs from "fs";
import { NextRequest } from "next/server";
import path from "path";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "@/lib/file-access";
import { HTML_PREVIEW_MAX_BYTES } from "@/lib/file-types";
import { htmlPreviewCharset, htmlPreviewPage, previewIdentity, takeHtmlPreview, resolvePreviewEntry } from "@/lib/html-preview";
import { HTML_PREVIEW_SANDBOX } from "@/lib/html-preview-sandbox";

// Even a direct navigation must not run page scripts in Pi Web's origin.
const PREVIEW_HEADERS: Record<string, string> = {
  "Content-Security-Policy": `sandbox ${HTML_PREVIEW_SANDBOX}`,
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store, no-transform",
};

function notFound(): Response {
  return new Response("Not found", { status: 404, headers: PREVIEW_HEADERS });
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ token: string; path: string[] }> },
) {
  const { token, path: segments } = await params;
  const grant = takeHtmlPreview(token);
  if (!grant || segments.length !== 1 || segments[0] !== path.basename(grant.requestedFile)) return notFound();

  let bytes: Buffer;
  try {
    const roots = await getAllowedFileRoots();
    if (!isFilePathAllowed(grant.requestedFile, roots)
        || !isExistingFilePathAllowed(grant.requestedFile, roots)
        || fs.realpathSync(grant.requestedFile) !== grant.realFile
        || !resolvePreviewEntry(grant)) return notFound();

    const fd = fs.openSync(grant.realFile, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > HTML_PREVIEW_MAX_BYTES || previewIdentity(stat) !== grant.identity) return notFound();
      bytes = fs.readFileSync(fd);
      if (previewIdentity(fs.fstatSync(fd)) !== grant.identity) return notFound();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return notFound();
  }
  const body = htmlPreviewPage(bytes);
  const charset = htmlPreviewCharset(bytes);
  return new Response(new Uint8Array(body), {
    headers: {
      ...PREVIEW_HEADERS,
      "Content-Type": charset ? `text/html; charset=${charset}` : "text/html",
      "Content-Length": String(body.length),
    },
  });
}
