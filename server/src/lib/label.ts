import { truncateUnits } from './truncate.js';

// A label is free text, and two formats read it back as STRUCTURE: the .env
// export writes it as a `# label` comment line (a label carrying a newline
// injects a real `GOOGLE_KEY=...` line that the importer then loads as a
// key), and the CSV export writes it as one cell (the formula guard quotes the
// cell but cannot stop a newline from splitting the record). So a label is one
// line of text, full stop: line breaks and other control characters collapse
// to a space, and it is trimmed and bounded like every other operator label
// (groupLabel is trim().max(80)).
export const LABEL_MAX = 200;
// Custom media/embedding quota labels have the same one-line, bounded contract
// as the dashboard's group label (groupLabel is trim().max(80)).
export const QUOTA_LABEL_MAX = 80;

export function sanitizeLabel(label: string, max = LABEL_MAX): string {
  // eslint-disable-next-line no-control-regex -- collapsing control chars is the point.
  return truncateUnits(label.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim(), max);
}

/** Sanitize an optional stored label/display name; blank becomes null/undefined. */
export function sanitizeNullableLabel(label: string | null | undefined, max = LABEL_MAX): string | null {
  if (label == null) return null;
  return sanitizeLabel(label, max) || null;
}
