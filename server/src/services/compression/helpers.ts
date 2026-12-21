import type { ChatMessage } from '@librepool/shared/types.js';
import type { ToolCallOrigin } from './types.js';

export function textContent(message: ChatMessage): string | null {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return null;
  let hasText = false;
  let text = '';
  for (const block of message.content) {
    if (typeof block === 'string') {
      hasText = true;
      text += block;
    } else if (typeof block?.text === 'string') {
      hasText = true;
      text += block.text;
    }
  }
  return hasText ? text : null;
}

export function withTextContent(message: ChatMessage, content: string): ChatMessage {
  if (!Array.isArray(message.content)) return { ...message, content };
  // Preserve non-text blocks (images, audio, …) in their original order;
  // their text blocks are folded into one updated text block.
  let placed = false;
  const next: Exclude<ChatMessage['content'], string | null> = [];
  for (const block of message.content) {
    const textBearing = typeof block === 'string' || typeof block?.text === 'string';
    if (!textBearing) {
      next.push(block);
      continue;
    }
    if (placed) continue;
    placed = true;
    next.push(typeof block === 'string'
      ? content
      : { ...block, text: content });
  }
  if (!placed) next.push({ type: 'text', text: content });
  return { ...message, content: next };
}

export function messageChars(messages: ChatMessage[]): number {
  return messages.reduce((sum, message) => {
    if (typeof message.content === 'string') return sum + message.content.length;
    if (!Array.isArray(message.content)) return sum;
    return sum + message.content.reduce((n, block) => {
      if (typeof block === 'string') return n + block.length;
      return n + (typeof block?.text === 'string' ? block.text.length : 0);
    }, 0);
  }, 0);
}

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}

export function buildToolCallOrigins(messages: ChatMessage[]): Map<string, ToolCallOrigin> {
  const origins = new Map<string, ToolCallOrigin>();
  messages.forEach((message, messageIndex) => {
    for (const call of message.tool_calls ?? []) {
      if (!call.id) continue;
      origins.set(call.id, {
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
        messageIndex,
      });
    }
  });
  return origins;
}

export function allMessageText(messages: ChatMessage[]): string {
  return messages.map(message => {
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return '';
    return message.content.map(block => {
      if (typeof block === 'string') return block;
      return typeof block?.text === 'string' ? block.text : '';
    }).join('');
  }).join('\n');
}
