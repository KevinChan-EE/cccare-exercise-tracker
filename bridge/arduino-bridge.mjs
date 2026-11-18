import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULT_EXERCISES = [
  { name: "Squats", targetReps: 12 },
  { name: "Bicep Curls", targetReps: 10 },
  { name: "Shoulder Press", targetReps: 12 },
];

const DEFAULTS = {
  arduinoUrl: "http://192.168.4.1",
  apiUrl: "http://localhost:8787",
  participantName: "Michael",
  deviceId: "arduino-uno-r4-1",
  deviceName: "Wearable Tracker 01",
  pollIntervalMs: 1000,
  secretFile: "bridge/device-secret.txt",
};

const ARDUINO_STATES = { ready: 0, active: 1, finished: 2 };

function printHelp() {
  console.log(`
CCCARE Arduino bridge

Usage:
  npm run bridge
  npm run bridge -- [options]

Options:
  --arduino-url <url>   Arduino address (default: ${DEFAULTS.arduinoUrl})
  --api-url <url>       Website address (default: ${DEFAULTS.apiUrl})
  --participant <name>  Participant shown on the dashboard if the Arduino has no name
  --device-id <id>      Stable ID for this Arduino (default: ${DEFAULTS.deviceId})
  --device-name <name>  Friendly tracker name
  --secret-file <path>  File holding this tracker's device secret
                        (default: ${DEFAULTS.secretFile})
  --poll-ms <number>    Arduino polling interval, minimum 500 ms
  --help                Show this help

The device secret comes from the CCCARE_DEVICE_SECRET environment variable,
or else from the secret file. Create one with:
  npm run device:add -- --device-id ${DEFAULTS.deviceId} --save

Example:
  npm run bridge -- --participant "Michael" --arduino-url http://192.168.4.1
`);
}

