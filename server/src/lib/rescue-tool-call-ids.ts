// Per-call unique synthetic ids for inline tool-call rescues (#626).
//
// Every rescue site (provider `tool_use_failed` recovery, chat/proxy stream
// and non-stream inline dialect, Responses inline dialect) used to number ids
// from `call_rescued_1` per request/turn, so a conversation with two rescued
// turns carried duplicate `tool_call_id`s in its history. Derive the counter
// part from a random nonce instead: still under the 40-char tool-call id
// convention, still obviously synthetic, but never reused.
import crypto from 'node:crypto';

export function newRescuedToolCallId(): string {
  return `call_rescued_${crypto.randomBytes(12).toString('hex')}`;
}
