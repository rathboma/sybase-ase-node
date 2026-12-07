// A request's timeout (D51): the time its server takes, not its reader.
// While reading is paused because the application hasn't taken the
// events yet, the server is only waiting on TCP, so the clock stops.

/** A timer that calls `expire` once `ms` of unpaused time has passed since `start()`. */
export class Deadline {
  private remaining: number;
  private since: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private paused = false;
  private done = false;
  private readonly expire: () => void;

  constructor(ms: number, expire: () => void) {
    this.remaining = ms;
    this.expire = expire;
  }

  /** Starts the clock (once: later calls do nothing). */
  start(): void {
    if (this.started || this.done) return;
    this.started = true;
    if (!this.paused) this.run();
  }

  /** Stops the clock until {@link resume}. */
  pause(): void {
    if (this.paused || this.done) return;
    this.paused = true;
    if (this.timer === undefined || this.since === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.remaining = Math.max(0, this.remaining - (performance.now() - this.since));
    this.since = undefined;
  }

  /** Starts the clock again with the time that was left. */
  resume(): void {
    if (!this.paused || this.done) return;
    this.paused = false;
    if (this.started) this.run();
  }

  /** Stops it for good. */
  clear(): void {
    this.done = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private run(): void {
    this.since = performance.now();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.done = true;
      this.expire();
    }, this.remaining);
  }
}
