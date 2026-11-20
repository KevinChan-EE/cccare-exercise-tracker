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

interface StaffUserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  password_salt: string;
  password_iterations: number;
}

interface StaffSessionRow {
  id: string;
  username: string;
  display_name: string;
}

// Staff and patients sign in the same way; only their tables and cookie differ.
interface AccountKind {
  cookie: string;
  usersTable: "staff_users" | "patients";
  sessionsTable: "staff_sessions" | "patient_sessions";
  userColumn: "staff_user_id" | "patient_id";
  responseKey: "staff" | "patient";
}

type DeviceCommand = "start" | "skip" | "end";

const responseHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Cache-Control": "no-store",
};

const STAFF_COOKIE = "cccare_staff";
const PATIENT_COOKIE = "cccare_patient";
const STAFF_SESSION_SECONDS = 12 * 60 * 60;
// A queued command that the tracker has not run within this time is expired,
// so a Start pressed while the bridge was off never fires minutes later.
const COMMAND_EXPIRY_SECONDS = 60;
// The bridge fetches commands about once a second while the Arduino answers.
// The check-in time is written at most this often, and a tracker counts as
// online while its last check-in is newer than TRACKER_ONLINE_SECONDS.
const HEARTBEAT_WRITE_SECONDS = 5;
const TRACKER_ONLINE_SECONDS = 20;
// A Start counts as the patient's for this long, so the workout the tracker
// then begins is saved under that patient.
const START_ATTRIBUTION_SECONDS = 120;

type CountingStyle = "single" | "double";

interface PlanExercise {
  name: string;
  reps: number;
  style: CountingStyle;
}

// How the tracker's sensor counts one rep. Curls and presses show up as two
// movements (lift and lower) that together make one rep. Staff never choose
// this; it follows from the exercise name, and anything else counts singly.
const DOUBLE_MOVEMENT_EXERCISES = new Set(["bicep curls", "shoulder press"]);

function countingStyleFor(name: string): CountingStyle {
  return DOUBLE_MOVEMENT_EXERCISES.has(name.toLowerCase()) ? "double" : "single";
}

// The tracker's built-in plan, used for patients without their own.
const DEFAULT_PLAN: PlanExercise[] = [
  { name: "Squats", reps: 12, style: "single" },
  { name: "Bicep Curls", reps: 10, style: "double" },
  { name: "Shoulder Press", reps: 12, style: "double" },
];
// The tracker holds at most this many exercises, and the OLED fits names of
// up to 20 of these characters.
const MAX_PLAN_EXERCISES = 6;
const EXERCISE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 .'-]{0,19}$/;

const STAFF_ACCOUNTS: AccountKind = {
  cookie: STAFF_COOKIE,
  usersTable: "staff_users",
  sessionsTable: "staff_sessions",
  userColumn: "staff_user_id",
  responseKey: "staff",
};

const PATIENT_ACCOUNTS: AccountKind = {
  cookie: PATIENT_COOKIE,
  usersTable: "patients",
  sessionsTable: "patient_sessions",
  userColumn: "patient_id",
  responseKey: "patient",
};
// Cloudflare Workers caps PBKDF2 at 100,000 iterations.
const PBKDF2_ITERATIONS = 100_000;
// Used when a username does not exist so the response time does not reveal it.
const DUMMY_SALT = "00000000000000000000000000000000";

function json(data: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  const headers = new Headers(responseHeaders);
  new Headers(extraHeaders).forEach((value, key) => headers.set(key, value));
  return Response.json(data, { status, headers });
}

function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

async function hashPassword(
  password: string,
  saltHex: string,
  iterations: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromHex(saltHex), iterations },
    key,
    256,
  );
  return toHex(bits);
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function safeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.byteLength !== right.byteLength) return false;
  return crypto.subtle.timingSafeEqual(left, right);
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=") || null;
  }
  return null;
}

function sessionCookie(request: Request, name: string, token: string, maxAge: number): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

async function requireAccount(
  request: Request,
  env: Env,
  kind: AccountKind,
): Promise<StaffSessionRow> {
  const token = readCookie(request, kind.cookie);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) {
    throw new ApiError(401, "Please sign in to continue.");
  }

  // Table names come from the fixed AccountKind constants, never from input.
  const account = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name
       FROM ${kind.sessionsTable} s
       JOIN ${kind.usersTable} u ON u.id = s.${kind.userColumn}
      WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256Hex(token), new Date().toISOString())
    .first<StaffSessionRow>();

  if (!account) {
    throw new ApiError(401, "Your session has expired. Please sign in again.");
  }
  return account;
}

