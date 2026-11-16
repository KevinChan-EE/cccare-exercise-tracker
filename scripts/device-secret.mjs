#!/usr/bin/env node
// Creates a tracker's device secret, or replaces it (the old one stops working).
//
//   npm run device:add -- --device-id arduino-uno-r4-1
//   npm run device:add -- --device-id arduino-uno-r4-1 --remote
//   npm run device:add -- --device-id arduino-uno-r4-1 --save
//
// The secret is printed once. Only its SHA-256 hash is stored in the database.
// --save also writes it to bridge/device-secret.txt, which git ignores and the
// bridge reads by default.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DATABASE = "cccare-exercise-tracker";
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const BRIDGE_SECRET_FILE = join(projectRoot, "bridge", "device-secret.txt");

function parseArgs(argv) {
  const options = { remote: false, save: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--remote") options.remote = true;
    else if (arg === "--local") options.remote = false;
    else if (arg === "--save") options.save = true;
    else if (arg === "--device-id") options.deviceId = argv[++index];
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.deviceId) {
    console.log("Usage: npm run device:add -- --device-id <tracker id> [--remote] [--save]");
    process.exit(options.help ? 0 : 1);
  }

  const deviceId = options.deviceId.trim();
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(deviceId)) {
    throw new Error("Device ID must be 1-100 characters: letters, numbers, dot, dash, underscore.");
  }

  const secret = randomBytes(32).toString("hex");
  const hash = createHash("sha256").update(secret).digest("hex");
  const now = new Date().toISOString();

  const sql = `INSERT INTO device_credentials (device_id, secret_hash, created_at, rotated_at)
VALUES (${sqlString(deviceId)}, ${sqlString(hash)}, ${sqlString(now)}, ${sqlString(now)})
ON CONFLICT(device_id) DO UPDATE SET
  secret_hash = excluded.secret_hash,
  rotated_at = excluded.rotated_at;
`;

  const tempDir = mkdtempSync(join(tmpdir(), "cccare-device-"));
  const sqlFile = join(tempDir, "device.sql");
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

  console.log(`\nDevice secret for "${deviceId}" saved to the ${options.remote ? "cloud" : "local"} database.`);
  if (options.save) {
    writeFileSync(BRIDGE_SECRET_FILE, `${secret}\n`, { mode: 0o600 });
    console.log(`The bridge will read it from ${BRIDGE_SECRET_FILE} (ignored by git).`);
  } else {
    console.log("Copy it now. It is not stored anywhere and will not be shown again:\n");
    console.log(`  ${secret}\n`);
  }
  console.log("Any earlier secret for this tracker no longer works.");
}

try {
  main();
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exit(1);
}
