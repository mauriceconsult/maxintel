const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 20;

const requestsByUser = new Map<string, number[]>();
let lastCleanup = 0;

export function checkChatRateLimit(
  userId: string,
  now = Date.now(),
): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
  if (now - lastCleanup >= WINDOW_MS) {
    for (const [userId, timestamps] of requestsByUser) {
      if (timestamps.every((timestamp) => now - timestamp >= WINDOW_MS)) {
        requestsByUser.delete(userId);
      }
    }
    lastCleanup = now;
  }

  const recent = (requestsByUser.get(userId) ?? []).filter(
    (timestamp) => now - timestamp < WINDOW_MS,
  );
  if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
    requestsByUser.set(userId, recent);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((recent[0]! + WINDOW_MS - now) / 1000),
      ),
    };
  }
  recent.push(now);
  requestsByUser.set(userId, recent);
  return { allowed: true };
}
