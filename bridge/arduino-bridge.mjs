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
};

function printHelp() {
  console.log(`
CCCARE Arduino bridge

Usage:
  npm run bridge
  npm run bridge -- [options]

Options:
  --arduino-url <url>   Arduino address (default: ${DEFAULTS.arduinoUrl})
  --api-url <url>       Website address (default: ${DEFAULTS.apiUrl})
  --participant <name>  Participant shown on the dashboard
  --device-id <id>      Stable ID for this Arduino
  --device-name <name>  Friendly tracker name
  --poll-ms <number>    Arduino polling interval, minimum 500 ms
  --help                Show this help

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
    },
  };
}

function integerOr(value, fallback = 0) {
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function bpmOrNull(value) {
  const parsed = integerOr(value, 0);
  return parsed >= 20 && parsed <= 255 ? parsed : null;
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

function parseArduinoData(payload) {
  const line = payload
    .split(/\r?\n/)
    .map((candidate) => candidate.trim())
    .find((candidate) => /^[012]\|/.test(candidate));

  if (!line) {
    throw new Error("Arduino response was not the expected pipe-separated /data format.");
  }

  const parts = line.split("|");
  if (parts.length < 10) {
    throw new Error(`Arduino /data returned ${parts.length} fields; expected at least 10.`);
  }

  const workoutState = integerOr(parts[0], -1);
  if (![0, 1, 2].includes(workoutState)) {
    throw new Error(`Arduino returned an unknown workout state: ${parts[0]}.`);
  }

  return {
    workoutState,
    currentReps: integerOr(parts[1]),
    bpm: bpmOrNull(parts[2]),
    targetReps: integerOr(parts[3]),
    exerciseName: parts[4].trim(),
    message: parts[5].trim(),
    elapsedSeconds: integerOr(parts[6]),
    averageBpm: bpmOrNull(parts[7]),
    speechText: parts[8].trim(),
    history: parseHistory(parts.slice(9).join("|")),
  };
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
  const response = await fetchWithTimeout(
    `${config.apiUrl}${path}`,
    {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    },
    8000,
  );

  const data = await response.json().catch(() => ({}));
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

async function beginCloudWorkout(config, tracking) {
  const result = await apiRequest(config, "/api/v1/workouts/start", "POST", {
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    participantName: config.participantName,
  });
  tracking.sessionId = result.workout.id;
  tracking.sequence = 0;
  console.log(`[Workout] Cloud session started: ${tracking.sessionId}`);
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
    sequence: tracking.sequence,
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
  const status = allCompleted ? "completed" : "ended_early";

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

function connectionErrorMessage(config, error) {
  const detail = error instanceof Error ? error.message : String(error);
  return (
    `[Connection] ${detail}\n` +
    `  Arduino expected at: ${config.arduinoUrl}\n` +
    `  Website expected at: ${config.apiUrl}`
  );
}

async function runBridge(config) {
  console.log("CCCARE Arduino bridge");
  console.log(`Arduino:    ${config.arduinoUrl}`);
  console.log(`Website:    ${config.apiUrl}`);
  console.log(`Participant: ${config.participantName}`);
  console.log("Press Ctrl+C to stop.\n");

  await apiRequest(config, "/api/health");
  console.log("[Website] API and database connected.");

  let tracking = createTrackingState();
  let previousArduinoState = null;
  let lastConnectionError = "";
  let lastConnectionErrorAt = 0;
  let stopped = false;

  process.on("SIGINT", () => {
    stopped = true;
    console.log("\n[Bridge] Stopping...");
  });

  while (!stopped) {
    const pollStartedAt = Date.now();

    try {
      const data = await readArduino(config);
      if (lastConnectionError) {
        console.log("[Arduino] Connection restored.");
        lastConnectionError = "";
      }

      if (data.workoutState === 0) {
        if (previousArduinoState !== 0) {
          console.log(`[Arduino] Ready. Start the workout at ${config.arduinoUrl}`);
        }
      } else if (data.workoutState === 1) {
        if (previousArduinoState !== 1) {
          tracking = createTrackingState();
          console.log("[Arduino] Active workout detected.");
        }

        applyArduinoData(tracking, data);
        if (!tracking.sessionId) await beginCloudWorkout(config, tracking);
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
      const message = connectionErrorMessage(config, error);
      const now = Date.now();
      if (message !== lastConnectionError || now - lastConnectionErrorAt >= 10_000) {
        console.error(message);
        lastConnectionError = message;
        lastConnectionErrorAt = now;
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
