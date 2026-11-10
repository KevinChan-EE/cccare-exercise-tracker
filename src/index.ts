interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
}

type RecordBody = Record<string, unknown>;
type WorkoutStatus = "active" | "completed" | "ended_early";
type ExerciseStatus = "active" | "completed" | "skipped";

interface SessionRow {
  id: string;
  device_id: string;
  device_name: string;
  participant_name: string;
  started_at: string;
  completed_at: string | null;
  status: WorkoutStatus;
  duration_seconds: number;
  average_bpm: number | null;
}

interface ExerciseRow {
  exercise_index: number;
  exercise_name: string;
  target_reps: number;
  actual_reps: number;
  status: ExerciseStatus;
}

interface DashboardRow {
  device_id: string;
  device_name: string;
  participant_name: string;
  last_seen_at: string;
  session_id: string | null;
  state: "ready" | "active" | "finished";
  exercise_index: number | null;
  exercise_name: string | null;
  current_reps: number;
  target_reps: number;
  bpm: number | null;
  elapsed_seconds: number;
  message: string;
  updated_at: string;
}

interface SummaryRow {
  total_devices: number;
  active_workouts: number;
  workouts_today: number;
  reps_today: number;
}

interface HistoryRow extends SessionRow {
  exercise_count: number;
  total_reps: number;
  target_reps: number;
}

interface ExerciseInput {
  exerciseIndex: number;
  exerciseName: string;
  targetReps: number;
  actualReps: number;
  status: ExerciseStatus;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const responseHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
};

function json(data: unknown, status = 200): Response {
  return Response.json(data, {
    status,
    headers: responseHeaders,
  });
}

function emptyResponse(status = 204): Response {
  return new Response(null, { status, headers: responseHeaders });
}

async function readBody(request: Request): Promise<RecordBody> {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > 32_768) {
    throw new ApiError(413, "Request body is too large.");
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, "Request body must be valid JSON.");
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }

  return body as RecordBody;
}

function requiredString(
  body: RecordBody,
  key: string,
  maximumLength: number,
): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ApiError(400, `${key} must be a non-empty string.`);
  }

  const trimmed = value.trim();
  if (trimmed.length > maximumLength) {
    throw new ApiError(400, `${key} must be ${maximumLength} characters or fewer.`);
  }

  return trimmed;
}

function optionalString(
  body: RecordBody,
  key: string,
  fallback: string,
  maximumLength: number,
): string {
  if (body[key] === undefined || body[key] === null || body[key] === "") {
    return fallback;
  }
  return requiredString(body, key, maximumLength);
}

function integer(
  body: RecordBody,
  key: string,
  minimum: number,
  maximum: number,
  fallback?: number,
): number {
  const value = body[key];
  if (value === undefined && fallback !== undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ApiError(400, `${key} must be an integer.`);
  }
  if (value < minimum || value > maximum) {
    throw new ApiError(400, `${key} must be between ${minimum} and ${maximum}.`);
  }
  return value;
}

function optionalBpm(body: RecordBody, key: string): number | null {
  const value = body[key];
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return integer(body, key, 20, 255);
}

function oneOf<T extends string>(
  body: RecordBody,
  key: string,
  choices: readonly T[],
): T {
  const value = body[key];
  if (typeof value !== "string" || !choices.includes(value as T)) {
    throw new ApiError(400, `${key} must be one of: ${choices.join(", ")}.`);
  }
  return value as T;
}

function parseExercises(body: RecordBody): ExerciseInput[] {
  const value = body.exercises;
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw new ApiError(400, "exercises must contain between 1 and 20 items.");
  }

  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, `exercises[${index}] must be an object.`);
    }

    const exercise = item as RecordBody;
    return {
      exerciseIndex: integer(exercise, "exerciseIndex", 0, 19, index),
      exerciseName: requiredString(exercise, "exerciseName", 80),
      targetReps: integer(exercise, "targetReps", 0, 1000),
      actualReps: integer(exercise, "actualReps", 0, 1000),
      status: oneOf(exercise, "status", ["active", "completed", "skipped"] as const),
    };
  });
}

function mapSession(row: SessionRow, exercises: ExerciseRow[] = []) {
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    participantName: row.participant_name,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    status: row.status,
    durationSeconds: row.duration_seconds,
    averageBpm: row.average_bpm,
    exercises: exercises.map((exercise) => ({
      exerciseIndex: exercise.exercise_index,
      exerciseName: exercise.exercise_name,
      targetReps: exercise.target_reps,
      actualReps: exercise.actual_reps,
      status: exercise.status,
    })),
  };
}

