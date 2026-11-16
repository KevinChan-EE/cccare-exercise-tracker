#!/usr/bin/env node
// Creates a patient login, resets its password, and assigns trackers.
//
//   npm run patient:add -- --username jane.doe --name "Jane Doe" --device-id arduino-uno-r4-1
//   npm run patient:add -- --username jane.doe --name "Jane Doe" --remote
//   npm run patient:add -- --username jane.doe --device-id arduino-uno-r4-1 --no-password
//   npm run patient:add -- --username jane.doe --unassign arduino-uno-r4-1 --no-password
//   npm run patient:add -- --list [--remote]
//
// The password is typed at a hidden prompt (or read from PATIENT_PASSWORD).
// A tracker needs a device secret (npm run device:add) before it can be assigned.

import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, pbkdf2Sync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Must match PBKDF2_ITERATIONS in src/index.ts (Workers allows at most 100,000).
const ITERATIONS = 100_000;
const DATABASE = "cccare-exercise-tracker";
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = join(projectRoot, "node_modules", "wrangler", "bin", "wrangler.js");
const ID_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

const USAGE = `Usage:
  npm run patient:add -- --username <username> [--name "Display Name"] [--device-id <tracker>] [--remote]
  npm run patient:add -- --username <username> --no-password [--device-id <tracker>] [--unassign <tracker>] [--remote]
  npm run patient:add -- --list [--remote]

  --device-id <id>   Assign a tracker (can be repeated). Existing assignments are kept.
  --unassign <id>    Remove a tracker from this patient (can be repeated).
  --no-password      Keep the current password; only change the name or trackers.
  --list             Show every patient and their trackers.`;

function parseArgs(argv) {
  const options = { remote: false, assign: [], unassign: [], keepPassword: false, list: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (!next || next.startsWith("--")) throw new Error(`${arg} requires a value.`);
      return next.trim();
    };
    if (arg === "--remote") options.remote = true;
    else if (arg === "--local") options.remote = false;
    else if (arg === "--username") options.username = value();
    else if (arg === "--name") options.name = value();
    else if (arg === "--device-id") options.assign.push(value());
    else if (arg === "--unassign") options.unassign.push(value());
    else if (arg === "--no-password") options.keepPassword = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (text) => {
      if (!muted) process.stdout.write(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function target(options) {
  return options.remote ? "--remote" : "--local";
}

function query(options, statement) {
  const output = execFileSync(
    process.execPath,
    [wrangler, "d1", "execute", DATABASE, target(options), "--command", statement, "--json"],
    { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  return JSON.parse(output)[0]?.results ?? [];
}

function executeFile(options, sql) {
  const tempDir = mkdtempSync(join(tmpdir(), "cccare-patient-"));
  const sqlFile = join(tempDir, "patient.sql");
  writeFileSync(sqlFile, sql, { mode: 0o600 });
  try {
    execFileSync(process.execPath, [wrangler, "d1", "execute", DATABASE, target(options), "--file", sqlFile, "--yes"], {
      cwd: projectRoot,
      stdio: ["ignore", "ignore", "inherit"],
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function listPatients(options) {
  const rows = query(
    options,
    `SELECT p.username, p.display_name, GROUP_CONCAT(pd.device_id, ', ') AS trackers
       FROM patients p LEFT JOIN patient_devices pd ON pd.patient_id = p.id
      GROUP BY p.id ORDER BY p.username`,
  );
  const where = options.remote ? "cloud" : "local";
  if (rows.length === 0) {
    console.log(`No patients in the ${where} database yet.`);
    return;
  }
  console.log(`Patients in the ${where} database:\n`);
  for (const row of rows) {
    console.log(`  ${row.username.padEnd(24)} ${row.display_name.padEnd(28)} ${row.trackers ?? "(no tracker)"}`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (options.list) {
    listPatients(options);
    return;
  }
  if (!options.username) {
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }

  const username = options.username;
  if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) {
    throw new Error("Username must be 3-40 characters: letters, numbers, dot, dash, underscore.");
  }
  for (const id of [...options.assign, ...options.unassign]) {
    if (!ID_PATTERN.test(id)) throw new Error(`"${id}" is not a valid tracker ID.`);
  }

  const existing = query(options, `SELECT id, display_name FROM patients WHERE username = ${sqlString(username)} COLLATE NOCASE`)[0];
  if (options.keepPassword && !existing) {
    throw new Error(`There is no patient "${username}" yet, so a password is needed. Leave out --no-password.`);
  }

  // Check trackers before changing anything, so a typo does not leave a half-made account.
  if (options.assign.length > 0) {
    const known = new Set(
      query(options, `SELECT device_id FROM device_credentials WHERE device_id IN (${options.assign.map(sqlString).join(", ")})`)
        .map((row) => row.device_id),
    );
    const missing = options.assign.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw new Error(
        `No device secret exists for ${missing.join(", ")}. Create one first:\n` +
          `  npm run device:add -- --device-id ${missing[0]}${options.remote ? " --remote" : ""} --save`,
      );
    }
  }

  const displayName = (options.name || existing?.display_name || username).trim().slice(0, 80);
  const now = new Date().toISOString();
  const patientId = existing?.id ?? randomUUID();
  let sql = "";

  if (options.keepPassword) {
    sql += `UPDATE patients SET display_name = ${sqlString(displayName)} WHERE id = ${sqlString(patientId)};\n`;
  } else {
    let password = process.env.PATIENT_PASSWORD;
    if (!password) {
      password = await askHidden(`Password for ${username}: `);
      const confirm = await askHidden("Confirm password: ");
      if (password !== confirm) throw new Error("Passwords do not match.");
    }
    if (password.length < 8 || password.length > 200) {
      throw new Error("Password must be between 8 and 200 characters.");
    }
    const salt = randomBytes(16).toString("hex");
    const hash = pbkdf2Sync(password, Buffer.from(salt, "hex"), ITERATIONS, 32, "sha256").toString("hex");
    sql += `INSERT INTO patients
  (id, username, display_name, password_hash, password_salt, password_iterations, created_at)
VALUES (${sqlString(patientId)}, ${sqlString(username)}, ${sqlString(displayName)},
        ${sqlString(hash)}, ${sqlString(salt)}, ${ITERATIONS}, ${sqlString(now)})
ON CONFLICT(username) DO UPDATE SET
  display_name = excluded.display_name,
  password_hash = excluded.password_hash,
  password_salt = excluded.password_salt,
  password_iterations = excluded.password_iterations;
DELETE FROM patient_sessions WHERE patient_id = ${sqlString(patientId)};
`;
  }

  for (const id of options.assign) {
    sql += `INSERT OR IGNORE INTO patient_devices (patient_id, device_id, assigned_at)
VALUES (${sqlString(patientId)}, ${sqlString(id)}, ${sqlString(now)});\n`;
  }
  for (const id of options.unassign) {
    sql += `DELETE FROM patient_devices WHERE patient_id = ${sqlString(patientId)} AND device_id = ${sqlString(id)};\n`;
  }

  executeFile(options, sql);

  const trackers = query(options, `SELECT device_id FROM patient_devices WHERE patient_id = ${sqlString(patientId)} ORDER BY assigned_at`)
    .map((row) => row.device_id);
  const where = options.remote ? "cloud" : "local";
  console.log(`\nPatient "${username}" (${displayName}) saved to the ${where} database.`);
  if (!options.keepPassword && existing) console.log("The password was reset and any open sign-ins were ended.");
  console.log(`Trackers: ${trackers.length ? trackers.join(", ") : "none yet. Add one with --device-id <tracker>."}`);
  console.log("The patient signs in at /patient on the website.");
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
