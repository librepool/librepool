// Slice a string to a maximum number of UTF-16 code units without leaving a
// lone high surrogate when the cut lands between the halves of an astral
// character (emoji, CJK Extension B, …). The budget stays in code units,
// matching `.slice(0, n)`, but drops the split pair instead of corrupting it.
export function truncateUnits(value: string, max: number): string {
  if (max <= 0) return '';
  if (value.length <= max) return value;
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(0, end);
}
