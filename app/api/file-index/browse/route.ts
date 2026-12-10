import { NextRequest, NextResponse } from "next/server";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed, isWindowsAbsolutePath } from "@/lib/file-access";
import { listAtPath, parseAtPath } from "@/lib/path-listing";

const MAX_PATH_LENGTH = 500;
const EMPTY_LISTING = { entries: [], truncated: false };
/** Mid-typing prefixes name no directory yet; without entries that is not an error. */
const UNLISTABLE_CODE = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);

// GET /api/file-index/browse?cwd=/abs/path&path=../other/src
// List names from one directory for the @ menu, under the same allow-list
// as /api/files. The cwd only anchors relative paths.
export async function GET(req: NextRequest) {
  const cwd = req.nextUrl.searchParams.get("cwd") ?? "";
  if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
    return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
  }
  const raw = req.nextUrl.searchParams.get("path") ?? "";
  if (!raw) {
    return NextResponse.json({ error: "path is required" }, { status: 400 });
  }
  // Refused rather than cut: a cut path lists another directory than typed.
  if (raw.length > MAX_PATH_LENGTH) {
    return NextResponse.json({ error: "path is too long" }, { status: 400 });
  }

  try {
    const atPath = parseAtPath(cwd, raw);
    if (!atPath) return NextResponse.json(EMPTY_LISTING);

    const roots = await getAllowedFileRoots();
    if (!isFilePathAllowed(atPath.directory, roots) || !isExistingFilePathAllowed(atPath.directory, roots)) {
      // Do not distinguish an unapproved directory from an incomplete prefix.
      return NextResponse.json(EMPTY_LISTING);
    }
    return NextResponse.json(await listAtPath(atPath));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (UNLISTABLE_CODE.has(code)) return NextResponse.json(EMPTY_LISTING);
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