function requireStaff(request: Request, env: Env): Promise<StaffSessionRow> {
  return requireAccount(request, env, STAFF_ACCOUNTS);
}

function requirePatient(request: Request, env: Env): Promise<StaffSessionRow> {
  return requireAccount(request, env, PATIENT_ACCOUNTS);
}

function mapStaff(staff: StaffSessionRow) {
  return { id: staff.id, username: staff.username, displayName: staff.display_name };
}

async function login(request: Request, env: Env, kind: AccountKind): Promise<Response> {
  const body = await readBody(request);
  const username = requiredString(body, "username", 80);
  const password = body.password;
  if (typeof password !== "string" || password.length === 0 || password.length > 200) {
    throw new ApiError(400, "password must be a non-empty string.");
  }

  const user = await env.DB.prepare(
    `SELECT id, username, display_name, password_hash, password_salt, password_iterations
       FROM ${kind.usersTable}
      WHERE username = ?`,
  )
    .bind(username)
    .first<StaffUserRow>();

  const candidate = await hashPassword(
    password,
    user?.password_salt ?? DUMMY_SALT,
    user?.password_iterations ?? PBKDF2_ITERATIONS,
  );
  if (!user || !safeEqual(candidate, user.password_hash)) {
    throw new ApiError(401, "Incorrect username or password.");
  }

  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + STAFF_SESSION_SECONDS * 1_000);

  await env.DB.batch([
    env.DB
      .prepare(`DELETE FROM ${kind.sessionsTable} WHERE expires_at <= ?`)
      .bind(now.toISOString()),
    env.DB
      .prepare(
        `INSERT INTO ${kind.sessionsTable} (token_hash, ${kind.userColumn}, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(await sha256Hex(token), user.id, now.toISOString(), expiresAt.toISOString()),
  ]);

  return json({ [kind.responseKey]: mapStaff(user) }, 200, {
    "Set-Cookie": sessionCookie(request, kind.cookie, token, STAFF_SESSION_SECONDS),
  });
}

async function logout(request: Request, env: Env, kind: AccountKind): Promise<Response> {
  const token = readCookie(request, kind.cookie);
  if (token) {
    await env.DB.prepare(`DELETE FROM ${kind.sessionsTable} WHERE token_hash = ?`)
      .bind(await sha256Hex(token))
      .run();
  }
  return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(request, kind.cookie, "", 0) });
}

// Trackers prove who they are with "Authorization: Bearer <secret>". The
// secret is 32 random bytes, so a plain SHA-256 hash is enough to store it.
async function requireDevice(request: Request, env: Env, deviceId: string): Promise<void> {
  const header = request.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+([0-9a-f]{64})$/i);
  if (!match) {
    throw new ApiError(401, "This tracker must send its device secret.");
  }

  const credential = await env.DB.prepare(
    "SELECT secret_hash FROM device_credentials WHERE device_id = ?",
  )
    .bind(deviceId)
    .first<{ secret_hash: string }>();

  // Same answer for an unknown tracker and a wrong secret, so the response
  // does not reveal which tracker IDs exist.
  const candidate = await sha256Hex(match[1].toLowerCase());
  if (!credential || !safeEqual(candidate, credential.secret_hash)) {
    throw new ApiError(401, "The device secret is not valid for this tracker.");
  }
}

function commandCutoff(now: Date): string {
  return new Date(now.getTime() - COMMAND_EXPIRY_SECONDS * 1_000).toISOString();
}

function expireCommands(env: Env, deviceId: string, now: Date): D1PreparedStatement {
  return env.DB
    .prepare(
      `UPDATE device_commands
          SET status = 'expired', completed_at = ?
        WHERE device_id = ? AND status IN ('pending', 'sent') AND created_at < ?`,
    )
    .bind(now.toISOString(), deviceId, commandCutoff(now));
}

async function getPatientPlan(env: Env, patientId: string): Promise<PlanExercise[]> {
  const rows = await env.DB.prepare(
    `SELECT exercise_name, target_reps, counting_style FROM patient_exercises
      WHERE patient_id = ? ORDER BY position ASC`,
  )
    .bind(patientId)
    .all<{ exercise_name: string; target_reps: number; counting_style: CountingStyle }>();
  if (rows.results.length === 0) return DEFAULT_PLAN;
  return rows.results.map((row) => ({
    name: row.exercise_name,
    reps: row.target_reps,
    style: row.counting_style,
  }));
}

// Who owns the tracker's current workout, if one is running.
async function activeWorkoutOwner(
  env: Env,
  deviceId: string,
): Promise<{ active: boolean; patientId: string | null }> {
  const row = await env.DB.prepare(
    `SELECT ls.state, ws.patient_id FROM live_status ls
       LEFT JOIN workout_sessions ws ON ws.id = ls.workout_session_id
      WHERE ls.device_id = ?`,
  )
    .bind(deviceId)
    .first<{ state: string; patient_id: string | null }>();
  return { active: row?.state === "active", patientId: row?.patient_id ?? null };
}

async function queuePatientCommand(
  request: Request,
  env: Env,
  patient: StaffSessionRow,
): Promise<Response> {
  const body = await readBody(request);
  const command = oneOf(body, "command", ["start", "skip", "end"] as const);
  const requestedDevice = optionalString(body, "deviceId", "", 100);

  const assigned = await env.DB.prepare(
    "SELECT device_id FROM patient_devices WHERE patient_id = ? ORDER BY assigned_at ASC",
  )
    .bind(patient.id)
    .all<{ device_id: string }>();
  const deviceIds = assigned.results.map((row) => row.device_id);

  let deviceId: string;
  if (deviceIds.length === 0) {
    throw new ApiError(409, "No tracker is assigned to your account yet. Ask staff to assign one.");
  } else if (requestedDevice) {
    if (!deviceIds.includes(requestedDevice)) {
      throw new ApiError(403, "That tracker is not assigned to your account.");
    }
    deviceId = requestedDevice;
  } else if (deviceIds.length === 1) {
    deviceId = deviceIds[0];
  } else {
    throw new ApiError(400, "deviceId is required because more than one tracker is assigned to you.");
  }

  // Patients can share a tracker, but not control someone else's workout.
  const owner = await activeWorkoutOwner(env, deviceId);
  if (owner.active && owner.patientId !== patient.id) {
    throw new ApiError(409, "Someone else is using this tracker right now. Try again when their workout ends.");
  }

  const now = new Date();
  const id = crypto.randomUUID();
  await env.DB.batch([
    expireCommands(env, deviceId, now),
    env.DB
      .prepare(
        `INSERT INTO device_commands (id, device_id, patient_id, command, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .bind(id, deviceId, patient.id, command, now.toISOString()),
  ]);

  return json(
    { command: { id, deviceId, command, status: "pending", createdAt: now.toISOString() } },
    201,
  );
}

async function fetchDeviceCommands(request: Request, env: Env): Promise<Response> {
  const deviceId = new URL(request.url).searchParams.get("deviceId")?.trim() ?? "";
  if (!deviceId || deviceId.length > 100) {
    throw new ApiError(400, "deviceId query parameter is required.");
  }
  await requireDevice(request, env, deviceId);

  const now = new Date();
  const nowIso = now.toISOString();
  // A tracker that says it is Ready has no workout running. If the website
  // still shows one as active, the tracker restarted mid-workout, so close it;
  // otherwise the patient page keeps Start disabled.
  const closeStaleWorkout =
    new URL(request.url).searchParams.get("state") === "ready"
      ? [
          env.DB
            .prepare(
              `UPDATE exercise_results SET status = 'skipped', updated_at = ?
                WHERE status = 'active' AND workout_session_id IN (
                  SELECT id FROM workout_sessions WHERE device_id = ? AND status = 'active')`,
            )
            .bind(nowIso, deviceId),
          env.DB
            .prepare(
              `UPDATE workout_sessions SET status = 'ended_early', completed_at = ?, updated_at = ?
                WHERE device_id = ? AND status = 'active'`,
            )
            .bind(nowIso, nowIso, deviceId),
          env.DB
            .prepare(
              `UPDATE live_status SET state = 'ready', message = 'The tracker restarted, so the workout was closed.', updated_at = ?
                WHERE device_id = ? AND state = 'active'`,
            )
            .bind(nowIso, deviceId),
        ]
      : [];

  await env.DB.batch([
    ...closeStaleWorkout,
    expireCommands(env, deviceId, now),
    env.DB
      .prepare(
        `UPDATE device_credentials SET last_seen_at = ?
          WHERE device_id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
      )
      .bind(
        now.toISOString(),
        deviceId,
        new Date(now.getTime() - HEARTBEAT_WRITE_SECONDS * 1_000).toISOString(),
      ),
  ]);

  // One UPDATE claims the commands, so two overlapping polls can never both
  // receive the same command: each command is handed out at most once.
  const claimed = await env.DB.prepare(
    `UPDATE device_commands
        SET status = 'sent', sent_at = ?
      WHERE device_id = ? AND status = 'pending'
      RETURNING id, command, created_at, patient_id`,
  )
    .bind(now.toISOString(), deviceId)
    .all<{ id: string; command: DeviceCommand; created_at: string; patient_id: string | null }>();

  // The bridge passes the patient's name to the Arduino on Start, so the
  // workout is saved under the patient who pressed the button.
  const patientIds = [...new Set(claimed.results.flatMap((row) => (row.patient_id ? [row.patient_id] : [])))];
  const names = new Map<string, string>();
  if (patientIds.length > 0) {
    const rows = await env.DB.prepare(
      `SELECT id, display_name FROM patients WHERE id IN (${patientIds.map(() => "?").join(", ")})`,
    )
      .bind(...patientIds)
      .all<{ id: string; display_name: string }>();
    for (const row of rows.results) names.set(row.id, row.display_name);
  }

  // Start also carries the patient's exercise plan, which the tracker uses
  // for that workout.
  const plans = new Map<string, PlanExercise[]>();
  for (const row of claimed.results) {
    if (row.command === "start" && row.patient_id && !plans.has(row.patient_id)) {
      plans.set(row.patient_id, await getPatientPlan(env, row.patient_id));
    }
  }

  const commands = claimed.results
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((row) => ({
      id: row.id,
      command: row.command,
      createdAt: row.created_at,
      participantName: (row.patient_id && names.get(row.patient_id)) || null,
      ...(row.command === "start"
        ? { plan: (row.patient_id && plans.get(row.patient_id)) || DEFAULT_PLAN }
        : {}),
    }));

  return json({ commands });
}

async function acknowledgeDeviceCommand(
  request: Request,
  env: Env,
  commandId: string,
): Promise<Response> {
  const body = await readBody(request);
  const deviceId = requiredString(body, "deviceId", 100);
  await requireDevice(request, env, deviceId);
  const status = oneOf(body, "status", ["done", "failed"] as const);
  const message = optionalString(body, "message", "", 160);

  const result = await env.DB.prepare(
    `UPDATE device_commands
        SET status = ?, result_message = ?, completed_at = ?
      WHERE id = ? AND device_id = ? AND status = 'sent'`,
  )
    .bind(status, message || null, new Date().toISOString(), commandId, deviceId)
    .run();

  if (result.meta.changes === 0) {
    const existing = await env.DB.prepare(
      "SELECT status FROM device_commands WHERE id = ? AND device_id = ?",
    )
      .bind(commandId, deviceId)
      .first<{ status: string }>();
    if (!existing) throw new ApiError(404, "Command was not found for this tracker.");
    throw new ApiError(409, `Command is already ${existing.status}.`);
  }

  return json({ ok: true, id: commandId, status });
}

interface PatientTrackerRow {
  device_id: string;
  device_name: string;
  last_seen_at: string | null;
  session_id: string | null;
  state: "ready" | "active" | "finished" | null;
  exercise_index: number | null;
  exercise_name: string | null;
  current_reps: number | null;
  target_reps: number | null;
  bpm: number | null;
  elapsed_seconds: number | null;
  message: string | null;
  updated_at: string | null;
  session_patient_id: string | null;
}

interface PatientCommandRow {
  id: string;
  device_id: string;
  command: DeviceCommand;
  status: "pending" | "sent" | "done" | "failed" | "expired";
  result_message: string | null;
  created_at: string;
}

// Live card for each tracker assigned to the signed-in patient, with whether
// the bridge is checking in and how the patient's latest command went.
async function patientStatus(env: Env, patient: StaffSessionRow): Promise<Response> {
  const trackers = await env.DB.prepare(
    `SELECT pd.device_id, COALESCE(d.display_name, pd.device_id) AS device_name,
            dc.last_seen_at,
            ls.workout_session_id AS session_id, ls.state, ls.exercise_index,
            ls.exercise_name, ls.current_reps, ls.target_reps, ls.bpm,
            ls.elapsed_seconds, ls.message, ls.updated_at,
            ws.patient_id AS session_patient_id
       FROM patient_devices pd
       JOIN device_credentials dc ON dc.device_id = pd.device_id
       LEFT JOIN devices d ON d.id = pd.device_id
       LEFT JOIN live_status ls ON ls.device_id = pd.device_id
       LEFT JOIN workout_sessions ws ON ws.id = ls.workout_session_id
      WHERE pd.patient_id = ?
      ORDER BY pd.assigned_at ASC`,
  )
    .bind(patient.id)
    .all<PatientTrackerRow>();

  const now = new Date();
  if (trackers.results.length > 0) {
    await env.DB.batch(trackers.results.map((row) => expireCommands(env, row.device_id, now)));
  }

  const commands = await env.DB.prepare(
    `SELECT id, device_id, command, status, result_message, created_at
       FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY created_at DESC) AS position
               FROM device_commands WHERE patient_id = ?)
      WHERE position = 1`,
  )
    .bind(patient.id)
    .all<PatientCommandRow>();
  const latestCommand = new Map(commands.results.map((row) => [row.device_id, row]));

  return json({
    trackers: trackers.results.map((row) => {
      const command = latestCommand.get(row.device_id);
      // Another patient's workout on a shared tracker shows only as "in use".
      const mine = row.session_patient_id === patient.id;
      return {
        deviceId: row.device_id,
        deviceName: row.device_name,
        online: row.last_seen_at !== null &&
          now.getTime() - Date.parse(row.last_seen_at) < TRACKER_ONLINE_SECONDS * 1_000,
        lastSeenAt: row.last_seen_at,
        live: !row.state
          ? null
          : !mine
            ? { sessionId: null, state: row.state === "active" ? "in_use" : "ready", mine: false }
            : {
              mine: true,
              sessionId: row.session_id,
              state: row.state,
              exerciseIndex: row.exercise_index,
              exerciseName: row.exercise_name,
              currentReps: row.current_reps ?? 0,
              targetReps: row.target_reps ?? 0,
              bpm: row.bpm,
              elapsedSeconds: row.elapsed_seconds ?? 0,
              message: row.message ?? "",
              updatedAt: row.updated_at,
            },
        lastCommand: command
          ? {
              id: command.id,
              command: command.command,
              status: command.status,
              message: command.result_message,
              createdAt: command.created_at,
            }
          : null,
      };
    }),
    serverTime: now.toISOString(),
  });
}

// A patient's history is the workouts saved under them: ones they started
// from the patient page, or that ran on a tracker assigned only to them.
async function patientWorkouts(
  request: Request,
  env: Env,
  patient: StaffSessionRow,
): Promise<Response> {
  const requestedLimit = Number(new URL(request.url).searchParams.get("limit") ?? 50);
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 50) : 50;
  return json({ workouts: await workoutsForPatient(env, patient.id, limit) });
}

async function workoutsForPatient(env: Env, patientId: string, limit: number) {
  const sessions = await env.DB.prepare(
    `SELECT ws.id, ws.device_id, COALESCE(d.display_name, ws.device_id) AS device_name,
            ws.participant_name, ws.started_at, ws.completed_at, ws.status,
            ws.duration_seconds, ws.average_bpm,
            COUNT(er.id) AS exercise_count,
            COALESCE(SUM(er.actual_reps), 0) AS total_reps,
            COALESCE(SUM(er.target_reps), 0) AS target_reps
       FROM workout_sessions ws
       LEFT JOIN devices d ON d.id = ws.device_id
       LEFT JOIN exercise_results er ON er.workout_session_id = ws.id
      WHERE ws.patient_id = ?
      GROUP BY ws.id
      ORDER BY ws.started_at DESC
      LIMIT ?`,
  )
    .bind(patientId, limit)
    .all<HistoryRow>();

  const exercisesBySession = new Map<string, ExerciseRow[]>();
  if (sessions.results.length > 0) {
    const ids = sessions.results.map((row) => row.id);
    const exercises = await env.DB.prepare(
      `SELECT workout_session_id, exercise_index, exercise_name, target_reps, actual_reps, status
         FROM exercise_results
        WHERE workout_session_id IN (${ids.map(() => "?").join(", ")})
        ORDER BY exercise_index ASC`,
    )
      .bind(...ids)
      .all<ExerciseRow & { workout_session_id: string }>();
    for (const row of exercises.results) {
      const list = exercisesBySession.get(row.workout_session_id) ?? [];
      list.push(row);
      exercisesBySession.set(row.workout_session_id, list);
    }
  }

  return sessions.results.map((row) => ({
    ...mapSession(row, exercisesBySession.get(row.id) ?? []),
    exerciseCount: Number(row.exercise_count),
    totalReps: Number(row.total_reps),
    targetReps: Number(row.target_reps),
  }));
}

/* ---------- Staff: patient profiles, plans and notes ---------- */

async function requirePatientRecord(env: Env, patientId: string) {
  const patient = await env.DB.prepare(
    "SELECT id, username, display_name, created_at FROM patients WHERE id = ?",
  )
    .bind(patientId)
    .first<{ id: string; username: string; display_name: string; created_at: string }>();
  if (!patient) throw new ApiError(404, "Patient was not found.");
  return patient;
}

async function listPatients(env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT p.id, p.username, p.display_name,
            (SELECT GROUP_CONCAT(device_id, ', ') FROM patient_devices WHERE patient_id = p.id) AS trackers,
            (SELECT COUNT(*) FROM workout_sessions WHERE patient_id = p.id) AS workout_count,
            (SELECT MAX(started_at) FROM workout_sessions WHERE patient_id = p.id) AS last_workout_at,
            (SELECT COUNT(*) FROM patient_exercises WHERE patient_id = p.id) AS custom_exercises
       FROM patients p
      ORDER BY p.display_name COLLATE NOCASE, p.username`,
  ).all<{
    id: string;
    username: string;
    display_name: string;
    trackers: string | null;
    workout_count: number;
    last_workout_at: string | null;
    custom_exercises: number;
  }>();

  return json({
    patients: rows.results.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      trackers: row.trackers ? row.trackers.split(", ") : [],
      workoutCount: Number(row.workout_count),
      lastWorkoutAt: row.last_workout_at,
      customPlan: Number(row.custom_exercises) > 0,
    })),
  });
}

