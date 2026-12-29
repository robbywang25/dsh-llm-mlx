/** Starting cleanup in a microtask also coalesces reentrant shutdown. */
export function onceDispose(close: () => Promise<void>): () => Promise<void> {
  let stopped: Promise<void> | undefined
  return () => stopped ??= Promise.resolve().then(close)
}
