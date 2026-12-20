/**
 * Strict positive/bare-digit route id parser shared by dashboard routes.
 *
 * `Number(req.params.id)` accepts spellings like `1e3`, `0x10`, `1.0`, `+7`
 * and whitespace, all of which pass Number.isInteger and then act on a row
 * the URL did not spell. Only a bare run of ASCII digits is an id.
 */
export function parseRouteId(raw: unknown): number | null {
  const value = String(raw ?? '');
  if (!/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}
