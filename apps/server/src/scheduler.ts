import { type Clock, dateOf, toParisLocal, weekdayOf } from "./time.ts";

/** Paris wall-clock minute a job is checked against. */
export type ParisMinute = { weekday: number; hour: number; minute: number };
export type Job = { name: string; due: (t: ParisMinute) => boolean; run: () => unknown };

/** A job longer than this is logged with its time. */
export const SLOW_JOB_MS = 1000;

/** Polls twice a minute and runs each due job at most once per Paris minute. */
export class Scheduler {
  readonly #jobs: Job[];
  readonly #clock: Clock;
  readonly #lastRun = new Map<string, string>();

  constructor(jobs: Job[], clock: Clock) {
    this.#jobs = jobs;
    this.#clock = clock;
  }

  get jobNames(): string[] {
    return this.#jobs.map((j) => j.name);
  }

  async tick(): Promise<void> {
    const local = toParisLocal(this.#clock());
    const t = {
      weekday: weekdayOf(dateOf(local)),
      hour: Number(local.slice(11, 13)),
      minute: Number(local.slice(14, 16)),
    };
    for (const job of this.#jobs) {
      if (!job.due(t) || this.#lastRun.get(job.name) === local) continue;
      this.#lastRun.set(job.name, local);
      const started = performance.now();
      try {
        await job.run();
      } catch (error) {
        console.error(`Tâche « ${job.name} » en échec : ${error instanceof Error ? error.message : "erreur inconnue"}`);
      }
      const ms = Math.round(performance.now() - started);
      // A slow job is the first suspect when every screen is slow at once (25/11, 17:57 UTC).
      if (ms > SLOW_JOB_MS) console.warn(`Tâche « ${job.name} » : ${ms} ms`);
      // Lets the requests that arrived meanwhile run before the next job.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** Returns the stop function. */
  start(intervalMs = 30_000): () => void {
    const timer = setInterval(() => void this.tick(), intervalMs);
    return () => clearInterval(timer);
  }
}

/** Every 20 min from 6:00 to 23:00, every 2 h at night (architecture.md, tâches planifiées). */
export const timetableDue = ({ hour, minute }: ParisMinute) =>
  (hour >= 6 && hour < 23 && minute % 20 === 0) || (minute === 0 && (hour === 23 || (hour < 6 && hour % 2 === 0)));

export function createJobs(services: {
  refreshTimetable: () => unknown;
  syncActivities: () => unknown;
  syncRecovery: () => unknown;
  morningDecision: () => unknown;
  buildNextWeek: () => unknown;
  buildWeekAfter: () => unknown;
  syncWatch: () => unknown;
  backup: () => unknown;
}): Job[] {
  return [
    { name: "Emploi du temps", due: timetableDue, run: services.refreshTimetable },
    {
      name: "Garmin, activités",
      due: ({ hour, minute }) => hour >= 6 && hour < 23 && minute % 15 === 0,
      run: services.syncActivities,
    },
    // Stops by itself once the night's sleep is in, and then runs the morning decision.
    {
      name: "Garmin, récupération",
      due: ({ hour, minute }) => hour >= 5 && hour < 10 && minute % 15 === 0,
      run: services.syncRecovery,
    },
    // D1: the coach says when it is due (10:00, or 2 h before an earlier session); a no-op once decided.
    { name: "Décision du matin", due: ({ minute }) => minute % 5 === 0, run: services.morningDecision },
    {
      name: "Semaine suivante",
      due: (t) => t.weekday === 7 && t.hour === 18 && t.minute === 0,
      run: services.buildNextWeek,
    },
    // P27: from Monday, the week after the one starting is there too, on the app and the watch.
    {
      name: "Semaine d'après",
      due: (t) => t.weekday === 1 && t.hour === 0 && t.minute === 5,
      run: services.buildWeekAfter,
    },
    // Also retries what failed: a change reaches the watch within 5 minutes.
    { name: "Montre", due: ({ minute }) => minute % 5 === 0, run: services.syncWatch },
    // 3:30, when nothing else runs: one copy a day, 30 days kept.
    { name: "Sauvegarde", due: ({ hour, minute }) => hour === 3 && minute === 30, run: services.backup },
  ];
}
