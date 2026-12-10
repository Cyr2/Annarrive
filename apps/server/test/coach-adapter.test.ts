import { readFileSync } from "node:fs";
import { buildSession, isHard, paces, predictTime } from "@annarrive/coach";
import {
  type CalendarEvent,
  changeResponseSchema,
  type GarminActivity,
  moveSlotsSchema,
  type PlannedSession,
  programViewSchema,
  proposalSchema,
  todaySchema,
  unavailablePreviewSchema,
} from "@annarrive/protocol";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { coachAdapter, toSession } from "../src/coach-adapter.ts";
import { workoutHash } from "../src/garmin/workout.ts";
import { defaultProfile } from "../src/services/plan.ts";
import { addDays, addMinutes } from "../src/time.ts";
import { fakeBridge, setup } from "./helpers.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
/** Sunday 15 November 2026, 18:00 in Paris: the Sunday job's moment. */
const SUNDAY_6PM = new Date("2026-11-15T17:00:00Z");
const P40 = paces(40);

const legs = {
  kind: "strength",
  title: "Jambes",
  start: "2026-11-18T18:00",
  end: "2026-11-18T19:00",
  legs: true,
  recurrence: "none",
};

/** A coach-built session stored as the server stores it. */
function built(id: string, type: PlannedSession["type"], start: string, durMin = 45): PlannedSession {
  const s = buildSession(type, { weeklyMin: 200, paces: P40, phase: "dev", progressionStep: 0, distM: 10000, durMin });
  return { ...s, id, start, steps: s.steps.map((st) => ({ ...st })) };
}

/** Four runs of 45 min a week for eight weeks before `monday`. */
function history(t: ReturnType<typeof setup>, monday: string) {
  for (let w = 1; w <= 8; w++)
    for (const d of [0, 2, 4, 6])
      t.stores.activity.put({
        id: `h${w}-${d}`,
        start: `${addDays(monday, d - 7 * w)}T08:00`,
        durMin: 45,
        distM: 7200,
      });
}

async function ready(options: Parameters<typeof setup>[0] = {}) {
  const t = setup({ coach: coachAdapter, ...options });
  await t.login();
  return t;
}

const change = async (t: Awaited<ReturnType<typeof ready>>, method: string, path: string, body?: unknown) => {
  const r = await t.call(method, path, body);
  return { status: r.status, ...changeResponseSchema.parse(r.json) };
};

const level = (t: ReturnType<typeof setup>) => t.stores.fitnessEstimate.list().at(-1)?.vdot;

const ends = (e: { end: string }) => e.end;
const overlapsWithMargin = (s: PlannedSession, e: CalendarEvent) =>
  s.start < addMinutes(ends(e), 30) && addMinutes(s.start, s.durMin) > e.start;

describe("coach adapter: building weeks", () => {
  it("builds a full week around the timetable and the legs session, then rebuilds it identically", async () => {
    const t = await ready({ ics: fixture("timetable-v1.ics") });
    t.setNow(SUNDAY_6PM);
    await t.services.timetable.refresh();
    await t.call("POST", "/api/events", legs);
    await t.call("POST", "/api/events", {
      ...legs,
      title: "Haut du corps",
      start: "2026-11-20T12:00",
      end: "2026-11-20T13:00",
      legs: false,
    });
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });

    const saved = await change(t, "PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    expect(saved.change).not.toBeNull();

    const week = t.services.plan.coachState().sessions.filter((s) => s.start >= "2026-11-16");
    const events = t.services.plan.coachState().events.filter((e) => e.start >= "2026-11-16");
    expect(week).toHaveLength(3);
    expect(new Set(week.map((s) => s.start.slice(0, 10))).size).toBe(3);
    for (const s of week) {
      expect(events.some((e) => overlapsWithMargin(s, e))).toBe(false);
      expect(s.start >= "2026-11-16T07:00" && addMinutes(s.start, s.durMin).slice(11) <= "21:30").toBe(true);
    }
    // H5: nothing hard within 24 h after the legs session ends on Wednesday 19:00.
    for (const s of week.filter((x) => isHard(toSession(x))))
      expect(s.start < "2026-11-18T18:00" || s.start >= "2026-11-19T19:00").toBe(true);

    expect((await t.services.plan.buildNextWeek()).change).toBeNull();
  });

  /** Minutes of next week for a semi started on Sunday, after a week of tired mornings or not. */
  async function nextWeekAfter(tired: boolean): Promise<number> {
    const t = await ready();
    t.setNow(SUNDAY_6PM);
    // Three runs of 70 min a week: long enough that G1 does not hide the deload.
    for (let i = 0; i < 24; i++) {
      const start = `${addDays("2026-11-16", 3 * (i % 3) - 7 * (1 + Math.floor(i / 3)))}T08:00`;
      t.stores.activity.put({ id: `h${i}`, start, durMin: 70, distM: 11_000 });
    }
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    for (let k = 0; k < 35; k++) {
      const id = addDays("2026-10-11", k);
      const bad = tired && id >= "2026-11-09" && id <= "2026-11-13";
      t.stores.dailySignal.put({ id, rhr: bad ? 61 : 52 + (k % 2), sleepMin: bad ? 320 : 450 + (k % 3) * 10 });
    }
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    const next = t.services.plan.coachState().sessions.filter((s) => s.start >= "2026-11-16");
    return next.reduce((sum, s) => sum + s.durMin, 0);
  }

  it("rebuilds on Sunday a week already built under older rules, and keeps what Anna moved (cycle 0.1)", async () => {
    const t = await ready({ onboarded: true });
    t.setNow(SUNDAY_6PM);
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    const week = () => t.services.plan.coachState().sessions.filter((s) => s.start >= "2026-11-16");
    const fresh = week();
    const long = fresh.find((s) => s.type === "L");
    const easy = fresh.find((s) => s.type === "E");
    if (!long || !easy) throw new Error("no long or easy run");
    // A long run sized by older rules, and an easy run she set herself.
    t.stores.plannedSession.put({ ...long, durMin: 20 });
    t.stores.plannedSession.put({ ...easy, durMin: 33, manual: true });
    await t.services.plan.buildNextWeek();
    expect(week().find((s) => s.type === "L")?.durMin).toBe(long.durMin);
    expect(week().find((s) => s.id === easy.id)?.durMin).toBe(33);
  });

  it("turns next week into a deload after three mornings of confirmed fatigue (P9)", async () => {
    expect(await nextWeekAfter(true)).toBeLessThan(0.85 * (await nextWeekAfter(false)));
  });

  it("plans maintenance without a goal, and asks for a level before planning anything", async () => {
    const t = await ready({ onboarded: true });
    t.setNow(SUNDAY_6PM);
    const none = await t.services.plan.buildNextWeek();
    expect(none.change).toBeNull();
    expect(none.warnings[0]).toContain("chrono récent");

    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    await t.services.plan.buildNextWeek();
    const week = t.services.plan.coachState().sessions.filter((s) => s.start >= "2026-11-16");
    expect(week).toHaveLength(3);
    expect(week.filter((s) => isHard(toSession(s)))).toHaveLength(1);
  });
});

