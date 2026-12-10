import { type DailySignal, type GarminActivity, todaySchema, weekSchema } from "@annarrive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoachPort } from "../src/coach-port.ts";
import {
  BridgeError,
  BridgeUnreachableError,
  GarminRateLimitError,
  GarminWriteOffError,
} from "../src/garmin/bridge-client.ts";
import { workoutHash } from "../src/garmin/workout.ts";
import { toActivity } from "../src/services/garmin.ts";
import { addDays } from "../src/time.ts";
import { fakeBridge, fakeCoach, MONDAY_8AM, session, setup } from "./helpers.ts";

function garminRun(id: number, startTimeLocal: string, over: Partial<GarminActivity> = {}): GarminActivity {
  return {
    id,
    type: "running",
    startTimeLocal,
    startTimeGmt: null,
    durationS: 2700,
    distanceM: 7500,
    avgSpeedMps: null,
    avgPaceSPerKm: null,
    avgHr: 148,
    maxHr: null,
    elevationGainM: null,
    feel: null,
    rpe: null,
    ...over,
  };
}

function garminSetup(coach: CoachPort = fakeCoach, onboarded = true) {
  const bridge = fakeBridge();
  const send = vi.fn(async () => undefined);
  const t = setup({ bridge, coach, push: { send, publicKey: "key" }, onboarded });
  t.services.notifications.subscribe({ endpoint: "https://push.test/anna", keys: { p256dh: "p", auth: "a" } });
  const garmin = t.services.garmin;
  if (!garmin) throw new Error("garmin service missing");
  return { ...t, bridge, send, garmin };
}

const sentTitles = (send: ReturnType<typeof vi.fn>) =>
  send.mock.calls.map((call: unknown[]) => JSON.parse(String(call[1])).title);

afterEach(() => vi.restoreAllMocks());

