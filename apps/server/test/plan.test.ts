import { changeResponseSchema, profileSchema, todaySchema, weekSchema } from "@annarrive/protocol";
import { describe, expect, it } from "vitest";
import type { CoachPort } from "../src/coach-port.ts";
import { fakeCoach, session, setup } from "./helpers.ts";

const strength = {
  kind: "strength",
  title: "Jambes",
  start: "2026-11-17T18:00",
  end: "2026-11-17T19:00",
  recurrence: "weekly",
};

async function ready() {
  const t = setup();
  await t.login();
  return t;
}

async function change(t: Awaited<ReturnType<typeof ready>>, method: string, path: string, body?: unknown) {
  const response = await t.call(method, path, body);
  return { status: response.status, ...changeResponseSchema.parse(response.json) };
}

async function undo(t: Awaited<ReturnType<typeof ready>>, id: string | undefined) {
  return t.call("POST", `/api/changes/${id}/undo`);
}

describe("today and week", () => {
  it("answers the first screen in one request, each part as its own route does", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("today", "2026-11-16T18:00"));
    const paths = ["/today", "/program", "/proposals", "/timetable", "/weeks/2026-W47", "/weeks/2026-W48"];

    const first = (await t.call("GET", "/api/first-screen")).json;

    expect(first).toEqual(
      Object.fromEntries(await Promise.all(paths.map(async (p) => [p, (await t.call("GET", `/api${p}`)).json]))),
    );
  });

  it("shows today's session and the day's events in order", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("today", "2026-11-16T18:00"));
    t.stores.plannedSession.put(session("tomorrow", "2026-11-17T18:00"));
    await t.call("POST", "/api/events", { ...strength, start: "2026-11-16T12:00", end: "2026-11-16T13:00" });

    const today = todaySchema.parse((await t.call("GET", "/api/today")).json);

    expect(today.date).toBe("2026-11-16");
    expect(today.session?.id).toBe("today");
    expect(today.events.map((e) => e.title)).toEqual(["Jambes"]);
  });

  it("returns no session on a rest day", async () => {
    const t = await ready();
    expect(todaySchema.parse((await t.call("GET", "/api/today")).json)).toEqual({
      date: "2026-11-16",
      session: null,
      activity: null,
      events: [],
      health: { kind: "ok" },
      toConfirm: null,
    });
  });

  it("lays out an ISO week day by day, recurring strength on each week, past weeks read-only", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", strength);
    t.stores.plannedSession.put(session("thu", "2026-11-26T07:30"));

    const next = weekSchema.parse((await t.call("GET", "/api/weeks/2026-W48")).json);
    expect(next.readOnly).toBe(false);
    expect(next.days.map((d) => d.date)).toEqual([
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
    ]);
    // Sent without the legs switch: not a legs day, so it holds back no hard run (H5).
    expect(next.days[1]?.events[0]).toMatchObject({ title: "Jambes", start: "2026-11-24T18:00", legs: false });
    expect(next.days[3]?.sessions[0]?.id).toBe("thu");

    expect(weekSchema.parse((await t.call("GET", "/api/weeks/2026-W46")).json).readOnly).toBe(true);
  });

  it("rejects a malformed week in French", async () => {
    const t = await ready();
    const response = await t.call("GET", "/api/weeks/2026-47");
    expect(response.status).toBe(400);
    expect(response.json).toEqual({ error: expect.stringContaining("semaine") });
  });
});

