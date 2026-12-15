export async function prepareStreamWithFailover<Candidate, Value>(
  candidates: Candidate[],
  start: (
    candidate: Candidate,
  ) =>
    | { stream: AsyncIterable<string>; value: Value }
    | Promise<{ stream: AsyncIterable<string>; value: Value }>,
  signal: AbortSignal,
  onFailure?: (candidate: Candidate, error: unknown) => void,
) {
  let lastError: unknown;

  for (const candidate of candidates) {
    try {
      const prepared = await start(candidate);
      const iterator = prepared.stream[Symbol.asyncIterator]();
      let firstChunk: IteratorResult<string>;
      do {
        firstChunk = await iterator.next();
      } while (!firstChunk.done && !firstChunk.value);

      if (firstChunk.done) {
        throw new Error("Provider completed without producing a token");
      }

      return {
        candidate,
        value: prepared.value,
        iterator,
        firstText: firstChunk.value,
      };
    } catch (error) {
      lastError = error;
      if (signal.aborted) throw error;
      onFailure?.(candidate, error);
    }
  }

  throw lastError ?? new Error("All chat providers failed");
}
