import { readAllStdin } from './cli-stdin.js';

describe('readAllStdin (#1454)', () => {
  it('reads multi-chunk UTF-8 without splitting multi-byte characters and pauses on end', async () => {
    const beforeData = process.stdin.listenerCount('data');
    const beforeEnd = process.stdin.listenerCount('end');
    const beforeError = process.stdin.listenerCount('error');
    const full = Buffer.from('hello 🌍 world', 'utf-8');
    // Split right in the middle of the 4-byte emoji sequence.
    const part1 = full.subarray(0, 8);
    const part2 = full.subarray(8);

    const pending = readAllStdin();
    process.nextTick(() => {
      process.stdin.emit('data', part1);
      process.stdin.emit('data', part2);
      process.stdin.emit('end');
    });

    await expect(pending).resolves.toBe('hello 🌍 world');
    expect(process.stdin.listenerCount('data')).toBe(beforeData);
    expect(process.stdin.listenerCount('end')).toBe(beforeEnd);
    expect(process.stdin.listenerCount('error')).toBe(beforeError);
    expect(process.stdin.isPaused()).toBe(true);
  });

  it('detaches stdin listeners and pauses stdin after error', async () => {
    const beforeData = process.stdin.listenerCount('data');
    const beforeEnd = process.stdin.listenerCount('end');
    const beforeError = process.stdin.listenerCount('error');

    const pending = readAllStdin();
    process.nextTick(() => {
      process.stdin.emit('error', new Error('stdin broken'));
    });

    await expect(pending).rejects.toThrow('stdin broken');
    expect(process.stdin.listenerCount('data')).toBe(beforeData);
    expect(process.stdin.listenerCount('end')).toBe(beforeEnd);
    expect(process.stdin.listenerCount('error')).toBe(beforeError);
    expect(process.stdin.isPaused()).toBe(true);
  });
});