function parseArguments(argumentsList) {
  const config = { ...DEFAULTS };
  const options = {
    "--arduino-url": "arduinoUrl",
    "--api-url": "apiUrl",
    "--participant": "participantName",
    "--device-id": "deviceId",
    "--device-name": "deviceName",
    "--secret-file": "secretFile",
    "--poll-ms": "pollIntervalMs",
  };

  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    if (argument === "--help" || argument === "-h") {
      return { help: true, config };
    }

    const property = options[argument];
    if (!property) {
      throw new Error(`Unknown option: ${argument}. Use --help to list options.`);
    }

    const value = argumentsList[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} requires a value.`);
    }

    config[property] = property === "pollIntervalMs" ? Number(value) : value.trim();
    index += 1;
  }

  if (!Number.isInteger(config.pollIntervalMs) || config.pollIntervalMs < 500) {
    throw new Error("--poll-ms must be an integer of at least 500.");
  }

  for (const key of ["arduinoUrl", "apiUrl", "participantName", "deviceId", "deviceName"]) {
    if (!config[key]) throw new Error(`${key} cannot be empty.`);
  }

  try {
    new URL(config.arduinoUrl);
    new URL(config.apiUrl);
  } catch {
    throw new Error("Arduino and website addresses must be complete http:// or https:// URLs.");
  }

  return {
    help: false,
    config: {
      ...config,
      arduinoUrl: config.arduinoUrl.replace(/\/+$/, ""),
      apiUrl: config.apiUrl.replace(/\/+$/, ""),
      deviceSecret: loadDeviceSecret(config),
    },
  };
}

function loadDeviceSecret(config) {
  const fromEnvironment = process.env.CCCARE_DEVICE_SECRET?.trim();
  let secret = fromEnvironment;
  let source = "the CCCARE_DEVICE_SECRET environment variable";

  if (!secret) {
    const path = isAbsolute(config.secretFile) ? config.secretFile : join(projectRoot, config.secretFile);
    source = path;
    try {
      secret = readFileSync(path, "utf8").trim();
    } catch {
      throw new Error(
        `No device secret found in ${path}.\n` +
          `  Create one with: npm run device:add -- --device-id ${config.deviceId} --save\n` +
          "  Use --remote as well when the bridge sends to the Cloudflare website.",
      );
    }
  }

  if (!/^[0-9a-f]{64}$/i.test(secret)) {
    throw new Error(`The device secret in ${source} must be 64 hexadecimal characters.`);
  }
  return secret.toLowerCase();
}

function integerOr(value, fallback = 0) {
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function bpmOrNull(value) {
  const parsed = integerOr(value, 0);
  return parsed >= 20 && parsed <= 255 ? parsed : null;
}

// Current sketches return JSON from /data.
function parseArduinoJson(payload) {
  const workoutState = ARDUINO_STATES[payload.state];
  if (workoutState === undefined) {
    throw new Error(`Arduino returned an unknown workout state: ${payload.state}.`);
  }

  return {
    workoutState,
    sessionId: String(payload.sessionId ?? "").trim() || null,
    participantName: String(payload.participantName ?? "").trim(),
    currentReps: integerOr(payload.currentReps),
    bpm: bpmOrNull(payload.bpm),
    targetReps: integerOr(payload.targetReps),
    exerciseName: String(payload.exerciseName ?? "").trim(),
    message: "",
    elapsedSeconds: integerOr(payload.elapsedSeconds),
    averageBpm: bpmOrNull(payload.averageBpm),
    endedEarly: payload.endedEarly === true ? true : null,
    speechText: String(payload.speechText ?? "").trim(),
    history: Array.isArray(payload.exercises)
      ? payload.exercises.map((exercise) => ({
          actualReps: integerOr(exercise?.actualReps),
          targetReps: integerOr(exercise?.targetReps),
        }))
      : [],
  };
}

function parseHistory(value) {
  return String(value ?? "")
    .trim()
    .split(",")
    .map((result) => {
      const match = result.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
      if (!match) return null;
      return {
        actualReps: integerOr(match[1]),
        targetReps: integerOr(match[2]),
      };
    });
}

// Older sketches returned one pipe-separated line from /data.
function parsePipeData(payload) {
  const line = payload
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => /^[012]\|/.test(candidate));

  if (!line) {
    throw new Error("Arduino /data was neither JSON nor the older pipe-separated format.");
  }

  const parts = line.split("|");
  if (parts.length < 10) {
    throw new Error(`Arduino /data returned ${parts.length} fields; expected at least 10.`);
  }

  return {
    workoutState: integerOr(parts[0], -1),
    sessionId: null,
    participantName: "",
    currentReps: integerOr(parts[1]),
    bpm: bpmOrNull(parts[2]),
    targetReps: integerOr(parts[3]),
    exerciseName: parts[4].trim(),
    message: parts[5].trim(),
    elapsedSeconds: integerOr(parts[6]),
    averageBpm: bpmOrNull(parts[7]),
    endedEarly: null,
    speechText: parts[8].trim(),
    history: parseHistory(parts.slice(9).join("|")),
  };
}

function parseArduinoData(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return parsePipeData(text);
  }
  return parseArduinoJson(payload);
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      cache: "no-store",
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`Timed out while connecting to ${url}.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function readArduino(config) {
  const response = await fetchWithTimeout(`${config.arduinoUrl}/data?bridge=${Date.now()}`);
  if (!response.ok) {
    throw new Error(`Arduino returned HTTP ${response.status}.`);
  }
  return parseArduinoData(await response.text());
}

async function apiRequest(config, path, method = "GET", body) {
  const headers = { Authorization: `Bearer ${config.deviceSecret}` };
  if (body) headers["Content-Type"] = "application/json";

  const response = await fetchWithTimeout(
    `${config.apiUrl}${path}`,
    { method, headers, body: body ? JSON.stringify(body) : undefined },
    8000,
  );

  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    throw new Error(
      `Website rejected the device secret for "${config.deviceId}". ` +
        "Check the secret file, or create a new secret with npm run device:add.",
    );
  }
  if (!response.ok) {
    throw new Error(data.error || `Website API returned HTTP ${response.status}.`);
  }
  return data;
}

