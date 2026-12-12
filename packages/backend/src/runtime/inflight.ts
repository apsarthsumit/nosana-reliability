/** Tracks Nosana deployments that are currently being polled. */
export class InflightTracker {
  private readonly ids = new Set<string>();
  private accepting = true;

  isAccepting(): boolean {
    return this.accepting;
  }

  stopAccepting(): void {
    this.accepting = false;
  }

  add(id: string): void {
    this.ids.add(id);
  }

  remove(id: string): void {
    this.ids.delete(id);
  }

  list(): string[] {
    return [...this.ids];
  }
}

export class RouteGuard {
  private inFlight = 0;
  private stamps: number[] = [];

  constructor(
    private readonly maxConcurrent = 1,
    private readonly maxPerHour = 10,
  ) {}

  tryAcquire(nowMs = Date.now()): "ok" | "busy" | "rate" {
    this.stamps = this.stamps.filter((t) => nowMs - t < 3_600_000);
    if (this.inFlight >= this.maxConcurrent) return "busy";
    if (this.stamps.length >= this.maxPerHour) return "rate";
    this.inFlight++;
    this.stamps.push(nowMs);
    return "ok";
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }
}