describe("Garmin activities", () => {
  it("converts a Garmin run, keeping feel and RPE when the watch asked for them", () => {
    expect(toActivity(garminRun(7, "2026-11-16 07:05:12", { feel: 25, rpe: 70, elevationGainM: 40 }))).toEqual({
      id: "garmin:7",
      start: "2026-11-16T07:05",
      durMin: 45,
      distM: 7500,
      avgHr: 148,
      elevGainM: 40,
      feel: "hard",
      rpe: 7,
    });
    expect(toActivity(garminRun(8, "2026-11-16 07:05:12", { feel: 100 }))?.feel).toBe("easy");
    expect(toActivity(garminRun(9, "2026-11-16 07:05:12", { feel: 50, avgHr: null }))).toMatchObject({ feel: "ok" });
    expect(toActivity(garminRun(10, "2026-11-16 07:05:12", { durationS: null }))).toBeNull();
  });

  it("attaches each run to the planned session of the same day that starts closest, and marks it done", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("morning", "2026-11-15T08:00"));
    t.stores.plannedSession.put(session("evening", "2026-11-15T18:00"));
    t.stores.plannedSession.put(session("monday", "2026-11-16T18:00"));
    t.bridge.recentActivities.mockResolvedValue([
      garminRun(1, "2026-11-15 17:20:00"),
      garminRun(2, "2026-11-15 12:00:00", { type: "cycling" }),
    ]);

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("evening");
    expect(t.stores.activity.get("garmin:2")).toBeUndefined();
    expect(t.stores.plannedSession.get("evening")?.status).toBe("done");
    expect(t.stores.plannedSession.get("morning")?.status).toBe("planned");
    expect(t.stores.plannedSession.get("monday")?.status).toBe("planned");
  });

  // Audit parcours réel G1: a long run planned at 18:30 and run at 9:30 the same day is the session, not an extra run.
  it("matches a run of the same day whatever its hour", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("long", "2026-11-15T18:30", { type: "L", durMin: 65 }));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-15 09:30:00")]);

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("long");
    expect(t.stores.plannedSession.get("long")?.status).toBe("done");
  });

  it("records the match as a change, so Annuler reopens the session", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("evening", "2026-11-15T18:00"));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-15 18:10:00")]);

    await t.garmin.syncActivities();
    const [entry] = t.stores.changeLog.list();
    t.services.changes.undo(entry?.id ?? "");

    expect(entry?.summary).toBe("Course synchronisée");
    expect(t.stores.plannedSession.get("evening")?.status).toBe("planned");
  });

  // Her week of 23 November: « Oui, je l'ai faite » at 18:54 for Wednesday's 18:00 footing, before her run of 18:19
  // reached the app; Tuesday's free group run of 33 min had no session and stays extra.
  it("attaches a run to its own day's session she confirmed before the sync, never a free run of another day", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put({ ...session("2026-11-23-0", "2026-11-25T18:00"), status: "done" });
    t.stores.plannedSession.put(session("2026-11-23-1", "2026-11-26T18:00"));
    t.bridge.recentActivities.mockResolvedValue([
      garminRun(1, "2026-11-24 18:08:00", { durationS: 33 * 60 }),
      garminRun(2, "2026-11-25 18:19:00"),
    ]);

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBeUndefined();
    expect(t.stores.activity.get("garmin:2")?.sessionId).toBe("2026-11-23-0");
    expect(t.stores.plannedSession.get("2026-11-23-1")?.status).toBe("planned");
  });

  it("keeps a run without a planned session, and does not match twice on the next poll", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("evening", "2026-11-15T18:00"));
    t.bridge.recentActivities.mockResolvedValue([
      garminRun(1, "2026-11-15 18:00:00"),
      garminRun(2, "2026-11-15 20:00:00"),
    ]);

    await t.garmin.syncActivities();
    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:2")?.sessionId).toBeUndefined();
    expect(t.stores.changeLog.list()).toHaveLength(1);
  });

  // 08/12: Wednesday's « Footing et accélérations » started from the watch on Tuesday came in as a run in more.
  it("counts a run started from a session's workout for that session, on its day, as one undoable change (EV35)", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("wed", "2026-11-18T18:00"));
    t.stores.watchSync.put({ id: "wed", status: "sent", hash: "h", workoutId: 77 });
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:00:00", { workoutId: 77 })]);

    await t.garmin.syncActivities();

    expect(t.stores.plannedSession.get("wed")).toMatchObject({
      status: "done",
      start: "2026-11-16T07:00",
      manual: true,
    });
    expect(t.stores.activity.get("garmin:1")).toMatchObject({ sessionId: "wed", workoutId: 77 });
    expect(t.services.plan.today().adapted).toBe("Ta course de lundi compte pour ton footing de mercredi.");
    const [entry] = t.stores.changeLog.list();
    t.services.changes.undo(entry?.id ?? "");
    expect(t.stores.plannedSession.get("wed")).toMatchObject({ status: "planned", start: "2026-11-18T18:00" });
    expect(t.stores.activity.get("garmin:1")?.sessionId).toBeUndefined();
  });

  // 01/12: 60 min easy on Tuesday stayed a run in more while Sunday held a 40 min long run.
  it("counts an easy run no session matched for the easy session of its week it covers (AD7)", async () => {
    const t = garminSetup();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(session("thu", "2026-11-19T18:00", { durMin: 30 }));
    t.stores.plannedSession.put(session("sun", "2026-11-22T10:00", { type: "L", durMin: 40 }));
    t.bridge.recentActivities.mockResolvedValue([
      garminRun(1, "2026-11-16 07:00:00", { durationS: 3600, distanceM: 9000 }),
    ]);

    await t.garmin.syncActivities();

    expect(t.stores.plannedSession.get("sun")).toMatchObject({
      status: "done",
      start: "2026-11-16T07:00",
      manual: true,
    });
    expect(t.stores.plannedSession.get("thu")?.status).toBe("planned");
    expect(t.services.plan.today().adapted).toBe("Ta course de lundi compte pour ta sortie longue de dimanche.");
  });

  describe("a run linked again, and what AD3 or AD4 did for it", () => {
    const easyHour = { durationS: 3600, distanceM: 9000 };
    /** A coach whose adaptation shortens Thursday's footing, and the next week's, for every run in more or not. */
    const shortening = (extraOnly: boolean): CoachPort => ({
      ...fakeCoach,
      adaptToRun: (st, run) => {
        if (extraOnly && run.sessionId) return { state: st, changes: [], warnings: [] };
        const sessions = st.sessions.map((s) =>
          s.id === "thu" ? { ...s, durMin: 30 } : s.id === "next" ? { ...s, durMin: 50 } : s,
        );
        const lead = run.sessionId ? "Ta sortie longue de lundi était plus longue que prévu" : "Ta course en plus";
        return {
          state: { ...st, sessions },
          changes: [{ ruleId: "AD4", message: "", sessionId: "thu" }],
          warnings: [],
          note: `${lead} : je raccourcis ton footing de jeudi.`,
          actions: "Je raccourcis ton footing de jeudi.",
          until: "2026-11-19",
        };
      },
    });

    function linked(coach: CoachPort = fakeCoach) {
      const t = garminSetup(coach);
      t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
      t.stores.plannedSession.put(session("thu", "2026-11-19T18:00", { durMin: 45 }));
      t.stores.plannedSession.put(session("sat", "2026-11-21T10:00", { type: "I", durMin: 50 }));
      t.stores.plannedSession.put(session("sun", "2026-11-22T10:00", { type: "L", durMin: 55 }));
      t.stores.plannedSession.put(session("next", "2026-11-24T18:00"));
      return t;
    }

    // Reggie's link_run refused a run the sync had linked to the wrong session.
    it("links a run again: its old session is back as it was, as one change Annuler takes back (EV-44)", async () => {
      const t = linked();
      t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:00:00", easyHour)]);
      await t.garmin.syncActivities();
      expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("sun");

      const relinked = t.services.plan.linkRun("garmin:1", "sat");

      expect(t.stores.plannedSession.get("sat")).toMatchObject({ status: "done", start: "2026-11-16T07:00" });
      expect(t.stores.plannedSession.get("sun")).toMatchObject({ status: "planned", start: "2026-11-22T10:00" });
      expect(t.stores.plannedSession.get("sun")?.manual).toBeFalsy();
      expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("sat");
      t.services.changes.undo(relinked.change?.id ?? "");
      expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("sun");
      expect(t.stores.plannedSession.get("sun")).toMatchObject({ status: "done", start: "2026-11-16T07:00" });
      expect(t.stores.plannedSession.get("sat")?.status).toBe("planned");
      expect(() => t.services.plan.linkRun("garmin:1", "sun")).toThrow("compte déjà pour cette séance");
    });

    // Aujourd'hui said only the adaptation: the link's line was written over.
    it("says the link and the adaptation that follow one run as one short line (EV-45)", async () => {
      const t = linked(shortening(false));
      t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:00:00", easyHour)]);

      await t.garmin.syncActivities();

      expect(t.services.plan.today().adapted).toBe(
        "Ta course de lundi compte pour ta sortie longue de dimanche. Je raccourcis ton footing de jeudi.",
      );
    });

    // Audit m7: a later change on the same sessions kept the footing AD4 had shortened for a run linked afterwards.
    it("gives back what AD4 did for a run in more once it is linked, even after a newer week build (EV-45)", async () => {
      const t = linked(shortening(true));
      t.bridge.recentActivities.mockResolvedValue([
        garminRun(1, "2026-11-16 07:00:00", { durationS: 1500, distanceM: 4000 }),
      ]);
      await t.garmin.syncActivities();
      expect(t.stores.plannedSession.get("thu")?.durMin).toBe(30);
      const next = t.stores.plannedSession.get("next");
      t.services.changes.record("Semaine suivante préparée", [
        { table: "planned_session", id: "next", after: { ...next, durMin: 55 } },
      ]);

      t.services.plan.linkRun("garmin:1", "sat");

      expect(t.stores.plannedSession.get("thu")?.durMin).toBe(45);
      expect(t.stores.plannedSession.get("next")?.durMin).toBe(55);
    });
  });

  // Audit C2: Wednesday's intervals run on Tuesday without the watch's workout came in as a run in more, and AD3 pushed
  // the intervals to Thursday: two hard sessions in the week.
  it("counts a fast run no session matched for the quality session of the day after (EV35 c, EV16)", async () => {
    const t = garminSetup();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00", { type: "I", durMin: 50 }));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:00:00", { distanceM: 9500 })]);

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("tue");
    expect(t.stores.plannedSession.get("tue")).toMatchObject({ status: "done", start: "2026-11-16T07:00" });
  });

  // Audit m6: a 10 min jog in the morning took the evening's long run, and the long run itself became a run in more.
  it("leaves a same-day session to a run that lasts less than half of it (EV16)", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("long", "2026-11-15T18:30", { type: "L", durMin: 65 }));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-15 07:00:00", { durationS: 600 })]);

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBeUndefined();
    expect(t.stores.plannedSession.get("long")?.status).toBe("planned");
  });

  // Audit M1: a session never run stayed « prévue » for good, counted as run by placement and « Séances tenues ».
  it("marks missed the sessions of the days over no run counted for, except the one still asked about (EV16, EV17)", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("mon", "2026-11-16T18:00"));
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.plannedSession.put(session("thu", "2026-11-19T18:00"));
    t.setNow(new Date("2026-11-18T06:00:00Z"));

    await t.garmin.syncActivities();

    expect(t.stores.plannedSession.get("mon")?.status).toBe("missed");
    expect(t.stores.plannedSession.get("tue")?.status).toBe("planned");
    expect(t.services.plan.today().toConfirm?.id).toBe("tue");
    expect(t.stores.plannedSession.get("thu")?.status).toBe("planned");
    const [entry] = t.stores.changeLog.list();
    expect(entry?.summary).toBe("Séance non faite");

    // Its run reached Garmin late: the session is done after all.
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 18:05:00")]);
    await t.garmin.syncActivities();
    expect(t.stores.plannedSession.get("mon")?.status).toBe("done");
    expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("mon");
  });

  // A run Garmin had after the sync that missed its session, run the day before without the watch's workout.
  it("counts a run that reached Garmin late for the session a sync had missed (EV-41)", async () => {
    const t = garminSetup();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.plannedSession.put(session("wed", "2026-11-18T18:00"));
    t.setNow(new Date("2026-11-19T05:00:00Z"));
    await t.garmin.syncActivities();
    expect(t.stores.plannedSession.get("tue")?.status).toBe("missed");

    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 18:00:00")]);
    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("tue");
    expect(t.stores.plannedSession.get("tue")).toMatchObject({ status: "done", start: "2026-11-16T18:00" });
  });

  // On Monday the coach window starts that day: last week's sessions stayed « prévues » for good.
  it("asks about last Sunday on Monday and marks last Saturday missed (EV-42)", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("sat", "2026-11-21T10:00"));
    t.stores.plannedSession.put(session("sun", "2026-11-22T10:00"));
    t.setNow(new Date("2026-11-23T07:00:00Z"));

    await t.garmin.syncActivities();

    expect(t.stores.plannedSession.get("sat")?.status).toBe("missed");
    expect(t.services.plan.today().toConfirm?.id).toBe("sun");
    t.services.plan.skipSession("sun");
    expect(t.stores.plannedSession.get("sun")?.status).toBe("skipped");
  });

  it("never marks missed again a session she put back by undoing « Séance non faite » (EV-43)", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("mon", "2026-11-16T18:00"));
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.setNow(new Date("2026-11-18T06:00:00Z"));
    await t.garmin.syncActivities();
    const missed = t.stores.changeLog.list().find((e) => e.summary === "Séance non faite");
    t.services.changes.undo(missed?.id ?? "");

    await t.garmin.syncActivities();

    expect(t.stores.plannedSession.get("mon")?.status).toBe("planned");
    t.services.plan.confirmDone("tue");
    expect(t.services.plan.today().toConfirm?.id).toBe("mon");
  });

  // Audit m14: tempC was never filled, so « hors chaleur » (F9, F15, RC4, RC14 to RC18) read every run.
  it("stores the air temperature Connect gives for a new run, read once, none when it has none", async () => {
    const t = garminSetup();
    t.bridge.recentActivities.mockResolvedValue([
      garminRun(1, "2026-11-15 18:00:00"),
      garminRun(2, "2026-11-15 07:00:00"),
    ]);
    t.bridge.activityTempC.mockImplementation(async (id) => (id === 1 ? 24.5 : null));

    await t.garmin.syncActivities();
    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.tempC).toBe(24.5);
    expect(t.stores.activity.get("garmin:2")?.tempC).toBeUndefined();
    expect(t.bridge.activityTempC).toHaveBeenCalledTimes(2);
  });

  // Audit M5: her club on Tuesday, blocked as « Club » every week, took Sunday's long run.
  it("blocks a weekly club slot and counts the club's hour for a footing of the week, not the long run", async () => {
    const t = garminSetup();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.services.plan.createEvent({
      kind: "unavailable",
      title: "Club",
      start: "2026-11-17T19:00",
      end: "2026-11-17T20:30",
      recurrence: "weekly",
    });
    expect(t.services.plan.week("2026-W48").days[1]?.events.map((e) => e.title)).toEqual(["Club"]);
    t.stores.plannedSession.put(session("thu", "2026-11-19T18:00", { durMin: 45 }));
    t.stores.plannedSession.put(session("sun", "2026-11-22T10:00", { type: "L", durMin: 66 }));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-17 19:10:00", { durationS: 3600 })]);
    t.setNow(new Date("2026-11-17T20:00:00Z"));

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBe("thu");
    expect(t.stores.plannedSession.get("sun")?.status).toBe("planned");
  });

  it("keeps a run no session of its week stands for as a run in more", async () => {
    const t = garminSetup();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(session("thu", "2026-11-19T18:00", { durMin: 60 }));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:00:00", { workoutId: 9 })]);

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBeUndefined();
    expect(t.stores.plannedSession.get("thu")?.status).toBe("planned");
  });

  it("invites a note once for a run synced today, never for older runs", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("today", "2026-11-16T07:00"));
    t.bridge.recentActivities.mockResolvedValue([
      garminRun(1, "2026-11-16 07:10:00"),
      garminRun(2, "2026-11-14 18:00:00"),
    ]);

    await t.garmin.syncActivities();
    await t.garmin.syncActivities();

    expect(sentTitles(t.send)).toEqual(["Course enregistrée"]);
  });

  it("shows today's run and keeps Anna's feel answer across the next polls", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("today", "2026-11-16T07:00"));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:10:00")]);
    await t.garmin.syncActivities();
    await t.login();

    expect(await t.call("POST", "/api/activities/garmin:1/feel", { feel: "hard" })).toEqual({
      status: 204,
      json: null,
    });
    await t.garmin.syncActivities();

    const today = todaySchema.parse((await t.call("GET", "/api/today")).json);
    expect(today.activity).toEqual({
      id: "garmin:1",
      start: "2026-11-16T07:10",
      durMin: 45,
      distM: 7500,
      answeredFeel: "hard",
      sessionId: "today",
    });
  });

  it("never overwrites the feel the watch recorded, and refuses an unknown run or answer", async () => {
    const t = garminSetup();
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:10:00", { feel: 100 })]);
    await t.garmin.syncActivities();
    await t.login();

    expect((await t.call("POST", "/api/activities/garmin:1/feel", { feel: "hard" })).status).toBe(403);
    expect((await t.call("POST", "/api/activities/nope/feel", { feel: "hard" })).status).toBe(404);
    expect((await t.call("POST", "/api/activities/garmin:1/feel", { feel: "terrible" })).status).toBe(400);
  });

  it("asks the coach after a feel answer and stores its RC5 proposal once", async () => {
    const evaluateFeels = vi.fn<CoachPort["evaluateFeels"]>((st) =>
      st.feels.length > 0
        ? { kind: "vdot", from: 40, to: 39, ruleId: "RC5", evidence: [], expiresOn: "2026-11-30" }
        : null,
    );
    const t = garminSetup({ ...fakeCoach, evaluateFeels });
    t.stores.plannedSession.put(session("today", "2026-11-16T07:00"));
    t.bridge.recentActivities.mockResolvedValue([garminRun(1, "2026-11-16 07:10:00")]);
    await t.garmin.syncActivities();

    t.services.fitness.logFeel("garmin:1", "hard");
    t.services.fitness.logFeel("garmin:1", "hard");

    expect(evaluateFeels.mock.calls[0]?.[0].feels).toEqual([
      { sessionId: "today", date: "2026-11-16", feel: "hard", rpeTarget: 3 },
    ]);
    expect(t.services.fitness.pending().map((p) => p.ruleId)).toEqual(["RC5"]);
  });

  it("takes Anna's feel for a session she confirmed without a run, and tells the coach", async () => {
    const evaluateFeels = vi.fn<CoachPort["evaluateFeels"]>(() => null);
    const t = garminSetup({ ...fakeCoach, evaluateFeels });
    t.stores.plannedSession.put({ ...session("noWatch", "2026-11-15T18:00"), status: "done" });
    await t.login();

    expect((await t.call("POST", "/api/activities/noWatch/feel", { feel: "hard" })).status).toBe(204);

    expect(t.stores.sessionFeel.get("noWatch")).toEqual({ id: "noWatch", feel: "hard" });
    expect(evaluateFeels.mock.calls[0]?.[0].feels).toEqual([
      { sessionId: "noWatch", date: "2026-11-15", feel: "hard", rpeTarget: 3 },
    ]);
  });

  it("gives the watch's last sync time, null before the first one", async () => {
    const t = garminSetup();
    await t.login();
    expect((await t.call("GET", "/api/watch")).json).toEqual({ configured: true, lastSyncAt: null });

    await t.garmin.syncActivities();

    expect((await t.call("GET", "/api/watch")).json).toEqual({
      configured: true,
      lastSyncAt: "2026-11-16T07:00:00.000Z",
    });
    const plain = setup();
    await plain.login();
    expect((await plain.call("GET", "/api/watch")).json).toEqual({ configured: false, lastSyncAt: null });
  });
});