describe("coach adapter: two weeks ahead (P27)", () => {
  /** Wednesday 18 November 2026, 9:00 in Paris. */
  const WEDNESDAY = new Date("2026-11-18T08:00:00Z");
  const NEXT_MONDAY = "2026-11-23";

  async function planned() {
    const t = await ready({ onboarded: true });
    t.setNow(WEDNESDAY);
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    const next = () => t.services.plan.coachState().sessions.filter((s) => s.start >= NEXT_MONDAY);
    const thisWeek = () => t.services.plan.coachState().sessions.filter((s) => s.start < NEXT_MONDAY);
    const minutes = (list: PlannedSession[]) => list.reduce((sum, s) => sum + s.durMin, 0);
    return { t, next, thisWeek, minutes };
  }

  it("P-45: rebuilds next week from this week as it now stands, keeps what she moved, undoes as one", async () => {
    const { t, next, thisWeek, minutes } = await planned();
    const full = minutes(next());
    expect(full).toBeGreaterThan(0);
    // What she moved into next week stays where she put it.
    const easy = next().find((s) => s.type === "E");
    if (!easy) throw new Error("no easy run next week");
    const day = `${addDays(easy.start.slice(0, 10), easy.start.slice(0, 10) === "2026-11-29" ? -1 : 1)}T07:00`;
    const moved = await change(t, "POST", `/api/sessions/${easy.id}/move`, { start: day });
    expect(moved.change?.summary).not.toContain("déplacées");
    expect(t.stores.plannedSession.get(easy.id)).toMatchObject({ start: day, manual: true });
    // Every run left this week skipped: next week reads a lighter week, G2 sizes it down.
    const left = thisWeek().filter((x) => x.status === "planned");
    let skipped = { change: null as { id: string } | null, next: 0 };
    for (const s of left) {
      const before = minutes(next());
      skipped = { change: (await change(t, "POST", `/api/sessions/${s.id}/skip`)).change, next: before };
    }
    expect(minutes(next())).toBeLessThan(full);
    expect(t.stores.plannedSession.get(easy.id)?.start).toBe(day);
    // Annuler on the last skip gives back next week as it was.
    expect((await t.call("POST", `/api/changes/${skipped.change?.id}/undo`)).status).toBe(200);
    expect(minutes(next())).toBe(skipped.next);
  });

  it("F10: a provisional level a race reads within 0.5 is recorded as measured at the Sunday build, no test", async () => {
    const t = await ready({ onboarded: true });
    t.setNow(SUNDAY_6PM);
    history(t, "2026-11-16");
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    const provisional = { id: "2026-11-15", date: "2026-11-15", vdot: 40, source: "declared", provisional: true };
    t.stores.fitnessEstimate.put(provisional);
    const race = (id: string, vdot: number) => ({
      id,
      start: "2026-11-21T10:00",
      durMin: predictTime(vdot, 10000),
      distM: 10000,
      isRace: true,
      avgHr: 175,
    });
    t.stores.activity.put(race("race", 40.2));
    t.setNow(new Date("2026-11-22T17:00:00Z"));
    await t.services.plan.buildNextWeek();
    expect(t.stores.fitnessEstimate.list().at(-1)).toMatchObject({ vdot: 40.2, provisional: false });
    const next = t.services.plan.coachState().sessions.filter((s) => s.start >= "2026-11-23");
    expect(next.some((s) => s.type === "TEST")).toBe(false);
    // Two points away, the level waits for her answer to the proposal (F10, RC11).
    t.stores.fitnessEstimate.put({ ...provisional, id: "2026-11-22", date: "2026-11-22" });
    t.stores.activity.put(race("race", 42));
    await t.services.plan.buildNextWeek();
    expect(t.stores.fitnessEstimate.list().at(-1)).toMatchObject({ vdot: 40, provisional: true });
  });

  it("P-45: a run synced as planned rebuilds next week silently; Monday builds the week after without a word", async () => {
    const { t, next, thisWeek } = await planned();
    const today = thisWeek().find((s) => s.status === "planned");
    if (!today) throw new Error("no run left this week");
    const response = t.services.plan.adaptToRun({
      id: "garmin:1",
      start: today.start,
      durMin: today.durMin,
      distM: (today.durMin * 60_000) / P40.E,
    });
    expect(response.warnings).toEqual([]);
    expect(next().length).toBeGreaterThan(0);

    const ready = vi.spyOn(t.services.notifications, "weekReady");
    t.setNow(new Date("2026-11-22T23:05:00Z"));
    expect(t.services.plan.buildWeekAfter().change?.summary).toBe("Semaine suivante préparée");
    expect(t.services.plan.coachState().sessions.filter((s) => s.start >= "2026-11-30").length).toBeGreaterThan(0);
    expect(ready).not.toHaveBeenCalled();
    expect(t.services.plan.buildWeekAfter().change).toBeNull();
  });
});

