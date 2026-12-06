/** Relógio e agendadores falsos e determinísticos para runIdempotent e stores em memória. */
export class FakeClock {
  time = 0;
  private nextId = 1;
  private timers = new Map<number, { at: number; every: number; fn: () => void }>();
  now = () => this.time;
  setInterval = ((fn: (...args: unknown[]) => void, ms = 0) => this.add(fn, ms, ms)) as typeof setInterval;
  setTimeout = ((fn: (...args: unknown[]) => void, ms = 0) => this.add(fn, ms, 0)) as typeof setTimeout;
  clearInterval = ((id: ReturnType<typeof setInterval>) => { this.timers.delete(Number(id)); }) as typeof clearInterval;
  clearTimeout = ((id: ReturnType<typeof setTimeout>) => { this.timers.delete(Number(id)); }) as typeof clearTimeout;
  private add(fn: (...args: unknown[]) => void, ms: number, every: number) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, every, fn: () => fn() });
    return id as unknown as ReturnType<typeof setTimeout>;
  }
  tick(ms: number) {
    const end = this.time + ms;
    while (true) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      this.time = timer.at;
      if (timer.every) timer.at += timer.every; else this.timers.delete(id);
      timer.fn();
    }
    this.time = end;
  }
}