describe("calendar events", () => {
  it("adds a strength session, legs by default, and Annuler removes it", async () => {
    const t = await ready();
    const created = await change(t, "POST", "/api/events", strength);
    expect(created.status).toBe(201);
    expect(created.change?.summary).toBe("Muscu ajoutée");
    expect(t.stores.calendarEvent.list()).toHaveLength(1);

    expect((await undo(t, created.change?.id)).status).toBe(200);
    expect(t.stores.calendarEvent.list()).toHaveLength(0);
  });

  it("moves the run a new unavailability lands on, in the same change", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("run", "2026-11-18T18:00"));
    const created = await change(t, "POST", "/api/events", {
      kind: "unavailable",
      title: "Soirée chez Léa",
      start: "2026-11-18T17:00",
      end: "2026-11-18T22:00",
      recurrence: "none",
    });
    expect(created.change?.summary).toBe("Occupée ajoutée · Footing passé à mercredi 22:30");
    expect(t.stores.plannedSession.get("run")?.start).toBe("2026-11-18T22:30");

    await undo(t, created.change?.id);
    expect(t.stores.plannedSession.get("run")?.start).toBe("2026-11-18T18:00");
  });

  it("adds work on several days as one change, moves the run it covers, and one Annuler takes it all back", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("run", "2026-11-18T18:00"));
    const work = { kind: "work", title: "Coaching", recurrence: "weekly", legs: true };
    const created = await change(t, "POST", "/api/events", [
      { ...work, start: "2026-11-18T17:00", end: "2026-11-18T19:30", until: "2026-12-02", exceptions: ["2026-11-25"] },
      { ...work, start: "2026-11-20T17:00", end: "2026-11-20T19:30" },
    ]);
    expect(created.change?.summary).toMatch(/^Travail ajouté · Footing passé à /);
    expect(t.stores.calendarEvent.list()).toHaveLength(2);
    expect(t.stores.plannedSession.get("run")?.start).not.toBe("2026-11-18T18:00");
    const next = weekSchema.parse((await t.call("GET", "/api/weeks/2026-W48")).json);
    expect(next.days[2]?.events).toEqual([]);
    expect(next.days[4]?.events[0]).toMatchObject({ kind: "work", title: "Coaching", legs: true });

    await undo(t, created.change?.id);
    expect(t.stores.calendarEvent.list()).toHaveLength(0);
    expect(t.stores.plannedSession.get("run")?.start).toBe("2026-11-18T18:00");
  });

  it("gives every occurrence of work new hours, its days unchanged", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", { ...strength, kind: "work", title: "Coaching" });
    const [event] = t.stores.calendarEvent.list();
    const updated = await change(t, "PATCH", `/api/events/${event?.id}`, { hours: { start: "16:00", end: "19:00" } });
    expect(updated.change?.summary).toBe("Travail modifié");
    expect(t.stores.calendarEvent.get(event?.id ?? "")).toMatchObject({
      start: "2026-11-17T16:00",
      end: "2026-11-17T19:00",
      legs: false,
    });
    expect(
      (await t.call("PATCH", `/api/events/${event?.id}`, { hours: { start: "19:00", end: "16:00" } })).status,
    ).toBe(400);
  });

  it("updates an event and Annuler restores the exact previous version", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", strength);
    const [event] = t.stores.calendarEvent.list();
    const updated = await change(t, "PATCH", `/api/events/${event?.id}`, { legs: false, title: "Haut du corps" });
    expect(updated.change?.summary).toBe("Muscu modifiée");
    expect(t.stores.calendarEvent.get(event?.id ?? "")).toMatchObject({ legs: false, title: "Haut du corps" });

    await undo(t, updated.change?.id);
    expect(t.stores.calendarEvent.get(event?.id ?? "")).toEqual(event);
  });

  it("refuses an end before the start", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", strength);
    const [event] = t.stores.calendarEvent.list();
    expect((await t.call("POST", "/api/events", { ...strength, end: "2026-11-17T17:00" })).status).toBe(400);
    expect((await t.call("PATCH", `/api/events/${event?.id}`, { end: "2026-11-17T17:00" })).status).toBe(400);
  });

  it("deletes this week only, this week and the following, or the whole series", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", strength);
    const [event] = t.stores.calendarEvent.list();
    const id = event?.id ?? "";
    const weekDays = async (week: string) =>
      weekSchema.parse((await t.call("GET", `/api/weeks/${week}`)).json).days.flatMap((d) => d.events);

    await t.call("DELETE", `/api/events/${id}?scope=occurrence&date=2026-11-24`);
    expect(await weekDays("2026-W48")).toHaveLength(0);
    expect(await weekDays("2026-W49")).toHaveLength(1);

    await t.call("DELETE", `/api/events/${id}?scope=following&date=2026-12-01`);
    expect(await weekDays("2026-W49")).toHaveLength(0);
    expect(await weekDays("2026-W47")).toHaveLength(1);

    const deleted = await change(t, "DELETE", `/api/events/${id}?scope=following&date=2026-11-17`);
    expect(deleted.change?.summary).toBe("Muscu supprimée");
    expect(t.stores.calendarEvent.get(id)).toBeUndefined();
  });

  it("deletes a one-off event whatever the scope", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", { ...strength, kind: "revision", recurrence: "none" });
    const [event] = t.stores.calendarEvent.list();
    await t.call("DELETE", `/api/events/${event?.id}?scope=all`);
    expect(t.stores.calendarEvent.list()).toHaveLength(0);
  });

  it("repeats a biweekly session every other week until its last day", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", { ...strength, recurrence: "biweekly", until: "2026-12-10" });
    const count = async (week: string) =>
      weekSchema.parse((await t.call("GET", `/api/weeks/${week}`)).json).days.flatMap((d) => d.events).length;
    expect([
      await count("2026-W47"),
      await count("2026-W48"),
      await count("2026-W49"),
      await count("2026-W51"),
    ]).toEqual([1, 0, 1, 0]);
  });

  it("marks a class « n'a pas lieu », keeps it visible and frees its slot for the coach", async () => {
    const t = await ready();
    t.stores.calendarEvent.put({
      id: "ics:1",
      kind: "class",
      title: "UE2 PHYS",
      start: "2026-11-18T17:00",
      end: "2026-11-18T19:00",
      manual: false,
      cancelled: false,
      recurrence: "none",
      exceptions: [],
    });
    expect(t.services.plan.coachState().events).toHaveLength(1);

    const cancelled = await change(t, "POST", "/api/events/ics:1/cancel");
    expect(cancelled.change?.summary).toBe("Cours marqué « n'a pas lieu »");
    expect(t.services.plan.coachState().events).toHaveLength(0);
    expect(todaySchema.parse((await t.call("GET", "/api/today")).json).events).toHaveLength(0);

    expect((await t.call("PATCH", "/api/events/ics:1", { title: "x" })).status).toBe(403);
    expect((await t.call("DELETE", "/api/events/ics:1?scope=all")).status).toBe(403);

    await undo(t, cancelled.change?.id);
    expect(t.stores.calendarEvent.get("ics:1")?.cancelled).toBe(false);

    // "Le cours a lieu finalement", after the banner is gone.
    await change(t, "POST", "/api/events/ics:1/cancel");
    const restored = await change(t, "DELETE", "/api/events/ics:1/cancel");
    expect(restored.change?.summary).toBe("Cours remis à ta semaine");
    expect(t.stores.calendarEvent.get("ics:1")?.cancelled).toBe(false);
  });

  it("only cancels classes, and says so", async () => {
    const t = await ready();
    await t.call("POST", "/api/events", strength);
    const [event] = t.stores.calendarEvent.list();
    expect((await t.call("POST", `/api/events/${event?.id}/cancel`)).status).toBe(400);
    expect((await t.call("DELETE", `/api/events/${event?.id}/cancel`)).status).toBe(400);
    expect((await t.call("POST", "/api/events/nope/cancel")).status).toBe(404);
  });
});