function formatDuration(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function createTrackingState() {
  return {
    sessionId: null,
    arduinoSessionId: null,
    sequence: 0,
    currentExerciseIndex: 0,
    exercises: DEFAULT_EXERCISES.map((exercise, exerciseIndex) => ({
      exerciseIndex,
      exerciseName: exercise.name,
      targetReps: exercise.targetReps,
      actualReps: 0,
    })),
    bpmTotal: 0,
    bpmSamples: 0,
    lastElapsedSeconds: 0,
    lastLiveLine: "",
  };
}

function findExerciseIndex(name, fallback) {
  const normalizedName = name.trim().toLowerCase();
  const match = DEFAULT_EXERCISES.findIndex(
    (exercise) => exercise.name.toLowerCase() === normalizedName,
  );
  return match >= 0 ? match : fallback;
}

function applyArduinoData(tracking, data) {
  data.history.forEach((result, index) => {
    if (!result || !tracking.exercises[index]) return;
    tracking.exercises[index].actualReps = result.actualReps;
    if (result.targetReps > 0) tracking.exercises[index].targetReps = result.targetReps;
  });

  if (data.workoutState === 1) {
    tracking.currentExerciseIndex = findExerciseIndex(
      data.exerciseName,
      tracking.currentExerciseIndex,
    );
    const current = tracking.exercises[tracking.currentExerciseIndex];
    current.actualReps = Math.max(current.actualReps, data.currentReps);
    if (data.targetReps > 0) current.targetReps = data.targetReps;
  }

  if (data.bpm !== null) {
    tracking.bpmTotal += data.bpm;
    tracking.bpmSamples += 1;
  }
  tracking.lastElapsedSeconds = Math.max(tracking.lastElapsedSeconds, data.elapsedSeconds);
}

async function beginCloudWorkout(config, tracking, data) {
  // Reusing the Arduino's session ID means a restarted bridge continues the
  // same cloud workout instead of starting a second one.
  const result = await apiRequest(config, "/api/v1/workouts/start", "POST", {
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    participantName: data.participantName || config.participantName,
    ...(data.sessionId ? { sessionId: data.sessionId } : {}),
  });
  tracking.sessionId = result.workout.id;
  tracking.arduinoSessionId = data.sessionId;
  if (!result.reused) tracking.sequence = 0;
  console.log(
    `[Workout] Cloud session ${result.reused ? "resumed" : "started"}: ${tracking.sessionId}`,
  );
}

async function sendLiveUpdate(config, tracking, data) {
  const exercise = tracking.exercises[tracking.currentExerciseIndex];
  tracking.sequence += 1;

  await apiRequest(config, "/api/v1/workouts/update", "POST", {
    deviceId: config.deviceId,
    sessionId: tracking.sessionId,
    exerciseIndex: exercise.exerciseIndex,
    exerciseName: exercise.exerciseName,
    currentReps: data.currentReps,
    targetReps: exercise.targetReps,
    bpm: data.bpm,
    elapsedSeconds: data.elapsedSeconds,
    sequence: Math.max(tracking.sequence, data.elapsedSeconds),
    message: data.message || data.speechText || "Workout in progress",
  });

  const line = `${exercise.exerciseName}|${data.currentReps}|${exercise.targetReps}|${data.bpm}|${data.elapsedSeconds}`;
  if (line !== tracking.lastLiveLine) {
    console.log(
      `[Live] ${exercise.exerciseName}: ${data.currentReps}/${exercise.targetReps} reps | ` +
        `${data.bpm ?? "--"} BPM | ${formatDuration(data.elapsedSeconds)}`,
    );
    tracking.lastLiveLine = line;
  }
}

async function completeCloudWorkout(config, tracking, data) {
  const averageBpm =
    data.averageBpm ??
    (tracking.bpmSamples > 0 ? Math.round(tracking.bpmTotal / tracking.bpmSamples) : null);
  const allCompleted = tracking.exercises.every(
    (exercise) => exercise.actualReps >= exercise.targetReps,
  );
  const status = (data.endedEarly ?? !allCompleted) ? "ended_early" : "completed";

  await apiRequest(config, "/api/v1/workouts/complete", "POST", {
    deviceId: config.deviceId,
    sessionId: tracking.sessionId,
    status,
    durationSeconds: Math.max(data.elapsedSeconds, tracking.lastElapsedSeconds),
    averageBpm,
    exercises: tracking.exercises.map((exercise) => ({
      ...exercise,
      status: exercise.actualReps >= exercise.targetReps ? "completed" : "skipped",
    })),
  });

  const totalReps = tracking.exercises.reduce(
    (total, exercise) => total + exercise.actualReps,
    0,
  );
  console.log(
    `[Workout] Saved ${totalReps} reps as ${status === "completed" ? "completed" : "ended early"}.`,
  );
  tracking.sessionId = null;
}

// The Arduino accepts up to 40 letters, numbers, spaces, hyphens,
// apostrophes and periods, and rejects the whole Start otherwise.
function arduinoSafeName(name) {
  return String(name ?? "")
    .replace(/[^A-Za-z0-9 '.-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
}

async function forwardCommand(config, command) {
  let url = `${config.arduinoUrl}/api/commands/${command.command}?t=${Date.now()}`;
  const name = command.command === "start" ? arduinoSafeName(command.participantName) : "";
  if (name) url += `&name=${encodeURIComponent(name)}`;

  try {
    const response = await fetchWithTimeout(url, { method: "POST" }, 4000);
    const result = await response.json().catch(() => ({}));
    if (response.ok && result.ok === true) {
      return { status: "done", message: result.message || "Done." };
    }
    return { status: "failed", message: result.message || `Arduino returned HTTP ${response.status}.` };
  } catch (error) {
    return { status: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

async function relayCommands(config, workoutState) {
  // Reporting the board's state lets the website close a workout the board lost.
  const state = Object.keys(ARDUINO_STATES).find((name) => ARDUINO_STATES[name] === workoutState) ?? "";
  const { commands } = await apiRequest(
    config,
    `/api/v1/device/commands?deviceId=${encodeURIComponent(config.deviceId)}&state=${state}`,
  );

  for (const command of commands ?? []) {
    const outcome = await forwardCommand(config, command);
    await apiRequest(config, `/api/v1/device/commands/${encodeURIComponent(command.id)}/ack`, "POST", {
      deviceId: config.deviceId,
      status: outcome.status,
      message: outcome.message.slice(0, 160),
    });
    console.log(
      `[Command] ${command.command}${command.participantName ? ` for ${command.participantName}` : ""}: ` +
        `${outcome.status} (${outcome.message})`,
    );
  }
}

async function runBridge(config) {
  console.log("CCCARE Arduino bridge");
  console.log(`Arduino:    ${config.arduinoUrl}`);
  console.log(`Website:    ${config.apiUrl}`);
  console.log(`Tracker:    ${config.deviceId}`);
  console.log(`Participant: ${config.participantName}`);
  console.log("Press Ctrl+C to stop.\n");

  await apiRequest(config, "/api/health");
  console.log("[Website] API and database connected.");

  let tracking = createTrackingState();
  let previousArduinoState = null;
  let stopped = false;
  const lastErrors = new Map();

  function reportError(kind, message) {
    const now = Date.now();
    const previous = lastErrors.get(kind);
    if (!previous || previous.message !== message || now - previous.at >= 10_000) {
      console.error(message);
      lastErrors.set(kind, { message, at: now });
    }
  }

  function clearError(kind, restoredMessage) {
    if (lastErrors.has(kind)) {
      console.log(restoredMessage);
      lastErrors.delete(kind);
    }
  }

  process.on("SIGINT", () => {
    stopped = true;
    console.log("\n[Bridge] Stopping...");
  });

  while (!stopped) {
    const pollStartedAt = Date.now();
    let arduinoReachable = false;

    try {
      const data = await readArduino(config);
      arduinoReachable = true;
      clearError("arduino", "[Arduino] Connection restored.");

      if (data.workoutState === 0) {
        // Ready with a workout still open means the board reset mid-workout.
        // Close it, or the website keeps showing it active and blocks Start.
        if (tracking.sessionId) {
          await completeCloudWorkout(config, tracking, { ...data, endedEarly: true, averageBpm: null, elapsedSeconds: 0 });
          console.log("[Arduino] Board went back to Ready during a workout (it may have restarted).");
        }
        if (previousArduinoState !== 0) {
          console.log("[Arduino] Ready. Start the workout from the patient page or the Arduino page.");
        }
      } else if (data.workoutState === 1) {
        const newSession =
          previousArduinoState !== 1 ||
          (data.sessionId && tracking.arduinoSessionId && data.sessionId !== tracking.arduinoSessionId);
        if (newSession) {
          tracking = createTrackingState();
          console.log("[Arduino] Active workout detected.");
        }

        applyArduinoData(tracking, data);
        if (!tracking.sessionId) await beginCloudWorkout(config, tracking, data);
        await sendLiveUpdate(config, tracking, data);
      } else if (data.workoutState === 2) {
        applyArduinoData(tracking, data);
        if (tracking.sessionId) {
          await completeCloudWorkout(config, tracking, data);
        } else if (previousArduinoState !== 2) {
          console.log("[Arduino] Finished workout detected; no active bridge session to save.");
        }
      }

      previousArduinoState = data.workoutState;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      reportError(
        "arduino",
        `[Connection] ${detail}\n  Arduino expected at: ${config.arduinoUrl}\n  Website expected at: ${config.apiUrl}`,
      );
    }

    // Commands are only fetched while the Arduino answers. Otherwise they stay
    // queued and expire after 60 seconds instead of running late.
    if (arduinoReachable && !stopped) {
      try {
        await relayCommands(config, previousArduinoState);
        clearError("commands", "[Command] Command queue reachable again.");
      } catch (error) {
        reportError("commands", `[Command] ${error instanceof Error ? error.message : error}`);
      }
    }

    const elapsed = Date.now() - pollStartedAt;
    const delay = Math.max(0, config.pollIntervalMs - elapsed);
    if (delay > 0 && !stopped) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

try {
  const { help, config } = parseArguments(process.argv.slice(2));
  if (help) {
    printHelp();
  } else {
    await runBridge(config);
  }
} catch (error) {
  console.error(`Bridge could not start: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
