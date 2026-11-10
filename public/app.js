import { api } from "./api.js";

const WORKOUT_PLAN = [
  { name: "Squats", target: 12 },
  { name: "Bicep Curls", target: 10 },
  { name: "Shoulder Press", target: 12 },
];

const STORAGE_KEY = "cccare-simulator-state-v1";
const dashboardPollMs = 2_000;

const state = {
  currentView: "dashboard",
  dashboardTimer: null,
  dashboardLoading: false,
  historyLoading: false,
  simulationTimer: null,
  automaticTimer: null,
  updateInFlight: false,
  simulator: loadSimulatorState(),
};

const elements = {};

function freshSimulatorState() {
  return {
    status: "ready",
    sessionId: null,
    participantName: "Michael",
    deviceName: "Wrist Tracker 01",
    deviceId: "demo-device-1",
    startedAt: null,
    elapsedSeconds: 0,
    exerciseIndex: 0,
    reps: WORKOUT_PLAN.map(() => 0),
    bpm: 82,
    bpmTotal: 0,
    bpmSamples: 0,
    sequence: 0,
    automatic: false,
    advancing: false,
    finalAverageBpm: null,
    finalStatus: null,
  };
}

function loadSimulatorState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (
      saved &&
      ["ready", "active", "finished"].includes(saved.status) &&
      Array.isArray(saved.reps) &&
      saved.reps.length === WORKOUT_PLAN.length
    ) {
      return {
        ...freshSimulatorState(),
        ...saved,
        automatic: false,
        advancing: false,
      };
    }
  } catch {
    localStorage.removeItem(STORAGE_KEY);
  }
  return freshSimulatorState();
}

function saveSimulatorState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.simulator));
}

