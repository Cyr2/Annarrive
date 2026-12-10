import {
  type CreatedWorkout,
  createdWorkoutSchema,
  type GarminActivity,
  type GarminDailySignals,
  type GarminLap,
  garminActivitySchema,
  garminDailySignalsSchema,
  garminLapSchema,
  garminWeatherSchema,
  type WorkoutRequest,
  workoutRequestSchema,
} from "@annarrive/protocol";
import { z } from "zod";

export class BridgeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = new.target.name;
  }
}
/** Garmin refused the session: a human must run `garmin-bridge-login` in the bridge container. */
export class GarminAuthError extends BridgeError {}
export class GarminRateLimitError extends BridgeError {
  constructor(readonly retryAfterSeconds: number | null) {
    super("Garmin limite les requêtes", 429);
  }
}
export class BridgeUnreachableError extends BridgeError {}
export class BridgeInvalidResponseError extends BridgeError {}
/** `GARMIN_WRITE=off`: a test instance reads Anna's account but never changes it. */
export class GarminWriteOffError extends BridgeError {}

export interface BridgeClientOptions {
  baseUrl?: string | undefined;
  secret?: string | undefined;
  // Above the bridge's own 15 s per Garmin call: a login may chain several.
  timeoutMs?: number;
  /** False: every request but a read is refused before it leaves the server. */
  write?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
}

/** After a refused Garmin login, nothing retries for an hour: each attempt is a login, and too many lock the account. */
export const AUTH_PAUSE_MS = 3_600_000;

/** What the server uses: it never lists workouts. */
export type BridgeClient = Omit<OwnerBridgeClient, "listWorkouts">;
/** The owner's test tool also lists its own workouts. */
export type OwnerBridgeClient = ReturnType<typeof createBridgeClient>;

export function createBridgeClient(options: BridgeClientOptions = {}) {
  const baseUrl = options.baseUrl ?? process.env.BRIDGE_URL;
  const secret = options.secret ?? process.env.BRIDGE_SECRET;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const doFetch = options.fetch ?? fetch;
  const write = options.write ?? true;
  if (!baseUrl || !secret) throw new BridgeError("BRIDGE_URL et BRIDGE_SECRET sont requis");

  const now = options.now ?? Date.now;
  let authPausedUntil = 0;

  async function request(path: string, init: RequestInit): Promise<Response> {
    if (now() < authPausedUntil) throw new GarminAuthError("Connexion Garmin en pause", 401);
    let response: Response;
    try {
      response = await doFetch(new URL(path, baseUrl), {
        ...init,
        headers: { "x-bridge-secret": secret ?? "", "content-type": "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new BridgeUnreachableError(`Bridge Garmin injoignable : ${String(error)}`);
    }
    if (response.ok) return response;
    if (response.status === 401) {
      authPausedUntil = now() + AUTH_PAUSE_MS;
      throw new GarminAuthError("Connexion Garmin refusée", 401);
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      throw new GarminRateLimitError(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null);
    }
    throw new BridgeError(`Bridge Garmin : réponse ${response.status}`, response.status);
  }

  /** The one gate for every mutation: any method but GET would change her Garmin account. */
  async function send(path: string, init: RequestInit = {}): Promise<Response> {
    if (!write && (init.method ?? "GET") !== "GET") throw new GarminWriteOffError("Envoi vers Garmin coupé");
    return request(path, init);
  }

  async function get<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
    const response = await send(path, init);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new BridgeInvalidResponseError(`Réponse inattendue du bridge sur ${path}`);
    return parsed.data;
  }

  return {
    /** Newest first, skipping the `start` newest: the history backfill reads it page by page. */
    recentActivities: (limit = 20, start = 0): Promise<GarminActivity[]> =>
      get(`/activities?limit=${limit}&start=${start}`, z.array(garminActivitySchema)),
    activityLaps: (activityId: number): Promise<GarminLap[]> =>
      get(`/activities/${activityId}/laps`, z.array(garminLapSchema)),
    /** The air temperature at the start of the run, in °C; null when Connect has none. */
    activityTempC: async (activityId: number): Promise<number | null> =>
      (await get(`/activities/${activityId}/weather`, garminWeatherSchema)).tempC,
    dailySignals: (date: string): Promise<GarminDailySignals> => get(`/daily/${date}`, garminDailySignalsSchema),
    createWorkout: async (request: WorkoutRequest): Promise<CreatedWorkout> =>
      get("/workouts", createdWorkoutSchema, {
        method: "POST",
        body: JSON.stringify(workoutRequestSchema.parse(request)),
      }),
    /** Workouts whose name starts with `prefix` (read only: the owner's test tool lists its own, never Anna's). */
    listWorkouts: (prefix: string): Promise<{ workoutId: number; name: string }[]> =>
      get(
        `/workouts?name_prefix=${encodeURIComponent(prefix)}`,
        z.array(z.object({ workoutId: z.number().int(), name: z.string() })),
      ),
    /** To update a scheduled workout: delete it, then create the new version. */
    deleteWorkout: async (workoutId: number): Promise<void> => {
      await send(`/workouts/${workoutId}`, { method: "DELETE" });
    },
  };
}
