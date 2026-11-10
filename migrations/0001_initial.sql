PRAGMA foreign_keys = ON;

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  participant_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE workout_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  participant_name TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'ended_early')),
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  average_bpm INTEGER CHECK (average_bpm IS NULL OR average_bpm BETWEEN 20 AND 255),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (device_id) REFERENCES devices(id)
);

CREATE INDEX workout_sessions_started_at_idx
  ON workout_sessions(started_at DESC);

CREATE INDEX workout_sessions_device_id_idx
  ON workout_sessions(device_id, started_at DESC);

CREATE TABLE exercise_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workout_session_id TEXT NOT NULL,
  exercise_index INTEGER NOT NULL CHECK (exercise_index >= 0),
  exercise_name TEXT NOT NULL,
  target_reps INTEGER NOT NULL CHECK (target_reps >= 0),
  actual_reps INTEGER NOT NULL CHECK (actual_reps >= 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'skipped')),
  updated_at TEXT NOT NULL,
  FOREIGN KEY (workout_session_id) REFERENCES workout_sessions(id) ON DELETE CASCADE,
  UNIQUE (workout_session_id, exercise_index)
);

CREATE TABLE live_status (
  device_id TEXT PRIMARY KEY,
  workout_session_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('ready', 'active', 'finished')),
  exercise_index INTEGER,
  exercise_name TEXT,
  current_reps INTEGER NOT NULL DEFAULT 0 CHECK (current_reps >= 0),
  target_reps INTEGER NOT NULL DEFAULT 0 CHECK (target_reps >= 0),
  bpm INTEGER CHECK (bpm IS NULL OR bpm BETWEEN 20 AND 255),
  elapsed_seconds INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_seconds >= 0),
  message TEXT NOT NULL DEFAULT '',
  sequence INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  updated_at TEXT NOT NULL,
  FOREIGN KEY (device_id) REFERENCES devices(id),
  FOREIGN KEY (workout_session_id) REFERENCES workout_sessions(id)
);

CREATE INDEX live_status_state_idx ON live_status(state);