describe("coach adapter: a new goal (EV14)", () => {
  /** Wednesday 18 November 2026, 9:00 in Paris: next Monday is within the watch's 7 days. */
  const WEDNESDAY = new Date("2026-11-18T08:00:00Z");
  const NEXT_MONDAY = "2026-11-23";

  it("regenerates next week from the new goal, keeps this week and what she moved, undoes as one, updates the watch", async () => {
    const bridge = fakeBridge();
    const t = await ready({ bridge, onboarded: true });
    t.setNow(WEDNESDAY);
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    const declaredTime = { distanceM: 10000, minutes: 52 };
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" }, declaredTime });
    const sessions = () => t.services.plan.coachState().sessions;
    const thisWeek = () => sessions().filter((s) => s.start < NEXT_MONDAY);
    const nextWeek = () => sessions().filter((s) => s.start >= NEXT_MONDAY);
    const quality = nextWeek().find((s) => s.steps[0]?.kind === "warmup" && s.type === "E");
    expect(quality).toBeDefined();
    await change(t, "POST", `/api/sessions/${quality?.id}/move`, { start: "2026-11-27T12:00" });
    const moved = sessions().find((s) => s.id === quality?.id);
    const before = { current: thisWeek(), next: nextWeek(), program: t.services.plan.program() };

    const saved = await change(t, "PUT", "/api/program", { goal: { distanceM: 5000, date: "2026-12-06" } });

    expect(saved.change?.summary).toMatch(/^Objectif modifié/);
    expect(thisWeek()).toEqual(before.current);
    expect(nextWeek()).not.toEqual(before.next);
    expect(nextWeek()).toContainEqual(moved);
    // Her moved sprint session counts as one of the new week's easy runs: still three runs.
    expect(
      nextWeek()
        .map((s) => s.type)
        .sort(),
    ).toEqual(["E", "FARTLEK", "L"]);
    expect(t.services.plan.program()).toEqual({
      goal: { distanceM: 5000, date: "2026-12-06" },
      declaredTime,
      startedOn: "2026-11-18",
    });
    const onWatchSoon = () => sessions().filter((s) => s.start >= "2026-11-18" && s.start < "2026-11-25");
    await vi.waitFor(() => {
      for (const s of onWatchSoon()) expect(t.stores.watchSync.get(s.id)?.hash).toBe(workoutHash(s));
    });

    await t.call("POST", `/api/changes/${saved.change?.id}/undo`);
    expect({ current: thisWeek(), next: nextWeek(), program: t.services.plan.program() }).toEqual(before);
  });

  it("takes a new declared time as new paces only: this week keeps its runs, nothing lands today (F10, RC9, P25)", async () => {
    const bridge = fakeBridge();
    const t = await ready({ bridge, onboarded: true });
    t.setNow(WEDNESDAY);
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 34, source: "test" });
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    // Thursday 19 November, 8:00: the programme started yesterday, today's run is not decided yet.
    t.setNow(new Date("2026-11-19T07:00:00Z"));
    const sessions = () => t.services.plan.coachState().sessions;
    // Her week has no run today: a rebuild of the week used to put one there.
    for (const s of sessions()) if (s.start.startsWith("2026-11-19")) t.stores.plannedSession.delete(s.id);
    const shape = () => sessions().map((s) => [s.id, s.type, s.start]);
    const before = { shape: shape(), sessions: sessions() };

    const saved = await change(t, "PUT", "/api/program", {
      declaredTime: { distanceM: 21097.5, minutes: 110, date: "2026-10-04" },
    });

    expect(saved.change?.summary).toBe("Allures recalculées avec ton chrono");
    const thisWeek = (xs: unknown[][]) => xs.filter((x) => String(x[2]) < NEXT_MONDAY);
    expect(thisWeek(shape())).toEqual(thisWeek(before.shape));
    expect(sessions().filter((s) => s.start.startsWith("2026-11-19"))).toEqual(
      before.sessions.filter((s) => s.start.startsWith("2026-11-19")).map((s) => expect.objectContaining({ id: s.id })),
    );
    const ahead = sessions().find((s) => s.start >= "2026-11-20" && s.start < NEXT_MONDAY);
    const was = before.sessions.find((s) => s.id === ahead?.id);
    expect(ahead?.steps).not.toEqual(was?.steps);
    await t.call("POST", `/api/changes/${saved.change?.id}/undo`);
    expect(sessions()).toEqual(before.sessions);
  });

  it("turns what is left of this week into a race week for a race within 7 days, and back when it goes (EV20, P24)", async () => {
    const bridge = fakeBridge();
    const t = await ready({ bridge, onboarded: true });
    t.setNow(WEDNESDAY);
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    const sessions = () => t.services.plan.coachState().sessions;
    const thisWeek = () => sessions().filter((s) => s.start < NEXT_MONDAY);
    const ahead = thisWeek().filter((s) => s.start > "2026-11-18T09:00");
    const mine = ahead[0];
    expect(mine).toBeDefined();
    // Her own move to the eve of the coming race stays hers (EV19).
    await change(t, "POST", `/api/sessions/${mine?.id}/move`, { start: "2026-11-21T12:00" });
    const before = { sessions: sessions(), program: t.services.plan.program() };
    const moved = sessions().find((s) => s.id === mine?.id);
    const past = sessions().filter((s) => s.start < "2026-11-18T09:00");

    const saved = await change(t, "PUT", "/api/program", { goal: { distanceM: 10000, date: "2026-11-22" } });

    expect(saved.change?.summary).toMatch(/^Objectif modifié/);
    expect(sessions()).toEqual(expect.arrayContaining([...past, moved]));
    const races = sessions().filter((s) => s.type === "RACE");
    expect(races.map((s) => s.start.slice(0, 10))).toEqual(["2026-11-22"]);
    const autoHard = sessions().filter((s) => s.type !== "RACE" && !s.manual && isHard(toSession(s)));
    expect(autoHard.every((s) => s.start < "2026-11-19")).toBe(true);
    const onWatchSoon = () => sessions().filter((s) => s.start >= "2026-11-18" && s.start < "2026-11-25");
    await vi.waitFor(() => {
      for (const s of onWatchSoon()) expect(t.stores.watchSync.get(s.id)?.hash).toBe(workoutHash(s));
    });

    await t.call("POST", `/api/changes/${saved.change?.id}/undo`);
    expect({ sessions: sessions(), program: t.services.plan.program() }).toEqual(before);

    await change(t, "PUT", "/api/program", { goal: { distanceM: 10000, date: "2026-11-22" } });
    await change(t, "PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    expect(sessions().some((s) => s.type === "RACE")).toBe(false);
    expect(sessions()).toContainEqual(moved);
  });

  it("after the race, a new goal leaves the finished week alone and warns about nothing in it (audit N-G1)", async () => {
    const t = await ready({ onboarded: true });
    t.setNow(WEDNESDAY);
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    await change(t, "PUT", "/api/program", { goal: { distanceM: 10000, date: "2026-11-22" } });
    // Race day, the race run: what is left of the week is this Sunday, its race already run.
    t.setNow(new Date("2026-11-22T12:00:00Z"));
    const race = t.services.plan.coachState().sessions.find((s) => s.type === "RACE");
    if (race) t.stores.plannedSession.put({ ...race, status: "done" });
    const thisWeek = () => t.services.plan.coachState().sessions.filter((s) => s.start < NEXT_MONDAY);
    const before = thisWeek();

    const saved = await change(t, "PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-04-11" } });

    expect(saved.status).toBe(200);
    expect(thisWeek()).toEqual(before);
    expect(saved.warnings).toEqual([]);
  });
});

