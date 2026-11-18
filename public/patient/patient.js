import { request, UnauthorizedError } from "/api.js";

const STATUS_POLL_MS = 1_000;

const api = {
  login: (username, password) =>
    request("/patient/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  logout: () => request("/patient/auth/logout", { method: "POST" }),
  me: () => request("/patient/auth/me", { method: "GET" }),
  status: () => request("/patient/status", { method: "GET" }),
  workouts: () => request("/patient/workouts?limit=50", { method: "GET" }),
  command: (command, deviceId) =>
    request("/patient/commands", { method: "POST", body: JSON.stringify({ command, deviceId }) }),
};

const state = {
  patient: null,
  timer: null,
  statusLoading: false,
  sending: new Set(),
  liveStates: new Map(),
  workouts: [],
  trackerHtml: "",
  shownSeconds: new Map(),
};

const $ = (selector) => document.querySelector(selector);
const elements = {};

function cacheElements() {
  Object.assign(elements, {
    loginForm: $("#login-form"),
    loginUsername: $("#login-username"),
    loginPassword: $("#login-password"),
    loginError: $("#login-error"),
    loginSubmit: $("#login-submit"),
    patientName: $("#patient-name"),
    greeting: $("#greeting"),
    logoutButton: $("#logout-button"),
    trackerList: $("#tracker-list"),
    noTracker: $("#no-tracker"),
    historyBody: $("#history-body"),
    historyEmpty: $("#history-empty"),
    dialog: $("#workout-dialog"),
    dialogContent: $("#workout-dialog-content"),
    toast: $("#toast"),
  });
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
  const safe = Math.max(0, Number(totalSeconds) || 0);
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(Math.floor(safe % 60)).padStart(2, "0")}`;
}

function formatDate(value) {
  if (!value) return "In progress";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  }).format(date);
}

function statusLabel(status) {
  return { active: "In progress", completed: "Completed", ended_early: "Ended early", skipped: "Skipped" }[status] || status;
}

let toastTimer;
function showToast(message, type = "info") {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.className = `toast visible ${type}`;
  toastTimer = setTimeout(() => { elements.toast.className = "toast"; }, 3_500);
}

/* ---------- Sign-in ---------- */

function showSignedIn(patient) {
  state.patient = patient;
  document.body.dataset.auth = "signed-in";
  const name = patient.displayName || patient.username;
  elements.patientName.textContent = name;
  elements.greeting.textContent = `Hi, ${name.split(" ")[0]}`;

  loadStatus();
  loadHistory();
  clearInterval(state.timer);
  state.timer = setInterval(loadStatus, STATUS_POLL_MS);
}

function showSignedOut(message = "") {
  state.patient = null;
  clearInterval(state.timer);
  state.timer = null;
  state.liveStates.clear();
  state.shownSeconds.clear();
  state.workouts = [];
  if (elements.dialog.open) elements.dialog.close();
  elements.trackerList.innerHTML = "";
  state.trackerHtml = "";
  elements.historyBody.innerHTML = "";
  elements.dialogContent.innerHTML = "";

  document.body.dataset.auth = "signed-out";
  elements.loginPassword.value = "";
  elements.loginError.textContent = message;
  elements.loginError.hidden = !message;
  elements.loginUsername.focus();
}

function handleAuthError(error) {
  if (error instanceof UnauthorizedError) {
    if (state.patient) showSignedOut(error.message);
    return true;
  }
  return false;
}

async function handleLogin(event) {
  event.preventDefault();
  const username = elements.loginUsername.value.trim();
  const password = elements.loginPassword.value;
  if (!username || !password) {
    elements.loginError.textContent = "Enter your username and password.";
    elements.loginError.hidden = false;
    return;
  }

  elements.loginSubmit.disabled = true;
  elements.loginSubmit.textContent = "Signing in…";
  elements.loginError.hidden = true;
  try {
    const { patient } = await api.login(username, password);
    elements.loginPassword.value = "";
    showSignedIn(patient);
  } catch (error) {
    elements.loginError.textContent = error.message;
    elements.loginError.hidden = false;
    elements.loginPassword.select();
  } finally {
    elements.loginSubmit.disabled = false;
    elements.loginSubmit.textContent = "Sign in";
  }
}

async function handleLogout() {
  try {
    await api.logout();
  } catch {
    // The page still returns to the sign-in screen.
  }
  showSignedOut();
}

/* ---------- Live tracker ---------- */

async function loadStatus() {
  if (state.statusLoading || !state.patient) return;
  state.statusLoading = true;
  try {
    const { trackers, serverTime } = await api.status();
    renderTrackers(trackers, serverTime);

    // Refresh history when a workout finishes, so it shows up straight away.
    for (const tracker of trackers) {
      const liveState = tracker.live?.state ?? "ready";
      const previous = state.liveStates.get(tracker.deviceId);
      if (previous === "active" && liveState !== "active") loadHistory();
      state.liveStates.set(tracker.deviceId, liveState);
    }
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  } finally {
    state.statusLoading = false;
  }
}

const COMMAND_TEXT = { start: "Start", skip: "Skip", end: "End" };

function commandFeedback(command) {
  if (!command || Date.now() - Date.parse(command.createdAt) > 120_000) return { text: "", kind: "" };
  const name = COMMAND_TEXT[command.command] ?? command.command;
  switch (command.status) {
    case "pending":
    case "sent":
      return { text: `${name} sent. Waiting for your tracker…`, kind: "" };
    case "done":
      return { text: `${name}: ${command.message || "done"}`, kind: "done" };
    case "failed":
      return { text: `${name} did not work: ${command.message || "the tracker refused it"}`, kind: "failed" };
    case "expired":
      return { text: `${name} timed out. Your tracker did not respond within a minute.`, kind: "failed" };
    default:
      return { text: "", kind: "" };
  }
}

// The tracker reports its time every couple of seconds, so the page counts on
// from the last report. It never goes backwards and stops after 10 seconds
// without a report.
function displayedSeconds(live, serverTime) {
  const sinceReport = Date.parse(serverTime) - Date.parse(live.updatedAt);
  const extra = Number.isFinite(sinceReport) ? Math.min(Math.max(sinceReport, 0), 10_000) : 0;
  const seconds = live.elapsedSeconds + Math.floor(extra / 1000);
  const previous = state.shownSeconds.get(live.sessionId) ?? 0;
  const shown = Math.max(previous, seconds);
  state.shownSeconds.set(live.sessionId, shown);
  return shown;
}

function trackerCard(tracker, serverTime) {
  const live = tracker.live;
  const liveState = live?.state ?? "ready";
  const active = liveState === "active";
  const finished = liveState === "finished";
  // Another patient is working out on this shared tracker.
  const inUse = liveState === "in_use";
  const sending = state.sending.has(tracker.deviceId);
  const waiting = ["pending", "sent"].includes(tracker.lastCommand?.status);
  const busy = sending || waiting || !tracker.online || inUse;

  const percentage = active && live.targetReps
    ? Math.min(100, Math.round((live.currentReps / live.targetReps) * 100))
    : finished ? 100 : 0;
  const exercise = inUse
    ? "Tracker in use"
    : active ? live.exerciseName || "Getting ready" : finished ? "Workout finished" : "Ready when you are";
  const message = inUse
    ? "Someone else is using this tracker. You can start when their workout ends."
    : active
      ? live.message || "Keep going!"
      : finished ? "Well done. Press Start for another workout." : "Press Start to begin your workout.";
  const feedback = commandFeedback(tracker.lastCommand);
  const deviceId = escapeHtml(tracker.deviceId);

  return `
    <article class="panel device-card patient-card ${tracker.online ? escapeHtml(inUse ? "ready" : liveState) : "offline"}">
      <div class="device-card-top">
        <div class="device-identity">
          <h3>${escapeHtml(tracker.deviceName)}</h3>
          <p>${tracker.online ? "Connected" : tracker.lastSeenAt ? `Last connected ${escapeHtml(formatDate(tracker.lastSeenAt))}` : "Never connected"}</p>
        </div>
        <span class="device-state ${tracker.online ? "" : "offline"}"><i></i>${tracker.online ? "Online" : "Tracker offline"}</span>
      </div>

      <div class="current-exercise">
        <span>${active ? "Current exercise" : "Status"}</span>
        <strong>${escapeHtml(exercise)}</strong>
        <p>${escapeHtml(message)}</p>
      </div>

      <div class="live-numbers">
        <div><strong>${active ? escapeHtml(live.currentReps) : "–"}</strong><span>of ${active ? escapeHtml(live.targetReps) : "–"} reps</span></div>
        <div><strong>${active && live.bpm ? escapeHtml(live.bpm) : "–"}</strong><span>heart rate (BPM)</span></div>
        <div><strong>${active ? formatDuration(displayedSeconds(live, serverTime)) : finished ? formatDuration(live.elapsedSeconds) : "00:00"}</strong><span>time</span></div>
      </div>

      <div class="card-progress"><i style="width:${percentage}%"></i></div>

      <div class="patient-controls">
        <button class="button button-primary start-button" type="button" data-command="start" data-device-id="${deviceId}"
          ${busy || active ? "disabled" : ""}>${finished ? "Start new workout" : "Start workout"}</button>
        <button class="button button-secondary" type="button" data-command="skip" data-device-id="${deviceId}"
          ${busy || !active ? "disabled" : ""}>Skip exercise</button>
        <button class="button button-danger" type="button" data-command="end" data-device-id="${deviceId}"
          ${busy || !active ? "disabled" : ""}>End workout</button>
      </div>

      ${tracker.online ? "" : `<p class="offline-help">Your tracker is not connected. Check that it is switched on and that the laptop bridge is running, then wait a few seconds.</p>`}
      <p class="command-feedback ${feedback.kind}">${escapeHtml(feedback.text)}</p>
    </article>`;
}

function renderTrackers(trackers, serverTime) {
  elements.noTracker.hidden = trackers.length > 0;
  elements.trackerList.hidden = trackers.length === 0;
  const html = trackers.map((tracker) => trackerCard(tracker, serverTime)).join("");
  // Redrawing only on change keeps keyboard focus on the buttons.
  if (html !== state.trackerHtml) {
    elements.trackerList.innerHTML = html;
    state.trackerHtml = html;
  }
}

async function sendCommand(button) {
  const { command, deviceId } = button.dataset;

  state.sending.add(deviceId);
  button.disabled = true;
  try {
    await api.command(command, deviceId);
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  } finally {
    state.sending.delete(deviceId);
    loadStatus();
  }
}

/* ---------- History ---------- */

async function loadHistory() {
  if (!state.patient) return;
  try {
    const { workouts } = await api.workouts();
    state.workouts = workouts;
    renderHistory(workouts);
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  }
}

function renderHistory(workouts) {
  elements.historyEmpty.hidden = workouts.length > 0;
  elements.historyBody.closest(".table-wrap").hidden = workouts.length === 0;
  elements.historyBody.innerHTML = workouts
    .map(
      (workout) => `
      <tr>
        <td data-label="Date">${escapeHtml(formatDate(workout.startedAt))}</td>
        <td data-label="Status"><span class="history-status ${escapeHtml(workout.status)}">${escapeHtml(statusLabel(workout.status))}</span></td>
        <td data-label="Reps"><span><strong>${escapeHtml(workout.totalReps)}</strong> / ${escapeHtml(workout.targetReps)}</span></td>
        <td data-label="Duration">${formatDuration(workout.durationSeconds)}</td>
        <td data-label="Avg. BPM">${workout.averageBpm ?? "–"}</td>
        <td><button class="row-button" type="button" data-workout-id="${escapeHtml(workout.id)}" aria-label="View workout details">→</button></td>
      </tr>`,
    )
    .join("");
}

function openWorkout(id) {
  const workout = state.workouts.find((item) => item.id === id);
  if (!workout) return;

  elements.dialogContent.innerHTML = `
    <p class="eyebrow">Workout details</p>
    <h2>${escapeHtml(formatDate(workout.startedAt))}</h2>
    <p class="dialog-subtitle">${escapeHtml(workout.deviceName)}</p>
    <div class="dialog-metrics">
      <div><strong>${escapeHtml(workout.totalReps)}/${escapeHtml(workout.targetReps)}</strong><span>Total reps</span></div>
      <div><strong>${formatDuration(workout.durationSeconds)}</strong><span>Duration</span></div>
      <div><strong>${workout.averageBpm ?? "–"}</strong><span>Avg. BPM</span></div>
    </div>
    <span class="history-status ${escapeHtml(workout.status)}">${escapeHtml(statusLabel(workout.status))}</span>
    <h3>Exercises</h3>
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
          : '<p class="muted">No exercise results were saved for this workout.</p>'
      }
    </div>`;
  elements.dialog.showModal();
}

/* ---------- Start-up ---------- */

function bindEvents() {
  elements.loginForm.addEventListener("submit", handleLogin);
  elements.logoutButton.addEventListener("click", handleLogout);
  $("#refresh-history").addEventListener("click", loadHistory);

  document.addEventListener("click", (event) => {
    const commandButton = event.target.closest("[data-command]");
    if (commandButton && !commandButton.disabled) {
      sendCommand(commandButton);
      return;
    }
    const workoutButton = event.target.closest("[data-workout-id]");
    if (workoutButton) openWorkout(workoutButton.dataset.workoutId);
  });
}

async function initialize() {
  cacheElements();
  bindEvents();
  try {
    const { patient } = await api.me();
    showSignedIn(patient);
  } catch (error) {
    showSignedOut(error instanceof UnauthorizedError ? "" : error.message);
  }
}

initialize();
