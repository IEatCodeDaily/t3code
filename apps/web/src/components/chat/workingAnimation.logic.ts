import {
  type WorkingAnimationCustomKind,
  type WorkingAnimationCustomSource,
} from "@t3tools/contracts/settings";

const MAX_CUSTOM_WORKING_ANIMATION_BYTES = 2 * 1024 * 1024;

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const SAFE_DATA_IMAGE_PATTERN =
  /^data:image\/(?:gif|png|jpeg|webp|apng|avif);base64,[A-Za-z0-9+/=]+$/i;
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/apng",
  "image/avif",
]);
const SUPPORTED_IMAGE_EXTENSIONS = /\.(?:gif|png|jpe?g|webp|apng|avif)$/i;

export function normalizeWorkingAnimationColor(value: string): string {
  const trimmed = value.trim();
  return HEX_COLOR_PATTERN.test(trimmed) ? trimmed.toLowerCase() : "";
}

export function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isSafeWorkingAnimationImageSrc(value: string): boolean {
  const trimmed = value.trim();
  return SAFE_DATA_IMAGE_PATTERN.test(trimmed) || isSafeHttpUrl(trimmed);
}

export function parseLottieAnimationData(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    if (
      !Array.isArray(candidate.layers) ||
      typeof candidate.fr !== "number" ||
      !Number.isFinite(candidate.fr) ||
      typeof candidate.w !== "number" ||
      !Number.isFinite(candidate.w) ||
      typeof candidate.h !== "number" ||
      !Number.isFinite(candidate.h)
    ) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export type CustomAnimationParseResult =
  | { readonly ok: true; readonly source: WorkingAnimationCustomSource }
  | {
      readonly ok: false;
      readonly error:
        | "too-large"
        | "unsupported-file"
        | "invalid-lottie"
        | "invalid-url"
        | "read-failed";
    };

export async function readCustomAnimationFile(file: File): Promise<CustomAnimationParseResult> {
  if (file.size > MAX_CUSTOM_WORKING_ANIMATION_BYTES) {
    return { ok: false, error: "too-large" };
  }

  const isJson =
    file.type === "application/json" ||
    file.type === "text/json" ||
    file.name.toLowerCase().endsWith(".json");

  if (isJson) {
    try {
      const text = await file.text();
      if (!parseLottieAnimationData(text)) {
        return { ok: false, error: "invalid-lottie" };
      }
      return {
        ok: true,
        source: {
          kind: "lottie",
          data: text,
          label: file.name,
        },
      };
    } catch {
      return { ok: false, error: "read-failed" };
    }
  }

  const isSupportedImage =
    SUPPORTED_IMAGE_MIME_TYPES.has(file.type.toLowerCase()) ||
    SUPPORTED_IMAGE_EXTENSIONS.test(file.name);

  if (!isSupportedImage) {
    return { ok: false, error: "unsupported-file" };
  }

  return new Promise<CustomAnimationParseResult>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      if (!isSafeWorkingAnimationImageSrc(result)) {
        resolve({ ok: false, error: "unsupported-file" });
        return;
      }
      resolve({
        ok: true,
        source: {
          kind: "image",
          data: result,
          label: file.name,
        },
      });
    };
    reader.onerror = () => resolve({ ok: false, error: "read-failed" });
    reader.readAsDataURL(file);
  });
}

export function parseCustomAnimationUrl(
  rawInput: string,
  preferredKind?: WorkingAnimationCustomKind,
): CustomAnimationParseResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: "invalid-url" };
  }

  if (trimmed.startsWith("{")) {
    if (!parseLottieAnimationData(trimmed)) {
      return { ok: false, error: "invalid-lottie" };
    }
    return {
      ok: true,
      source: {
        kind: "lottie",
        data: trimmed,
        label: "animation.json",
      },
    };
  }

  if (!isSafeHttpUrl(trimmed)) {
    return { ok: false, error: "invalid-url" };
  }

  let pathname = "";
  let label = trimmed;
  try {
    const url = new URL(trimmed);
    pathname = url.pathname.toLowerCase();
    const lastSegment = url.pathname.split("/").filter(Boolean).at(-1);
    label = lastSegment ? decodeURIComponent(lastSegment) : url.hostname;
  } catch {
    return { ok: false, error: "invalid-url" };
  }

  const kind: WorkingAnimationCustomKind =
    preferredKind ?? (pathname.endsWith(".json") ? "lottie" : "image");

  return {
    ok: true,
    source: {
      kind,
      data: trimmed,
      label,
    },
  };
}
