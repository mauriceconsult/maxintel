const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 60;
const MAX_STREAMS_PER_OWNER = 3;

const requestsByProductAndOwner = new Map<string, number[]>();
const streamsByOwner = new Map<string, number>();
let lastCleanup = 0;

export function acquireProductChatSlot(
  product: string,
  ownerId: string,
  now = Date.now(),
): { allowed: true; release: () => void } | { allowed: false; retryAfterSeconds: number } {
  if (now - lastCleanup >= WINDOW_MS) {
    for (const [key, timestamps] of requestsByProductAndOwner) {
      if (timestamps.every((timestamp) => now - timestamp >= WINDOW_MS)) {
        requestsByProductAndOwner.delete(key);
      }
    }
    lastCleanup = now;
  }

  const key = product + "\0" + ownerId;
  const recent = (requestsByProductAndOwner.get(key) ?? []).filter(
    (timestamp) => now - timestamp < WINDOW_MS,
  );
  if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
    requestsByProductAndOwner.set(key, recent);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + WINDOW_MS - now) / 1000)),
    };
  }

  const activeStreams = streamsByOwner.get(ownerId) ?? 0;
  if (activeStreams >= MAX_STREAMS_PER_OWNER) {
    return { allowed: false, retryAfterSeconds: 1 };
  }

  recent.push(now);
  requestsByProductAndOwner.set(key, recent);
  streamsByOwner.set(ownerId, activeStreams + 1);
  let released = false;
  return {
    allowed: true,
    release: () => {
      if (released) return;
      released = true;
      const remaining = (streamsByOwner.get(ownerId) ?? 1) - 1;
      if (remaining === 0) streamsByOwner.delete(ownerId);
      else streamsByOwner.set(ownerId, remaining);
    },
  };
}
