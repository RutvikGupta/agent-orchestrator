// A blocking wait for loops that look again and again for something that usually happens at once,
// such as a signalled process ending. It has no imports, so the command relay can load it.

// Returns a function that blocks for 20 ms at first, then half as long again each time, up to `max`.
export function backoff(max) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  let ms = Math.min(20, max);
  return () => {
    Atomics.wait(cell, 0, 0, ms);
    ms = Math.min(ms * 1.5, max);
  };
}
