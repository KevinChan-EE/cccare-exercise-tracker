#!/usr/bin/env node
// Creates a staff login, or resets the password of an existing one.
//
//   npm run staff:add -- --username nurse.kim --name "Nurse Kim"
//   npm run staff:add -- --username nurse.kim --name "Nurse Kim" --remote
//
// The password is typed at a hidden prompt (or read from STAFF_PASSWORD).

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

function parseArgs(argv) {
  const options = { remote: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--remote") options.remote = true;
    else if (arg === "--local") options.remote = false;
    else if (arg === "--username") options.username = argv[++index];
    else if (arg === "--name") options.name = argv[++index];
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.username) {
    console.log(
      "Usage: npm run staff:add -- --username <username> [--name \"Display Name\"] [--remote]",
    );
    process.exit(options.help ? 0 : 1);
  }

  const username = options.username.trim();
  if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) {
    throw new Error("Username must be 3-40 characters: letters, numbers, dot, dash, underscore.");
  }
  const displayName = (options.name || username).trim().slice(0, 80);

  let password = process.env.STAFF_PASSWORD;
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

  const sql = `INSERT INTO staff_users
  (id, username, display_name, password_hash, password_salt, password_iterations, created_at)
VALUES (${sqlString(randomUUID())}, ${sqlString(username)}, ${sqlString(displayName)},
        ${sqlString(hash)}, ${sqlString(salt)}, ${ITERATIONS}, ${sqlString(new Date().toISOString())})
ON CONFLICT(username) DO UPDATE SET
  display_name = excluded.display_name,
  password_hash = excluded.password_hash,
  password_salt = excluded.password_salt,
  password_iterations = excluded.password_iterations;
DELETE FROM staff_sessions
 WHERE staff_user_id = (SELECT id FROM staff_users WHERE username = ${sqlString(username)});
`;

  const tempDir = mkdtempSync(join(tmpdir(), "cccare-staff-"));
  const sqlFile = join(tempDir, "staff.sql");
  writeFileSync(sqlFile, sql, { mode: 0o600 });

  try {
    const wrangler = join(projectRoot, "node_modules", "wrangler", "bin", "wrangler.js");
    execFileSync(
      process.execPath,
      [wrangler, "d1", "execute", DATABASE, options.remote ? "--remote" : "--local", "--file", sqlFile, "--yes"],
      { cwd: projectRoot, stdio: "inherit" },
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  console.log(
    `\nStaff account "${username}" saved to the ${options.remote ? "cloud" : "local"} database.`,
  );
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