async function patientNotes(env: Env, patientId: string) {
  const notes = await env.DB.prepare(
    `SELECT n.id, n.body, n.created_at, s.display_name AS staff_name
       FROM patient_notes n LEFT JOIN staff_users s ON s.id = n.staff_user_id
      WHERE n.patient_id = ?
      ORDER BY n.created_at DESC`,
  )
    .bind(patientId)
    .all<{ id: string; body: string; created_at: string; staff_name: string | null }>();
  return notes.results.map((row) => ({
    id: row.id,
    body: row.body,
    createdAt: row.created_at,
    staffName: row.staff_name,
  }));
}

async function patientProfile(env: Env, patientId: string): Promise<Response> {
  const patient = await requirePatientRecord(env, patientId);
  const [trackers, customRows, notes, workouts] = await Promise.all([
    env.DB.prepare("SELECT device_id FROM patient_devices WHERE patient_id = ? ORDER BY assigned_at")
      .bind(patientId)
      .all<{ device_id: string }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM patient_exercises WHERE patient_id = ?")
      .bind(patientId)
      .first<{ count: number }>(),
    patientNotes(env, patientId),
    workoutsForPatient(env, patientId, 100),
  ]);

  return json({
    patient: {
      id: patient.id,
      username: patient.username,
      displayName: patient.display_name,
      createdAt: patient.created_at,
      trackers: trackers.results.map((row) => row.device_id),
    },
    plan: await getPatientPlan(env, patientId),
    customPlan: Number(customRows?.count ?? 0) > 0,
    defaultPlan: DEFAULT_PLAN,
    notes,
    workouts,
  });
}