describe("coach adapter: Anna's actions", () => {
  it("accepts a move that breaks the 24 h legs rule, warns, and turns the hard run easy", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", legs);
    t.stores.plannedSession.put(built("tempo", "T", "2026-11-21T10:00"));

    const moved = await change(t, "POST", "/api/sessions/tempo/move", { start: "2026-11-19T07:30" });

    expect(moved.status).toBe(200);
    expect(moved.warnings).toEqual(["Moins de 24 h après ta séance jambes"]);
    expect(t.stores.plannedSession.get("tempo")).toMatchObject({ start: "2026-11-19T07:30", type: "E", manual: true });
  });

  it("refuses a move onto a class, writing nothing", async () => {
    const t = await ready({ ics: fixture("timetable-v1.ics") });
    await t.services.timetable.refresh();
    t.stores.plannedSession.put(built("easy", "E", "2026-11-18T18:00"));

    const r = await t.call("POST", "/api/sessions/easy/move", { start: "2026-11-17T14:00" });

    expect(r).toEqual({ status: 400, json: { error: "Pris par un cours ou un créneau occupé" } });
    expect(t.stores.plannedSession.get("easy")?.start).toBe("2026-11-18T18:00");
  });

  it("proposes move slots with a French reason, the day after among them (A6)", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("easy", "E", "2026-11-18T18:00"));
    const slots = moveSlotsSchema.parse((await t.call("GET", "/api/sessions/easy/slots")).json);
    expect(slots.best).toHaveLength(3);
    expect(slots.best.every((b) => b.reason.length > 0)).toBe(true);
    expect(slots.best.some((b) => b.slot.start.startsWith("2026-11-19"))).toBe(true);
  });

  it("offers Changer options never above the plan and applies one", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("tempo", "T", "2026-11-18T18:00"));
    const options = z
      .record(z.string(), z.object({ durMin: z.number() }))
      .parse((await t.call("GET", "/api/sessions/tempo/options")).json);
    expect(options.jog30?.durMin).toBe(30);
    const r = await change(t, "POST", "/api/sessions/tempo/change", { option: "easier" });
    expect(t.stores.plannedSession.get("tempo")).toMatchObject({ type: "E", manual: true });
    expect(r.change?.summary).toBe("Séance passée en allure facile");
  });

  it("when sick with fever, advises rest and turns today's run into a short jog; undo restores both", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("tonight", "I", "2026-11-16T18:00", 60));
    const before = t.stores.plannedSession.get("tonight");

    const sick = await change(t, "POST", "/api/unavailable", { reason: "sick", feverOrChest: true });

    expect(sick.warnings[0]).toContain("Repos conseillé");
    expect(t.services.plan.health()).toEqual({ kind: "sick", since: "2026-11-16" });
    // Aujourd'hui reads it, so Pas dispo offers « Ça va mieux ».
    expect((await t.call("GET", "/api/today")).json).toMatchObject({ health: { kind: "sick" } });
    expect(t.stores.plannedSession.get("tonight")).toMatchObject({ type: "E" });
    expect(t.stores.plannedSession.get("tonight")?.durMin).toBeLessThanOrEqual(30);

    await t.call("POST", `/api/changes/${sick.change?.id}/undo`);
    expect(t.services.plan.health()).toEqual({ kind: "ok" });
    expect(t.stores.plannedSession.get("tonight")).toEqual(before);
  });

  it("previews Pas dispo with the real coach without writing anything", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("tonight", "T", "2026-11-16T18:00", 60));
    const before = t.stores.plannedSession.get("tonight");
    const changes = t.stores.changeLog.list().length;

    const { status, json } = await t.call("POST", "/api/unavailable/preview", {
      reason: "pain",
      where: "genou",
      walking0to10: 5,
    });
    const preview = unavailablePreviewSchema.parse(json);

    expect(status).toBe(200);
    expect(preview.warnings[0]).toContain("Repos ou vélo");
    expect(preview.days).toEqual([
      { date: "2026-11-16", before, after: expect.objectContaining({ type: "E", durMin: 20 }) },
    ]);
    expect(t.stores.plannedSession.get("tonight")).toEqual(before);
    expect(t.services.plan.health()).toEqual({ kind: "ok" });
    expect(t.stores.changeLog.list()).toHaveLength(changes);
    expect((await t.call("POST", "/api/unavailable/preview", { reason: "pain" })).status).toBe(400);
  });

  it("raises RC5 after three easy runs felt hard (C3)", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    for (const day of ["2026-11-10", "2026-11-12", "2026-11-14"]) {
      t.stores.plannedSession.put({ ...built(`e-${day}`, "E", `${day}T18:00`), status: "done" });
      t.stores.activity.put({
        id: `run-${day}`,
        start: `${day}T18:05`,
        durMin: 45,
        distM: 7000,
        sessionId: `e-${day}`,
      });
    }
    t.services.fitness.logFeel("run-2026-11-10", "hard");
    t.services.fitness.logFeel("run-2026-11-12", "hard");
    expect(t.services.fitness.pending()).toEqual([]);
    t.services.fitness.logFeel("run-2026-11-14", "hard");
    // A feel is never proof of a lost level: RC5 proposes a test.
    expect(t.services.fitness.pending()).toMatchObject([{ kind: "test", ruleId: "RC5" }]);
  });

  it("proposes a level when two synced tempos at the same pace run 5 bpm under her usual heart rate (RC14)", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-10-01", date: "2026-10-01", vdot: 40, source: "test" });
    const tSpeed = 60_000 / P40.T;
    const tempo = (day: string, hr: number) => {
      t.stores.plannedSession.put({ ...built(`t-${day}`, "T", `${day}T18:00`), status: "done" });
      const laps = [
        { durMin: 15, distM: 2400, avgHr: 135 },
        { durMin: 20, distM: 20 * tSpeed, avgHr: hr },
      ];
      const run = { id: `run-${day}`, start: `${day}T18:05`, durMin: 35, distM: 2400 + 20 * tSpeed, maxHr: 190 };
      t.stores.activity.put({ ...run, laps, sessionId: `t-${day}` });
      return t.services.fitness.afterRun({ ...run, laps, sessionId: `t-${day}` });
    };
    tempo("2026-10-20", 170);
    tempo("2026-10-27", 170);
    expect(tempo("2026-11-10", 165)).toBeNull();
    expect(tempo("2026-11-13", 165)).toMatchObject({ kind: "vdot", ruleId: "RC14", from: 40, to: 41 });
  });

  it("waits from her last change of a point, not from a re-read under a point (RC23, RC-39)", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-10-01", date: "2026-10-01", vdot: 40, source: "test" });
    // F10 re-read her 0.4 higher 8 days before the tempos: not a change that restarts RC14's 28 days.
    t.stores.fitnessEstimate.put({ id: "2026-11-05", date: "2026-11-05", vdot: 40.4, source: "effort:t" });
    const tSpeed = 60_000 / P40.T;
    const tempo = (day: string, hr: number) => {
      t.stores.plannedSession.put({ ...built(`t-${day}`, "T", `${day}T18:00`), status: "done" });
      const laps = [
        { durMin: 15, distM: 2400, avgHr: 135 },
        { durMin: 20, distM: 20 * tSpeed, avgHr: hr },
      ];
      const run = { id: `run-${day}`, start: `${day}T18:05`, durMin: 35, distM: 2400 + 20 * tSpeed, maxHr: 190 };
      t.stores.activity.put({ ...run, laps, sessionId: `t-${day}` });
      return t.services.fitness.afterRun({ ...run, laps, sessionId: `t-${day}` });
    };
    tempo("2026-10-20", 170);
    tempo("2026-10-27", 170);
    expect(tempo("2026-11-10", 165)).toBeNull();
    expect(tempo("2026-11-13", 165)).toMatchObject({ kind: "vdot", ruleId: "RC14", from: 40.4 });
  });

  it("proposes a level when two synced tempos run 5 bpm under the threshold heart rate of her test (RC15)", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-10-01", date: "2026-10-01", vdot: 40, source: "test" });
    // The app's test: 20 min all out at 180 bpm, a threshold heart rate of 171 (F14).
    t.stores.plannedSession.put({ ...built("test", "TEST", "2026-10-25T18:00"), status: "done" });
    const testLaps = [
      { durMin: 10, distM: 1600, avgHr: 140 },
      { durMin: 20, distM: 4800, avgHr: 180 },
    ];
    t.stores.activity.put({
      id: "run-test",
      start: "2026-10-25T18:05",
      durMin: 30,
      distM: 6400,
      maxHr: 190,
      laps: testLaps,
      sessionId: "test",
    });
    const tSpeed = 60_000 / P40.T;
    const tempo = (day: string, hr: number) => {
      t.stores.plannedSession.put({ ...built(`t-${day}`, "T", `${day}T18:00`), status: "done" });
      const laps = [
        { durMin: 15, distM: 2400, avgHr: 135 },
        { durMin: 20, distM: 20 * tSpeed, avgHr: hr },
      ];
      const run = { id: `run-${day}`, start: `${day}T18:05`, durMin: 35, distM: 2400 + 20 * tSpeed, maxHr: 190 };
      t.stores.activity.put({ ...run, laps, sessionId: `t-${day}` });
      return t.services.fitness.afterRun({ ...run, laps, sessionId: `t-${day}` });
    };
    expect(tempo("2026-11-10", 166)).toBeNull();
    expect(tempo("2026-11-13", 166)).toMatchObject({ kind: "vdot", ruleId: "RC15", from: 40, to: 41 });
  });

  it("proposes a test when Garmin VO2max moved for 14 days, and accepting it puts the test in place of the next Q (RC7)", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.dailySignal.put({ id: "2026-11-01", vo2max: 40 });
    for (let k = 2; k <= 16; k++)
      t.stores.dailySignal.put({ id: `2026-11-${String(k).padStart(2, "0")}`, vo2max: 42.5 });
    t.stores.plannedSession.put(built("q", "I", "2026-11-19T18:00"));
    t.services.fitness.afterRun({ id: "run", start: "2026-11-16T07:00", durMin: 40, distM: 7000 });
    const [proposal] = t.services.fitness.pending();
    expect(proposal).toMatchObject({ kind: "test", ruleId: "RC7" });
    t.services.fitness.accept(proposal?.id ?? "");
    expect(t.stores.plannedSession.get("q")).toMatchObject({ type: "TEST", start: "2026-11-19T18:00" });
    expect(level(t)).toBe(40);
  });

  it("reads easy runs felt hard on mornings of confirmed fatigue as fatigue: no proposal (RC5, P9)", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    // 28 calm mornings, then high resting heart rate and short nights from the 10th.
    for (let k = 0; k < 35; k++) {
      const id = addDays("2026-10-12", k);
      const tired = id >= "2026-11-09";
      t.stores.dailySignal.put({ id, rhr: tired ? 61 : 52 + (k % 2), sleepMin: tired ? 320 : 450 + (k % 3) * 10 });
    }
    for (const day of ["2026-11-10", "2026-11-12", "2026-11-14"]) {
      t.stores.plannedSession.put({ ...built(`e-${day}`, "E", `${day}T18:00`), status: "done" });
      t.stores.activity.put({
        id: `run-${day}`,
        start: `${day}T18:05`,
        durMin: 45,
        distM: 7000,
        sessionId: `e-${day}`,
      });
      t.services.fitness.logFeel(`run-${day}`, "hard");
    }
    expect(t.services.fitness.pending()).toEqual([]);
  });

  it("after a fever, feeling better starts the easy return (EV9)", async () => {
    const t = await ready();
    t.stores.health.put({ id: "current", value: { kind: "sick", since: "2026-11-14" } });
    await change(t, "POST", "/api/feel-better");
    expect(t.services.plan.health()).toEqual({
      kind: "recovering",
      easyUntil: "2026-11-19",
      qEasierUntil: "2026-11-26",
      since: "2026-11-14",
    });
    expect((await t.call("POST", "/api/feel-better")).status).toBe(400);
  });

  it("with strong pain, advises rest or bike and caps today's run to 20 easy minutes", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("tonight", "T", "2026-11-16T18:00", 60));

    const pain = await change(t, "POST", "/api/unavailable", { reason: "pain", where: "genou", walking0to10: 5 });

    expect(pain.warnings[0]).toContain("Repos ou vélo");
    expect(t.services.plan.health()).toMatchObject({ kind: "pain", level: 5, where: "genou" });
    expect(t.stores.plannedSession.get("tonight")).toMatchObject({ type: "E", durMin: 20, pilot: "rpe" });
  });

  it("follows a new timetable and moves the run a class now covers", async () => {
    const t = await ready({ ics: fixture("timetable-v1.ics") });
    t.stores.plannedSession.put(built("easy", "E", "2026-11-17T14:00"));
    await t.services.timetable.refresh();
    const run = t.stores.plannedSession.get("easy");
    expect(run?.start).not.toBe("2026-11-17T14:00");
    expect(run?.start.slice(0, 10)).toBe("2026-11-17");
  });

  it("moves tonight's long run when she adds legs right after it, and says which and why (EV22)", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("long", "L", "2026-11-16T17:00", 66));
    const r = await change(t, "POST", "/api/events", {
      ...legs,
      start: "2026-11-16T18:45",
      end: "2026-11-16T19:45",
    });
    expect(t.stores.plannedSession.get("long")?.start).not.toBe("2026-11-16T17:00");
    expect(r.change?.summary).toMatch(
      /^Muscu ajoutée · Sortie longue passée à .+ : moins d'1 h entre ta course et ta séance jambes$/,
    );
    expect(r.warnings.join()).not.toContain("conflit");
    await t.call("POST", `/api/changes/${r.change?.id}/undo`);
    expect(t.stores.plannedSession.get("long")?.start).toBe("2026-11-16T17:00");
  });

  it("asks about a session that is over, then records it done or skipped, never made up (EV21)", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("morning", "E", "2026-11-16T07:00"));
    t.stores.plannedSession.put(built("later", "E", "2026-11-18T18:00"));
    const today = async () => todaySchema.parse((await t.call("GET", "/api/today")).json);
    expect((await today()).toConfirm?.id).toBe("morning");

    const done = await change(t, "POST", "/api/sessions/morning/done");
    expect(done.change?.summary).toBe("Séance faite");
    expect(t.stores.plannedSession.get("morning")?.status).toBe("done");
    expect((await today()).toConfirm).toBeNull();

    await t.call("POST", `/api/changes/${done.change?.id}/undo`);
    const skipped = await change(t, "POST", "/api/sessions/morning/skip");
    expect(skipped.change?.summary).toBe("Séance sautée");
    expect(t.stores.plannedSession.get("morning")?.status).toBe("skipped");
    expect(t.stores.plannedSession.get("later")?.start).toBe("2026-11-18T18:00");
    // A session still ahead cannot be done yet, but can be passed.
    expect((await t.call("POST", "/api/sessions/later/done")).status).toBe(400);
    expect((await change(t, "POST", "/api/sessions/later/skip")).status).toBe(200);
  });

  it("rebuilds the weeks with her settings at the end of onboarding: every run asked for, none today (P25)", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    // Onboarding sends the goal first, with the default profile, then her own settings.
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    await change(t, "PATCH", "/api/profile", {
      runsPerWeek: 4,
      earliest: "17:00",
      latestEnd: "21:30",
      noRunDays: [],
      bedtime: "23:00",
      useSleepHr: true,
      travelMin: 0,
    });
    const next = t.stores.plannedSession.overlapping("2026-11-23T00:00", "2026-11-30T00:00");
    expect(next).toHaveLength(4);
    expect(next.every((s) => s.start.slice(11) >= "17:00")).toBe(true);
    expect(next.find((s) => s.type === "L")?.start.slice(0, 10)).toBe("2026-11-29");
    const thisWeek = t.stores.plannedSession.overlapping("2026-11-16T00:00", "2026-11-23T00:00");
    expect(thisWeek.some((s) => s.start.startsWith("2026-11-16"))).toBe(false);
  });

  it("replans the weeks when the settings change", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("early", "E", "2026-11-18T07:00"));
    await change(t, "PATCH", "/api/profile", { earliest: "09:00" });
    expect(t.stores.plannedSession.get("early")?.start.slice(11)).not.toBe("07:00");
  });
});

