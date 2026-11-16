#!/usr/bin/env node
// Local test for Phase 4 of docs/patient-login-plan.md: the patient:add command.
//
//   Terminal 1:  npm run dev
//   Terminal 2:  npm run test:phase4
//
// It runs patient:add against the LOCAL database the way staff would, then
// signs in on the website as that patient. Test values are throwaway.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = (process.env.API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const DATABASE = "cccare-exercise-tracker";
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = join(projectRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const script = join(projectRoot, "scripts", "patient-account.mjs");

const USERNAME = "phase4.patient";
const TRACKER = "phase4-test-tracker";
const SECOND_TRACKER = "phase4-second-tracker";
const FIRST_PASSWORD = "phase4-first-password";
const SECOND_PASSWORD = "phase4-second-password";

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) {
  console.error(`Refusing to run: ${BASE} is not a local address. This test only runs locally.`);
  process.exit(1);
}

const tempDir = mkdtempSync(join(tmpdir(), "cccare-phase4-"));
const sql = (value) => `'${String(value).replaceAll("'", "''")}'`;

function runSql(statements) {
  const file = join(tempDir, "s.sql");
  writeFileSync(file, statements, { mode: 0o600 });
  execFileSync(process.execPath, [wrangler, "d1", "execute", DATABASE, "--local", "--file", file, "--yes"], {
    cwd: projectRoot,
    stdio: "ignore",
  });
}

function patientAdd(args, password) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...process.env, PATIENT_PASSWORD: password ?? "" },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

async function call(method, path, { body, cookie } = {}) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data, setCookie: response.headers.get("set-cookie") };
}

async function signIn(password) {
  const login = await call("POST", "/api/v1/patient/auth/login", { body: { username: USERNAME, password } });
  return { status: login.status, cookie: (login.setCookie ?? "").split(";")[0] };
}

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail.trim()})`}`);
}

async function main() {
  try {
    await call("GET", "/api/health");
  } catch {
    console.error(`Cannot reach ${BASE}. Start the website first with: npm run dev`);
    process.exit(1);
  }

  // Start clean: no test patient, two trackers with device secrets.
  const now = new Date().toISOString();
  const hash = createHash("sha256").update(randomBytes(32)).digest("hex");
  runSql(`
DELETE FROM patients WHERE username = ${sql(USERNAME)};
INSERT INTO device_credentials (device_id, secret_hash, created_at, rotated_at)
VALUES (${sql(TRACKER)}, ${sql(hash)}, ${sql(now)}, ${sql(now)}), (${sql(SECOND_TRACKER)}, ${sql(hash)}, ${sql(now)}, ${sql(now)})
ON CONFLICT(device_id) DO NOTHING;
`);
  console.log(`Prepared local test data. Testing ${BASE}\n`);

  let run = patientAdd(["--username", USERNAME, "--name", "Phase Four", "--device-id", "no-such-tracker"], FIRST_PASSWORD);
  check("a tracker without a device secret is refused", run.code === 1 && run.output.includes("No device secret exists"), run.output);
  check("nothing is created when the tracker is refused", (await signIn(FIRST_PASSWORD)).status === 401);

  run = patientAdd(["--username", USERNAME, "--name", "Phase Four", "--device-id", TRACKER], "short");
  check("a password under 8 characters is refused", run.code === 1 && run.output.includes("between 8 and 200"), run.output);

  run = patientAdd(["--username", USERNAME, "--no-password"]);
  check("--no-password is refused for a new patient", run.code === 1 && run.output.includes("password is needed"), run.output);

  run = patientAdd(["--username", USERNAME, "--name", "Phase Four", "--device-id", TRACKER], FIRST_PASSWORD);
  check("patient:add creates the patient with a tracker", run.code === 0 && run.output.includes(`Trackers: ${TRACKER}`), run.output);

  const first = await signIn(FIRST_PASSWORD);
  check("the new patient can sign in", first.status === 200);
  const me = await call("GET", "/api/v1/patient/auth/me", { cookie: first.cookie });
  check("the display name is saved", me.data.patient?.displayName === "Phase Four", JSON.stringify(me.data));
  let status = await call("GET", "/api/v1/patient/status", { cookie: first.cookie });
  check("the patient page shows the assigned tracker",
    status.data.trackers?.length === 1 && status.data.trackers[0].deviceId === TRACKER, JSON.stringify(status.data));

  run = patientAdd(["--username", USERNAME.toUpperCase(), "--name", "Phase 4 Renamed", "--device-id", SECOND_TRACKER, "--no-password"]);
  check("--no-password renames and adds a tracker (username is not case-sensitive)",
    run.code === 0 && run.output.includes(`${TRACKER}, ${SECOND_TRACKER}`), run.output);
  check("the old password still works after --no-password", (await signIn(FIRST_PASSWORD)).status === 200);
  status = await call("GET", "/api/v1/patient/status", { cookie: first.cookie });
  check("the patient page shows both trackers", status.data.trackers?.length === 2, JSON.stringify(status.data));
  check("with two trackers, a command must name one",
    (await call("POST", "/api/v1/patient/commands", { cookie: first.cookie, body: { command: "start" } })).status === 400);

  run = patientAdd(["--username", USERNAME, "--unassign", TRACKER, "--no-password"]);
  check("--unassign removes a tracker", run.code === 0 && run.output.includes(`Trackers: ${SECOND_TRACKER}`), run.output);

  run = patientAdd(["--username", USERNAME], SECOND_PASSWORD);
  check("running it again resets the password", run.code === 0 && run.output.includes("password was reset"), run.output);
  check("the old sign-in is ended by the reset", (await call("GET", "/api/v1/patient/auth/me", { cookie: first.cookie })).status === 401);
  check("the old password stops working", (await signIn(FIRST_PASSWORD)).status === 401);
  check("the new password works", (await signIn(SECOND_PASSWORD)).status === 200);

  run = patientAdd(["--list"]);
  check("--list shows the patient and tracker",
    run.code === 0 && run.output.includes(USERNAME) && run.output.includes(SECOND_TRACKER), run.output);

  console.log(failures === 0 ? "\nAll Phase 4 checks passed." : `\n${failures} check(s) failed.`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => rmSync(tempDir, { recursive: true, force: true }));
