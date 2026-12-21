// The desktop shell already holds a dashboard session token for the hidden
// machine account (minted at boot). Additional dashboard windows ask the main
// process for `librepool:session-token`; they must reuse that token while one
// is held instead of minting another permanent sessions row per window (#151).
export function resolveSessionToken(
  current: string | null | undefined,
  mint: () => string,
): string {
  return current ? current : mint();
}