describe("coach adapter: her evening of 23 November (audit 26/11/2026)", () => {
  /** Monday 23 November, 22:07 in Paris: she has just finished onboarding. */
  const MONDAY_EVENING = new Date("2026-11-23T21:07:59Z");
  const HER_RUNS: [string, PlannedSession["type"], string, number][] = [
    ["2026-11-23-1", "E", "2026-11-26T18:00", 45],
    ["2026-11-23-2", "L", "2026-11-29T16:00", 90],
    ["2026-11-30-0", "E", "2026-12-01T18:00", 45],
    ["2026-11-30-1", "E", "2026-12-03T18:00", 45],
    ["2026-11-30-2", "L", "2026-12-06T16:00", 90],
  ];

  async function herWeek() {
    const t = await ready({ onboarded: true });
    t.setNow(MONDAY_EVENING);
    t.stores.profile.put({ id: "current", value: { ...defaultProfile, earliest: "10:00", latestEnd: "21:30" } });
    for (const [id, type, start, dur] of HER_RUNS) t.stores.plannedSession.put(built(id, type, start, dur));
    return t;
  }

  it("reads « Pas après 0:00 » as midnight and keeps every run planned, then at 23:45 too", async () => {
    const t = await herWeek();
    await change(t, "PATCH", "/api/profile", { latestEnd: "00:00" });
    await change(t, "PATCH", "/api/profile", { latestEnd: "23:45" });
    for (const [id, , start] of HER_RUNS)
      expect(t.stores.plannedSession.get(id)).toMatchObject({ status: "planned", start });
  });

  it("refuses hours that leave no room for a run, and saves nothing", async () => {
    const t = await herWeek();
    const r = await t.call("PATCH", "/api/profile", { earliest: "21:00", latestEnd: "21:20" });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.json)).toContain("moins de 30 min pour courir");
    expect(t.stores.profile.get("current")?.value.latestEnd).toBe("21:30");
  });

  it("puts back at start the runs a settings change skipped, not the one she skipped, once", async () => {
    const t = await herWeek();
    const skip = (id: string) => {
      const s = t.stores.plannedSession.get(id);
      return { table: "planned_session" as const, id, after: s ? { ...s, status: "skipped" as const } : null };
    };
    const profile = { id: "current", value: { ...defaultProfile, earliest: "10:00", latestEnd: "00:00" } };
    t.services.changes.record("Réglages enregistrés", [
      { table: "profile", id: "current", after: profile },
      ...HER_RUNS.slice(0, 4).map(([id]) => skip(id)),
    ]);
    t.services.changes.record("Ta semaine est prête", [skip("2026-11-30-2")]);
    t.services.changes.record("Réglages enregistrés", [
      { table: "profile", id: "current", after: { ...profile, value: { ...profile.value, latestEnd: "23:45" } } },
    ]);
    t.stores.plannedSession.put(built("own", "E", "2026-11-27T18:00"));
    t.services.changes.record("Séance sautée", [skip("own")]);

    const repaired = t.services.plan.restoreReplanSkips();

    expect(repaired.change?.summary).toBe("Séances remises au plan");
    for (const [id, , start] of HER_RUNS)
      expect(t.stores.plannedSession.get(id)).toMatchObject({ status: "planned", start });
    expect(t.stores.plannedSession.get("own")?.status).toBe("skipped");
    expect(t.services.plan.restoreReplanSkips().change).toBeNull();
  });

  it("moves a run left on a day without runs as soon as any change finds it a slot (A4, PL-30)", async () => {
    const t = await herWeek();
    // A settings change found no slot for Sunday's long run: it stayed there, with the A4 warning.
    t.stores.profile.put({
      id: "current",
      value: { ...defaultProfile, earliest: "10:00", latestEnd: "21:30", noRunDays: [7] },
    });
    await change(t, "POST", "/api/sessions/2026-11-23-1/skip");
    const long = t.stores.plannedSession.get("2026-11-23-2");
    expect(long?.status).toBe("planned");
    expect(new Date(`${long?.start.slice(0, 10)}T00:00Z`).getUTCDay()).not.toBe(0);
  });

  it("moves a run still ahead that was skipped, and it is planned again", async () => {
    const t = await herWeek();
    const thu = t.stores.plannedSession.get("2026-11-23-1");
    if (thu) t.stores.plannedSession.put({ ...thu, status: "skipped" });
    const moved = await change(t, "POST", "/api/sessions/2026-11-23-1/move", { start: "2026-11-27T18:00" });
    expect(moved.status).toBe(200);
    expect(t.stores.plannedSession.get("2026-11-23-1")).toMatchObject({ status: "planned", start: "2026-11-27T18:00" });
  });
});

