/**
 * Shared credential regexes for both redactors.
 *
 * lib/log-redaction.ts (server logs / dashboard log ring) and
 * lib/error-redaction.ts (API error text / persisted request errors) must
 * agree on what a credential looks like: the same upstream error body must not
 * be redacted in one place and leak in the other (#213). Keep the growing list
 * of provider prefixes and labelled forms here, in one place.
 */

/* eslint-disable no-useless-escape -- credential regexes deliberately keep
   explicit `\-` escapes for readability; the redaction must not change. */

const REDACTED_KEY = '[redacted-key]';
const REDACTED_TOKEN = '[redacted-token]';

/**
 * Build the ordered credential-redaction list (most specific first).
 *
 * `labelledMarker` lets error-redaction keep its existing `[redacted]` marker
 * for key=/token= forms while sharing the regexes and prefix patterns; logs
 * use the default `[redacted-key]`.
 */
export function credentialRedactionPatterns(
  options: { labelledMarker?: string } = {},
): Array<[RegExp, string]> {
  const labelledMarker = options.labelledMarker ?? REDACTED_KEY;

  return [
    // Authorization headers, in prose or serialised objects. The
    // (?!\[redacted) guard keeps a value an earlier pattern already replaced
    // from being matched a second time, which would otherwise append a stray
    // bracket to the marker. Bearer and labelled/header forms run before the
    // bare-prefix rules so "Bearer gsk_..." keeps the readable Bearer marker
    // and "api_key=gsk_..." keeps the labelled marker (existing error behaviour).
    [/\bBearer\s+(?!\[redacted)[A-Za-z0-9._~+/\-]+=*/gi, 'Bearer [redacted]'],
    [/(\bx-goog-api-key\b["']?\s*[:=]\s*["']?)(?!\[redacted)[^"',\s}\]&]+/gi, `$1${labelledMarker}`],
    [/(\bx-api-key\b["']?\s*[:=]\s*["']?)(?!\[redacted)[^"',\s}\]&]+/gi, `$1${labelledMarker}`],
    [/(\bauthorization\b["']?\s*[:=]\s*["']?)(?!Bearer\b|\[redacted)([^"',\s}\]&]+)/gi, `$1${labelledMarker}`],

    // key=/token=/secret= in query strings, env dumps and JSON bodies. Bounded
    // by the delimiters that terminate a value in each of those contexts.
    [
      /(["']?\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|encryption[_-]?key|key)\b["']?\s*[:=]\s*["']?)(?!\[redacted)([^"',\s}\]&]{6,})/gi,
      `$1${labelledMarker}`,
    ],

    // Known provider key prefixes. Grouped by shape rather than by vendor so a
    // new provider using an existing convention is covered without an edit.
    [/\bsk-[A-Za-z0-9_\-/+=]{8,}/g, REDACTED_KEY],           // OpenAI-style: OpenRouter, SiliconFlow, Nara, navy, SEA-LION, Agnes, OpenCode
    [/\bsk_[A-Za-z0-9_\-]{8,}/g, REDACTED_KEY],              // Pollinations
    [/\bgsk_[A-Za-z0-9_\-]{8,}/g, REDACTED_KEY],             // Groq
    [/\bcsk-[A-Za-z0-9_\-]{8,}/g, REDACTED_KEY],             // Cerebras
    [/\bnvapi-[A-Za-z0-9_\-]{8,}/g, REDACTED_KEY],           // NVIDIA
    [/\bAIza[0-9A-Za-z_\-]{20,}/g, REDACTED_KEY],            // Google
    [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED_KEY],       // GitHub fine-grained
    [/\bghp_[A-Za-z0-9]{20,}/g, REDACTED_KEY],               // GitHub classic
    [/\bhf_[A-Za-z0-9]{16,}/g, REDACTED_KEY],                // HuggingFace
    [/\bcfut_[A-Za-z0-9]{16,}/g, REDACTED_KEY],              // Cloudflare
    [/\brc-[0-9a-f]{48}\b/gi, REDACTED_KEY],                 // AMD Radeon Cloud
    [/\bvck_[A-Za-z0-9]{16,}/g, REDACTED_KEY],               // Vercel
    [/\bcpk_[A-Za-z0-9.]{16,}/g, REDACTED_KEY],              // Chutes
    [/\balv2_[A-Za-z0-9]{16,}/g, REDACTED_KEY],              // Aion Labs
    [/\brqsty-sk-[A-Za-z0-9_\-/+=]{16,}/g, REDACTED_KEY],    // Requesty
    [/\b(?:librepool|freellmapi)-[A-Za-z0-9_\-]{8,}/g, REDACTED_KEY],      // Keys this gateway issues (freellmapi- is the pre-rebrand prefix)
    [/\blp_[A-Za-z0-9_\-]{20,}/g, REDACTED_KEY],                          // Premium license keys (lp_<base64url>)
    [/\bflmurl_[A-Za-z0-9_\-]{16,}/g, REDACTED_KEY],                      // Shareable URL tokens (flmurl_<base64url>)

    // JWTs and other three-segment tokens.
    [/\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, REDACTED_TOKEN],

    // Dotted composite keys (Z.ai, Ollama cloud, Chutes) — hex id, dot, secret.
    [/\b[A-Za-z0-9]{24,}\.[A-Za-z0-9_\-]{16,}\b/g, REDACTED_TOKEN],

    // Last resort: an unbroken 32+ char alphanumeric run. Long enough to
    // exclude request ids, git SHAs (40 hex would match, which is an acceptable
    // trade) and model names, and it catches bare keys with no recognisable
    // prefix.
    //
    // The (?!([A-Za-z0-9])\1{31}) guard excludes a run of ONE repeated
    // character. A credential of 32 identical characters does not exist;
    // padding, separator rules ('='*40), progress bars and truncation markers
    // made of them do, and replacing those with [redacted-token] destroyed
    // readable output while protecting nothing. The exemption is narrow: it
    // only fires when the run's first 32 characters are all the same one, so
    // anything with two distinct characters that early — every real key, the
    // more so the higher its entropy — fails the lookahead and is redacted
    // exactly as before.
    [/\b(?!([A-Za-z0-9])\1{31})[A-Za-z0-9]{32,}\b/g, REDACTED_TOKEN],
  ];
}
