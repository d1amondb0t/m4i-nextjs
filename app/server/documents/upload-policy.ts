export const ACCEPTED_EXTENSIONS = ["pdf", "txt", "md"] as const;

export type AcceptedExtension = (typeof ACCEPTED_EXTENSIONS)[number];

export const MAX_DOCUMENT_COUNT = 10;
export const MAX_DOCUMENT_SIZE_MB = 100;
export const MAX_DOCUMENT_SIZE_BYTES = MAX_DOCUMENT_SIZE_MB * 1024 * 1024;

export function extensionOf(filename: string) {
  return filename.split(".").pop()?.toLowerCase() ?? "";
}

export function isAcceptedExtension(
  extension: string,
): extension is AcceptedExtension {
  return (ACCEPTED_EXTENSIONS as readonly string[]).includes(extension);
}

export function validateDocumentSelection(
  documents: readonly File[],
): string | null {
  if (!documents.length) return "Select at least one document.";
  if (documents.length > MAX_DOCUMENT_COUNT) {
    return `Select no more than ${MAX_DOCUMENT_COUNT} documents at once.`;
  }

  for (const document of documents) {
    if (!isAcceptedExtension(extensionOf(document.name))) {
      return `${document.name} is not a supported document type.`;
    }
    if (!document.size) return `${document.name} is empty.`;
    if (document.size > MAX_DOCUMENT_SIZE_BYTES) {
      return `${document.name} exceeds the ${MAX_DOCUMENT_SIZE_MB} MB file limit.`;
    }
  }
  return null;
}