describe("moving a session", () => {
  it("moves it, marks it manual, and Annuler puts it back", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("q", "2026-11-19T18:00", { type: "I" }));

    const moved = await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-18T18:00" });

    expect(moved.change?.summary).toBe("Fractionné passé à mercredi 18:00");
    expect(t.stores.plannedSession.get("q")).toMatchObject({ start: "2026-11-18T18:00", manual: true });
    await undo(t, moved.change?.id);
    expect(t.stores.plannedSession.get("q")).toMatchObject({ start: "2026-11-19T18:00", manual: false });
  });

  it("passes on the coach's one-line warning when Anna forces a slot", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("q", "2026-11-19T18:00"));
    const moved = await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-20T06:00" });
    expect(moved.warnings).toEqual(["Avant ton heure de début"]);
  });

  it("refuses the past, far weeks, done sessions and unknown ones", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("q", "2026-11-19T18:00"));
    t.stores.plannedSession.put(session("done", "2026-11-16T07:00", { status: "done" }));
    expect((await t.call("POST", "/api/sessions/q/move", { start: "2026-11-16T07:00" })).status).toBe(400);
    expect((await t.call("POST", "/api/sessions/q/move", { start: "2026-12-02T18:00" })).status).toBe(400);
    expect((await t.call("POST", "/api/sessions/done/move", { start: "2026-11-18T18:00" })).status).toBe(403);
    expect((await t.call("POST", "/api/sessions/nope/move", { start: "2026-11-18T18:00" })).status).toBe(404);
    expect((await t.call("POST", "/api/sessions/q/move", { start: "demain" })).status).toBe(400);
  });

  it("proposes slots from the coach, with side effects", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("q", "2026-11-19T18:00"));
    t.stores.plannedSession.put(session("e", "2026-11-20T18:00"));
    expect((await t.call("GET", "/api/sessions/q/slots")).json).toEqual({
      best: [{ slot: { start: "2026-11-18T18:00", end: "2026-11-18T18:45" }, reason: "même heure, mercredi" }],
      forbidden: [],
      sideEffects: ["Ton footing de jeudi passe à vendredi"],
    });
    expect((await t.call("GET", "/api/sessions/nope/slots")).status).toBe(404);
  });
});

