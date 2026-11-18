#!/usr/bin/env node
// Local test for Phase 1 of docs/patient-login-plan.md.
//
//   Terminal 1:  npm run dev
//   Terminal 2:  npm run test:phase1
//
// It writes test rows (two trackers and one patient) to the LOCAL database
// only, then calls every Phase 1 route and prints PASS or FAIL for each.
// The secrets and password below are throwaway test values, not real ones.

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

const TRACKER = "phase1-test-tracker";
const OTHER_TRACKER = "phase1-other-tracker";
const PATIENT = "phase1.patient";
const PATIENT_PASSWORD = "phase1-test-password";

const trackerSecret = randomBytes(32).toString("hex");
const otherSecret = randomBytes(32).toString("hex");
const wrongSecret = randomBytes(32).toString("hex");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sql = (value) => `'${String(value).replaceAll("'", "''")}'`;

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error(`Refusing to run: ${BASE} is not a local address. This test only runs locally.`);
  process.exit(1);
}

function seedLocalDatabase() {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(PATIENT_PASSWORD, Buffer.from(salt, "hex"), ITERATIONS, 32, "sha256").toString("hex");
  const now = new Date().toISOString();

  const statements = `
DELETE FROM device_commands WHERE device_id IN (${sql(TRACKER)}, ${sql(OTHER_TRACKER)});
INSERT INTO device_credentials (device_id, secret_hash, created_at, rotated_at)
VALUES (${sql(TRACKER)}, ${sql(sha256(trackerSecret))}, ${sql(now)}, ${sql(now)}),
       (${sql(OTHER_TRACKER)}, ${sql(sha256(otherSecret))}, ${sql(now)}, ${sql(now)})
ON CONFLICT(device_id) DO UPDATE SET secret_hash = excluded.secret_hash, rotated_at = excluded.rotated_at;
INSERT INTO patients (id, username, display_name, password_hash, password_salt, password_iterations, created_at)
VALUES ('phase1-patient-id', ${sql(PATIENT)}, 'Phase 1 Test Patient', ${sql(hash)}, ${sql(salt)}, ${ITERATIONS}, ${sql(now)})
ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, password_salt = excluded.password_salt;
INSERT OR IGNORE INTO patient_devices (patient_id, device_id, assigned_at)
VALUES ('phase1-patient-id', ${sql(TRACKER)}, ${sql(now)});
`;

  const tempDir = mkdtempSync(join(tmpdir(), "cccare-phase1-"));
  const file = join(tempDir, "seed.sql");
  writeFileSync(file, statements, { mode: 0o600 });
  try {
    const wrangler = join(projectRoot, "node_modules", "wrangler", "bin", "wrangler.js");
    execFileSync(process.execPath, [wrangler, "d1", "execute", DATABASE, "--local", "--file", file, "--yes"], {
      cwd: projectRoot,
      stdio: "ignore",
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function call(method, path, { body, secret, cookie } = {}) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (secret) headers.Authorization = `Bearer ${secret}`;
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data, setCookie: response.headers.get("set-cookie") };
}

let failures = 0;
function check(name, actual, expected, detail = "") {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  (got ${actual}, expected ${expected}) ${detail}`}`);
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

  // Tracker endpoints and the device secret.
  const startBody = { deviceId: TRACKER, deviceName: "Phase 1 Tracker", participantName: "Phase 1 Test" };
  check("start without a secret is rejected", (await call("POST", "/api/v1/workouts/start", { body: startBody })).status, 401);
  check("start with a wrong secret is rejected", (await call("POST", "/api/v1/workouts/start", { body: startBody, secret: wrongSecret })).status, 401);
  check("start with another tracker's secret is rejected", (await call("POST", "/api/v1/workouts/start", { body: startBody, secret: otherSecret })).status, 401);

  const started = await call("POST", "/api/v1/workouts/start", { body: startBody, secret: trackerSecret });
  check("start with the right secret works", started.status, 201, JSON.stringify(started.data));
  const sessionId = started.data?.workout?.id;

  const update = await call("POST", "/api/v1/workouts/update", {
    secret: trackerSecret,
    body: { deviceId: TRACKER, sessionId, exerciseIndex: 0, exerciseName: "Squats", currentReps: 3, targetReps: 12, bpm: 80, elapsedSeconds: 10, sequence: 1 },
  });
  check("update with the right secret works", update.status, 200, JSON.stringify(update.data));

  // Patient sign-in.
  check("patient login with a wrong password is rejected",
    (await call("POST", "/api/v1/patient/auth/login", { body: { username: PATIENT, password: "not-the-password" } })).status, 401);
  const login = await call("POST", "/api/v1/patient/auth/login", { body: { username: PATIENT, password: PATIENT_PASSWORD } });
  check("patient login works", login.status, 200, JSON.stringify(login.data));
  const cookie = (login.setCookie ?? "").split(";")[0];
  check("patient me works with the cookie", (await call("GET", "/api/v1/patient/auth/me", { cookie })).status, 200);

  // Patient commands.
  check("command without signing in is rejected", (await call("POST", "/api/v1/patient/commands", { body: { command: "start" } })).status, 401);
  check("command for an unassigned tracker is rejected",
    (await call("POST", "/api/v1/patient/commands", { cookie, body: { command: "start", deviceId: OTHER_TRACKER } })).status, 403);
  check("unknown command is rejected", (await call("POST", "/api/v1/patient/commands", { cookie, body: { command: "jump" } })).status, 400);
  const queued = await call("POST", "/api/v1/patient/commands", { cookie, body: { command: "skip" } });
  check("patient queues a command", queued.status, 201, JSON.stringify(queued.data));
  const commandId = queued.data?.command?.id;

  // Device command queue.
  check("fetch with another tracker's secret is rejected",
    (await call("GET", `/api/v1/device/commands?deviceId=${TRACKER}`, { secret: otherSecret })).status, 401);
  const first = await call("GET", `/api/v1/device/commands?deviceId=${TRACKER}`, { secret: trackerSecret });
  check("bridge fetches the queued command", first.data?.commands?.[0]?.id, commandId, JSON.stringify(first.data));
  const second = await call("GET", `/api/v1/device/commands?deviceId=${TRACKER}`, { secret: trackerSecret });
  check("a command is handed out only once", second.data?.commands?.length, 0, JSON.stringify(second.data));

  check("another tracker cannot acknowledge it",
    (await call("POST", `/api/v1/device/commands/${commandId}/ack`, { secret: otherSecret, body: { deviceId: OTHER_TRACKER, status: "done" } })).status, 404);
  const ack = await call("POST", `/api/v1/device/commands/${commandId}/ack`, { secret: trackerSecret, body: { deviceId: TRACKER, status: "done" } });
  check("bridge acknowledges the command", ack.status, 200, JSON.stringify(ack.data));
  check("a second acknowledgement is rejected",
    (await call("POST", `/api/v1/device/commands/${commandId}/ack`, { secret: trackerSecret, body: { deviceId: TRACKER, status: "done" } })).status, 409);

  const complete = await call("POST", "/api/v1/workouts/complete", {
    secret: trackerSecret,
    body: {
      deviceId: TRACKER, sessionId, status: "completed", durationSeconds: 30, averageBpm: 80,
      exercises: [{ exerciseIndex: 0, exerciseName: "Squats", targetReps: 12, actualReps: 12, status: "completed" }],
    },
  });
  check("complete with the right secret works", complete.status, 200, JSON.stringify(complete.data));

  // Existing protections still hold.
  check("staff dashboard still needs a staff login", (await call("GET", "/api/v1/dashboard", { cookie })).status, 401);
  check("patient logout works", (await call("POST", "/api/v1/patient/auth/logout", { cookie })).status, 200);
  check("old patient cookie stops working", (await call("GET", "/api/v1/patient/auth/me", { cookie })).status, 401);

  console.log(failures === 0 ? "\nAll Phase 1 checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
