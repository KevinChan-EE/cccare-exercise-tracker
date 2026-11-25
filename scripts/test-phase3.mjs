#!/usr/bin/env node
// Local test for Phase 3 of docs/patient-login-plan.md: the patient page and
// its status and history routes.
//
//   Terminal 1:  npm run dev
//   Terminal 2:  npm run test:phase3
//
// It writes test rows (two patients, each with their own tracker) to the
// LOCAL database only. The secrets and passwords are throwaway test values.

import { execFileSync } from "node:child_process";
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = (process.env.API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const DATABASE = "cccare-exercise-tracker";
const ITERATIONS = 100_000; // must match PBKDF2_ITERATIONS in src/index.ts
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = join(projectRoot, "node_modules", "wrangler", "bin", "wrangler.js");

const PATIENTS = {
  a: { id: "phase3-patient-a", username: "phase3.alice", name: "Alice Phase", password: "phase3-alice-password",
       tracker: "phase3-tracker-a", secret: randomBytes(32).toString("hex") },
  b: { id: "phase3-patient-b", username: "phase3.bob", name: "Bob Phase", password: "phase3-bob-password",
       tracker: "phase3-tracker-b", secret: randomBytes(32).toString("hex") },
};

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sql = (value) => `'${String(value).replaceAll("'", "''")}'`;

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error(`Refusing to run: ${BASE} is not a local address. This test only runs locally.`);
  process.exit(1);
}

const tempDir = mkdtempSync(join(tmpdir(), "cccare-phase3-"));

function runSql(statements) {
  const file = join(tempDir, "statements.sql");
  writeFileSync(file, statements, { mode: 0o600 });
  execFileSync(process.execPath, [wrangler, "d1", "execute", DATABASE, "--local", "--file", file, "--yes"], {
    cwd: projectRoot,
    stdio: "ignore",
  });
}

function seedLocalDatabase() {
  const now = new Date().toISOString();
  const trackers = Object.values(PATIENTS).map((p) => sql(p.tracker)).join(", ");
  let statements = `
DELETE FROM device_commands WHERE device_id IN (${trackers});
DELETE FROM exercise_results WHERE workout_session_id IN (SELECT id FROM workout_sessions WHERE device_id IN (${trackers}));
DELETE FROM live_status WHERE device_id IN (${trackers});
DELETE FROM workout_sessions WHERE device_id IN (${trackers});
DELETE FROM patient_devices WHERE device_id IN (${trackers});
`;
  for (const p of Object.values(PATIENTS)) {
    const salt = randomBytes(16).toString("hex");
    const hash = pbkdf2Sync(p.password, Buffer.from(salt, "hex"), ITERATIONS, 32, "sha256").toString("hex");
    statements += `
INSERT INTO device_credentials (device_id, secret_hash, created_at, rotated_at, last_seen_at)
VALUES (${sql(p.tracker)}, ${sql(sha256(p.secret))}, ${sql(now)}, ${sql(now)}, NULL)
ON CONFLICT(device_id) DO UPDATE SET secret_hash = excluded.secret_hash, last_seen_at = NULL;
INSERT INTO patients (id, username, display_name, password_hash, password_salt, password_iterations, created_at)
VALUES (${sql(p.id)}, ${sql(p.username)}, ${sql(p.name)}, ${sql(hash)}, ${sql(salt)}, ${ITERATIONS}, ${sql(now)})
ON CONFLICT(username) DO UPDATE SET display_name = excluded.display_name,
  password_hash = excluded.password_hash, password_salt = excluded.password_salt;
INSERT INTO patient_devices (patient_id, device_id, assigned_at) VALUES (${sql(p.id)}, ${sql(p.tracker)}, ${sql(now)});
`;
  }
  runSql(statements);
}

async function call(method, path, { body, secret, cookie, redirect } = {}) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (secret) headers.Authorization = `Bearer ${secret}`;
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${BASE}${path}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined, redirect: redirect ?? "follow",
  });
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* HTML or empty */ }
  return { status: response.status, data, text, setCookie: response.headers.get("set-cookie") };
}

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
}

async function signIn(patient) {
  const login = await call("POST", "/api/v1/patient/auth/login", { body: { username: patient.username, password: patient.password } });
  return (login.setCookie ?? "").split(";")[0];
}

