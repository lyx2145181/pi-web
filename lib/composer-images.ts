import type { TextContent, UserMessage } from "@/lib/types";
import type { ChatDraftImage } from "@/lib/draft-store";
import { MAX_ATTACHED_IMAGE_BYTES, MAX_ATTACHED_IMAGES, isBase64ImageWithinLimits } from "@/lib/image-attachments";
import { inlineImageData } from "@/lib/image-content";

// Images attached in the composer: read for pi, kept in drafts, restored from a
// message being edited.

// Attached images go to pi as they are: pi resizes prompt images itself, following
// images.autoResize and the model's inputLimits.images.resize.
export interface AttachedImage {
  data: string;   // base64, no prefix
  mimeType: string;
  previewUrl: string; // object URL for display
}

export function readImageFile(file: Blob, mimeType: string): Promise<{ data: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      if (!data) {
        reject(new Error("Failed to read image"));
        return;
      }
      resolve({ data, mimeType });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

export function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

export function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(draftImageToAttachedImage);
}

export function canRestoreUserMessage(
  value: string,
  attachedImageCount: number,
  pendingImageCount: number,
): boolean {
  return !value.trim() && attachedImageCount === 0 && pendingImageCount === 0;
}

export function getUserMessageText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function getUserMessageDraftImages(message: UserMessage): ChatDraftImage[] {
  if (typeof message.content === "string") return [];
  return message.content.flatMap((block) => {
    if (block.type !== "image") return [];

    const image = inlineImageData(block);
    return image && isBase64ImageWithinLimits(image) ? [image] : [];
  });
}

// Only hydrate references issued by the upload route, never arbitrary URLs in history.
export function isUploadUrl(src: string): boolean {
  return /^\/api\/sessions\/[\w.-]+\/entries\/[\w.-]+\/user-image\?blockIndex=\d+$/.test(src);
}

export async function restoreHistoryUploads(message: UserMessage, signal: AbortSignal): Promise<UserMessage> {
  if (typeof message.content === "string") return message;
  const content = await Promise.all(message.content.map(async block => {
    if (block.type !== "image" || !("source" in block) || block.source.type !== "url" || typeof block.source.uploadBytes !== "number") return block;
    const { url, media_type: mime } = block.source;
    if (!url || !isUploadUrl(url) || !mime) throw new Error("Invalid image reference");
    const response = await fetch(url, { signal, mode: "same-origin", redirect: "error" });
    if (!response.ok || response.headers.get("Content-Type")?.split(";")[0] !== mime) throw new Error("Cannot restore image");
    const image = await readImageFile(await response.blob(), mime);
    if (!isBase64ImageWithinLimits(image)) throw new Error("Invalid attachment");
    return { type: "image" as const, ...image };
  }));
  return { ...message, content };
}

export function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

export interface DraftImageBatch {
  /** Reads still pending for this draft; the draft object itself is the identity. */
  pending: number;
}

export interface DraftImageFiles {
  files: File[];
  compact: boolean;
  draft: DraftImageBatch;
  attachedImages: () => readonly AttachedImage[];
  isCurrentDraft: (draft: DraftImageBatch) => boolean;
  appendImages: (images: AttachedImage[]) => void;
  read?: (file: Blob, mimeType: string) => Promise<{ data: string; mimeType: string }>;
  createPreviewUrl?: (file: Blob) => string;
}

/**
 * Reads image files for one draft and appends them only if that draft object
 * is still current. A read settling after a draft switch or unmount drops its
 * images and revokes their object URLs; its pending count belongs to the
 * captured draft object, never the current one.
 */
export async function processDraftImageFiles({
  files,
  compact,
  draft,
  attachedImages,
  isCurrentDraft,
  appendImages,
  read = readImageFile,
  createPreviewUrl = (file) => URL.createObjectURL(file),
}: DraftImageFiles): Promise<void> {
  if (compact) return;
  const remaining = Math.max(
    0,
    MAX_ATTACHED_IMAGES - attachedImages().length - draft.pending,
  );
  const imageFiles = files
    .filter((file) => file.type.startsWith("image/") && file.size <= MAX_ATTACHED_IMAGE_BYTES)
    .slice(0, remaining);
  if (!imageFiles.length) return;
  draft.pending += imageFiles.length;
  try {
    const results = await Promise.allSettled(imageFiles.map(async (file) => ({
      ...await read(file, file.type),
      previewUrl: createPreviewUrl(file),
    })));
    const loaded: AttachedImage[] = [];
    let failure: { reason: unknown } | null = null;
    for (const result of results) {
      if (result.status === "fulfilled") loaded.push(result.value);
      else if (!failure) failure = { reason: result.reason };
    }
    if (failure) {
      loaded.forEach(revokeImagePreview);
      throw failure.reason;
    }
    if (!isCurrentDraft(draft)) {
      loaded.forEach(revokeImagePreview);
      return;
    }
    const accepted = loaded.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - attachedImages().length));
    loaded.slice(accepted.length).forEach(revokeImagePreview);
    if (accepted.length) appendImages(accepted);
  } finally {
    draft.pending -= imageFiles.length;
  }
}

/** The attach button's pick: the chat's attach handler takes any file; without one they attach as images (#1101). */
export function attachPickedFiles(
  input: Pick<HTMLInputElement, "files" | "value">,
  onAttachFiles: ((files: File[]) => void) | undefined,
  processImageFiles: (files: File[]) => void,
): void {
  const files = Array.from(input.files ?? []);
  // Clearing the value lets the same file be picked again.
  input.value = "";
  if (onAttachFiles) onAttachFiles(files);
  else processImageFiles(files);
}
