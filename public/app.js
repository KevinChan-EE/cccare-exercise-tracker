import { api, UnauthorizedError } from "./api.js";

const dashboardPollMs = 2_000;
// Removes simulator data saved by earlier versions of the dashboard.
localStorage.removeItem("cccare-simulator-state-v1");

const state = {
  currentView: "dashboard",
  dashboardTimer: null,
  dashboardLoading: false,
  historyLoading: false,
  staff: null,
};

const elements = {};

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

  elements.loginForm = document.querySelector("#login-form");
  elements.loginUsername = document.querySelector("#login-username");
  elements.loginPassword = document.querySelector("#login-password");
  elements.loginError = document.querySelector("#login-error");
  elements.loginSubmit = document.querySelector("#login-submit");
  elements.staffName = document.querySelector("#staff-name");
  elements.logoutButton = document.querySelector("#logout-button");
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
    skipped: "Skipped",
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

/* ---------- Staff sign-in ---------- */

function showSignedIn(staff) {
  state.staff = staff;
  document.body.dataset.auth = "signed-in";
  elements.staffName.textContent = staff.displayName || staff.username;
  elements.staffName.title = `Signed in as ${staff.username}`;

  switchView(location.hash.slice(1) || "dashboard", false);
  clearInterval(state.dashboardTimer);
  state.dashboardTimer = setInterval(() => {
    if (state.currentView === "dashboard") loadDashboard();
  }, dashboardPollMs);
}

function showSignedOut(message = "") {
  state.staff = null;
  clearInterval(state.dashboardTimer);
  state.dashboardTimer = null;
  if (elements.dialog.open) elements.dialog.close();

  // Clear patient data from the page so it is not left behind after sign-out.
  elements.deviceGrid.innerHTML = "";
  elements.historyBody.innerHTML = "";
  elements.dialogContent.innerHTML = "";

  document.body.dataset.auth = "signed-out";
  elements.loginPassword.value = "";
  setLoginError(message);
  elements.loginUsername.focus();
}

function setLoginError(message) {
  elements.loginError.textContent = message;
  elements.loginError.hidden = !message;
}

// Returns true when the error was a lost session and has been handled.
function handleAuthError(error) {
  if (error instanceof UnauthorizedError) {
    if (state.staff) showSignedOut(error.message);
    return true;
  }
  return false;
}

async function handleLogin(event) {
  event.preventDefault();
  const username = elements.loginUsername.value.trim();
  const password = elements.loginPassword.value;
  if (!username || !password) {
    setLoginError("Enter your username and password.");
    return;
  }

  elements.loginSubmit.disabled = true;
  elements.loginSubmit.textContent = "Signing in…";
  setLoginError("");
  try {
    const { staff } = await api.login(username, password);
    elements.loginPassword.value = "";
    showSignedIn(staff);
  } catch (error) {
    setLoginError(error.message);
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
    // The cookie is cleared server-side; still return to the login screen locally.
  }
  showSignedOut();
}

/* ---------- Views ---------- */

function switchView(view, updateHash = true) {
  const validView = ["dashboard", "history"].includes(view) ? view : "dashboard";
  state.currentView = validView;

  elements.views.forEach((element) => {
    element.classList.toggle("active", element.id === `view-${validView}`);
  });
  elements.navItems.forEach((item) => {
    const active = item.dataset.view === validView;
    item.classList.toggle("active", active);
    item.setAttribute("aria-current", active ? "page" : "false");
  });

  if (updateHash || location.hash.slice(1) !== validView) {
    history.replaceState(null, "", `#${validView}`);
  }
  if (validView === "dashboard") loadDashboard();
  if (validView === "history") loadHistory();
}

async function loadDashboard() {
  if (state.dashboardLoading || !state.staff) return;
  state.dashboardLoading = true;

  try {
    const data = await api.getDashboard();
    renderDashboard(data);
    setConnection("online", "Cloud connected");
  } catch (error) {
    if (handleAuthError(error)) return;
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
          <h3>${escapeHtml(device.participantName || "Participant")}</h3>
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
  if (state.historyLoading || !state.staff) return;
  state.historyLoading = true;

  try {
    const data = await api.getWorkouts();
    renderHistory(data.workouts || []);
    setConnection("online", "Cloud connected");
  } catch (error) {
    if (handleAuthError(error)) return;
    setConnection("offline", "Cloud unavailable");
    showToast(error.message, "error");
  } finally {
    state.historyLoading = false;
  }
}

const trashIcon =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3" /></svg>';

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
        <td>
          <div class="row-actions">
            <button class="row-button" type="button" data-session-id="${escapeHtml(workout.id)}" aria-label="View workout details">→</button>
            <button class="row-button danger" type="button"
              data-delete-session-id="${escapeHtml(workout.id)}"
              data-participant="${escapeHtml(workout.participantName)}"
              data-started-at="${escapeHtml(workout.startedAt)}"
              aria-label="Delete workout session" title="Delete session">${trashIcon}</button>
          </div>
        </td>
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
      </div>
      <div class="dialog-actions">
        <button class="button button-danger" type="button"
          data-delete-session-id="${escapeHtml(workout.id)}"
          data-participant="${escapeHtml(workout.participantName)}"
          data-started-at="${escapeHtml(workout.startedAt)}">Delete session</button>
      </div>`;
    elements.dialog.showModal();
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  }
}

async function deleteWorkout(button) {
  const { deleteSessionId: sessionId, participant, startedAt } = button.dataset;
  const confirmed = window.confirm(
    `Delete the workout session for ${participant} from ${formatDate(startedAt)}?\n\n` +
      "This permanently removes the session and its exercise results.",
  );
  if (!confirmed) return;

  button.disabled = true;
  try {
    await api.deleteWorkout(sessionId);
    if (elements.dialog.open) elements.dialog.close();
    showToast(`Deleted ${participant}'s workout session.`, "success");
    await Promise.all([loadHistory(), loadDashboard()]);
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

function bindEvents() {
  elements.navItems.forEach((item) => {
    item.addEventListener("click", () => switchView(item.dataset.view));
  });

  document.addEventListener("click", (event) => {
    const deleteButton = event.target.closest("[data-delete-session-id]");
    if (deleteButton) {
      deleteWorkout(deleteButton);
      return;
    }

    const workoutButton = event.target.closest("[data-session-id]");
    if (workoutButton) openWorkout(workoutButton.dataset.sessionId);
  });

  document.querySelector("#refresh-dashboard").addEventListener("click", loadDashboard);
  document.querySelector("#refresh-history").addEventListener("click", loadHistory);
  elements.loginForm.addEventListener("submit", handleLogin);
  elements.logoutButton.addEventListener("click", handleLogout);

  window.addEventListener("hashchange", () => {
    if (state.staff) switchView(location.hash.slice(1), false);
  });
}

async function initialize() {
  cacheElements();
  bindEvents();

  try {
    const { staff } = await api.getCurrentStaff();
    showSignedIn(staff);
  } catch (error) {
    showSignedOut(error instanceof UnauthorizedError ? "" : error.message);
  }
}

initialize();
