/**
 * Read all UTF-8 text from `process.stdin`, detaching listeners and pausing
 * stdin on both `end` and `error` so tests and CLI callers do not leave an
 * open ref or leak listeners.
 */
export async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      process.stdin.pause();
    };
    const onData = (chunk: Buffer | string): void => {
      chunks.push(Buffer.from(chunk));
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}
