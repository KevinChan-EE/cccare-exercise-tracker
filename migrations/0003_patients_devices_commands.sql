-- Phase 1 of docs/patient-login-plan.md: tracker secrets, patients, and the
-- command queue that lets a patient start, skip or end a workout from the cloud.

-- One secret per tracker. Only a SHA-256 hash of the secret is stored; the
-- secret itself is shown once by `npm run device:add` and kept by the bridge.
CREATE TABLE device_credentials (
  device_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rotated_at TEXT NOT NULL
);

CREATE TABLE patients (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_iterations INTEGER NOT NULL CHECK (password_iterations > 0),
  created_at TEXT NOT NULL
);

-- Which patient uses which tracker. A tracker must have a secret before it
-- can be assigned, so it references device_credentials rather than devices
-- (a devices row only appears after the tracker's first workout).
CREATE TABLE patient_devices (
  patient_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (patient_id, device_id),
  FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  FOREIGN KEY (device_id) REFERENCES device_credentials(device_id) ON DELETE CASCADE
);

CREATE INDEX patient_devices_device_id_idx ON patient_devices(device_id);

-- Start / Skip / End requests waiting for the bridge.
--   pending -> sent (bridge fetched it) -> done | failed (bridge acknowledged)
--   pending or sent for over 60 seconds -> expired (never run late)
CREATE TABLE device_commands (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  patient_id TEXT,
  command TEXT NOT NULL CHECK (command IN ('start', 'skip', 'end')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'done', 'failed', 'expired')),
  result_message TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  completed_at TEXT,
  FOREIGN KEY (device_id) REFERENCES device_credentials(device_id) ON DELETE CASCADE,
  FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE SET NULL
);

CREATE INDEX device_commands_device_status_idx
  ON device_commands(device_id, status, created_at);

-- Patient login sessions, the same shape as staff_sessions. Not one of the
-- plan's four tables, but patient commands need a signed-in patient.
CREATE TABLE patient_sessions (
  token_hash TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
);

CREATE INDEX patient_sessions_expires_at_idx ON patient_sessions(expires_at);
