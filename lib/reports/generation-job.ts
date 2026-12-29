import type { GenerateAnswer } from "@/lib/reports/generate-call";
import type { Run } from "@/lib/reports/generate-flow";
import { isActive, POLL_FAST_MS, POLL_GIVE_UP_MS, readGenerationOnce, watchGeneration } from "@/lib/reports/generation-poll";

/**
 * The report page's one async generation job at a time (GENERATION_ASYNC=on), kept out of React so it
 * is tested with fake timers and a fake fetch. The provider (components/reports/generation-context.tsx)
 * holds one per page and shows its state; the Generate button hands a queued job to it.
 *
 *  - `begin` starts watching a job the page just queued (the 202).
 *  - `resume` reads the poll ONCE when the page opens; a queued or running job is picked up from there
 *    (a reload or a second tab must not show an idle button while a run is going on). A job that has
 *    already ended is ignored: its result is in the page's own data, and an old answer is not replayed.
 *  - `stop` is the page leaving (unmount, or Next hiding it): the poll and its timers end at once, so
 *    nothing is left running. The run itself continues on the server; reopening resumes the watch.
 *
 * It holds ids and closed codes only (a section id, a version number, closed lists), never text.
 */

export type JobOutcome = {
  /** Grows by one per ended job, so a consumer can tell one outcome from the next. */
  id: number;
  sectionId: string | null;
  answer: GenerateAnswer;
  /** The confirmations the person had already given for this run (null when the page was reopened mid-run). */
  run: Run | null;
};

export type JobState = {
  /** A job is queued or running. `originMs` is when it began (the elapsed text and the give-up clock). */
  active: { sectionId: string | null; originMs: number } | null;
  /** How the last watched job ended, until the next one begins. */
  outcome: JobOutcome | null;
};

const IDLE: JobState = { active: null, outcome: null };

export class GenerationJobWatcher {
  private state: JobState = IDLE;
  private readonly listeners = new Set<() => void>();
  private controller: AbortController | null = null;
  private seq = 0;

  constructor(private readonly reportId: string) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = (): JobState => this.state;

  private set(next: JobState): void {
    this.state = next;
    for (const l of [...this.listeners]) l();
  }

  /** A job was queued (202): watch it. The first poll waits what the server said. */
  begin(sectionId: string | null, run: Run | null, pollAfterSeconds: number): void {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const originMs = Date.now();
    this.set({ active: { sectionId, originMs }, outcome: null });
    void this.watch(controller, sectionId, run, originMs, pollAfterSeconds * 1000);
  }

  /**
   * Read the poll once. If a job is queued or running and `canAdopt()` still says nothing else started
   * meanwhile, watch it ("watching"). Quiet on every failure: the person is shown an idle page, as before.
   *
   * `endedSinceMs` is for a page that was hidden and is shown again (Next keeps a page you leave and
   * restores it as it was): a job that ENDED while it was away, one that was queued at or after that time,
   * is reported as "ended_recently" so the caller can read the page's data again; the restored page would
   * otherwise show the old text and an enabled button for text that is already stored. A first open passes
   * null (its data is fresh), and an old job is ignored.
   */
  async resume(canAdopt: () => boolean, endedSinceMs: number | null = null): Promise<"watching" | "ended_recently" | "nothing"> {
    if (this.controller) return "nothing";
    const controller = new AbortController();
    this.controller = controller;
    const read = await readGenerationOnce(this.reportId, controller.signal);
    if (this.controller !== controller || controller.signal.aborted) return "nothing";
    const job = read.kind === "job" ? read.job : null;
    if (!job || !isActive(job) || !canAdopt()) {
      this.controller = null;
      const recent = job !== null && !isActive(job) && endedSinceMs !== null && job.startedAtMs !== null && job.startedAtMs >= endedSinceMs;
      return recent ? "ended_recently" : "nothing";
    }
    const now = Date.now();
    const queued = job.startedAtMs;
    // The server's clock may differ from this browser's: never in the future, never older than the give-up window.
    const originMs = queued === null ? now : Math.min(now, Math.max(queued, now - POLL_GIVE_UP_MS));
    this.set({ active: { sectionId: job.sectionId, originMs }, outcome: null });
    void this.watch(controller, job.sectionId, null, originMs, POLL_FAST_MS);
    return "watching";
  }

  private async watch(controller: AbortController, sectionId: string | null, run: Run | null, originMs: number, firstDelayMs: number): Promise<void> {
    const end = await watchGeneration({ reportId: this.reportId, signal: controller.signal, originMs, firstDelayMs });
    if (end.kind === "aborted" || controller.signal.aborted || this.controller !== controller) return;
    this.controller = null;
    this.set({ active: null, outcome: { id: ++this.seq, sectionId: end.sectionId ?? sectionId, answer: end.answer, run } });
  }

  /** The page left: end the poll and every timer now, and forget the state. The run itself is not touched. */
  stop(): void {
    this.controller?.abort();
    this.controller = null;
    if (this.state !== IDLE) this.set(IDLE);
  }

  /** Forget how the last job ended (the next press starts clean). */
  clearOutcome(): void {
    if (this.state.outcome) this.set({ active: this.state.active, outcome: null });
  }
}
