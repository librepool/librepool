// decodeURIComponent throws URIError on a bare '%' or truncated escape.
// Callers that only need a best-effort decode should fall back to the raw string.
export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