describe("Garmin history backfill", () => {
  const TODAY = "2026-11-16";
  /** A run every 3 days and a ride in between, for 14 months, newest first as Garmin lists them. */
  const history = (): GarminActivity[] =>
    [...Array(140).keys()].flatMap((k) => [
      garminRun(1000 + k, `${addDays(TODAY, -3 * k - 1)} 18:00:00`, k === 100 ? { eventType: "race" } : {}),
      garminRun(5000 + k, `${addDays(TODAY, -3 * k - 2)} 12:00:00`, { type: "cycling" }),
    ]);
  const runDays = (from: string) => [...Array(140).keys()].filter((k) => addDays(TODAY, -3 * k - 1) >= from).length;

  function serving(all: GarminActivity[], t: ReturnType<typeof garminSetup>) {
    t.bridge.recentActivities.mockImplementation(async (limit = 20, start = 0) => all.slice(start, start + limit));
  }

  it("reads a year of runs once, page by page, with laps for the last 12 weeks only and Garmin's race flag", async () => {
    const t = garminSetup();
    serving(history(), t);

    await t.garmin.syncActivities();
    await t.garmin.syncActivities();

    expect(t.stores.activity.list()).toHaveLength(runDays(addDays(TODAY, -365)));
    expect(t.bridge.activityLaps).toHaveBeenCalledTimes(runDays(addDays(TODAY, -84)));
    expect(t.bridge.recentActivities.mock.calls.filter(([limit]) => limit === 50).map(([, start]) => start)).toEqual([
      0, 50, 100, 150, 200,
    ]);
    expect(t.stores.activity.get("garmin:1100")?.isRace).toBe(true);
    // History only: nothing matched, nothing noted.
    expect(t.stores.activity.list().filter((a) => a.sessionId)).toEqual([]);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.stores.meta.get("garmin.backfill")?.value).toBe("done");
  });

  it("stops on a rate limit and resumes at its page, reading the first level only once the whole year is in (F10)", async () => {
    const t = garminSetup();
    const all = history();
    serving(all, t);
    t.bridge.recentActivities.mockImplementationOnce(async () => all.slice(0, 20));
    t.bridge.recentActivities.mockImplementationOnce(async () => all.slice(0, 50));
    t.bridge.recentActivities.mockRejectedValueOnce(new GarminRateLimitError(300));
    const firstLevel = vi.spyOn(t.services.plan, "bootstrapFitness");
    const afterRun = vi.spyOn(t.services.fitness, "afterRun");

    await t.garmin.syncActivities();
    expect(t.stores.meta.get("garmin.backfill")?.value).toBe("50");
    expect(firstLevel).not.toHaveBeenCalled();
    expect(afterRun).not.toHaveBeenCalled();

    t.bridge.recentActivities.mockClear();
    await t.garmin.syncActivities();
    expect(t.bridge.recentActivities.mock.calls.filter(([limit]) => limit === 50)[0]).toEqual([50, 50]);
    expect(t.stores.activity.list()).toHaveLength(runDays(addDays(TODAY, -365)));
    expect(firstLevel).toHaveBeenCalledOnce();
  });

  it("keeps runs from before the programme as history: no session matched, no adaptation (M10)", async () => {
    const t = garminSetup();
    t.stores.program.put({ id: "current", value: { goal: null, startedOn: TODAY } });
    t.stores.plannedSession.put(session("before", "2026-11-14T18:00"));
    t.stores.plannedSession.put(session("today", `${TODAY}T07:00`));
    t.bridge.recentActivities.mockResolvedValue([
      garminRun(2, `${TODAY} 07:10:00`),
      garminRun(1, "2026-11-14 18:00:00"),
    ]);
    const adapt = vi.spyOn(t.services.plan, "adaptToRun");

    await t.garmin.syncActivities();

    expect(t.stores.activity.get("garmin:1")?.sessionId).toBeUndefined();
    expect(t.stores.plannedSession.get("before")?.status).toBe("planned");
    expect(t.stores.activity.get("garmin:2")?.sessionId).toBe("today");
    expect(adapt.mock.calls.map(([run]) => run.id)).toEqual(["garmin:2"]);
  });
});