describe("coach adapter: Anna's three weeks (parcours final)", () => {
  /** A semi started on Sunday 18:00 for a runner of the evening: her Garmin runs all start at 18:30. */
  async function eveningRunner() {
    const t = await ready();
    t.setNow(SUNDAY_6PM);
    for (let w = 1; w <= 8; w++)
      for (const d of [0, 2, 4, 6])
        t.stores.activity.put({
          id: `h${w}-${d}`,
          start: `${addDays("2026-11-16", d - 7 * w)}T18:30`,
          durMin: 45,
          distM: 7300,
        });
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    const week = () => t.stores.plannedSession.overlapping("2026-11-16T00:00", "2026-11-23T00:00");
    return { t, week };
  }

  it("places her runs at the hour she usually runs when she stated none (F1, S7)", async () => {
    const { week } = await eveningRunner();
    expect(week().length).toBeGreaterThan(0);
    expect(week().every((s) => s.start.slice(11) >= "17:00")).toBe(true);
  });

  // Audit parcours réel G1: footings at 18:30, long runs on Sunday at 9:30; the long run went to 18:30.
  it("places her long run at the hour of her long runs, her footings at her weekday hour (S7)", async () => {
    const t = await ready();
    t.setNow(new Date("2026-11-15T08:00:00Z"));
    for (let w = 1; w <= 8; w++)
      for (const [d, clock, durMin] of [
        [0, "18:30", 45],
        [3, "18:30", 45],
        [6, "09:30", 95],
      ] as const)
        t.stores.activity.put({
          id: `h${w}-${d}`,
          start: `${addDays("2026-11-16", d - 7 * w)}T${clock}`,
          durMin,
          distM: durMin * 160,
        });
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-03-14" } });
    const next = t.stores.plannedSession.overlapping("2026-11-16T00:00", "2026-11-23T00:00");
    const long = next.find((s) => s.type === "L");
    expect(long?.start.slice(11)).toBe("09:30");
    expect(next.filter((s) => s.type !== "L").every((s) => s.start.slice(11) === "18:30")).toBe(true);
  });

  it("says a new number of runs without a false count of moved runs, and Annuler gives the week back (F2)", async () => {
    const { t, week } = await eveningRunner();
    t.setNow(new Date("2026-11-17T07:00:00Z"));
    const before = JSON.stringify(week());
    const saved = await change(t, "PATCH", "/api/profile", { runsPerWeek: 5 });
    expect(saved.change?.summary).toBe("Reggie a réorganisé ta semaine");
    expect(JSON.stringify(week())).not.toBe(before);
    await t.call("POST", `/api/changes/${saved.change?.id}/undo`);
    expect(JSON.stringify(week())).toBe(before);
  });

  it("shortens the sessions ahead as soon as a cold is said, and gives them back on « Ça va mieux » (F3, F4)", async () => {
    const { t, week } = await eveningRunner();
    t.setNow(new Date("2026-11-16T07:00:00Z"));
    const full = week().map((s) => s.durMin);
    const cold = await change(t, "POST", "/api/unavailable", { reason: "sick", feverOrChest: false });
    expect(week().every((s, i) => s.type !== "L" && s.durMin <= Math.max(15, (full[i] ?? 0) / 2))).toBe(true);
    // The morning decision leaves them as they are: never halved twice.
    t.setNow(new Date("2026-11-17T09:00:00Z"));
    const shortened = JSON.stringify(week());
    t.services.plan.morningDecision();
    expect(week().map((s) => s.durMin)).toEqual(JSON.parse(shortened).map((s: PlannedSession) => s.durMin));

    const better = await change(t, "POST", "/api/feel-better");
    expect(better.change?.summary).toBe("Ça va mieux : 3 jours sans fractionné, puis tes séances reprennent");
    expect(t.services.plan.health()).toEqual({ kind: "easy", easyUntil: "2026-11-20" });
    const ahead = week().filter((s) => s.start >= "2026-11-18");
    expect(ahead.reduce((sum, s) => sum + s.durMin, 0)).toBeGreaterThan(
      JSON.parse(shortened)
        .filter((s: PlannedSession) => s.start >= "2026-11-18")
        .reduce((sum: number, s: PlannedSession) => sum + s.durMin, 0),
    );
    await t.call("POST", `/api/changes/${better.change?.id}/undo`);
    await t.call("POST", `/api/changes/${cold.change?.id}/undo`);
    expect(week().map((s) => s.durMin)).toEqual(full);
  });
});

describe("coach adapter: morning decision", () => {
  function signals(t: ReturnType<typeof setup>, today: { rhr: number; sleepMin?: number }) {
    for (let d = 1; d <= 20; d++) t.stores.dailySignal.put({ id: addDays("2026-11-16", -d), rhr: 50, sleepMin: 480 });
    t.stores.dailySignal.put({ id: "2026-11-16", ...today });
  }

  it("lightens a hard run when two signals agree, then freezes it", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("tonight", "T", "2026-11-16T18:00", 60));
    signals(t, { rhr: 60, sleepMin: 300 });

    const decided = t.services.plan.morningDecision();

    expect(decided?.change?.summary).toBe("Séance du jour allégée");
    expect(t.stores.plannedSession.get("tonight")).toMatchObject({ type: "E", frozen: true });
    expect(t.services.plan.morningDecision()).toBeNull();
  });

  it("decides 2 h before an early run even before the night is in (D1), not earlier", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("dawn", "E", "2026-11-16T07:00"));
    t.setNow(new Date("2026-11-16T03:55:00Z")); // 04:55
    expect(t.services.plan.morningDecision()).toBeNull();
    t.setNow(new Date("2026-11-16T04:00:00Z")); // 05:00
    expect(t.services.plan.morningDecision()?.change?.summary).toBe("Séance du jour confirmée");
    expect(t.stores.plannedSession.get("dawn")?.frozen).toBe(true);
  });

  it("keeps an evening run open until 10:00 without the night's sleep", async () => {
    const t = await ready();
    t.stores.plannedSession.put(built("evening", "E", "2026-11-16T18:00"));
    expect(t.services.plan.morningDecision()).toBeNull();
    t.setNow(new Date("2026-11-16T09:00:00Z"));
    expect(t.services.plan.morningDecision()).not.toBeNull();
  });

  it("adapts today's run to a fever, and advises rest when four signals fire", async () => {
    const t = await ready();
    t.stores.health.put({ id: "current", value: { kind: "sick", since: "2026-11-15" } });
    t.stores.plannedSession.put(built("tonight", "I", "2026-11-16T18:00", 60));
    t.stores.calendarEvent.put({
      id: "exam",
      kind: "exam",
      title: "Partiel",
      start: "2026-11-17T09:00",
      end: "2026-11-17T11:00",
      manual: false,
      cancelled: false,
      recurrence: "none",
      exceptions: [],
    });
    for (let d = 1; d <= 20; d++)
      t.stores.dailySignal.put({
        id: addDays("2026-11-16", -d),
        rhr: 50 + (d % 2),
        sleepMin: 480 + (d % 3) * 10,
        bodyBatteryWake: 80 + (d % 2) * 4,
        stressAvg: 25 + (d % 2),
      });
    t.stores.dailySignal.put({ id: "2026-11-16", rhr: 62, sleepMin: 240, bodyBatteryWake: 30, stressAvg: 60 });

    const decided = t.services.plan.morningDecision();

    expect(decided?.change?.summary).toBe("Repos proposé aujourd'hui");
    expect(decided?.warnings).toContain(
      "Repos conseillé aujourd'hui : cœur au repos plus haut que d'habitude, nuit courte, récupération basse sur ta montre et un examen aujourd'hui ou demain.",
    );
    expect(t.services.plan.today().note).toMatch(/^Repos conseillé : cœur au repos/);
    expect(t.stores.plannedSession.get("tonight")).toMatchObject({ type: "E", frozen: true });
  });
});

