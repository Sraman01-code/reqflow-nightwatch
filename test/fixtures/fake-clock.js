const MINUTE = 60_000;
const REAL_MS_PER_BUSY_MINUTE = 40;
const MAX_BUSY_MINUTES = 6;

/**
 * A clock for schedule.js that jumps from timer to timer, so a night takes seconds. While real work is going on
 * (see `during`) it walks instead, a minute at a time and at most 6, so timers also go off during work.
 * `events` is [{ at, run }]: things that happen in the world at a time. They wait until no work is going on.
 */
export class FakeClock {
  #time;
  #timers = new Set();
  #events;
  #busyMinutes = null;

  constructor(start, events = []) {
    this.#time = Date.parse(start);
    this.#events = events.map(({ at, run }) => ({ at: Date.parse(at), run })).sort((a, b) => a.at - b.at);
    this.now = () => this.#time;
  }

  setTimeout(run, ms) {
    const timer = { at: this.#time + ms, run };
    this.#timers.add(timer);
    return timer;
  }

  clearTimeout(timer) {
    this.#timers.delete(timer);
  }

  async during(work) {
    this.#busyMinutes = 0;
    try {
      return await work();
    } finally {
      this.#busyMinutes = null;
    }
  }

  /** Lets time pass until the returned function is called. */
  start() {
    let stopped = false;
    const tick = () => {
      if (stopped) return;
      const isBusy = this.#busyMinutes !== null;
      if (!isBusy) this.#goTo(this.#nextTimer()?.at ?? this.#time);
      else if (this.#busyMinutes < MAX_BUSY_MINUTES) {
        this.#busyMinutes += 1;
        this.#goTo(this.#time + MINUTE);
      }
      setTimeout(tick, isBusy ? REAL_MS_PER_BUSY_MINUTE : 1);
    };
    tick();
    return () => {
      stopped = true;
    };
  }

  #nextTimer() {
    return [...this.#timers].sort((a, b) => a.at - b.at)[0];
  }

  #goTo(time) {
    while (this.#busyMinutes === null && this.#events[0]?.at <= time) {
      const { at, run } = this.#events.shift();
      this.#time = Math.max(this.#time, at);
      run();
    }
    const timer = this.#nextTimer();
    if (timer && timer.at <= time) {
      this.#timers.delete(timer);
      this.#time = Math.max(this.#time, timer.at);
      timer.run();
    } else {
      this.#time = time;
    }
  }
}