describe("settings", () => {
  it("starts from the defaults of the spec, then saves a patch Annuler can undo", async () => {
    const t = await ready();
    expect(profileSchema.parse((await t.call("GET", "/api/profile")).json).runsPerWeek).toBe(3);

    const saved = await change(t, "PATCH", "/api/profile", { runsPerWeek: 4, bedtime: "22:30" });
    expect(saved.change?.summary).toBe("Reggie a réorganisé ta semaine");
    expect((await t.call("GET", "/api/profile")).json).toMatchObject({ runsPerWeek: 4, bedtime: "22:30" });

    await undo(t, saved.change?.id);
    expect((await t.call("GET", "/api/profile")).json).toMatchObject({ runsPerWeek: 3, bedtime: "23:00" });
  });

  it("gives a new profile 30 min between a run and a class, and says her usual hour until she sets one (S7, H1)", async () => {
    const t = await ready();
    t.stores.activity.put({ id: "a", start: "2026-11-10T18:10", durMin: 50, distM: 8000 });
    expect((await t.call("GET", "/api/profile")).json).toMatchObject({ travelMin: 30, usualHour: "18:00" });

    await change(t, "PATCH", "/api/profile", { preferredHour: "07:30", travelMin: 45 });
    expect(t.services.plan.profile()).toMatchObject({ preferredHour: "07:30", travelMin: 45 });
    const cleared = await change(t, "PATCH", "/api/profile", { preferredHour: null });
    expect(t.services.plan.profile()).not.toHaveProperty("preferredHour");
    await undo(t, cleared.change?.id);
    expect(t.services.plan.profile().preferredHour).toBe("07:30");
  });

  it("rejects an invalid setting", async () => {
    const t = await ready();
    expect((await t.call("PATCH", "/api/profile", { runsPerWeek: 9 })).status).toBe(400);
  });

  it("sets a goal, dates the plan from today and rebuilds this week and the next through the coach", async () => {
    const t = await ready();
    expect((await t.call("GET", "/api/program")).json).toEqual({ goal: null });
    const goal = { distanceM: 21097.5, date: "2027-03-14", targetMin: 110 };

    const saved = await change(t, "PUT", "/api/program", { goal });

    expect(saved.change?.summary).toBe("Objectif modifié");
    expect((await t.call("GET", "/api/program")).json).toEqual({ goal, startedOn: "2026-11-16" });
    expect(t.stores.plannedSession.get("built-2026-11-16")).toBeDefined();
    expect(t.stores.plannedSession.get("built-2026-11-23")).toBeDefined();
    await undo(t, saved.change?.id);
    expect(t.stores.plannedSession.get("built-2026-11-23")).toBeUndefined();
  });

  it("keeps the plan's start when only the declared time changes, and leaves this week alone without a goal", async () => {
    const t = await ready();
    const goal = { distanceM: 10000, date: "2027-03-14" };
    await t.call("PUT", "/api/program", { goal });
    t.setNow(new Date("2026-11-18T07:00:00Z"));
    await t.call("PUT", "/api/program", { goal, declaredTime: { distanceM: 10000, minutes: 52 } });
    expect(t.services.plan.program().startedOn).toBe("2026-11-16");

    t.stores.plannedSession.delete("built-2026-11-16");
    await t.call("PUT", "/api/program", { goal: null });
    expect(t.stores.plannedSession.get("built-2026-11-16")).toBeUndefined();
    expect(t.services.plan.program()).toMatchObject({ goal: null, startedOn: "2026-11-18" });
  });

  it("keeps the plan's start for a new target time alone, restarts it for a new distance or a new date (EV19, EV-22)", async () => {
    const t = await ready();
    const goal = { distanceM: 10000, date: "2027-03-14", targetMin: 55 };
    await t.call("PUT", "/api/program", { goal });
    t.setNow(new Date("2026-11-18T07:00:00Z"));
    const startedOn = () => t.services.plan.program().startedOn;

    await t.call("PUT", "/api/program", { goal: { ...goal, targetMin: 50 } });
    expect(startedOn()).toBe("2026-11-16");
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    expect(startedOn()).toBe("2026-11-16");
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-04-11" } });
    expect(startedOn()).toBe("2026-11-18");
    t.setNow(new Date("2026-11-19T07:00:00Z"));
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-04-11" } });
    expect(startedOn()).toBe("2026-11-19");
  });

  it("on a new goal leaves a planned current week alone, rebuilds the next and keeps the declared time (EV14)", async () => {
    const t = await ready();
    const declaredTime = { distanceM: 10000, minutes: 52 };
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" }, declaredTime });
    t.stores.plannedSession.delete("built-2026-11-23");
    t.stores.plannedSession.delete("built-2026-11-16");
    t.stores.plannedSession.put(session("mine", "2026-11-18T18:00"));

    const saved = await change(t, "PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-04-11" } });

    expect(saved.status).toBe(200);
    expect(t.stores.plannedSession.get("built-2026-11-16")).toBeUndefined();
    expect(t.stores.plannedSession.get("built-2026-11-23")).toBeDefined();
    expect(t.services.plan.program().declaredTime).toEqual(declaredTime);
    await undo(t, saved.change?.id);
    expect(t.stores.plannedSession.get("built-2026-11-23")).toBeUndefined();
    expect(t.services.plan.program().goal).toEqual({ distanceM: 10000, date: "2027-03-14" });
  });

  it("reads a level F10 set alone again when a programme starts, never one she accepted (F10)", async () => {
    // Production, 21/11/2026: 34.2 read on 17/11 before the sync ended; the whole year now reads 38.1.
    const t = setup({
      coach: { ...fakeCoach, estimateFitness: () => ({ vdot: 38.1, source: "effort:tempo", provisional: false }) },
    });
    await t.login();
    const stale = {
      id: "2026-11-15",
      date: "2026-11-15",
      vdot: 34.2,
      source: "effort:half:detrained",
      provisional: false,
    };
    t.stores.fitnessEstimate.put(stale);
    const level = () => t.stores.fitnessEstimate.list().at(-1);

    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-04-04", targetMin: 108 } });
    expect(level()).toMatchObject({ vdot: 38.1, source: "effort:tempo" });

    t.stores.fitnessEstimate.put({
      id: "2026-11-16",
      date: "2026-11-16",
      vdot: 36,
      source: "proposal:RC1",
      provisional: false,
    });
    await t.call("PUT", "/api/program", { goal: { distanceM: 10000, date: "2027-03-14" } });
    expect(level()).toMatchObject({ vdot: 36, source: "proposal:RC1" });
  });

  it("builds next week on Sunday through the coach", async () => {
    const t = setup({ onboarded: true });
    expect((await t.services.plan.buildNextWeek()).change?.summary).toBe("Ta semaine est prête");
  });
});

