#!/usr/bin/env node
// Local end-to-end test for Phase 2 of docs/patient-login-plan.md.
//
//   Terminal 1:  npm run dev
//   Terminal 2:  npm run test:phase2
//
// It starts a fake Arduino on this laptop that answers like the real sketch
// (/data and /api/commands/start|skip|end), runs the real bridge against it
// and the local website, and checks that patient commands reach the Arduino
// and that workouts are saved. Only the LOCAL database is touched. The
// secret and password below are throwaway test values.

import { execFileSync, spawn } from "node:child_process";
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = (process.env.API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const DATABASE = "cccare-exercise-tracker";
const ITERATIONS = 100_000; // must match PBKDF2_ITERATIONS in src/index.ts
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = join(projectRoot, "node_modules", "wrangler", "bin", "wrangler.js");

const TRACKER = "phase2-test-tracker";
const PATIENT = "phase2.patient";
const PATIENT_NAME = "Phase Two Patient";
const PATIENT_PASSWORD = "phase2-test-password";
const trackerSecret = randomBytes(32).toString("hex");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const sql = (value) => `'${String(value).replaceAll("'", "''")}'`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error(`Refusing to run: ${BASE} is not a local address. This test only runs locally.`);
  process.exit(1);
}

const tempDir = mkdtempSync(join(tmpdir(), "cccare-phase2-"));

