-- Patient profiles for staff: which patient each workout belongs to, each
-- patient's exercise plan, and staff notes.

-- Several patients can share one tracker, so a workout belongs to the patient
-- who started it rather than to everyone assigned to the tracker.
ALTER TABLE workout_sessions ADD COLUMN patient_id TEXT REFERENCES patients(id) ON DELETE SET NULL;

-- Existing workouts keep the rule used so far: the patient assigned to the
-- tracker when the workout started (the most recently assigned one).
UPDATE workout_sessions
   SET patient_id = (
     SELECT pd.patient_id FROM patient_devices pd
      WHERE pd.device_id = workout_sessions.device_id
        AND pd.assigned_at <= workout_sessions.started_at
      ORDER BY pd.assigned_at DESC
      LIMIT 1);

CREATE INDEX workout_sessions_patient_idx ON workout_sessions(patient_id, started_at DESC);

-- A patient's exercises in order. A patient with no rows uses the default
-- plan. counting_style tells the tracker how to count: 'single' is one
-- movement per rep (squats); 'double' is a lift and a return (curls, presses).
CREATE TABLE patient_exercises (
  patient_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  exercise_name TEXT NOT NULL,
  target_reps INTEGER NOT NULL CHECK (target_reps BETWEEN 1 AND 100),
  counting_style TEXT NOT NULL CHECK (counting_style IN ('single', 'double')),
  PRIMARY KEY (patient_id, position),
  FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
);

CREATE TABLE patient_notes (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL,
  staff_user_id TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_user_id) REFERENCES staff_users(id) ON DELETE SET NULL
);

CREATE INDEX patient_notes_patient_idx ON patient_notes(patient_id, created_at DESC);