describe("Garmin recovery and morning decision", () => {
  const shorteningCoach = (seen: DailySignal[][]): CoachPort => ({
    ...fakeCoach,
    dailyDecision: (st, signals) => {
      seen.push(signals);
      const sessions = st.sessions.map((s) => (s.start.startsWith("2026-11-16") ? { ...s, durMin: 30 } : s));
      return { state: { ...st, sessions }, changes: [], warnings: [], action: "shorter" };
    },
  });

  it("stores only the fields Garmin had, and keeps polling while the night is not in", async () => {
    const seen: DailySignal[][] = [];
    const t = garminSetup(shorteningCoach(seen));
    t.stores.plannedSession.put(session("today", "2026-11-16T18:00"));
    t.bridge.dailySignals.mockResolvedValueOnce({
      date: "2026-11-16",
      sleepS: null,
      sleepScore: null,
      restingHr: 51,
      stressAvg: null,
      bodyBatteryAtWake: 80,
      bodyBatteryHighest: null,
      vo2Max: null,
    });

    await t.garmin.syncRecovery();

    expect(t.stores.dailySignal.get("2026-11-16")).toEqual({ id: "2026-11-16", rhr: 51, bodyBatteryWake: 80 });
    expect(seen).toHaveLength(0);
    expect(t.stores.plannedSession.get("today")?.frozen).toBe(false);
  });

  it("decides right after the sleep arrives, freezes today's session and stops polling", async () => {
    const seen: DailySignal[][] = [];
    const t = garminSetup(shorteningCoach(seen));
    t.stores.plannedSession.put(session("today", "2026-11-16T18:00"));
    t.stores.dailySignal.put({ id: "2026-11-16", rhr: 51 });
    t.bridge.dailySignals.mockImplementation(async (date) => ({
      date,
      sleepS: date === "2026-11-16" ? 27_000 : null,
      sleepScore: null,
      restingHr: null,
      stressAvg: date === "2026-11-15" ? 31 : null,
      bodyBatteryAtWake: null,
      bodyBatteryHighest: null,
      vo2Max: null,
    }));

    await t.garmin.syncRecovery();
    await t.garmin.syncRecovery();

    expect(t.bridge.dailySignals.mock.calls.map(([date]) => date)).toEqual(["2026-11-16", "2026-11-15"]);
    expect(seen).toEqual([
      [
        { id: "2026-11-15", stressAvg: 31 },
        { id: "2026-11-16", rhr: 51, sleepMin: 450 },
      ],
    ]);
    expect(t.stores.plannedSession.get("today")).toMatchObject({ durMin: 30, frozen: true });
    expect(t.stores.changeLog.list().map((c) => c.summary)).toEqual(["Séance du jour raccourcie"]);
  });

  it("decides at 10:00 with what it has when the sleep never came, once a day", async () => {
    const seen: DailySignal[][] = [];
    const t = garminSetup(shorteningCoach(seen));
    t.stores.plannedSession.put(session("today", "2026-11-16T18:00"));
    t.setNow(new Date("2026-11-16T09:00:00Z"));

    expect(t.services.plan.morningDecision()?.change?.summary).toBe("Séance du jour raccourcie");
    expect(t.services.plan.morningDecision()).toBeNull();
    expect(seen).toEqual([[]]);
  });

  it("only freezes the session when the pass-through coach changes nothing", () => {
    const t = setup();
    t.stores.plannedSession.put(session("today", "2026-11-16T18:00"));
    expect(t.services.plan.morningDecision()?.change?.summary).toBe("Séance du jour confirmée");
    expect(t.stores.plannedSession.get("today")).toMatchObject({ durMin: 45, frozen: true });
  });

  it("does nothing on a rest day", () => {
    const t = setup();
    expect(t.services.plan.morningDecision()).toBeNull();
    expect(t.stores.changeLog.list()).toEqual([]);
  });
});