function d1(args) {
  return execFileSync(process.execPath, [wrangler, "d1", "execute", DATABASE, "--local", ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function query(statement) {
  const output = d1(["--command", statement, "--json"]);
  return JSON.parse(output)[0]?.results ?? [];
}

function seedLocalDatabase() {
  const salt = randomBytes(16).toString("hex");
  const hash = pbkdf2Sync(PATIENT_PASSWORD, Buffer.from(salt, "hex"), ITERATIONS, 32, "sha256").toString("hex");
  const now = new Date().toISOString();
  const file = join(tempDir, "seed.sql");
  writeFileSync(
    file,
    `
DELETE FROM device_commands WHERE device_id = ${sql(TRACKER)};
INSERT INTO device_credentials (device_id, secret_hash, created_at, rotated_at)
VALUES (${sql(TRACKER)}, ${sql(sha256(trackerSecret))}, ${sql(now)}, ${sql(now)})
ON CONFLICT(device_id) DO UPDATE SET secret_hash = excluded.secret_hash, rotated_at = excluded.rotated_at;
INSERT INTO patients (id, username, display_name, password_hash, password_salt, password_iterations, created_at)
VALUES ('phase2-patient-id', ${sql(PATIENT)}, ${sql(PATIENT_NAME)}, ${sql(hash)}, ${sql(salt)}, ${ITERATIONS}, ${sql(now)})
ON CONFLICT(username) DO UPDATE SET display_name = excluded.display_name,
  password_hash = excluded.password_hash, password_salt = excluded.password_salt;
INSERT OR IGNORE INTO patient_devices (patient_id, device_id, assigned_at)
VALUES ('phase2-patient-id', ${sql(TRACKER)}, ${sql(now)});
`,
    { mode: 0o600 },
  );
  d1(["--file", file, "--yes"]);
}

// A stand-in for the Arduino's local web server, with the same rules as the
// sketch: Start is refused while a workout is active, Skip and End need one.
function startFakeArduino() {
  const exercises = [
    { exerciseName: "Squats", targetReps: 12 },
    { exerciseName: "Bicep Curls", targetReps: 10 },
    { exerciseName: "Shoulder Press", targetReps: 12 },
  ];
  const arduino = {
    state: "ready",
    sessionId: "",
    participantName: "Test Patient",
    exerciseIndex: 0,
    actualReps: [0, 0, 0],
    startedAt: 0,
    endedEarly: false,
    received: [],
  };

  const stateJson = () => ({
    deviceId: TRACKER,
    deviceName: "Phase 2 Fake Arduino",
    participantName: arduino.participantName,
    sessionId: arduino.sessionId,
    revision: arduino.received.length,
    state: arduino.state,
    exerciseIndex: Math.min(arduino.exerciseIndex, 2),
    exerciseName: exercises[Math.min(arduino.exerciseIndex, 2)].exerciseName,
    currentReps: arduino.state === "active" ? 2 : 0,
    targetReps: exercises[Math.min(arduino.exerciseIndex, 2)].targetReps,
    bpm: 75,
    pulseSensorConnected: true,
    fingerPresent: true,
    elapsedSeconds: arduino.startedAt ? Math.floor((Date.now() - arduino.startedAt) / 1000) : 0,
    averageBpm: 74,
    endedEarly: arduino.endedEarly,
    speechText: "",
    exercises: exercises.map((exercise, index) => ({
      exerciseIndex: index,
      ...exercise,
      actualReps: arduino.state === "active" && index === arduino.exerciseIndex ? 2 : arduino.actualReps[index],
      status: "skipped",
    })),
  });

  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://fake-arduino");
    const reply = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };

    if (request.method === "GET" && url.pathname === "/data") return reply(200, stateJson());

    const match = request.method === "POST" && url.pathname.match(/^\/api\/commands\/(start|skip|end)$/);
    if (!match) return reply(404, { ok: false, message: "Not found" });

    const command = match[1];
    arduino.received.push({ command, name: url.searchParams.get("name") });
    let ok = false;
    let message = "";
    if (command === "start") {
      ok = arduino.state !== "active";
      message = ok ? "Workout started." : "Workout is already active.";
      if (ok) {
        Object.assign(arduino, {
          state: "active",
          sessionId: `phase2-session-${Date.now()}`,
          exerciseIndex: 0,
          actualReps: [0, 0, 0],
          startedAt: Date.now(),
          endedEarly: false,
        });
        if (url.searchParams.get("name")) arduino.participantName = url.searchParams.get("name");
      }
    } else if (command === "skip") {
      ok = arduino.state === "active";
      message = ok ? "Exercise skipped." : "No active exercise to skip.";
      if (ok) {
        arduino.exerciseIndex += 1;
        if (arduino.exerciseIndex >= exercises.length) arduino.state = "finished";
      }
    } else {
      ok = arduino.state === "active";
      message = ok ? "Workout ended." : "No active workout to end.";
      if (ok) {
        arduino.actualReps[arduino.exerciseIndex] = 2;
        arduino.state = "finished";
        arduino.endedEarly = true;
      }
    }
    return reply(ok ? 200 : 409, { ok, message, state: stateJson() });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ arduino, server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function startBridge(arduinoUrl, secretFile) {
  const child = spawn(
    process.execPath,
    [join(projectRoot, "bridge", "arduino-bridge.mjs"), "--arduino-url", arduinoUrl, "--api-url", BASE,
      "--device-id", TRACKER, "--secret-file", secretFile, "--poll-ms", "500"],
    { cwd: projectRoot, env: { ...process.env, CCCARE_DEVICE_SECRET: "" } },
  );
  const bridge = { child, output: "", exited: null };
  child.stdout.on("data", (chunk) => { bridge.output += chunk; });
  child.stderr.on("data", (chunk) => { bridge.output += chunk; });
  child.on("exit", (code) => { bridge.exited = code; });
  return bridge;
}

async function waitFor(description, condition, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await condition();
    if (value) return value;
    await sleep(500);
  }
  return null;
}

async function call(method, path, { body, cookie } = {}) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data, setCookie: response.headers.get("set-cookie") };
}

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`);
}

const commandRow = (id) => query(`SELECT status, result_message FROM device_commands WHERE id = ${sql(id)}`)[0];
const finishedCommand = (id) => waitFor("command", () => {
  const row = commandRow(id);
  return row && !["pending", "sent"].includes(row.status) ? row : null;
});

async function main() {
  try {
    await call("GET", "/api/health");
  } catch {
    console.error(`Cannot reach ${BASE}. Start the website first with: npm run dev`);
    process.exit(1);
  }

  seedLocalDatabase();
  console.log(`Seeded local test data. Testing ${BASE}\n`);

  // Bridge start-up checks.
  const missing = startBridge("http://127.0.0.1:9", join(tempDir, "no-such-file.txt"));
  await waitFor("exit", () => missing.exited !== null, 10_000);
  check("bridge refuses to start without a device secret",
    missing.exited === 1 && missing.output.includes("No device secret found"), missing.output.trim());

  const { arduino, server, url: arduinoUrl } = await startFakeArduino();

  const wrongFile = join(tempDir, "wrong-secret.txt");
  writeFileSync(wrongFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  const wrong = startBridge(arduinoUrl, wrongFile);
  const rejected = await waitFor("rejection", () => wrong.output.includes("rejected the device secret"), 10_000);
  wrong.child.kill();
  check("bridge with a wrong secret is rejected by the website", Boolean(rejected), wrong.output.trim());

  // The real run.
  const secretFile = join(tempDir, "device-secret.txt");
  writeFileSync(secretFile, `${trackerSecret}\n`, { mode: 0o600 });
  const bridge = startBridge(arduinoUrl, secretFile);

  try {
    const login = await call("POST", "/api/v1/patient/auth/login", { body: { username: PATIENT, password: PATIENT_PASSWORD } });
    check("patient signs in", login.status === 200, JSON.stringify(login.data));
    const cookie = (login.setCookie ?? "").split(";")[0];
    const queue = async (command) => (await call("POST", "/api/v1/patient/commands", { cookie, body: { command } })).data?.command?.id;

    // Start.
    const startId = await queue("start");
    const startRow = await finishedCommand(startId);
    check("Start reaches the Arduino and is marked done", startRow?.status === "done", JSON.stringify(startRow));
    check("Start carries the patient's name to the Arduino",
      arduino.received.find((item) => item.command === "start")?.name === PATIENT_NAME, JSON.stringify(arduino.received));

    const session = await waitFor("session", () =>
      query(`SELECT id, participant_name, status FROM workout_sessions WHERE id = ${sql(arduino.sessionId)}`)[0]);
    check("bridge saves the workout under the Arduino's session ID", Boolean(session), arduino.sessionId);
    check("the workout is saved under the patient's name", session?.participant_name === PATIENT_NAME, JSON.stringify(session));

    const live = await waitFor("live", () =>
      query(`SELECT current_reps, bpm FROM live_status WHERE device_id = ${sql(TRACKER)} AND workout_session_id = ${sql(arduino.sessionId)}`)
        .find((row) => row.current_reps === 2 && row.bpm === 75));
    check("live reps and BPM reach the website", Boolean(live));

    // Start again while active: the Arduino refuses, the bridge reports it.
    const againRow = await finishedCommand(await queue("start"));
    check("a refused command is marked failed with the Arduino's reason",
      againRow?.status === "failed" && againRow?.result_message === "Workout is already active.", JSON.stringify(againRow));

    // Skip.
    const skipRow = await finishedCommand(await queue("skip"));
    check("Skip reaches the Arduino and is marked done", skipRow?.status === "done" && arduino.exerciseIndex === 1, JSON.stringify(skipRow));

    // End.
    const endRow = await finishedCommand(await queue("end"));
    check("End reaches the Arduino and is marked done", endRow?.status === "done" && arduino.state === "finished", JSON.stringify(endRow));
    const saved = await waitFor("complete", () =>
      query(`SELECT status FROM workout_sessions WHERE id = ${sql(arduino.sessionId)}`).find((row) => row.status !== "active"));
    check("the ended workout is saved as ended early", saved?.status === "ended_early", JSON.stringify(saved));

    // The board resets mid-workout: it reports Ready with no session.
    const restartRow = await finishedCommand(await queue("start"));
    const resetSession = arduino.sessionId;
    const resetActive = await waitFor("active", () =>
      query(`SELECT status FROM workout_sessions WHERE id = ${sql(resetSession)}`).find((row) => row.status === "active"));
    check("a second workout starts", restartRow?.status === "done" && Boolean(resetActive), JSON.stringify(restartRow));
    Object.assign(arduino, { state: "ready", sessionId: "", startedAt: 0 });
    const closed = await waitFor("closed", () =>
      query(`SELECT status FROM workout_sessions WHERE id = ${sql(resetSession)}`).find((row) => row.status !== "active"));
    check("a board reset closes the open workout as ended early", closed?.status === "ended_early", JSON.stringify(closed));
    const liveAfterReset = query(`SELECT state FROM live_status WHERE device_id = ${sql(TRACKER)}`)[0];
    check("the patient can start again after a board reset", liveAfterReset?.state !== "active", JSON.stringify(liveAfterReset));

    // Arduino offline: commands wait in the queue instead of failing.
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await sleep(1500);
    const offlineId = await queue("start");
    await sleep(3000);
    check("while the Arduino is offline, commands stay queued", commandRow(offlineId)?.status === "pending",
      JSON.stringify(commandRow(offlineId)));
  } finally {
    bridge.child.kill();
    server.close();
  }

  console.log(failures === 0 ? "\nAll Phase 2 checks passed." : `\n${failures} check(s) failed.\n\nBridge output:\n${bridge.output}`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => rmSync(tempDir, { recursive: true, force: true }));
