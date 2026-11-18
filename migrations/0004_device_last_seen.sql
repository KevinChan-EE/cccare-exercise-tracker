-- Phase 3 of docs/patient-login-plan.md: when the bridge last fetched commands
-- for each tracker. The bridge only fetches while the Arduino answers, so a
-- recent time means both the bridge and the Arduino are running. The patient
-- page shows "Tracker offline" when it is old or empty.
ALTER TABLE device_credentials ADD COLUMN last_seen_at TEXT;