describe("coach adapter: fitness and recalibration", () => {
  function garminRun(id: number, start: string, over: Partial<GarminActivity> = {}): GarminActivity {
    return {
      id,
      type: "running",
      startTimeLocal: start,
      startTimeGmt: null,
      durationS: 22 * 60,
      distanceM: 5000,
      avgSpeedMps: null,
      avgPaceSPerKm: null,
      avgHr: 182,
      maxHr: 192,
      elevationGainM: 0,
      feel: null,
      rpe: null,
      ...over,
    };
  }

  it("estimates a provisional level from the declared time when the programme starts", async () => {
    const t = await ready();
    await t.call("PUT", "/api/program", {
      goal: { distanceM: 10000, date: "2027-03-14" },
      declaredTime: { distanceM: 10000, minutes: 52 },
    });
    expect(t.stores.fitnessEstimate.list().at(-1)).toMatchObject({ source: "declared", provisional: true });
    expect(t.services.plan.coachState().sessions.length).toBeGreaterThan(0);
  });

  it("estimates the first level from a hard Garmin run, then proposes the measured one over a provisional level", async () => {
    const bridge = fakeBridge();
    const t = await ready({ bridge, onboarded: true });
    const garmin = t.services.garmin;
    if (!garmin) throw new Error("garmin service missing");

    bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-14 09:00:00")]);
    await garmin.syncActivities();
    expect(t.stores.fitnessEstimate.list().at(-1)).toMatchObject({ provisional: false });

    t.stores.fitnessEstimate.put({
      id: "2026-11-16",
      date: "2026-11-16",
      vdot: 38,
      source: "declared",
      provisional: true,
    });
    bridge.recentActivities.mockResolvedValue([garminRun(2, "2026-11-16 07:00:00", { durationS: 21 * 60 })]);
    await garmin.syncActivities();

    const pending = z.array(proposalSchema).parse((await t.call("GET", "/api/proposals")).json);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ ruleId: "F10", from: 38, status: "pending" });
  });

  it("applies an accepted proposal to future paces, and undo brings the old level back", async () => {
    const t = await ready();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(built("tempo", "T", "2026-11-19T18:00"));
    const before = t.stores.plannedSession.get("tempo");
    t.stores.proposal.put({
      id: "p1",
      kind: "vdot",
      from: 40,
      to: 42,
      ruleId: "RC1",
      evidence: ["garmin:9"],
      expiresOn: "2026-11-30",
      status: "pending",
    });

    const accepted = await change(t, "POST", "/api/proposals/p1/accept");

    expect(accepted.change?.summary).toBe("Allures mises à jour");
    expect(level(t)).toBe(42);
    expect(t.stores.plannedSession.get("tempo")?.steps.find((s) => s.zone === "T")?.target.paceSKm).toEqual([
      paces(42).T,
      paces(42).T,
    ]);
    expect((await t.call("GET", "/api/proposals")).json).toEqual([]);
    expect((await t.call("POST", "/api/proposals/p1/accept")).status).toBe(403);

    await t.call("POST", `/api/changes/${accepted.change?.id}/undo`);
    expect(level(t)).toBe(40);
    expect(t.stores.plannedSession.get("tempo")).toEqual(before);
    expect(t.stores.proposal.get("p1")?.status).toBe("pending");
  });

  it("declines a proposal in one tap, undoably", async () => {
    const t = await ready();
    t.stores.proposal.put({
      id: "p2",
      kind: "test",
      from: 42,
      to: 44.5,
      ruleId: "RC7",
      evidence: [],
      expiresOn: "2026-11-30",
      status: "pending",
    });
    const declined = await change(t, "POST", "/api/proposals/p2/decline");
    expect(t.stores.proposal.get("p2")).toMatchObject({ status: "declined", decidedOn: "2026-11-16" });
    await t.call("POST", `/api/changes/${declined.change?.id}/undo`);
    expect(t.stores.proposal.get("p2")?.status).toBe("pending");
    expect((await t.call("POST", "/api/proposals/missing/decline")).status).toBe(404);
  });
});

