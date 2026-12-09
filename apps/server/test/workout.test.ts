import * as coach from "@annarrive/coach";
import { type WorkoutRequest, type WorkoutStep, workoutRequestSchema } from "@annarrive/protocol";
import { describe, expect, it } from "vitest";
import {
  touchesWatch,
  toWorkoutRequest,
  WATCH_GIVE_UP_MS,
  watchLink,
  watchStatus,
  workoutHash,
} from "../src/garmin/workout.ts";
import { session } from "./helpers.ts";

/** Each step with its group: a group holding a 10 or 20 s stride is free of pace, its jog included. */
const leavesOf = (request: WorkoutRequest): { step: WorkoutStep; group: WorkoutStep[] }[] =>
  request.steps.flatMap((b) =>
    b.kind === "repeat" ? b.steps.map((step) => ({ step, group: b.steps })) : [{ step: b, group: [b] }],
  );

describe("toWorkoutRequest", () => {
  // Audit m2 and M2: the jog right after a sprint beeped « trop rapide », and the TEST's narrow zone held her back.
  it("sends a pace target on every step the coach builds, except strides, their recovery and the TEST effort (C4, C5)", () => {
    const paces = coach.paces(38.5);
    const ctx = { weeklyMin: 200, paces, phase: "dev" as const, progressionStep: 0, distM: 21097.5, strides: true };
    for (const type of ["E", "L", "T", "CRUISE", "I", "R", "SPE", "FARTLEK", "TEST", "RACE"] as const) {
      const built = coach.buildSession(type, ctx);
      const sprints = coach.buildSession("E", { ...ctx, strides: false, sprints: true });
      if (type === "E") built.steps.push(...sprints.steps);
      const request = toWorkoutRequest(session("x", "2026-11-18T18:00", { type, steps: built.steps }));
      for (const { step, group } of leavesOf(request)) {
        const strides = group.some((s) => (s.durationS ?? 99) <= 20);
        expect("pace" in step, type).toBe(!strides && !(type === "TEST" && step.kind === "interval"));
      }
    }
  });

  it("sends a cut session in whole minutes, never 28 min 32 s (C1, jumeau graine 28)", () => {
    const paces = coach.paces(38.5);
    const e = coach.buildSession("E", { weeklyMin: 200, paces, phase: "dev", progressionStep: 0, distM: 21097.5 });
    const [cut] = coach.trimEasy([{ ...e, id: "e" }], 28.54, "G2").week;
    const request = toWorkoutRequest(session("e", "2026-11-25T18:00", { type: "E", steps: cut?.steps ?? [] }));
    expect(request.steps.map((s) => (s.kind === "repeat" ? 0 : (s.durationS ?? 0) % 60))).toEqual([0]);
  });

  it("gives the watch a narrow zone around the one target: ±10 s/km easy, ±5 s/km faster (C4)", () => {
    const request = toWorkoutRequest(
      session("e", "2026-11-18T18:00", {
        type: "E",
        steps: [
          { kind: "work", durMin: 40, zone: "E", target: { paceSKm: [385, 385] } },
          { kind: "work", durMin: 10, zone: "T", target: { paceSKm: [318, 318] } },
        ],
      }),
    );
    expect(request.steps).toEqual([
      { kind: "interval", durationS: 2400, pace: { slowMps: 1000 / 395, fastMps: 1000 / 375 } },
      { kind: "interval", durationS: 600, pace: { slowMps: 1000 / 323, fastMps: 1000 / 313 } },
    ]);
  });

  it("turns an interval session into warmup, a repeat block with its recovery, and cooldown", () => {
    const intervals = session("i", "2026-11-18T18:00", {
      type: "I",
      steps: [
        { kind: "warmup", durMin: 15, target: { hrBpm: [120, 150] } },
        { kind: "work", durMin: 3, reps: 5, target: { paceSKm: [270, 280] } },
        { kind: "recover", durMin: 3, reps: 4, target: { rpe: 2 } },
        { kind: "cooldown", durMin: 10, target: {} },
      ],
    });

    const request = toWorkoutRequest(intervals);

    expect(request).toEqual({
      name: "Fractionné",
      date: "2026-11-18",
      steps: [
        { kind: "warmup", durationS: 900 },
        {
          kind: "repeat",
          iterations: 5,
          steps: [
            { kind: "interval", durationS: 180, pace: { slowMps: 1000 / 285, fastMps: 1000 / 265 } },
            { kind: "recovery", durationS: 180 },
          ],
          skipLastRest: true,
        },
        { kind: "cooldown", durationS: 600 },
      ],
    });
    expect(workoutRequestSchema.safeParse(request).success).toBe(true);
  });

  it("ends a step at its distance when it has one, and sends strides as an open repeat without a pace target", () => {
    const request = toWorkoutRequest(
      session("r", "2026-11-19T07:30", {
        type: "R",
        steps: [
          { kind: "work", distM: 400, durMin: 1.5, target: { paceSKm: [230, 220] } },
          { kind: "strides", durMin: 0.25, reps: 6, target: { rpe: 8 } },
        ],
      }),
    );
    expect(request.steps).toEqual([
      { kind: "interval", distanceM: 400, pace: { slowMps: 1000 / 235, fastMps: 1000 / 215 } },
      { kind: "repeat", iterations: 6, steps: [{ kind: "interval", durationS: 15 }] },
    ]);
  });

  it("sends a session without steps as one open run of its duration", () => {
    expect(toWorkoutRequest(session("e", "2026-11-17T18:00", { durMin: 45 }))).toEqual({
      name: "Footing",
      date: "2026-11-17",
      steps: [{ kind: "interval", durationS: 2700 }],
    });
  });

  it("refuses a step the watch could not end", () => {
    const endless = session("x", "2026-11-17T18:00", { steps: [{ kind: "work", target: {} }] });
    expect(() => toWorkoutRequest(endless)).toThrow(/ni distance/);
  });
});

