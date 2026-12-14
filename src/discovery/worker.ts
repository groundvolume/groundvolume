// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import type { DiscoveryRunner } from "./runner";
import type { DiscoveryStore } from "./store";

/**
 * Pulls queued discovery runs and executes them, one at a time.
 *
 * One run at a time is deliberate for D1: the politeness layer spaces requests per host, so running two runs in
 * parallel would only interleave them. Several worker processes can run safely, because claiming a run uses row
 * locking, but they would not share a per-host rate lane, so run a single worker per egress IP.
 */
export class DiscoveryWorker {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private stopped = false;

  constructor(
    private store: DiscoveryStore,
    private runner: DiscoveryRunner,
    private workerId: string,
    private pollMs = 2000,
    private log: (line: string) => void = () => {},
  ) {}

  /** Claims and processes at most one run. Returns true if a run was processed. */
  async runOnce(): Promise<boolean> {
    const run = await this.store.claimRun(this.workerId);
    if (!run) return false;
    this.log(`[discovery] ${this.workerId} claimed run ${run.id} (${run.seedIds.length} seeds, sources ${run.sources.join(",")})`);
    await this.runner.processRun(run);
    return true;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const tick = async () => {
      if (this.stopped || this.busy) return;
      this.busy = true;
      try {
        while (!this.stopped && (await this.runOnce())) {
          /* keep draining the queue */
        }
      } catch (e) {
        this.log(`[discovery] worker error: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        this.busy = false;
      }
    };
    this.timer = setInterval(() => void tick(), this.pollMs);
    void tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