async function main() {
  try {
    await call("GET", "/api/health");
  } catch {
    console.error(`Cannot reach ${BASE}. Start the website first with: npm run dev`);
    process.exit(1);
  }

  seedLocalDatabase();
  console.log(`Seeded local test data. Testing ${BASE}\n`);
  const { a, b } = PATIENTS;
  const cookieA = await signIn(a);
  const cookieB = await signIn(b);

  const planPath = "/api/v1/patient/plan";
  check("assigned plan requires a patient session", (await call("GET", planPath)).status === 401);
  const defaultPlan = await call("GET", planPath, { cookie: cookieB });
  check("a patient without a custom plan gets the default", defaultPlan.status === 200 &&
    defaultPlan.data.plan?.some((exercise) => exercise.name === "Squats" && exercise.reps === 12));
  runSql(`INSERT INTO patient_exercises (patient_id, position, exercise_name, target_reps, counting_style)
    VALUES (${sql(a.id)}, 0, 'Seated Curl', 8, 'single');`);
  const ownPlan = await call("GET", planPath, { cookie: cookieA });
  check("a patient sees their assigned reps", ownPlan.status === 200 &&
    ownPlan.data.plan?.length === 1 && ownPlan.data.plan[0].name === "Seated Curl" &&
    ownPlan.data.plan[0].reps === 8);
  const otherPlan = await call("GET", planPath + "?patientId=" + encodeURIComponent(a.id), { cookie: cookieB });
  check("another patient cannot request that plan", otherPlan.status === 200 &&
    !otherPlan.data.plan?.some((exercise) => exercise.name === "Seated Curl"));
  runSql(`DELETE FROM patient_exercises WHERE patient_id = ${sql(a.id)};`);


  // The page itself.
  const page = await call("GET", "/patient/");
  check("patient page is served at /patient/", page.status === 200 && page.text.includes("Patient sign in"), `status ${page.status}`);
  const staffPage = await call("GET", "/");
  const theme = await call("GET", "/theme.js");
  check("both pages load the light/dark theme script and it is served",
    page.text.includes("/theme.js") && staffPage.text.includes("/theme.js") && theme.status === 200 && theme.text.includes("cccare-theme"),
    `staff ${staffPage.status}, theme.js ${theme.status}`);
  const bare = await call("GET", "/patient", { redirect: "manual" });
  check("/patient without a slash reaches the page", bare.status === 200 || (bare.status >= 300 && bare.status < 400), `status ${bare.status}`);
  check("patient script is served", (await call("GET", "/patient/patient.js")).status === 200);

  // Sign-in is required.
  check("status needs a patient sign-in", (await call("GET", "/api/v1/patient/status")).status === 401);
  check("history needs a patient sign-in", (await call("GET", "/api/v1/patient/workouts")).status === 401);

  // Offline until the bridge checks in.
  let status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  check("patient sees exactly their own tracker",
    status.data.trackers?.length === 1 && status.data.trackers[0].deviceId === a.tracker, JSON.stringify(status.data));
  check("tracker shows offline before the bridge checks in", status.data.trackers?.[0]?.online === false);

  await call("GET", `/api/v1/device/commands?deviceId=${a.tracker}`, { secret: a.secret });
  status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  check("tracker shows online once the bridge checks in", status.data.trackers?.[0]?.online === true, JSON.stringify(status.data.trackers?.[0]));

  status = await call("GET", "/api/v1/patient/status", { cookie: cookieB });
  check("the other patient's tracker stays offline and separate",
    status.data.trackers?.length === 1 && status.data.trackers[0].deviceId === b.tracker && status.data.trackers[0].online === false,
    JSON.stringify(status.data));

  // Command feedback.
  const queued = await call("POST", "/api/v1/patient/commands", { cookie: cookieA, body: { command: "start" } });
  status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  check("a new command shows as waiting", status.data.trackers?.[0]?.lastCommand?.status === "pending");
  const fetched = await call("GET", `/api/v1/device/commands?deviceId=${a.tracker}`, { secret: a.secret });
  await call("POST", `/api/v1/device/commands/${fetched.data.commands?.[0]?.id}/ack`,
    { secret: a.secret, body: { deviceId: a.tracker, status: "done", message: "Workout started." } });
  status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  const last = status.data.trackers?.[0]?.lastCommand;
  check("the tracker's answer appears on the patient's status",
    last?.id === queued.data.command?.id && last?.status === "done" && last?.message === "Workout started.", JSON.stringify(last));
  check("the other patient does not see that command",
    (await call("GET", "/api/v1/patient/status", { cookie: cookieB })).data.trackers?.[0]?.lastCommand === null);

  // A live workout.
  const sessionId = `phase3-session-${Date.now()}`;
  await call("POST", "/api/v1/workouts/start", { secret: a.secret,
    body: { deviceId: a.tracker, deviceName: "Alice's Tracker", participantName: a.name, sessionId } });
  await call("POST", "/api/v1/workouts/update", { secret: a.secret,
    body: { deviceId: a.tracker, sessionId, exerciseIndex: 1, exerciseName: "Bicep Curls", currentReps: 4, targetReps: 10,
            bpm: 82, elapsedSeconds: 65, sequence: 1, message: "Nice pace" } });
  status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  const live = status.data.trackers?.[0]?.live;
  check("live exercise, reps, BPM and time reach the patient",
    live?.state === "active" && live.exerciseName === "Bicep Curls" && live.currentReps === 4 && live.targetReps === 10 &&
      live.bpm === 82 && live.elapsedSeconds === 65, JSON.stringify(live));
  check("tracker name comes from the bridge", status.data.trackers?.[0]?.deviceName === "Alice's Tracker");

  await call("POST", "/api/v1/workouts/complete", { secret: a.secret,
    body: { deviceId: a.tracker, sessionId, status: "ended_early", durationSeconds: 90, averageBpm: 80,
            exercises: [
              { exerciseIndex: 0, exerciseName: "Squats", targetReps: 12, actualReps: 12, status: "completed" },
              { exerciseIndex: 1, exerciseName: "Bicep Curls", targetReps: 10, actualReps: 4, status: "skipped" },
            ] } });

  // History.
  let history = await call("GET", "/api/v1/patient/workouts", { cookie: cookieA });
  const saved = history.data.workouts?.find((w) => w.id === sessionId);
  check("the finished workout is in the patient's history",
    saved?.status === "ended_early" && saved.totalReps === 16 && saved.targetReps === 22 && saved.averageBpm === 80, JSON.stringify(saved));
  check("history includes each exercise", saved?.exercises?.length === 2 && saved.exercises[1].actualReps === 4, JSON.stringify(saved?.exercises));
  check("the other patient's history does not include it",
    !(await call("GET", "/api/v1/patient/workouts", { cookie: cookieB })).data.workouts?.some((w) => w.id === sessionId));

  // Workouts belong to the patient who started them, so assigning the tracker
  // to another patient later does not show them this one.
  runSql(`INSERT OR IGNORE INTO patient_devices (patient_id, device_id, assigned_at) VALUES (${sql(b.id)}, ${sql(a.tracker)}, ${sql(new Date().toISOString())});`);
  history = await call("GET", "/api/v1/patient/workouts", { cookie: cookieB });
  check("a patient added to the tracker later does not see earlier workouts", !history.data.workouts?.some((w) => w.id === sessionId));
  history = await call("GET", "/api/v1/patient/workouts", { cookie: cookieA });
  check("the original patient still sees their workout", history.data.workouts?.some((w) => w.id === sessionId));
  runSql(`DELETE FROM patient_devices WHERE patient_id = ${sql(b.id)} AND device_id = ${sql(a.tracker)};`);

  // Going offline.
  runSql(`UPDATE device_credentials SET last_seen_at = ${sql(new Date(Date.now() - 60_000).toISOString())} WHERE device_id = ${sql(a.tracker)};`);
  status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  check("tracker shows offline when the bridge stops checking in", status.data.trackers?.[0]?.online === false);

  // A tracker that restarted mid-workout reports Ready, and the open workout is closed.
  const openId = `phase3-open-${Date.now()}`;
  await call("POST", "/api/v1/workouts/start", { secret: a.secret,
    body: { deviceId: a.tracker, deviceName: "Alice's Tracker", participantName: a.name, sessionId: openId } });
  await call("GET", `/api/v1/device/commands?deviceId=${a.tracker}&state=active`, { secret: a.secret });
  status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  check("a tracker reporting Active keeps its workout open", status.data.trackers?.[0]?.live?.state === "active",
    JSON.stringify(status.data.trackers?.[0]?.live));
  await call("GET", `/api/v1/device/commands?deviceId=${a.tracker}&state=ready`, { secret: a.secret });
  status = await call("GET", "/api/v1/patient/status", { cookie: cookieA });
  check("a tracker reporting Ready closes a workout it lost", status.data.trackers?.[0]?.live?.state === "ready",
    JSON.stringify(status.data.trackers?.[0]?.live));
  check("another patient's tracker is not affected",
    (await call("GET", "/api/v1/patient/status", { cookie: cookieB })).data.trackers?.[0]?.deviceId === b.tracker);

  // Staff data stays staff-only.
  check("a patient cannot open the staff history", (await call("GET", "/api/v1/workouts", { cookie: cookieA })).status === 401);
  check("a patient cannot open a staff workout page",
    (await call("GET", `/api/v1/workouts/${sessionId}`, { cookie: cookieA })).status === 401);

  console.log(failures === 0 ? "\nAll Phase 3 checks passed." : `\n${failures} check(s) failed.`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => rmSync(tempDir, { recursive: true, force: true }));