function cacheElements() {
  elements.views = [...document.querySelectorAll(".view")];
  elements.navItems = [...document.querySelectorAll(".nav-item")];
  elements.connectionPill = document.querySelector("#connection-pill");
  elements.connectionLabel = document.querySelector("#connection-label");
  elements.metricWorkouts = document.querySelector("#metric-workouts");
  elements.metricActive = document.querySelector("#metric-active");
  elements.metricReps = document.querySelector("#metric-reps");
  elements.metricDevices = document.querySelector("#metric-devices");
  elements.lastUpdated = document.querySelector("#last-updated");
  elements.deviceGrid = document.querySelector("#device-grid");
  elements.dashboardEmpty = document.querySelector("#dashboard-empty");
  elements.historyBody = document.querySelector("#history-body");
  elements.historyEmpty = document.querySelector("#history-empty");
  elements.dialog = document.querySelector("#workout-dialog");
  elements.dialogContent = document.querySelector("#workout-dialog-content");
  elements.toast = document.querySelector("#toast");

  elements.simParticipant = document.querySelector("#sim-participant");
  elements.simDeviceName = document.querySelector("#sim-device-name");
  elements.simDeviceId = document.querySelector("#sim-device-id");
  elements.simStatusBadge = document.querySelector("#sim-status-badge");
  elements.simUploadState = document.querySelector("#sim-upload-state");
  elements.simStart = document.querySelector("#sim-start");
  elements.simAuto = document.querySelector("#sim-auto");
  elements.simAddRep = document.querySelector("#sim-add-rep");
  elements.simSkip = document.querySelector("#sim-skip");
  elements.simFinish = document.querySelector("#sim-finish");
  elements.simBpm = document.querySelector("#sim-bpm");
  elements.simBpmValue = document.querySelector("#sim-bpm-value");
  elements.simClock = document.querySelector("#sim-device-clock");
  elements.screenLabel = document.querySelector("#screen-label");
  elements.screenExercise = document.querySelector("#screen-exercise");
  elements.screenReps = document.querySelector("#screen-reps");
  elements.screenBpm = document.querySelector("#screen-bpm");
  elements.screenProgress = document.querySelector("#screen-progress-bar");
  elements.simPlan = document.querySelector("#sim-plan");
  elements.simCompleteBox = document.querySelector("#sim-complete-box");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatDuration(totalSeconds) {
  const safeSeconds = Math.max(0, Number(totalSeconds) || 0);
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = Math.floor(safeSeconds % 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatDate(value) {
  if (!value) return "In progress";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function relativeTime(value) {
  const difference = Math.max(0, Date.now() - new Date(value).getTime());
  if (difference < 5_000) return "just now";
  if (difference < 60_000) return `${Math.floor(difference / 1_000)} sec ago`;
  if (difference < 3_600_000) return `${Math.floor(difference / 60_000)} min ago`;
  return formatDate(value);
}

function statusLabel(status) {
  return {
    active: "In progress",
    completed: "Completed",
    ended_early: "Ended early",
    ready: "Ready",
    finished: "Finished",
  }[status] || status;
}

function setConnection(status, label) {
  elements.connectionPill.className = `connection-pill ${status}`;
  elements.connectionLabel.textContent = label;
}

let toastTimer;
function showToast(message, type = "info") {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.className = `toast visible ${type}`;
  toastTimer = setTimeout(() => {
    elements.toast.className = "toast";
  }, 3_500);
}

function switchView(view, updateHash = true) {
  const validView = ["dashboard", "history", "simulator"].includes(view)
    ? view
    : "dashboard";
  state.currentView = validView;

  elements.views.forEach((element) => {
    element.classList.toggle("active", element.id === `view-${validView}`);
  });
  elements.navItems.forEach((item) => {
    const active = item.dataset.view === validView;
    item.classList.toggle("active", active);
    item.setAttribute("aria-current", active ? "page" : "false");
  });

  if (updateHash) history.replaceState(null, "", `#${validView}`);
  if (validView === "dashboard") loadDashboard();
  if (validView === "history") loadHistory();
  if (validView === "simulator") renderSimulator();
}

async function loadDashboard() {
  if (state.dashboardLoading) return;
  state.dashboardLoading = true;

  try {
    const data = await api.getDashboard();
    renderDashboard(data);
    setConnection("online", "Cloud connected");
  } catch (error) {
    setConnection("offline", "Cloud unavailable");
    if (state.currentView === "dashboard") {
      showToast(error.message, "error");
    }
  } finally {
    state.dashboardLoading = false;
  }
}

function renderDashboard(data) {
  const summary = data.summary || {};
  elements.metricWorkouts.textContent = summary.workoutsToday ?? 0;
  elements.metricActive.textContent = summary.activeWorkouts ?? 0;
  elements.metricReps.textContent = summary.repsToday ?? 0;
  elements.metricDevices.textContent = summary.totalDevices ?? 0;
  elements.lastUpdated.textContent = `Updated ${new Date().toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  })}`;

  const devices = data.devices || [];
  elements.dashboardEmpty.hidden = devices.length > 0;
  elements.deviceGrid.hidden = devices.length === 0;
  elements.deviceGrid.innerHTML = devices.map(deviceCard).join("");
}

function deviceCard(device) {
  const isActive = device.state === "active";
  const percentage = device.targetReps
    ? Math.min(100, Math.round((device.currentReps / device.targetReps) * 100))
    : device.state === "finished"
      ? 100
      : 0;
  const connectivity = device.online ? "Online" : "No recent update";
  const cardStatus = device.online ? device.state : "offline";
  const exercise = isActive
    ? device.exerciseName || "Preparing exercise"
    : device.state === "finished"
      ? "Workout finished"
      : "Waiting for workout";

  return `
    <article class="device-card ${escapeHtml(cardStatus)}">
      <div class="device-card-top">
        <div class="participant-avatar">${escapeHtml((device.participantName || "?").charAt(0).toUpperCase())}</div>
        <div class="device-identity">
          <h3>${escapeHtml(device.participantName || "Demo participant")}</h3>
          <p>${escapeHtml(device.deviceName)}</p>
        </div>
        <span class="device-state ${escapeHtml(cardStatus)}"><i></i>${escapeHtml(connectivity)}</span>
      </div>

      <div class="current-exercise">
        <span>${isActive ? "Current exercise" : "Latest state"}</span>
        <strong>${escapeHtml(exercise)}</strong>
        <p>${escapeHtml(device.message || (isActive ? "Workout in progress" : "Ready for the next session"))}</p>
      </div>

      <div class="live-numbers">
        <div><strong>${isActive ? escapeHtml(device.currentReps) : "–"}</strong><span>of ${isActive ? escapeHtml(device.targetReps) : "–"} reps</span></div>
        <div><strong>${device.bpm ?? "–"}</strong><span>estimated BPM</span></div>
        <div><strong>${formatDuration(device.elapsedSeconds)}</strong><span>elapsed</span></div>
      </div>

      <div class="card-progress"><i style="width:${percentage}%"></i></div>
      <div class="device-card-footer">
        <span>Updated ${escapeHtml(relativeTime(device.updatedAt))}</span>
        ${device.sessionId ? `<button class="text-button" data-session-id="${escapeHtml(device.sessionId)}">View workout →</button>` : ""}
      </div>
    </article>`;
}

async function loadHistory() {
  if (state.historyLoading) return;
  state.historyLoading = true;

  try {
    const data = await api.getWorkouts();
    renderHistory(data.workouts || []);
    setConnection("online", "Cloud connected");
  } catch (error) {
    setConnection("offline", "Cloud unavailable");
    showToast(error.message, "error");
  } finally {
    state.historyLoading = false;
  }
}

function renderHistory(workouts) {
  elements.historyEmpty.hidden = workouts.length > 0;
  elements.historyBody.parentElement.parentElement.hidden = workouts.length === 0;
  elements.historyBody.innerHTML = workouts
    .map(
      (workout) => `
      <tr>
        <td data-label="Participant">
          <strong>${escapeHtml(workout.participantName)}</strong>
          <small>${escapeHtml(workout.deviceName)}</small>
        </td>
        <td data-label="Date">${escapeHtml(formatDate(workout.startedAt))}</td>
        <td data-label="Status"><span class="history-status ${escapeHtml(workout.status)}">${escapeHtml(statusLabel(workout.status))}</span></td>
        <td data-label="Reps"><strong>${escapeHtml(workout.totalReps)}</strong> / ${escapeHtml(workout.targetReps)}</td>
        <td data-label="Duration">${formatDuration(workout.durationSeconds)}</td>
        <td data-label="Avg. BPM">${workout.averageBpm ?? "–"}</td>
        <td><button class="row-button" data-session-id="${escapeHtml(workout.id)}" aria-label="View workout details">→</button></td>
      </tr>`,
    )
    .join("");
}

async function openWorkout(sessionId) {
  try {
    const { workout } = await api.getWorkout(sessionId);
    const completedReps = workout.exercises.reduce((total, exercise) => total + exercise.actualReps, 0);
    const targetReps = workout.exercises.reduce((total, exercise) => total + exercise.targetReps, 0);

    elements.dialogContent.innerHTML = `
      <p class="eyebrow">Workout details</p>
      <h2>${escapeHtml(workout.participantName)}</h2>
      <p class="dialog-subtitle">${escapeHtml(formatDate(workout.startedAt))} · ${escapeHtml(workout.deviceName)}</p>
      <div class="dialog-metrics">
        <div><strong>${completedReps}/${targetReps || 0}</strong><span>Total reps</span></div>
        <div><strong>${formatDuration(workout.durationSeconds)}</strong><span>Duration</span></div>
        <div><strong>${workout.averageBpm ?? "–"}</strong><span>Avg. BPM</span></div>
      </div>
      <span class="history-status ${escapeHtml(workout.status)}">${escapeHtml(statusLabel(workout.status))}</span>
      <h3>Exercise results</h3>
      <div class="dialog-exercises">
        ${
          workout.exercises.length
            ? workout.exercises
                .map(
                  (exercise) => `
                  <div>
                    <span class="exercise-check ${escapeHtml(exercise.status)}">${exercise.status === "completed" ? "✓" : exercise.status === "active" ? "•" : "–"}</span>
                    <p><strong>${escapeHtml(exercise.exerciseName)}</strong><small>${escapeHtml(statusLabel(exercise.status))}</small></p>
                    <b>${escapeHtml(exercise.actualReps)} / ${escapeHtml(exercise.targetReps)}</b>
                  </div>`,
                )
                .join("")
            : '<p class="muted">No exercise updates have been received yet.</p>'
        }
      </div>`;
    elements.dialog.showModal();
  } catch (error) {
    showToast(error.message, "error");
  }
}

function simulatorMessage() {
  const simulator = state.simulator;
  if (simulator.status === "ready") return "Ready to begin";
  if (simulator.status === "finished") {
    return simulator.finalStatus === "completed" ? "Workout complete" : "Workout ended early";
  }

  const exercise = WORKOUT_PLAN[simulator.exerciseIndex];
  const reps = simulator.reps[simulator.exerciseIndex];
  const remaining = exercise.target - reps;
  if (remaining <= 3 && remaining > 0) return `Almost there, ${simulator.participantName}!`;
  if (reps >= Math.ceil(exercise.target / 2)) return "Halfway done. Keep it up!";
  return `Let's go, ${simulator.participantName}!`;
}

function renderSimulator() {
  const simulator = state.simulator;
  const active = simulator.status === "active";
  const finished = simulator.status === "finished";
  const exercise = WORKOUT_PLAN[Math.min(simulator.exerciseIndex, WORKOUT_PLAN.length - 1)];
  const currentReps = simulator.reps[Math.min(simulator.exerciseIndex, simulator.reps.length - 1)];
  const percentage = exercise.target ? Math.min(100, (currentReps / exercise.target) * 100) : 0;

  elements.simParticipant.value = simulator.participantName;
  elements.simDeviceName.value = simulator.deviceName;
  elements.simDeviceId.value = simulator.deviceId;
  elements.simParticipant.disabled = active;
  elements.simDeviceName.disabled = active;
  elements.simDeviceId.disabled = active;

  elements.simStatusBadge.className = `status-badge ${simulator.status}`;
  elements.simStatusBadge.textContent = statusLabel(simulator.status);
  elements.simClock.textContent = formatDuration(simulator.elapsedSeconds);
  elements.simBpm.value = simulator.bpm;
  elements.simBpmValue.textContent = simulator.bpm;
  elements.simBpm.disabled = !active;

  if (simulator.status === "ready") {
    elements.screenLabel.textContent = "READY TO WORKOUT";
    elements.screenExercise.textContent = "Connect simulator";
    elements.screenReps.textContent = `0/${WORKOUT_PLAN[0].target}`;
    elements.screenBpm.textContent = "--";
  } else if (active) {
    elements.screenLabel.textContent = simulatorMessage().toUpperCase();
    elements.screenExercise.textContent = exercise.name;
    elements.screenReps.textContent = `${currentReps}/${exercise.target}`;
    elements.screenBpm.textContent = simulator.bpm;
  } else {
    elements.screenLabel.textContent = "WORKOUT SAVED";
    elements.screenExercise.textContent = simulator.finalStatus === "completed" ? "Fantastic work!" : "Good effort!";
    elements.screenReps.textContent = simulator.reps.reduce((sum, reps) => sum + reps, 0);
    elements.screenBpm.textContent = simulator.finalAverageBpm ?? "--";
  }

  elements.screenProgress.style.width = finished ? "100%" : `${percentage}%`;
  elements.simAddRep.disabled = !active || simulator.advancing;
  elements.simSkip.disabled = !active || simulator.advancing;
  elements.simFinish.disabled = !active;

  elements.simStart.disabled = active;
  elements.simStart.innerHTML = finished
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6v5h-5M5 18v-5h5M18 9a7 7 0 0 0-12-2L4 11m16 2-2 4a7 7 0 0 1-12 0" /></svg> Start another workout'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 7 8 5-8 5V7Z" /></svg> Start manually';
  elements.simAuto.disabled = simulator.advancing;
  elements.simAuto.innerHTML = active && simulator.automatic
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6v12m8-12v12" /></svg> Pause automatic demo'
    : active
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7L8 5ZM4 5v14" /></svg> Continue automatically'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7L8 5ZM4 5v14" /></svg> Run automatic demo';

  elements.simPlan.innerHTML = WORKOUT_PLAN.map((item, index) => {
    const reps = simulator.reps[index];
    const completed = reps >= item.target;
    const current = active && index === simulator.exerciseIndex;
    const skipped = finished && !completed;
    const className = completed ? "completed" : current ? "current" : skipped ? "skipped" : "upcoming";
    return `
      <li class="${className}">
        <span class="plan-number">${completed ? "✓" : index + 1}</span>
        <div><strong>${escapeHtml(item.name)}</strong><small>${completed ? "Complete" : current ? "In progress" : skipped ? "Not completed" : "Up next"}</small></div>
        <b>${reps} / ${item.target}</b>
      </li>`;
  }).join("");
  elements.simCompleteBox.hidden = !finished;
  saveSimulatorState();
}

function readSimulatorSettings() {
  const participantName = elements.simParticipant.value.trim();
  const deviceName = elements.simDeviceName.value.trim();
  const deviceId = elements.simDeviceId.value.trim();
  if (!participantName || !deviceName || !deviceId) {
    throw new Error("Enter a participant name, device name, and device ID.");
  }
  return { participantName, deviceName, deviceId };
}

async function startSimulation(runAutomatically = false) {
  if (state.simulator.status === "active") {
    if (runAutomatically) toggleAutomaticDemo();
    return;
  }

  try {
    const settings = readSimulatorSettings();
    state.simulator = {
      ...freshSimulatorState(),
      ...settings,
      status: "active",
      startedAt: Date.now(),
      automatic: runAutomatically,
    };
    setUploadState("sending", "Starting");
    renderSimulator();

    const result = await api.startWorkout(settings);
    state.simulator.sessionId = result.workout.id;
    state.simulator.sequence = 1;
    saveSimulatorState();
    setUploadState("synced", "Cloud synced");
    startSimulationClock();
    await sendSimulatorUpdate();
    if (runAutomatically) startAutomaticTimer();
    await loadDashboard();
  } catch (error) {
    stopSimulationTimers();
    state.simulator.status = "ready";
    state.simulator.automatic = false;
    setUploadState("error", "Upload failed");
    renderSimulator();
    showToast(error.message, "error");
  }
}

function startSimulationClock() {
  clearInterval(state.simulationTimer);
  state.simulationTimer = setInterval(() => {
    const simulator = state.simulator;
    if (simulator.status !== "active") return;
    simulator.elapsedSeconds = Math.max(0, Math.floor((Date.now() - simulator.startedAt) / 1_000));
    simulator.bpmTotal += simulator.bpm;
    simulator.bpmSamples += 1;
    renderSimulator();
    if (simulator.elapsedSeconds % 2 === 0) sendSimulatorUpdate(true);
  }, 1_000);
}

function startAutomaticTimer() {
  clearInterval(state.automaticTimer);
  if (!state.simulator.automatic || state.simulator.status !== "active") return;
  state.automaticTimer = setInterval(() => addRep(), 850);
}

function stopSimulationTimers() {
  clearInterval(state.simulationTimer);
  clearInterval(state.automaticTimer);
  state.simulationTimer = null;
  state.automaticTimer = null;
}

function toggleAutomaticDemo() {
  if (state.simulator.status !== "active") {
    startSimulation(true);
    return;
  }
  state.simulator.automatic = !state.simulator.automatic;
  if (state.simulator.automatic) startAutomaticTimer();
  else clearInterval(state.automaticTimer);
  renderSimulator();
}

function setUploadState(status, label) {
  elements.simUploadState.className = `upload-state ${status}`;
  elements.simUploadState.innerHTML = `<i></i> ${escapeHtml(label)}`;
}

async function sendSimulatorUpdate(quiet = false) {
  const simulator = state.simulator;
  if (simulator.status !== "active" || !simulator.sessionId || state.updateInFlight) return;
  state.updateInFlight = true;
  simulator.sequence += 1;
  const exercise = WORKOUT_PLAN[simulator.exerciseIndex];

  if (!quiet) setUploadState("sending", "Sending update");
  try {
    await api.updateWorkout({
      deviceId: simulator.deviceId,
      sessionId: simulator.sessionId,
      exerciseIndex: simulator.exerciseIndex,
      exerciseName: exercise.name,
      currentReps: simulator.reps[simulator.exerciseIndex],
      targetReps: exercise.target,
      bpm: simulator.bpm,
      elapsedSeconds: simulator.elapsedSeconds,
      sequence: simulator.sequence,
      message: simulatorMessage(),
    });
    setUploadState("synced", "Cloud synced");
  } catch (error) {
    setUploadState("error", "Sync failed");
    if (!quiet) showToast(error.message, "error");
  } finally {
    state.updateInFlight = false;
    saveSimulatorState();
  }
}

async function addRep() {
  const simulator = state.simulator;
  if (simulator.status !== "active" || simulator.advancing) return;
  const exercise = WORKOUT_PLAN[simulator.exerciseIndex];
  if (simulator.reps[simulator.exerciseIndex] >= exercise.target) return;

  simulator.reps[simulator.exerciseIndex] += 1;
  simulator.bpm = Math.min(150, Math.max(55, simulator.bpm + Math.floor(Math.random() * 5) - 1));
  simulator.bpmTotal += simulator.bpm;
  simulator.bpmSamples += 1;
  renderSimulator();
  await sendSimulatorUpdate();

  if (simulator.reps[simulator.exerciseIndex] >= exercise.target) {
    simulator.advancing = true;
    renderSimulator();
    setTimeout(async () => {
      simulator.advancing = false;
      if (simulator.exerciseIndex >= WORKOUT_PLAN.length - 1) {
        await finishSimulation(false);
      } else {
        simulator.exerciseIndex += 1;
        renderSimulator();
        await sendSimulatorUpdate();
      }
    }, 500);
  }
}

async function skipExercise() {
  const simulator = state.simulator;
  if (simulator.status !== "active" || simulator.advancing) return;
  if (simulator.exerciseIndex >= WORKOUT_PLAN.length - 1) {
    await finishSimulation(true);
    return;
  }
  simulator.exerciseIndex += 1;
  renderSimulator();
  await sendSimulatorUpdate();
}

async function finishSimulation(endedEarly) {
  const simulator = state.simulator;
  if (simulator.status !== "active" || !simulator.sessionId) return;
  stopSimulationTimers();
  simulator.automatic = false;
  simulator.elapsedSeconds = Math.max(1, Math.floor((Date.now() - simulator.startedAt) / 1_000));
  const allCompleted = WORKOUT_PLAN.every((item, index) => simulator.reps[index] >= item.target);
  const finalStatus = !endedEarly && allCompleted ? "completed" : "ended_early";
  const averageBpm = simulator.bpmSamples
    ? Math.round(simulator.bpmTotal / simulator.bpmSamples)
    : simulator.bpm;

  setUploadState("sending", "Saving workout");
  try {
    await api.completeWorkout({
      deviceId: simulator.deviceId,
      sessionId: simulator.sessionId,
      status: finalStatus,
      durationSeconds: simulator.elapsedSeconds,
      averageBpm,
      exercises: WORKOUT_PLAN.map((item, index) => ({
        exerciseIndex: index,
        exerciseName: item.name,
        targetReps: item.target,
        actualReps: simulator.reps[index],
        status: simulator.reps[index] >= item.target ? "completed" : "skipped",
      })),
    });
    simulator.status = "finished";
    simulator.finalStatus = finalStatus;
    simulator.finalAverageBpm = averageBpm;
    setUploadState("synced", "Workout saved");
    renderSimulator();
    showToast("Workout saved to the cloud database.", "success");
    await Promise.all([loadDashboard(), loadHistory()]);
  } catch (error) {
    startSimulationClock();
    setUploadState("error", "Save failed");
    showToast(error.message, "error");
  }
}

function bindEvents() {
  elements.navItems.forEach((item) => {
    item.addEventListener("click", () => switchView(item.dataset.view));
  });

  document.addEventListener("click", (event) => {
    const navigationButton = event.target.closest("[data-go-to]");
    if (navigationButton) switchView(navigationButton.dataset.goTo);

    const workoutButton = event.target.closest("[data-session-id]");
    if (workoutButton) openWorkout(workoutButton.dataset.sessionId);
  });

  document.querySelector("#refresh-dashboard").addEventListener("click", loadDashboard);
  document.querySelector("#refresh-history").addEventListener("click", loadHistory);
  elements.simStart.addEventListener("click", () => startSimulation(false));
  elements.simAuto.addEventListener("click", toggleAutomaticDemo);
  elements.simAddRep.addEventListener("click", addRep);
  elements.simSkip.addEventListener("click", skipExercise);
  elements.simFinish.addEventListener("click", () => finishSimulation(true));
  elements.simBpm.addEventListener("input", () => {
    state.simulator.bpm = Number(elements.simBpm.value);
    renderSimulator();
  });
  elements.simBpm.addEventListener("change", () => sendSimulatorUpdate());

  window.addEventListener("hashchange", () => switchView(location.hash.slice(1), false));
}

function initialize() {
  cacheElements();
  bindEvents();
  renderSimulator();

  if (state.simulator.status === "active" && state.simulator.startedAt) {
    state.simulator.elapsedSeconds = Math.floor((Date.now() - state.simulator.startedAt) / 1_000);
    startSimulationClock();
    setUploadState("synced", "Session restored");
  } else if (state.simulator.status === "finished") {
    setUploadState("synced", "Workout saved");
  }

  switchView(location.hash.slice(1) || "dashboard", false);
  state.dashboardTimer = setInterval(loadDashboard, dashboardPollMs);
}

initialize();
