// How long to stop trying the primary after it fails: a spent daily quota fails every call
// until it resets, so trying it first each time only adds latency.
export const PRIMARY_COOLDOWN_MS = 5 * 60_000;

// Runs a call against the primary provider and, if that throws, against the fallback. After a
// failure the primary is skipped for PRIMARY_COOLDOWN_MS.
export class Fallback<T> {
  private primaryDownUntil = 0;

  constructor(
    readonly primary: T,
    readonly fallback: T,
    private readonly onFallback: (err: unknown) => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  async run<R>(call: (provider: T) => Promise<R>): Promise<R> {
    if (this.now() >= this.primaryDownUntil) {
      try {
        return await call(this.primary);
      } catch (err) {
        this.primaryDownUntil = this.now() + PRIMARY_COOLDOWN_MS;
        this.onFallback(err);
      }
    }
    return call(this.fallback);
  }
}