describe("coach adapter: what she actually ran (M10)", () => {
  /** A Garmin lap of `min` minutes at `paceSKm`. */
  const lap = (min: number, paceSKm: number) => ({
    durationS: min * 60,
    distanceM: (min * 60_000) / paceSKm,
    avgSpeedMps: null,
    avgHr: null,
  });
  const laps = [lap(15, P40.E), lap(20, P40.T), lap(10, P40.E)];
  const tempo: GarminActivity = {
    id: 7,
    type: "running",
    startTimeLocal: "2026-11-17 18:00:00",
    startTimeGmt: null,
    durationS: 45 * 60,
    distanceM: laps.reduce((s, l) => s + l.distanceM, 0),
    avgSpeedMps: null,
    avgPaceSPerKm: null,
    avgHr: 160,
    maxHr: 185,
    elevationGainM: 0,
    feel: null,
    rpe: null,
  };

  it("moves the next hard session after a footing run as a tempo, says so on Aujourd'hui, and Annuler takes both back", async () => {
    const bridge = fakeBridge();
    const t = await ready({ bridge, onboarded: true });
    const garmin = t.services.garmin;
    if (!garmin) throw new Error("garmin service missing");
    // Tuesday 19:00, just after the run.
    t.setNow(new Date("2026-11-17T18:00:00Z"));
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(built("footing", "E", "2026-11-17T18:00"));
    t.stores.plannedSession.put(built("seuil", "T", "2026-11-18T18:00"));
    bridge.recentActivities.mockResolvedValue([tempo]);
    bridge.activityLaps.mockResolvedValue(laps);

    await garmin.syncActivities();

    // Never the day after the tempo (H4); Thursday morning is still under 48 h (S12), Friday is not, at the hour she runs.
    expect(t.stores.plannedSession.get("seuil")?.start).toBe("2026-11-20T18:00");
    const today = todaySchema.parse((await t.call("GET", "/api/today")).json);
    expect(today.adapted).toBe("Ton footing de mardi ressemblait plutôt à un tempo : je décale ton seuil à vendredi.");

    const adapted = t.stores.changeLog.list().find((c) => c.summary === today.adapted);
    expect((await t.call("POST", `/api/changes/${adapted?.id}/undo`)).status).toBe(200);
    expect(t.stores.plannedSession.get("seuil")?.start).toBe("2026-11-18T18:00");
    expect(todaySchema.parse((await t.call("GET", "/api/today")).json).adapted).toBeUndefined();
  });

  it("counts a run she added: the footing ahead shrinks under G2, and Aujourd'hui says so (AD4)", async () => {
    const t = await ready();
    t.setNow(new Date("2026-11-18T12:00:00Z"));
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    for (const k of [1, 2, 3, 4])
      t.stores.activity.put({
        id: `w${k}`,
        start: `${addDays("2026-11-16", -7 * k)}T08:00`,
        durMin: 160,
        distM: 26000,
      });
    t.stores.plannedSession.put({ ...built("lundi", "E", "2026-11-16T18:00"), status: "done" });
    t.stores.activity.put({ id: "lundi-run", start: "2026-11-16T18:00", durMin: 45, distM: 7300, sessionId: "lundi" });
    t.stores.plannedSession.put(built("vendredi", "E", "2026-11-20T18:00"));
    t.stores.plannedSession.put(built("dimanche", "L", "2026-11-22T10:00", 60));
    const extra = { id: "garmin:9", start: "2026-11-18T11:00", durMin: 40, distM: 6500 };
    t.stores.activity.put(extra);

    t.services.plan.adaptToRun(extra);

    expect(t.stores.plannedSession.get("vendredi")?.durMin).toBe(31);
    expect(todaySchema.parse((await t.call("GET", "/api/today")).json).adapted).toBe(
      "Ta course en plus de mercredi compte dans ta semaine : je raccourcis ton footing de vendredi.",
    );
  });

  it("changes nothing after a footing run as planned", async () => {
    const t = await ready();
    t.setNow(new Date("2026-11-17T18:00:00Z"));
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(built("footing", "E", "2026-11-17T18:00"));
    t.stores.plannedSession.put(built("seuil", "T", "2026-11-18T18:00"));
    const run = {
      id: "garmin:8",
      start: "2026-11-17T18:00",
      durMin: 45,
      distM: (45 * 60_000) / P40.E,
      sessionId: "footing",
    };
    expect(t.services.plan.adaptToRun(run)?.change).toBeNull();
    expect(t.stores.plannedSession.get("seuil")?.start).toBe("2026-11-18T18:00");
  });

  it("reads a feel with the run she did: a tempo felt hard is not an easy run felt hard (SG4)", () => {
    const e = built("footing", "E", "2026-11-17T18:00");
    const run = {
      id: "r",
      start: e.start,
      durMin: 45,
      distM: 9000,
      laps: laps.map((l) => ({ durMin: l.durationS / 60, distM: l.distanceM })),
    };
    const feel = coachAdapter.readFeel(e, run, 40);
    expect(feel.rpeDone).toBeGreaterThan(4);
    expect(feel.paceRatio).toBeGreaterThan(1);
  });
});

describe("watch latency", () => {
  it("sends a moved session to the watch right away, and marks it failed when Garmin refuses", async () => {
    const bridge = fakeBridge();
    const t = await ready({ bridge, onboarded: true });
    t.stores.plannedSession.put(built("easy", "E", "2026-11-18T18:00"));

    await t.call("POST", "/api/sessions/easy/move", { start: "2026-11-19T07:30" });
    await vi.waitFor(() => expect(t.stores.watchSync.get("easy")?.status).toBe("sent"));

    bridge.createWorkout.mockRejectedValue(new Error("refusé"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await t.call("POST", "/api/sessions/easy/move", { start: "2026-11-20T07:30" });
    await vi.waitFor(() => expect(t.stores.watchSync.get("easy")?.status).toBe("failed"));
  });

  it("gives one pace to sessions stored with a range at start, and sends them again to the watch (C4)", async () => {
    const bridge = fakeBridge();
    const t = await ready({ bridge, onboarded: true });
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    // Stored before one pace per step: « 6'05 à 7'16 /km ».
    const ranged = (id: string, start: string, over: Partial<PlannedSession> = {}): PlannedSession => {
      const s = built(id, "L", start, 90);
      const steps = s.steps.map((st) => ({ ...st, target: { ...st.target, paceSKm: [365, 436] as [number, number] } }));
      return { ...s, steps, ...over };
    };
    const kept = [
      ranged("past", "2026-11-16T07:00"),
      ranged("soon", "2026-11-16T18:00"),
      ranged("frozen", "2026-11-18T18:00", { frozen: true }),
    ];
    for (const s of [...kept, ranged("long", "2026-11-21T09:00")]) {
      t.stores.plannedSession.put(s);
      t.stores.watchSync.put({ id: s.id, status: "sent", hash: workoutHash(s) });
    }

    expect(t.services.plan.repairPaceRanges().change).not.toBeNull();

    for (const s of kept) expect(t.stores.plannedSession.get(s.id)).toEqual(s);
    const long = t.stores.plannedSession.get("long");
    expect(long?.steps.map((st) => st.target.paceSKm)).toEqual(long?.steps.map(() => [P40.E, P40.E]));
    await vi.waitFor(() => expect(bridge.createWorkout).toHaveBeenCalledTimes(1));
    expect(t.stores.watchSync.get("long")?.hash).toBe(long && workoutHash(long));
    expect(t.services.plan.repairPaceRanges().change).toBeNull();
  });
});

describe("coach adapter: the programme's plan", () => {
  const program = async (t: Awaited<ReturnType<typeof ready>>) =>
    programViewSchema.parse((await t.call("GET", "/api/program")).json);

  it("returns the phases from the Monday after the start, and rates her target like onboarding", async () => {
    const t = await ready();
    t.setNow(SUNDAY_6PM);
    expect(await program(t)).toEqual({ goal: null });

    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    const goal = { distanceM: 10000, date: "2027-03-14", targetMin: 52 };
    await t.call("PUT", "/api/program", { goal });
    const { plan } = await program(t);
    expect(plan?.firstMonday).toBe("2026-11-16");
    expect(plan?.phases.map((p) => p.phase)).toEqual(["base", "dev", "spe", "taper"]);
    expect(plan?.phases.reduce((sum, p) => sum + p.weeks, 0)).toBe(17);
    expect(plan?.verdict).toBe("atteignable");
    expect(plan?.odds).toMatchObject({ weeks: 16 });
    const odds = plan?.odds;
    if (!odds) throw new Error("odds expected");
    expect(odds.gain).toBeCloseTo((odds.currentMin - 52) / odds.currentMin);

    await t.call("PUT", "/api/program", { goal: { ...goal, targetMin: 30 } });
    expect((await program(t)).plan?.verdict).toBe("ambitieux");
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    expect((await program(t)).plan?.verdict).toBeUndefined();
  });

  it("keeps the phases for a new target time alone, and restarts them for a new date (EV-22)", async () => {
    const t = await ready();
    t.setNow(SUNDAY_6PM);
    history(t, "2026-11-16");
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    const goal = { distanceM: 10000, date: "2027-03-14", targetMin: 52 };
    await t.call("PUT", "/api/program", { goal });
    const before = (await program(t)).plan;

    t.setNow(new Date("2026-11-25T08:00:00Z"));
    await t.call("PUT", "/api/program", { goal: { ...goal, targetMin: 48 } });
    const target = (await program(t)).plan;
    expect({ firstMonday: target?.firstMonday, phases: target?.phases }).toEqual({
      firstMonday: before?.firstMonday,
      phases: before?.phases,
    });

    await t.call("PUT", "/api/program", { goal: { ...goal, date: "2027-04-11" } });
    // Restarted on a Wednesday: that week, which runs plan week 1, is « Semaine 1 » and the next one week 2.
    const restarted = (await program(t)).plan;
    expect(restarted?.firstMonday).toBe("2026-11-23");
    expect(restarted?.phases[0]?.weeks).toBeGreaterThan(0);
  });

  it("has no plan until her level is known", async () => {
    const t = await ready();
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    expect((await program(t)).plan).toBeUndefined();
  });
});