/** Audit parcours réel B2: Garmin linked days before onboarding sent a default plan, a « Fractionné », to her watch. */
describe("before onboarding", () => {
  /** A level that grows with the runs it reads, so a second reading shows. */
  const levelCoach: CoachPort = {
    ...fakeCoach,
    estimateFitness: (st) => ({ vdot: 30 + st.activities.length / 10, source: "test", provisional: false }),
  };
  const history = (n: number) =>
    [...Array(n).keys()].map((k) => garminRun(100 + k, `${addDays("2026-11-15", -2 * k)} 18:00:00`));

  it("reads her level at the end of the history read, but builds no week and sends nothing to the watch", async () => {
    const t = garminSetup(levelCoach, false);
    const runs = history(30);
    t.bridge.recentActivities.mockImplementation(async (limit = 20, start = 0) => runs.slice(start, start + limit));

    await t.garmin.syncActivities();
    await t.services.plan.buildNextWeek();
    await t.garmin.syncWatch();

    expect(t.stores.fitnessEstimate.list().at(-1)?.vdot).toBe(33);
    expect(t.stores.plannedSession.list()).toEqual([]);
    expect(t.bridge.createWorkout).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
  });

  it("at start, removes a plan built before onboarding and deletes only the workouts the app sent for it", async () => {
    const t = garminSetup(fakeCoach, false);
    t.stores.plannedSession.put(session("q", "2026-11-17T18:00", { type: "I" }));
    t.stores.plannedSession.put(session("e", "2026-11-19T18:00"));
    t.stores.watchSync.put({ id: "q", status: "sent", hash: "h1", workoutId: 701 });
    t.stores.watchSync.put({ id: "e", status: "sent", hash: "h2", workoutId: 702 });

    // The change it records takes the workouts off the watch at once.
    expect(t.services.plan.repairPreOnboarding()?.change?.summary).toBe("Séances d'avant ton programme retirées");
    await vi.waitFor(() => expect(t.stores.watchSync.list()).toEqual([]));

    expect(t.stores.plannedSession.list()).toEqual([]);
    expect(t.bridge.deleteWorkout.mock.calls.map(([id]) => id).sort()).toEqual([701, 702]);
    expect(t.bridge.createWorkout).not.toHaveBeenCalled();
    // A second start finds nothing to do.
    expect(t.services.plan.repairPreOnboarding()).toBeNull();
    expect(t.stores.changeLog.list()).toHaveLength(1);
  });

  // The exact set found in her Garmin calendar on 21/11, before any onboarding.
  it("removes her pre-onboarding workouts of 17 to 25 November, past ones too, and waits while writing is off", async () => {
    const t = garminSetup(fakeCoach, false);
    t.setNow(new Date("2026-11-21T10:00:00Z"));
    const pushed = [
      ["seuil", "2026-11-17T18:00", "T", 801],
      ["foot18", "2026-11-18T18:00", "E", 802],
      ["foot19", "2026-11-19T18:00", "E", 803],
      ["fract", "2026-11-23T18:00", "I", 804],
      ["foot24", "2026-11-24T18:00", "E", 805],
      ["foot25", "2026-11-25T18:00", "E", 806],
    ] as const;
    for (const [id, start, type, workoutId] of pushed) {
      t.stores.plannedSession.put(session(id, start, { type }));
      t.stores.watchSync.put({ id, status: "sent", hash: id, workoutId });
    }
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    t.bridge.deleteWorkout.mockRejectedValue(new GarminWriteOffError("Envoi vers Garmin coupé"));

    // The change it records starts a watch sync at once.
    expect(t.services.plan.repairPreOnboarding()).not.toBeNull();
    await vi.waitFor(() => expect(t.bridge.deleteWorkout).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Writing off: nothing deleted, every workout still tracked for later.
    expect(t.stores.plannedSession.list()).toEqual([]);
    expect(t.stores.watchSync.list()).toHaveLength(6);

    t.bridge.deleteWorkout.mockReset();
    t.bridge.deleteWorkout.mockResolvedValue(undefined);
    await t.garmin.syncWatch();
    await vi.waitFor(() => expect(t.stores.watchSync.list()).toEqual([]));
    expect(t.bridge.deleteWorkout.mock.calls.map(([id]) => id).sort()).toEqual([801, 802, 803, 804, 805, 806]);
    expect(t.bridge.createWorkout).not.toHaveBeenCalled();
    const logged = info.mock.calls.map(([line]) => String(line));
    expect(logged.some((l) => l.includes("Seuil 2026-11-17T18:00") && l.includes("Fractionné 2026-11-23T18:00"))).toBe(
      true,
    );
    expect(logged.filter((l) => l.startsWith("Montre : entraînement"))).toHaveLength(6);
  });

  it("leaves the plan alone once onboarding is done", () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("e", "2026-11-19T18:00"));
    expect(t.services.plan.repairPreOnboarding()).toBeNull();
    expect(t.stores.plannedSession.get("e")).toBeDefined();
  });

  it("replaces a plan built before onboarding when it ends, and its workouts leave the watch", async () => {
    const t = garminSetup(fakeCoach, false);
    await t.login();
    t.stores.fitnessEstimate.put({ id: "2026-11-01", date: "2026-11-01", vdot: 40, source: "test" });
    t.stores.plannedSession.put(session("old", "2026-11-17T18:00", { type: "I" }));
    t.stores.watchSync.put({ id: "old", status: "sent", hash: "h", workoutId: 701 });
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-04-11" } });
    await t.call("PATCH", "/api/profile", { runsPerWeek: 4 });
    await t.garmin.syncWatch();

    expect(t.stores.plannedSession.get("old")).toBeUndefined();
    expect(t.bridge.deleteWorkout).toHaveBeenCalledWith(701);
    expect(t.bridge.createWorkout).toHaveBeenCalled();
  });

  it("reads again with the whole year a level onboarding read while the history was still coming (F10)", async () => {
    const t = garminSetup(levelCoach, false);
    await t.login();
    const runs = history(80);
    t.bridge.recentActivities.mockImplementationOnce(async () => runs.slice(0, 20));
    t.bridge.recentActivities.mockImplementationOnce(async () => runs.slice(0, 50));
    t.bridge.recentActivities.mockRejectedValueOnce(new GarminRateLimitError(300));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await t.garmin.syncActivities();
    await t.call("PUT", "/api/program", { goal: { distanceM: 21097.5, date: "2027-04-11" } });
    await t.call("PATCH", "/api/profile", { runsPerWeek: 4 });
    expect(t.stores.fitnessEstimate.list().at(-1)?.vdot).toBe(35);

    t.bridge.recentActivities.mockImplementation(async (limit = 20, start = 0) => runs.slice(start, start + limit));
    await t.garmin.syncActivities();
    expect(t.stores.fitnessEstimate.list().at(-1)?.vdot).toBe(38);
  });
});

