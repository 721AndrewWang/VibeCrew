import { TurnStream } from '../../server/agents/stream';
import { bus } from '../../server/bus';
import type { ChatMessage } from '../../shared/types';

/**
 * What a chat turn shows for a stream case: the message parts, the events pushed to browsers, the
 * activity line, and how the turn ended. Times and upload names are normalized so a recording is
 * stable. `feed` drives the stream (SDK messages before ADR 111's mapping, turn events after).
 */
export function captureTurn(feed: (stream: TurnStream) => void) {
  const msg = { id: 'msg1', chatId: 'chat1', role: 'agent', ts: 0, text: '', parts: [] } as unknown as ChatMessage;
  const events: unknown[] = [];
  const activity: unknown[] = [];
  const off = bus.on((e) => {
    if ((e as { chatId?: string }).chatId === 'chat1') events.push(e);
  });
  try {
    const stream = new TurnStream(msg, (state, detail) => activity.push([state, detail ?? null]));
    feed(stream);
    return normalize({ parts: msg.parts, status: msg.status, error: msg.error ?? null, meta: msg.meta ?? null, finalText: stream.finalText(), events, activity });
  } finally {
    off();
  }
}

function normalize(v: unknown): unknown {
  // A key holding undefined is kept as one (JSON would drop it): absent and undefined differ for readers of meta.
  const kept = JSON.stringify(v, (_k, val) => (val === undefined ? '<undefined>' : val));
  return JSON.parse(kept, (k, val) => {
    if (k === 'startedAt' || k === 'endedAt') return typeof val === 'number' ? '<time>' : val;
    if (typeof val === 'string' && /\/uploads\//.test(val)) return '<upload>';
    return val;
  });
}