describe("watchStatus", () => {
  const run = session("e", "2026-11-17T18:00");
  const today = "2026-11-16";

  it("is pending until the watch holds this exact content, then tells the last upload's outcome", () => {
    expect(watchStatus(run, undefined, today)).toBe("pending");
    expect(watchStatus(run, { status: "sent", hash: workoutHash(run) }, today)).toBe("sent");
    expect(watchStatus(run, { status: "failed", hash: workoutHash(run) }, today)).toBe("failed");
    expect(watchStatus({ ...run, durMin: 50 }, { status: "sent", hash: workoutHash(run) }, today)).toBe("pending");
  });

  // Without a bridge, or with Garmin down, "Envoi à ta montre…" pulsed for ever (audit robustesse 6).
  it("never stays pending for good: off without a bridge, failed after a long failing spell", () => {
    const now = new Date("2026-11-16T09:00:00Z");
    const since = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
    expect(watchLink(false, undefined, now)).toBe("off");
    expect(watchLink(true, undefined, now)).toBe("ok");
    expect(watchLink(true, since(9), now)).toBe("ok");
    expect(watchLink(true, since(WATCH_GIVE_UP_MS / 60_000), now)).toBe("stalled");
    expect(watchStatus(run, undefined, today, "off")).toBe("off");
    expect(watchStatus(run, undefined, today, "stalled")).toBe("failed");
    expect(watchStatus(run, { status: "sent", hash: workoutHash(run) }, today, "stalled")).toBe("sent");
  });

  it("ignores the hour, since the watch calendar only holds the day", () => {
    const later = { ...run, start: "2026-11-17T19:00" };
    expect(watchStatus(later, { status: "sent", hash: workoutHash(run) }, today)).toBe("sent");
  });

  it("has no status outside the 14 days on the watch or once the run is no longer planned (P27)", () => {
    expect(watchStatus({ ...run, start: "2026-11-29T18:00" }, undefined, today)).toBe("pending");
    expect(watchStatus({ ...run, start: "2026-11-30T18:00" }, undefined, today)).toBeNull();
    expect(watchStatus({ ...run, start: "2026-11-15T18:00" }, undefined, today)).toBeNull();
    expect(watchStatus({ ...run, status: "done" }, undefined, today)).toBeNull();
  });

  it("leaves the watch alone for a change beyond the next 14 days (P27)", () => {
    const write = (start: string) => [{ table: "planned_session", before: null, after: { ...run, start } }];
    expect(touchesWatch(write("2026-11-29T18:00"), today)).toBe(true);
    expect(touchesWatch(write("2026-11-30T18:00"), today)).toBe(false);
  });
});
