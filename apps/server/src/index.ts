import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { serve } from "@hono/node-server";
import { sendNotification, setVapidDetails } from "web-push";
import { createApp } from "./app.ts";
import { coachAdapter } from "./coach-adapter.ts";
import { loadConfig } from "./config.ts";
import { createBridgeClient } from "./garmin/bridge-client.ts";
import { createJobs, Scheduler, SLOW_JOB_MS } from "./scheduler.ts";
import { createServices } from "./services/index.ts";
import { icsFetcher } from "./services/timetable.ts";
import { backupDatabase } from "./storage/backup.ts";
import { openDatabase } from "./storage/db.ts";
import { dateOf, systemClock, toParisLocal } from "./time.ts";

const config = loadConfig(process.env);
const db = openDatabase(config.DATA_DIR);
const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = config;
if (publicKey && privateKey) setVapidDetails(config.PUBLIC_URL, publicKey, privateKey);
const services = createServices({
  db,
  clock: systemClock,
  publicUrl: config.PUBLIC_URL,
  coach: coachAdapter,
  fetchIcs: icsFetcher(),
  icsUrl: config.ICS_URL,
  bridge:
    config.BRIDGE_URL && config.BRIDGE_SECRET
      ? createBridgeClient({ baseUrl: config.BRIDGE_URL, secret: config.BRIDGE_SECRET, write: config.GARMIN_WRITE })
      : undefined,
  push:
    publicKey && privateKey
      ? { publicKey, send: (subscription, payload) => sendNotification(subscription, payload) }
      : undefined,
});
// A failed repair must not keep the app from starting: the sessions keep their range until the next start.
try {
  services.plan.repairPaceRanges();
  // A plan built before onboarding goes; the change it records takes its workouts off the watch (B2).
  services.plan.repairPreOnboarding();
  // Runs a replan skipped before only Anna could skip (audit 26/11/2026): planned again, then sent to the watch.
  services.plan.restoreReplanSkips();
} catch (error) {
  console.error(`Réparation au démarrage en échec (${error instanceof Error ? error.message : "erreur inconnue"})`);
}
const app = createApp({ services, sessionSecret: config.SESSION_SECRET, webDist: config.WEB_DIST });

const jobs = createJobs({
  refreshTimetable: () => (services.timetable.url() ? services.timetable.refresh() : undefined),
  syncActivities: () => services.garmin?.syncActivities(),
  syncRecovery: () => services.garmin?.syncRecovery(),
  morningDecision: () => services.plan.morningDecision(),
  buildNextWeek: () => services.plan.buildNextWeek(() => services.review.notice()),
  buildWeekAfter: () => services.plan.buildWeekAfter(),
  syncWatch: () => services.garmin?.syncWatch(),
  backup: () => {
    services.incidents.purge();
    return backupDatabase(db, join(config.DATA_DIR, "backups"), dateOf(toParisLocal(systemClock())));
  },
});
new Scheduler(jobs, systemClock).start();

// 25/11: every call took 4 to 7 s, a constant one too. This says whether the process was blocked or the host was busy.
const lag = monitorEventLoopDelay();
lag.enable();
setInterval(() => {
  const maxMs = Math.round(lag.max / 1e6);
  if (maxMs > SLOW_JOB_MS) console.warn(`Serveur bloqué jusqu'à ${maxMs} ms dans la dernière minute`);
  lag.reset();
}, 60_000).unref();

serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.info(`Annarrivé écoute sur le port ${info.port}`);
});