describe("watch sync", () => {
  it("creates a workout for each planned session of the next 14 days and shows it on the watch (P27)", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.plannedSession.put(session("far", "2026-11-30T18:00"));
    t.stores.plannedSession.put(session("done", "2026-11-16T07:00", { status: "done" }));
    t.bridge.createWorkout.mockResolvedValue({ workoutId: 501 });
    await t.login();
    expect(weekSchema.parse((await t.call("GET", "/api/weeks/2026-W47")).json).days[1]?.sessions[0]?.watch).toBe(
      "pending",
    );

    await t.garmin.syncWatch();

    expect(t.bridge.createWorkout).toHaveBeenCalledTimes(1);
    expect(t.bridge.createWorkout).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Footing", date: "2026-11-17" }),
    );
    expect(t.stores.watchSync.get("tue")).toMatchObject({ status: "sent", workoutId: 501 });
    const week = weekSchema.parse((await t.call("GET", "/api/weeks/2026-W47")).json);
    expect(week.days[1]?.sessions[0]?.watch).toBe("sent");
    expect(week.days[0]?.sessions[0]?.watch).toBeNull();
  });

  it("uploads nothing when the watch already has the same content", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    await t.garmin.syncWatch();
    await t.garmin.syncWatch();
    expect(t.bridge.createWorkout).toHaveBeenCalledTimes(1);
  });

  it("replaces the workout when the session changes day", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.bridge.createWorkout.mockResolvedValueOnce({ workoutId: 1 }).mockResolvedValueOnce({ workoutId: 2 });
    await t.garmin.syncWatch();
    await t.login();
    await t.call("POST", "/api/sessions/tue/move", { start: "2026-11-18T18:00" });

    await t.garmin.syncWatch();

    expect(t.bridge.deleteWorkout).toHaveBeenCalledWith(1);
    expect(t.bridge.createWorkout).toHaveBeenLastCalledWith(expect.objectContaining({ date: "2026-11-18" }));
    expect(t.stores.watchSync.get("tue")).toMatchObject({ status: "sent", workoutId: 2 });
  });

  it("moves the last sync time only when every session reached the watch", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.bridge.createWorkout.mockRejectedValueOnce(new BridgeError("Bridge Garmin : réponse 500", 500));

    await t.garmin.syncWatch();
    expect(t.garmin.lastSyncAt()).toBeNull();
    await t.garmin.syncWatch();
    expect(t.garmin.lastSyncAt()).toBe("2026-11-16T07:00:00.000Z");
  });

  it("marks the session failed when the bridge is unreachable, then sends it on the next run", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.plannedSession.put(session("wed", "2026-11-18T18:00"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    t.bridge.createWorkout.mockRejectedValueOnce(new BridgeUnreachableError("Bridge Garmin injoignable"));

    await t.garmin.syncWatch();

    expect(t.bridge.createWorkout).toHaveBeenCalledTimes(1);
    expect(t.stores.watchSync.get("tue")?.status).toBe("failed");
    await t.login();
    const today = todaySchema.parse((await t.call("GET", "/api/today")).json);
    expect(today.session).toBeNull();
    const week = weekSchema.parse((await t.call("GET", "/api/weeks/2026-W47")).json);
    expect(week.days[1]?.sessions[0]?.watch).toBe("failed");

    await t.garmin.syncWatch();

    expect(t.stores.watchSync.get("tue")?.status).toBe("sent");
    expect(t.stores.watchSync.get("wed")?.status).toBe("sent");
  });

  it("shows a session as not sent when this instance has writing off, without calling it a failure", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.plannedSession.put(session("wed", "2026-11-18T18:00"));
    t.bridge.createWorkout.mockRejectedValue(new GarminWriteOffError("Envoi vers Garmin coupé"));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await t.garmin.syncWatch();

    expect(t.bridge.createWorkout).toHaveBeenCalledTimes(2);
    expect(t.stores.watchSync.get("tue")?.status).toBe("off");
    expect(error).not.toHaveBeenCalled();
    await t.login();
    const week = weekSchema.parse((await t.call("GET", "/api/weeks/2026-W47")).json);
    expect(week.days[1]?.sessions[0]?.watch).toBe("off");
  });

  it("stops at a Garmin rate limit, but goes on after an error tied to one session", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.plannedSession.put(session("wed", "2026-11-18T18:00"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    t.bridge.createWorkout.mockRejectedValueOnce(new GarminRateLimitError(60));
    await t.garmin.syncWatch();
    expect(t.stores.watchSync.get("wed")).toBeUndefined();

    t.bridge.createWorkout.mockRejectedValueOnce(new BridgeError("Bridge Garmin : réponse 422", 422));
    await t.garmin.syncWatch();
    expect(t.stores.watchSync.get("tue")?.status).toBe("failed");
    expect(t.stores.watchSync.get("wed")?.status).toBe("sent");
  });

  it("forgets the old workout id once deleted, even if the new upload fails", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00", { durMin: 50 }));
    t.stores.watchSync.put({ id: "tue", status: "sent", hash: "old", workoutId: 9 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    t.bridge.createWorkout.mockRejectedValueOnce(new GarminRateLimitError(null));

    await t.garmin.syncWatch();

    expect(t.bridge.deleteWorkout).toHaveBeenCalledWith(9);
    expect(t.stores.watchSync.get("tue")).toEqual({ id: "tue", status: "failed", hash: expect.any(String) });
  });

  it("removes the workout of a session deleted, cancelled, moved past the 14 days or done another day", async () => {
    const t = garminSetup();
    const far = session("far", "2026-12-02T18:00");
    const done = session("done", "2026-11-15T18:00", { status: "done" });
    // EV35: Tuesday's session run on Sunday would wait on the watch as still to do.
    const early = session("early", "2026-11-15T11:06", { status: "done", manual: true });
    t.stores.plannedSession.put(far);
    t.stores.plannedSession.put(session("cancelled", "2026-11-18T18:00", { status: "cancelled" }));
    t.stores.plannedSession.put(done);
    t.stores.plannedSession.put(early);
    t.stores.watchSync.put({ id: "gone", status: "sent", hash: "h", workoutId: 1 });
    t.stores.watchSync.put({ id: "far", status: "sent", hash: workoutHash(far), workoutId: 2 });
    t.stores.watchSync.put({ id: "cancelled", status: "failed", hash: "h" });
    t.stores.watchSync.put({ id: "done", status: "sent", hash: workoutHash(done), workoutId: 4 });
    const planned = workoutHash({ ...early, start: "2026-11-17T18:00", status: "planned" });
    t.stores.watchSync.put({ id: "early", status: "sent", hash: planned, workoutId: 5 });

    await t.garmin.syncWatch();

    expect(t.bridge.deleteWorkout.mock.calls.flat().sort()).toEqual([1, 2, 5]);
    expect(t.stores.watchSync.list().map((s) => s.id)).toEqual(["done"]);
  });

  it("leaves stale workouts for the next run when the bridge is down", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.watchSync.put({ id: "gone", status: "sent", hash: "h", workoutId: 1 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    t.bridge.deleteWorkout.mockRejectedValueOnce(new BridgeUnreachableError("Bridge Garmin injoignable"));

    await t.garmin.syncWatch();

    expect(t.stores.watchSync.get("gone")).toBeDefined();
    expect(t.bridge.createWorkout).not.toHaveBeenCalled();
  });

  it("says the session is not sent once the bridge has failed for ten minutes, and sent once it is back", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    t.stores.watchSync.put({ id: "gone", status: "sent", hash: "h", workoutId: 1 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    t.bridge.deleteWorkout.mockRejectedValue(new BridgeUnreachableError("Bridge Garmin injoignable"));
    await t.login();
    const tuesday = async () =>
      weekSchema.parse((await t.call("GET", "/api/weeks/2026-W47")).json).days[1]?.sessions[0]?.watch;

    await t.garmin.syncWatch();
    expect(await tuesday()).toBe("pending");
    t.setNow(new Date(MONDAY_8AM.getTime() + 10 * 60_000));
    expect(await tuesday()).toBe("failed");

    t.bridge.deleteWorkout.mockResolvedValue(undefined);
    await t.garmin.syncWatch();
    expect(await tuesday()).toBe("sent");
  });

  it("never says a session is on its way to a watch this server cannot reach", async () => {
    const t = setup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    await t.login();
    const week = weekSchema.parse((await t.call("GET", "/api/weeks/2026-W47")).json);
    expect(week.days[1]?.sessions[0]?.watch).toBe("off");
  });

  it("never runs two syncs at once", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    let release = () => {};
    t.bridge.createWorkout.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ workoutId: 1 }))),
    );

    const first = t.garmin.syncWatch();
    await t.garmin.syncWatch();
    release();
    await first;

    expect(t.bridge.createWorkout).toHaveBeenCalledTimes(1);
  });

  it("retries on demand from the app, and says when no watch is linked", async () => {
    const t = garminSetup();
    t.stores.plannedSession.put(session("tue", "2026-11-17T18:00"));
    await t.login();
    expect(await t.call("POST", "/api/watch/sync")).toEqual({ status: 204, json: null });
    expect(t.stores.watchSync.get("tue")?.status).toBe("sent");

    const plain = setup();
    await plain.login();
    expect(await plain.call("POST", "/api/watch/sync")).toEqual({
      status: 503,
      json: { error: "Ta montre n'est pas encore reliée. L'envoi reprendra dès que Darius aura fini le réglage." },
    });
  });
});