function parsePlan(body: RecordBody): PlanExercise[] {
  const value = body.exercises;
  if (!Array.isArray(value) || value.length === 0) {
    throw new ApiError(400, "Add at least one exercise to the plan.");
  }
  if (value.length > MAX_PLAN_EXERCISES) {
    throw new ApiError(400, `A plan can have at most ${MAX_PLAN_EXERCISES} exercises.`);
  }
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, `Exercise ${index + 1} is not valid.`);
    }
    const exercise = item as RecordBody;
    const name = String(exercise.name ?? "").trim().replace(/\s+/g, " ");
    if (!EXERCISE_NAME_PATTERN.test(name)) {
      throw new ApiError(
        400,
        `Exercise ${index + 1}: use up to 20 letters, numbers, spaces, hyphens, apostrophes or periods.`,
      );
    }
    const reps = Number(exercise.reps);
    if (!Number.isInteger(reps) || reps < 1 || reps > 100) {
      throw new ApiError(400, `${name}: reps must be a whole number from 1 to 100.`);
    }
    return { name, reps, style: countingStyleFor(name) };
  });
}

async function savePatientPlan(request: Request, env: Env, patientId: string): Promise<Response> {
  await requirePatientRecord(env, patientId);
  const body = await readBody(request);
  const reset = body.reset === true;
  const plan = reset ? [] : parsePlan(body);

  await env.DB.batch([
    env.DB.prepare("DELETE FROM patient_exercises WHERE patient_id = ?").bind(patientId),
    ...plan.map((exercise, position) =>
      env.DB
        .prepare(
          `INSERT INTO patient_exercises (patient_id, position, exercise_name, target_reps, counting_style)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(patientId, position, exercise.name, exercise.reps, exercise.style),
    ),
  ]);

  return json({ plan: reset ? DEFAULT_PLAN : plan, customPlan: !reset });
}

async function addPatientNote(
  request: Request,
  env: Env,
  patientId: string,
  staff: StaffSessionRow,
): Promise<Response> {
  await requirePatientRecord(env, patientId);
  const body = await readBody(request);
  const text = requiredString(body, "body", 2000);
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO patient_notes (id, patient_id, staff_user_id, body, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(id, patientId, staff.id, text, new Date().toISOString())
    .run();
  return json({ notes: await patientNotes(env, patientId) }, 201);
}

async function deletePatientNote(env: Env, patientId: string, noteId: string): Promise<Response> {
  const result = await env.DB.prepare("DELETE FROM patient_notes WHERE id = ? AND patient_id = ?")
    .bind(noteId, patientId)
    .run();
  if (result.meta.changes === 0) throw new ApiError(404, "Note was not found.");
  return json({ notes: await patientNotes(env, patientId) });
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

// The patient a new workout belongs to: whoever pressed Start on the patient
// page in the last couple of minutes, or else the tracker's only patient.
async function workoutPatient(env: Env, deviceId: string): Promise<string | null> {
  const cutoff = new Date(Date.now() - START_ATTRIBUTION_SECONDS * 1_000).toISOString();
  const started = await env.DB.prepare(
    `SELECT patient_id FROM device_commands
      WHERE device_id = ? AND command = 'start' AND status IN ('sent', 'done')
        AND patient_id IS NOT NULL AND created_at >= ?
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(deviceId, cutoff)
    .first<{ patient_id: string }>();
  if (started) return started.patient_id;

  const assigned = await env.DB.prepare(
    "SELECT patient_id FROM patient_devices WHERE device_id = ? LIMIT 2",
  )
    .bind(deviceId)
    .all<{ patient_id: string }>();
  return assigned.results.length === 1 ? assigned.results[0].patient_id : null;
}

async function startWorkout(request: Request, env: Env): Promise<Response> {
  const body = await readBody(request);
  const deviceId = requiredString(body, "deviceId", 100);
  await requireDevice(request, env, deviceId);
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

  const patientId = await workoutPatient(env, deviceId);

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
            duration_seconds, created_at, updated_at, patient_id)
         VALUES (?, ?, ?, ?, 'active', 0, ?, ?, ?)`,
      )
      .bind(sessionId, deviceId, participantName, now, now, now, patientId),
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
  await requireDevice(request, env, deviceId);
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
  await requireDevice(request, env, deviceId);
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

async function deleteWorkout(env: Env, sessionId: string): Promise<Response> {
  const existing = await env.DB.prepare("SELECT id FROM workout_sessions WHERE id = ?")
    .bind(sessionId)
    .first<{ id: string }>();
  if (!existing) {
    throw new ApiError(404, "Workout was not found.");
  }

  await env.DB.batch([
    // Detach the tracker's live card so the foreign key does not block the delete.
    env.DB
      .prepare(
        `UPDATE live_status
            SET workout_session_id = NULL, state = 'ready', exercise_index = NULL,
                exercise_name = NULL, current_reps = 0, target_reps = 0, bpm = NULL,
                elapsed_seconds = 0, message = ''
          WHERE workout_session_id = ?`,
      )
      .bind(sessionId),
    env.DB.prepare("DELETE FROM exercise_results WHERE workout_session_id = ?").bind(sessionId),
    env.DB.prepare("DELETE FROM workout_sessions WHERE id = ?").bind(sessionId),
  ]);

  return json({ ok: true, deletedId: sessionId });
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

  // Staff sign-in.
  if (request.method === "POST" && pathname === "/api/v1/auth/login") {
    return login(request, env, STAFF_ACCOUNTS);
  }
  if (request.method === "POST" && pathname === "/api/v1/auth/logout") {
    return logout(request, env, STAFF_ACCOUNTS);
  }
  if (request.method === "GET" && pathname === "/api/v1/auth/me") {
    return json({ staff: mapStaff(await requireStaff(request, env)) });
  }

  // Patient sign-in and commands.
  if (request.method === "POST" && pathname === "/api/v1/patient/auth/login") {
    return login(request, env, PATIENT_ACCOUNTS);
  }
  if (request.method === "POST" && pathname === "/api/v1/patient/auth/logout") {
    return logout(request, env, PATIENT_ACCOUNTS);
  }
  if (request.method === "GET" && pathname === "/api/v1/patient/auth/me") {
    return json({ patient: mapStaff(await requirePatient(request, env)) });
  }
  if (request.method === "POST" && pathname === "/api/v1/patient/commands") {
    return queuePatientCommand(request, env, await requirePatient(request, env));
  }
  if (request.method === "GET" && pathname === "/api/v1/patient/plan") {
    const patient = await requirePatient(request, env);
    return json({ plan: await getPatientPlan(env, patient.id) });
  }
  if (request.method === "GET" && pathname === "/api/v1/patient/status") {
    return patientStatus(env, await requirePatient(request, env));
  }
  if (request.method === "GET" && pathname === "/api/v1/patient/workouts") {
    return patientWorkouts(request, env, await requirePatient(request, env));
  }

  // Tracker command queue, used by the bridge with the tracker's secret.
  if (request.method === "GET" && pathname === "/api/v1/device/commands") {
    return fetchDeviceCommands(request, env);
  }
  const ackMatch = pathname.match(/^\/api\/v1\/device\/commands\/([^/]+)\/ack$/);
  if (request.method === "POST" && ackMatch) {
    return acknowledgeDeviceCommand(request, env, decodeURIComponent(ackMatch[1]));
  }

  // Staff-only dashboard data.
  if (request.method === "GET" && pathname === "/api/v1/dashboard") {
    await requireStaff(request, env);
    return dashboard(env);
  }
  if (request.method === "GET" && pathname === "/api/v1/workouts") {
    await requireStaff(request, env);
    return listWorkouts(request, env);
  }

  // Staff-only patient profiles, plans and notes.
  if (request.method === "GET" && pathname === "/api/v1/patients") {
    await requireStaff(request, env);
    return listPatients(env);
  }
  const profileMatch = pathname.match(/^\/api\/v1\/patients\/([^/]+)$/);
  if (request.method === "GET" && profileMatch) {
    await requireStaff(request, env);
    return patientProfile(env, decodeURIComponent(profileMatch[1]));
  }
  const planMatch = pathname.match(/^\/api\/v1\/patients\/([^/]+)\/plan$/);
  if (request.method === "PUT" && planMatch) {
    await requireStaff(request, env);
    return savePatientPlan(request, env, decodeURIComponent(planMatch[1]));
  }
  const notesMatch = pathname.match(/^\/api\/v1\/patients\/([^/]+)\/notes$/);
  if (request.method === "POST" && notesMatch) {
    const staff = await requireStaff(request, env);
    return addPatientNote(request, env, decodeURIComponent(notesMatch[1]), staff);
  }
  const noteMatch = pathname.match(/^\/api\/v1\/patients\/([^/]+)\/notes\/([^/]+)$/);
  if (request.method === "DELETE" && noteMatch) {
    await requireStaff(request, env);
    return deletePatientNote(env, decodeURIComponent(noteMatch[1]), decodeURIComponent(noteMatch[2]));
  }

  // Tracker endpoints used by the Arduino bridge. They need no staff login,
  // but each request must carry the tracker's device secret.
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
    await requireStaff(request, env);
    return json({ workout: await getSession(env, decodeURIComponent(detailMatch[1])) });
  }
  if (request.method === "DELETE" && detailMatch) {
    await requireStaff(request, env);
    return deleteWorkout(env, decodeURIComponent(detailMatch[1]));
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
