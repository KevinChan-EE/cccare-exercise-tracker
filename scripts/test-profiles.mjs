#!/usr/bin/env node
// Local test for staff patient profiles: exercise plans, notes, history, and
// two patients sharing one tracker.
//
//   Terminal 1:  npm run dev
//   Terminal 2:  npm run test:profiles
//
// It writes test rows to the LOCAL database only. All values are throwaway.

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

const TRACKER = "profiles-shared-tracker";
const secret = randomBytes(32).toString("hex");
const STAFF = { id: "profiles-staff-id", username: "profiles.staff", name: "Profile Tester", password: "profiles-staff-password" };
const P = { id: "profiles-patient-p", username: "profiles.p", name: "Pat Profile", password: "profiles-p-password" };
const Q = { id: "profiles-patient-q", username: "profiles.q", name: "Quinn Profile", password: "profiles-q-password" };

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error(`Refusing to run: ${BASE} is not a local address. This test only runs locally.`);
  process.exit(1);
}

const tempDir = mkdtempSync(join(tmpdir(), "cccare-profiles-"));
const sql = (value) => `'${String(value).replaceAll("'", "''")}'`;
const hashOf = (password) => {
  const salt = randomBytes(16).toString("hex");
  return { salt, hash: pbkdf2Sync(password, Buffer.from(salt, "hex"), ITERATIONS, 32, "sha256").toString("hex") };
};

function runSql(statements) {
  const file = join(tempDir, "s.sql");
  writeFileSync(file, statements, { mode: 0o600 });
  execFileSync(process.execPath, [wrangler, "d1", "execute", DATABASE, "--local", "--file", file, "--yes"], {
    cwd: projectRoot,
    stdio: "ignore",
  });
}

function seed() {
  const now = new Date().toISOString();
  const staff = hashOf(STAFF.password);
  let statements = `
DELETE FROM device_commands WHERE device_id = ${sql(TRACKER)};
DELETE FROM exercise_results WHERE workout_session_id IN (SELECT id FROM workout_sessions WHERE device_id = ${sql(TRACKER)});
DELETE FROM live_status WHERE device_id = ${sql(TRACKER)};
DELETE FROM workout_sessions WHERE device_id = ${sql(TRACKER)};
DELETE FROM patients WHERE id IN (${sql(P.id)}, ${sql(Q.id)});
INSERT INTO staff_users (id, username, display_name, password_hash, password_salt, password_iterations, created_at)
VALUES (${sql(STAFF.id)}, ${sql(STAFF.username)}, ${sql(STAFF.name)}, ${sql(staff.hash)}, ${sql(staff.salt)}, ${ITERATIONS}, ${sql(now)})
ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, password_salt = excluded.password_salt;
INSERT INTO device_credentials (device_id, secret_hash, created_at, rotated_at)
VALUES (${sql(TRACKER)}, ${sql(createHash("sha256").update(secret).digest("hex"))}, ${sql(now)}, ${sql(now)})
ON CONFLICT(device_id) DO UPDATE SET secret_hash = excluded.secret_hash;
`;
  for (const patient of [P, Q]) {
    const h = hashOf(patient.password);
    statements += `
INSERT INTO patients (id, username, display_name, password_hash, password_salt, password_iterations, created_at)
VALUES (${sql(patient.id)}, ${sql(patient.username)}, ${sql(patient.name)}, ${sql(h.hash)}, ${sql(h.salt)}, ${ITERATIONS}, ${sql(now)});
INSERT INTO patient_devices (patient_id, device_id, assigned_at) VALUES (${sql(patient.id)}, ${sql(TRACKER)}, ${sql(now)});
`;
  }
  runSql(statements);
}

async function call(method, path, { body, cookie, device } = {}) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  if (device) headers.Authorization = `Bearer ${secret}`;
  const response = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data, setCookie: response.headers.get("set-cookie") };
}

async function signIn(path, account) {
  const login = await call("POST", path, { body: { username: account.username, password: account.password } });
  return (login.setCookie ?? "").split(";")[0];
}

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
}