describe("undo", () => {
  it("refuses to undo twice, an unknown change, or one a later change built on", async () => {
    const t = await ready();
    t.stores.plannedSession.put(session("q", "2026-11-19T18:00"));
    const first = await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-18T18:00" });
    const second = await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-20T18:00" });

    expect((await undo(t, first.change?.id)).status).toBe(409);
    expect((await undo(t, second.change?.id)).status).toBe(200);
    expect((await undo(t, second.change?.id)).status).toBe(409);
    expect((await undo(t, first.change?.id)).status).toBe(200);
    expect(t.stores.plannedSession.get("q")?.start).toBe("2026-11-19T18:00");
    expect((await undo(t, "nope")).status).toBe(404);
  });

  /** A coach whose every build of the next week differs, as a run read in it would make it. */
  async function rebuilding(over: Partial<CoachPort> = {}) {
    let builds = 0;
    const buildWeek: CoachPort["buildWeek"] = (st, weekStart) => {
      builds++;
      const id = `built-${weekStart}`;
      const built = session(id, `${weekStart}T18:00`, { durMin: 40 + builds });
      return {
        state: { ...st, sessions: [...st.sessions.filter((s) => s.id !== id), built] },
        changes: [],
        warnings: [],
      };
    };
    const t = setup({ coach: { ...fakeCoach, buildWeek, ...over }, onboarded: true });
    await t.login();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(session("q", "2026-11-19T18:00"));
    return t;
  }

  // Audit 12/2026: a run synced within the 6 s of the banner rebuilt the next week, and Annuler answered « Un changement
  // plus récent… ».
  it("takes back a next week build made since her gesture, then builds the next week again (P-47)", async () => {
    const t = await rebuilding();
    const tick = (s: number) => t.setNow(new Date(Date.UTC(2026, 10, 16, 7, 0, s)));
    const moved = await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-18T18:00" });
    tick(2);
    t.services.plan.adaptToRun({ id: "garmin:1", start: "2026-11-16T07:00", durMin: 45, distM: 7500 });
    tick(4);

    expect((await undo(t, moved.change?.id)).status).toBe(200);
    expect(t.stores.plannedSession.get("q")?.start).toBe("2026-11-19T18:00");
    expect(t.stores.plannedSession.get("built-2026-11-23")).toBeDefined();
    expect(t.stores.changeLog.list().at(-1)?.summary).toBe("Semaine suivante préparée");

    // A change of hers on the same sessions still blocks it.
    tick(6);
    const again = await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-18T18:00" });
    tick(8);
    await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-20T18:00" });
    expect((await undo(t, again.change?.id)).status).toBe(409);
  });

  // RC22 was written in the gesture's change: Annuler on it took the confirmation back too.
  it("keeps a level confirmed while building the week when Annuler takes the gesture back (RC-39)", async () => {
    const confirmLevel: CoachPort["confirmLevel"] = (st) =>
      st.fitness?.provisional ? { vdot: 40.3, source: "effort:garmin:1", provisional: false } : null;
    const t = await rebuilding({ confirmLevel });
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test", provisional: true });

    const moved = await change(t, "POST", "/api/sessions/q/move", { start: "2026-11-18T18:00" });
    expect((await undo(t, moved.change?.id)).status).toBe(200);

    expect(t.stores.fitnessEstimate.list().at(-1)).toMatchObject({ vdot: 40.3, provisional: false });
    expect(t.stores.changeLog.list().some((e) => e.summary === "Niveau confirmé" && !e.undoneAt)).toBe(true);
  });

  it("records nothing when an action changes nothing", async () => {
    const t = await ready();
    await t.call("PATCH", "/api/profile", { runsPerWeek: 4 });
    expect((await change(t, "PATCH", "/api/profile", { runsPerWeek: 4 })).change).toBeNull();
  });
});