async function getSession(env: Env, sessionId: string) {
  const session = await env.DB.prepare(
    `SELECT ws.id, ws.device_id, d.display_name AS device_name,
            ws.participant_name, ws.started_at, ws.completed_at, ws.status,
            ws.duration_seconds, ws.average_bpm
       FROM workout_sessions ws
       JOIN devices d ON d.id = ws.device_id
      WHERE ws.id = ?`,
  )
    .bind(sessionId)
    .first<SessionRow>();

  if (!session) {
    throw new ApiError(404, "Workout was not found.");
  }

  const exerciseResult = await env.DB.prepare(
    `SELECT exercise_index, exercise_name, target_reps, actual_reps, status
       FROM exercise_results
      WHERE workout_session_id = ?
      ORDER BY exercise_index ASC`,
  )
    .bind(sessionId)
    .all<ExerciseRow>();

  return mapSession(session, exerciseResult.results);
}

async function health(env: Env): Promise<Response> {
  await env.DB.prepare("SELECT 1").first();
  return json({ ok: true, database: "connected", time: new Date().toISOString() });
}

async function dashboard(env: Env): Promise<Response> {
  const now = Date.now();
  const [deviceResult, summary] = await Promise.all([
    env.DB.prepare(
      `SELECT d.id AS device_id, d.display_name AS device_name,
              d.participant_name, d.last_seen_at,
              ls.workout_session_id AS session_id,
              COALESCE(ls.state, 'ready') AS state,
              ls.exercise_index, ls.exercise_name,
              COALESCE(ls.current_reps, 0) AS current_reps,
              COALESCE(ls.target_reps, 0) AS target_reps,
              ls.bpm, COALESCE(ls.elapsed_seconds, 0) AS elapsed_seconds,
              COALESCE(ls.message, '') AS message,
              COALESCE(ls.updated_at, d.last_seen_at) AS updated_at
         FROM devices d
         LEFT JOIN live_status ls ON ls.device_id = d.id
        ORDER BY CASE COALESCE(ls.state, 'ready')
                   WHEN 'active' THEN 0 WHEN 'finished' THEN 1 ELSE 2 END,
                 COALESCE(ls.updated_at, d.last_seen_at) DESC`,
    ).all<DashboardRow>(),
    env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM devices) AS total_devices,
         (SELECT COUNT(*) FROM live_status WHERE state = 'active') AS active_workouts,
         (SELECT COUNT(*) FROM workout_sessions
           WHERE status != 'active' AND date(completed_at) = date('now')) AS workouts_today,
         (SELECT COALESCE(SUM(er.actual_reps), 0)
            FROM exercise_results er
            JOIN workout_sessions ws ON ws.id = er.workout_session_id
           WHERE ws.status != 'active' AND date(ws.completed_at) = date('now')) AS reps_today`,
    ).first<SummaryRow>(),
  ]);

  const devices = deviceResult.results.map((row) => ({
    deviceId: row.device_id,
    deviceName: row.device_name,
    participantName: row.participant_name,
    sessionId: row.session_id,
    state: row.state,
    exerciseIndex: row.exercise_index,
    exerciseName: row.exercise_name,
    currentReps: row.current_reps,
    targetReps: row.target_reps,
    bpm: row.bpm,
    elapsedSeconds: row.elapsed_seconds,
    message: row.message,
    updatedAt: row.updated_at,
    online: now - Date.parse(row.updated_at) < 30_000,
  }));

  return json({
    summary: {
      totalDevices: Number(summary?.total_devices ?? 0),
      activeWorkouts: Number(summary?.active_workouts ?? 0),
      workoutsToday: Number(summary?.workouts_today ?? 0),
      repsToday: Number(summary?.reps_today ?? 0),
    },
    devices,
    serverTime: new Date(now).toISOString(),
  });
}

async function listWorkouts(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const requestedLimit = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), 100)
    : 50;

  const result = await env.DB.prepare(
    `SELECT ws.id, ws.device_id, d.display_name AS device_name,
            ws.participant_name, ws.started_at, ws.completed_at, ws.status,
            ws.duration_seconds, ws.average_bpm,
            COUNT(er.id) AS exercise_count,
            COALESCE(SUM(er.actual_reps), 0) AS total_reps,
            COALESCE(SUM(er.target_reps), 0) AS target_reps
       FROM workout_sessions ws
       JOIN devices d ON d.id = ws.device_id
       LEFT JOIN exercise_results er ON er.workout_session_id = ws.id
      GROUP BY ws.id
      ORDER BY ws.started_at DESC
      LIMIT ?`,
  )
    .bind(limit)
    .all<HistoryRow>();

  return json({
    workouts: result.results.map((row) => ({
      ...mapSession(row),
      exerciseCount: Number(row.exercise_count),
      totalReps: Number(row.total_reps),
      targetReps: Number(row.target_reps),
    })),
  });
}

async function startWorkout(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  const deviceId = requiredString(body, "deviceId", 100);
  const deviceName = optionalString(body, "deviceName", deviceId, 80);
  const participantName = optionalString(body, "participantName", "Demo participant", 80);
  const sessionId = optionalString(body, "sessionId", crypto.randomUUID(), 100);
  const now = new Date().toISOString();

  const existing = await env.DB.prepare(
    "SELECT device_id FROM workout_sessions WHERE id = ?",
  )
    .bind(sessionId)
    .first<{ device_id: string }>();

  if (existing) {
    if (existing.device_id !== deviceId) {
      throw new ApiError(409, "That sessionId belongs to a different device.");
    }
    return json({ workout: await getSession(env, sessionId), reused: true });
  }

  await env.DB.batch([
    env.DB
      .prepare(
        `INSERT INTO devices
           (id, display_name, participant_name, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           display_name = excluded.display_name,
           participant_name = excluded.participant_name,
           last_seen_at = excluded.last_seen_at`,
      )
      .bind(deviceId, deviceName, participantName, now, now),
    env.DB
      .prepare(
        `UPDATE exercise_results
            SET status = 'skipped', updated_at = ?
          WHERE status = 'active'
            AND workout_session_id IN (
              SELECT id FROM workout_sessions
               WHERE device_id = ? AND status = 'active'
            )`,
      )
      .bind(now, deviceId),
    env.DB
      .prepare(
        `UPDATE workout_sessions
            SET completed_at = ?, status = 'ended_early', updated_at = ?
          WHERE device_id = ? AND status = 'active'`,
      )
      .bind(now, now, deviceId),
    env.DB
      .prepare(
        `INSERT INTO workout_sessions
           (id, device_id, participant_name, started_at, status,
            duration_seconds, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 0, ?, ?)`,
      )
      .bind(sessionId, deviceId, participantName, now, now, now),
    env.DB
      .prepare(
        `INSERT INTO live_status
           (device_id, workout_session_id, state, current_reps, target_reps,
            elapsed_seconds, message, sequence, updated_at)
         VALUES (?, ?, 'active', 0, 0, 0, 'Workout started', 0, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           workout_session_id = excluded.workout_session_id,
           state = excluded.state,
           exercise_index = NULL,
           exercise_name = NULL,
           current_reps = 0,
           target_reps = 0,
           bpm = NULL,
           elapsed_seconds = 0,
           message = excluded.message,
           sequence = 0,
           updated_at = excluded.updated_at`,
      )
      .bind(deviceId, sessionId, now),
  ]);

  return json({ workout: await getSession(env, sessionId), reused: false }, 201);
}

async function updateWorkout(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  const deviceId = requiredString(body, "deviceId", 100);
  const sessionId = requiredString(body, "sessionId", 100);
  const exerciseIndex = integer(body, "exerciseIndex", 0, 19);
  const exerciseName = requiredString(body, "exerciseName", 80);
  const currentReps = integer(body, "currentReps", 0, 1000);
  const targetReps = integer(body, "targetReps", 0, 1000);
  const bpm = optionalBpm(body, "bpm");
  const elapsedSeconds = integer(body, "elapsedSeconds", 0, 86_400);
  const sequence = integer(body, "sequence", 0, 2_147_483_647, elapsedSeconds);
  const message = optionalString(body, "message", "", 160);
  const now = new Date().toISOString();

  const session = await env.DB.prepare(
    "SELECT device_id, status FROM workout_sessions WHERE id = ?",
  )
    .bind(sessionId)
    .first<{ device_id: string; status: WorkoutStatus }>();

  if (!session) {
    throw new ApiError(404, "Workout was not found. Start it before sending updates.");
  }
  if (session.device_id !== deviceId) {
    throw new ApiError(409, "The workout belongs to a different device.");
  }
  if (session.status !== "active") {
    throw new ApiError(409, "The workout has already finished.");
  }

  const exerciseStatus: ExerciseStatus =
    targetReps > 0 && currentReps >= targetReps ? "completed" : "active";

  await env.DB.batch([
    env.DB
      .prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
      .bind(now, deviceId),
    env.DB
      .prepare(
        `UPDATE workout_sessions
            SET duration_seconds = MAX(duration_seconds, ?), updated_at = ?
          WHERE id = ?`,
      )
      .bind(elapsedSeconds, now, sessionId),
    env.DB
      .prepare(
        `INSERT INTO live_status
           (device_id, workout_session_id, state, exercise_index, exercise_name,
            current_reps, target_reps, bpm, elapsed_seconds, message, sequence, updated_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           workout_session_id = excluded.workout_session_id,
           state = excluded.state,
           exercise_index = excluded.exercise_index,
           exercise_name = excluded.exercise_name,
           current_reps = excluded.current_reps,
           target_reps = excluded.target_reps,
           bpm = excluded.bpm,
           elapsed_seconds = excluded.elapsed_seconds,
           message = excluded.message,
           sequence = excluded.sequence,
           updated_at = excluded.updated_at
         WHERE excluded.sequence >= live_status.sequence
            OR excluded.workout_session_id != live_status.workout_session_id`,
      )
      .bind(
        deviceId,
        sessionId,
        exerciseIndex,
        exerciseName,
        currentReps,
        targetReps,
        bpm,
        elapsedSeconds,
        message,
        sequence,
        now,
      ),
    env.DB
      .prepare(
        `INSERT INTO exercise_results
           (workout_session_id, exercise_index, exercise_name, target_reps,
            actual_reps, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workout_session_id, exercise_index) DO UPDATE SET
           exercise_name = excluded.exercise_name,
           target_reps = excluded.target_reps,
           actual_reps = MAX(exercise_results.actual_reps, excluded.actual_reps),
           status = CASE
             WHEN excluded.actual_reps >= excluded.target_reps THEN 'completed'
             ELSE exercise_results.status
           END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        sessionId,
        exerciseIndex,
        exerciseName,
        targetReps,
        currentReps,
        exerciseStatus,
        now,
      ),
  ]);

  return json({ ok: true, sessionId, acceptedSequence: sequence });
}

async function completeWorkout(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  const deviceId = requiredString(body, "deviceId", 100);
  const sessionId = requiredString(body, "sessionId", 100);
  const status = oneOf(body, "status", ["completed", "ended_early"] as const);
  const durationSeconds = integer(body, "durationSeconds", 0, 86_400);
  const averageBpm = optionalBpm(body, "averageBpm");
  const exercises = parseExercises(body);
  const now = new Date().toISOString();

  const session = await env.DB.prepare(
    "SELECT device_id FROM workout_sessions WHERE id = ?",
  )
    .bind(sessionId)
    .first<{ device_id: string }>();

  if (!session) {
    throw new ApiError(404, "Workout was not found. Start it before completing it.");
  }
  if (session.device_id !== deviceId) {
    throw new ApiError(409, "The workout belongs to a different device.");
  }

  const statements: D1PreparedStatement[] = [
    env.DB
      .prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
      .bind(now, deviceId),
    env.DB
      .prepare(
        `UPDATE workout_sessions
            SET completed_at = COALESCE(completed_at, ?), status = ?,
                duration_seconds = ?, average_bpm = ?, updated_at = ?
          WHERE id = ?`,
      )
      .bind(now, status, durationSeconds, averageBpm, now, sessionId),
    env.DB
      .prepare(
        `UPDATE live_status
            SET state = 'finished', bpm = ?, elapsed_seconds = ?,
                message = ?, updated_at = ?
          WHERE device_id = ?`,
      )
      .bind(
        averageBpm,
        durationSeconds,
        status === "completed" ? "Workout complete" : "Workout ended early",
        now,
        deviceId,
      ),
  ];

  for (const exercise of exercises) {
    statements.push(
      env.DB
        .prepare(
          `INSERT INTO exercise_results
             (workout_session_id, exercise_index, exercise_name, target_reps,
              actual_reps, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workout_session_id, exercise_index) DO UPDATE SET
             exercise_name = excluded.exercise_name,
             target_reps = excluded.target_reps,
             actual_reps = excluded.actual_reps,
             status = excluded.status,
             updated_at = excluded.updated_at`,
        )
        .bind(
          sessionId,
          exercise.exerciseIndex,
          exercise.exerciseName,
          exercise.targetReps,
          exercise.actualReps,
          exercise.status,
          now,
        ),
    );
  }

  await env.DB.batch(statements);
  return json({ workout: await getSession(env, sessionId) });
}

async function routeApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (request.method === "OPTIONS") {
    return emptyResponse();
  }
  if (request.method === "GET" && pathname === "/api/health") {
    return health(env);
  }
  if (request.method === "GET" && pathname === "/api/v1/dashboard") {
    return dashboard(env);
  }
  if (request.method === "GET" && pathname === "/api/v1/workouts") {
    return listWorkouts(request, env);
  }
  if (request.method === "POST" && pathname === "/api/v1/workouts/start") {
    return startWorkout(request, env);
  }
  if (request.method === "POST" && pathname === "/api/v1/workouts/update") {
    return updateWorkout(request, env);
  }
  if (request.method === "POST" && pathname === "/api/v1/workouts/complete") {
    return completeWorkout(request, env);
  }

  const detailMatch = pathname.match(/^\/api\/v1\/workouts\/([^/]+)$/);
  if (request.method === "GET" && detailMatch) {
    return json({ workout: await getSession(env, decodeURIComponent(detailMatch[1])) });
  }

  throw new ApiError(404, "API endpoint was not found.");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      return await routeApi(request, env);
    } catch (error) {
      if (error instanceof ApiError) {
        return json({ error: error.message }, error.status);
      }

      console.error("Unhandled API error", error);
      return json({ error: "The server could not process this request." }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