// What the tracker does: fetch commands, acknowledge them, start a workout.
async function trackerRunsStart() {
  const fetched = await call("GET", `/api/v1/device/commands?deviceId=${TRACKER}&state=ready`, { device: true });
  const command = fetched.data.commands?.find((item) => item.command === "start");
  if (command) {
    await call("POST", `/api/v1/device/commands/${command.id}/ack`, { device: true, body: { deviceId: TRACKER, status: "done" } });
  }
  const sessionId = `profiles-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  await call("POST", "/api/v1/workouts/start", { device: true,
    body: { deviceId: TRACKER, deviceName: "Shared Tracker", participantName: command?.participantName ?? "Someone", sessionId } });
  await call("POST", "/api/v1/workouts/update", { device: true,
    body: { deviceId: TRACKER, sessionId, exerciseIndex: 0, exerciseName: "Lunges", currentReps: 3, targetReps: 8, bpm: 90, elapsedSeconds: 20, sequence: 1 } });
  return { command, sessionId };
}

async function trackerFinishes(sessionId) {
  await call("POST", "/api/v1/workouts/complete", { device: true,
    body: { deviceId: TRACKER, sessionId, status: "completed", durationSeconds: 60, averageBpm: 88,
            exercises: [{ exerciseIndex: 0, exerciseName: "Lunges", targetReps: 8, actualReps: 8, status: "completed" }] } });
}

async function main() {
  try {
    await call("GET", "/api/health");
  } catch {
    console.error(`Cannot reach ${BASE}. Start the website first with: npm run dev`);
    process.exit(1);
  }

  seed();
  console.log(`Seeded local test data. Testing ${BASE}\n`);
  const staff = await signIn("/api/v1/auth/login", STAFF);
  const cookieP = await signIn("/api/v1/patient/auth/login", P);
  const cookieQ = await signIn("/api/v1/patient/auth/login", Q);

  // Staff-only.
  check("the patient list needs a staff sign-in", (await call("GET", "/api/v1/patients")).status === 401);
  check("a patient cannot open the patient list", (await call("GET", "/api/v1/patients", { cookie: cookieP })).status === 401);
  check("a patient cannot add notes",
    (await call("POST", `/api/v1/patients/${P.id}/notes`, { cookie: cookieP, body: { body: "hi" } })).status === 401);

  const list = await call("GET", "/api/v1/patients", { cookie: staff });
  const listedP = list.data.patients?.find((item) => item.id === P.id);
  check("staff see each patient with their tracker", listedP?.trackers?.[0] === TRACKER && listedP?.customPlan === false,
    JSON.stringify(listedP));
  check("an unknown patient is not found", (await call("GET", "/api/v1/patients/no-such-patient", { cookie: staff })).status === 404);

  // Plans.
  let profile = await call("GET", `/api/v1/patients/${P.id}`, { cookie: staff });
  check("a new patient uses the default plan", profile.data.customPlan === false && profile.data.plan?.length === 3,
    JSON.stringify(profile.data.plan));

  const bad = async (exercises) => (await call("PUT", `/api/v1/patients/${P.id}/plan`, { cookie: staff, body: { exercises } })).status;
  check("an empty plan is refused", (await bad([])) === 400);
  check("more than 6 exercises are refused",
    (await bad(Array.from({ length: 7 }, (_, i) => ({ name: `Move ${i}`, reps: 5, style: "single" })))) === 400);
  check("an exercise name with symbols is refused", (await bad([{ name: "Squats<3", reps: 5, style: "single" }])) === 400);
  check("0 reps is refused", (await bad([{ name: "Squats", reps: 0, style: "single" }])) === 400);
  check("half reps are refused", (await bad([{ name: "Squats", reps: 2.5 }])) === 400);

  // Staff only send names and reps; the counting style follows from the name.
  const auto = await call("PUT", `/api/v1/patients/${P.id}/plan`, { cookie: staff,
    body: { exercises: [{ name: "shoulder press", reps: 6 }, { name: "Wall Push-ups", reps: 6, style: "double" }] } });
  check("the counting style is set from the exercise name",
    auto.data.plan?.[0]?.style === "double" && auto.data.plan?.[1]?.style === "single", JSON.stringify(auto.data.plan));

  const plan = [
    { name: "Lunges", reps: 8, style: "single" },
    { name: "Bicep Curls", reps: 15, style: "double" },
  ];
  const saved = await call("PUT", `/api/v1/patients/${P.id}/plan`, { cookie: staff,
    body: { exercises: plan.map(({ name, reps }) => ({ name, reps })) } });
  check("staff save a custom plan", saved.status === 200 && saved.data.customPlan === true, JSON.stringify(saved.data));
  profile = await call("GET", `/api/v1/patients/${P.id}`, { cookie: staff });
  check("the profile shows the custom plan", JSON.stringify(profile.data.plan) === JSON.stringify(plan), JSON.stringify(profile.data.plan));

  // P starts: the tracker gets P's plan, and the workout is saved under P.
  check("patient P queues Start", (await call("POST", "/api/v1/patient/commands", { cookie: cookieP, body: { command: "start" } })).status === 201);
  const first = await trackerRunsStart();
  check("Start carries P's plan to the tracker", JSON.stringify(first.command?.plan) === JSON.stringify(plan),
    JSON.stringify(first.command));

  let statusP = await call("GET", "/api/v1/patient/status", { cookie: cookieP });
  check("P sees their own live workout", statusP.data.trackers?.[0]?.live?.state === "active" && statusP.data.trackers[0].live.currentReps === 3,
    JSON.stringify(statusP.data.trackers?.[0]?.live));
  let statusQ = await call("GET", "/api/v1/patient/status", { cookie: cookieQ });
  const liveQ = statusQ.data.trackers?.[0]?.live;
  check("Q sees the shared tracker as in use, without P's numbers",
    liveQ?.state === "in_use" && liveQ.currentReps === undefined && liveQ.bpm === undefined, JSON.stringify(liveQ));
  check("Q cannot start while P is working out",
    (await call("POST", "/api/v1/patient/commands", { cookie: cookieQ, body: { command: "start" } })).status === 409);
  check("Q cannot end P's workout",
    (await call("POST", "/api/v1/patient/commands", { cookie: cookieQ, body: { command: "end" } })).status === 409);
  check("P can skip their own workout",
    (await call("POST", "/api/v1/patient/commands", { cookie: cookieP, body: { command: "skip" } })).status === 201);
  await call("GET", `/api/v1/device/commands?deviceId=${TRACKER}&state=active`, { device: true });
  await trackerFinishes(first.sessionId);

  // Q starts next: default plan, and the workout is saved under Q.
  check("Q can start once P is done",
    (await call("POST", "/api/v1/patient/commands", { cookie: cookieQ, body: { command: "start" } })).status === 201);
  const second = await trackerRunsStart();
  check("Q's Start carries the default plan", second.command?.plan?.length === 3 && second.command.plan[0].name === "Squats",
    JSON.stringify(second.command?.plan));
  await trackerFinishes(second.sessionId);

  const historyP = (await call("GET", "/api/v1/patient/workouts", { cookie: cookieP })).data.workouts ?? [];
  const historyQ = (await call("GET", "/api/v1/patient/workouts", { cookie: cookieQ })).data.workouts ?? [];
  check("P's history has only P's workout", historyP.length === 1 && historyP[0].id === first.sessionId, JSON.stringify(historyP.map((w) => w.id)));
  check("Q's history has only Q's workout", historyQ.length === 1 && historyQ[0].id === second.sessionId, JSON.stringify(historyQ.map((w) => w.id)));

  profile = await call("GET", `/api/v1/patients/${P.id}`, { cookie: staff });
  check("staff see P's workout on P's profile",
    profile.data.workouts?.length === 1 && profile.data.workouts[0].id === first.sessionId && profile.data.workouts[0].exercises?.length === 1,
    JSON.stringify(profile.data.workouts));

  // Notes.
  check("an empty note is refused",
    (await call("POST", `/api/v1/patients/${P.id}/notes`, { cookie: staff, body: { body: "   " } })).status === 400);
  const added = await call("POST", `/api/v1/patients/${P.id}/notes`, { cookie: staff, body: { body: "Knee felt better today.\nKeep lunges at 8." } });
  const note = added.data.notes?.[0];
  check("staff add a note, signed with their name", added.status === 201 && note?.body.includes("Knee") && note.staffName === STAFF.name,
    JSON.stringify(added.data));
  profile = await call("GET", `/api/v1/patients/${P.id}`, { cookie: staff });
  check("the note is on P's profile", profile.data.notes?.length === 1);
  check("the note is not on Q's profile",
    (await call("GET", `/api/v1/patients/${Q.id}`, { cookie: staff })).data.notes?.length === 0);
  const removed = await call("DELETE", `/api/v1/patients/${P.id}/notes/${note?.id}`, { cookie: staff });
  check("staff delete a note", removed.status === 200 && removed.data.notes?.length === 0);

  // Back to the default plan.
  const reset = await call("PUT", `/api/v1/patients/${P.id}/plan`, { cookie: staff, body: { reset: true } });
  check("staff switch a patient back to the default plan", reset.data.customPlan === false && reset.data.plan?.[0]?.name === "Squats",
    JSON.stringify(reset.data));

  console.log(failures === 0 ? "\nAll profile checks passed." : `\n${failures} check(s) failed.`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => rmSync(tempDir, { recursive: true, force: true }));
