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
  patientId: null,
  plan: [],
};

// Exercises the tracker already knows, with how it counts each one.
const KNOWN_EXERCISES = {
  "squats": "single",
  "bicep curls": "double",
  "shoulder press": "double",
};
const MAX_PLAN_EXERCISES = 6;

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

  elements.patientsBody = document.querySelector("#patients-body");
  elements.patientsEmpty = document.querySelector("#patients-empty");
  elements.patientTitle = document.querySelector("#patient-title");
  elements.patientSubtitle = document.querySelector("#patient-subtitle");
  elements.planRows = document.querySelector("#plan-rows");
  elements.planStatus = document.querySelector("#plan-status");
  elements.planError = document.querySelector("#plan-error");
  elements.planAdd = document.querySelector("#plan-add");
  elements.planSave = document.querySelector("#plan-save");
  elements.planReset = document.querySelector("#plan-reset");
  elements.noteForm = document.querySelector("#note-form");
  elements.noteText = document.querySelector("#note-text");
  elements.notesList = document.querySelector("#notes-list");
  elements.patientHistoryBody = document.querySelector("#patient-history-body");
  elements.patientHistoryEmpty = document.querySelector("#patient-history-empty");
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
  elements.patientsBody.innerHTML = "";
  elements.planRows.innerHTML = "";
  elements.notesList.innerHTML = "";
  elements.patientHistoryBody.innerHTML = "";
  state.patientId = null;
  state.plan = [];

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

// Views are "dashboard", "history", "patients", or "patient/<id>".
function switchView(view, updateHash = true) {
  const [base, rawId] = String(view || "").split("/");
  const patientId = rawId ? decodeURIComponent(rawId) : "";
  let validView = ["dashboard", "history", "patients", "patient"].includes(base) ? base : "dashboard";
  if (validView === "patient" && !patientId) validView = "patients";
  state.currentView = validView;

  elements.views.forEach((element) => {
    element.classList.toggle("active", element.id === `view-${validView}`);
  });
  const navView = validView === "patient" ? "patients" : validView;
  elements.navItems.forEach((item) => {
    const active = item.dataset.view === navView;
    item.classList.toggle("active", active);
    item.setAttribute("aria-current", active ? "page" : "false");
  });

  const hash = validView === "patient" ? `patient/${encodeURIComponent(patientId)}` : validView;
  if (updateHash || location.hash.slice(1) !== hash) {
    history.replaceState(null, "", `#${hash}`);
  }
  if (validView === "dashboard") loadDashboard();
  if (validView === "history") loadHistory();
  if (validView === "patients") loadPatients();
  if (validView === "patient") loadPatient(patientId);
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
    await Promise.all([
      loadHistory(),
      loadDashboard(),
      state.currentView === "patient" ? loadPatient(state.patientId) : null,
    ]);
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

/* ---------- Patients ---------- */

async function loadPatients() {
  if (!state.staff) return;
  try {
    const { patients } = await api.getPatients();
    renderPatients(patients);
    setConnection("online", "Cloud connected");
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  }
}

function renderPatients(patients) {
  elements.patientsEmpty.hidden = patients.length > 0;
  elements.patientsBody.closest(".table-wrap").hidden = patients.length === 0;
  elements.patientsBody.innerHTML = patients
    .map(
      (patient) => `
      <tr class="clickable-row" data-patient-id="${escapeHtml(patient.id)}">
        <td data-label="Patient">
          <strong>${escapeHtml(patient.displayName)}</strong>
          <small>${escapeHtml(patient.username)}</small>
        </td>
        <td data-label="Tracker">${patient.trackers.length ? escapeHtml(patient.trackers.join(", ")) : "–"}</td>
        <td data-label="Plan">${patient.customPlan ? "Custom" : "Default"}</td>
        <td data-label="Workouts">${escapeHtml(patient.workoutCount)}</td>
        <td data-label="Last workout">${patient.lastWorkoutAt ? escapeHtml(formatDate(patient.lastWorkoutAt)) : "–"}</td>
        <td><button class="row-button" type="button" data-patient-id="${escapeHtml(patient.id)}" aria-label="Open ${escapeHtml(patient.displayName)}">→</button></td>
      </tr>`,
    )
    .join("");
}

async function loadPatient(patientId) {
  if (!state.staff) return;
  if (state.patientId !== patientId) {
    state.patientId = patientId;
    elements.patientTitle.textContent = "Loading…";
    elements.patientSubtitle.textContent = "";
    elements.planRows.innerHTML = "";
    elements.notesList.innerHTML = "";
    elements.patientHistoryBody.innerHTML = "";
  }
  try {
    const data = await api.getPatient(patientId);
    if (state.patientId !== patientId) return;
    renderPatient(data);
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
    if (/not found/i.test(error.message)) switchView("patients");
  }
}

function renderPatient(data) {
  const { patient } = data;
  elements.patientTitle.textContent = patient.displayName;
  elements.patientSubtitle.textContent =
    `Username ${patient.username} · ${patient.trackers.length ? `Tracker ${patient.trackers.join(", ")}` : "No tracker assigned"}`;
  setPlan(data.plan, data.customPlan);
  renderNotes(data.notes);
  renderPatientHistory(data.workouts);
}

function setPlan(plan, custom) {
  state.plan = plan.map((exercise) => ({ ...exercise }));
  elements.planStatus.textContent = custom ? "Custom plan for this patient" : "Using the default plan";
  elements.planError.hidden = true;
  renderPlan();
}

function renderPlan() {
  elements.planRows.innerHTML = state.plan
    .map(
      (exercise, index) => `
      <div class="plan-row" data-index="${index}">
        <span class="plan-number">${index + 1}</span>
        <label class="plan-name">
          <span class="sr-only">Exercise ${index + 1} name</span>
          <input data-field="name" list="known-exercises" maxlength="20" value="${escapeHtml(exercise.name)}" placeholder="Exercise name" />
        </label>
        <div class="rep-stepper" role="group" aria-label="Reps for exercise ${index + 1}">
          <button class="step-button" type="button" data-step="-1" aria-label="Remove a rep">−</button>
          <input data-field="reps" type="number" min="1" max="100" inputmode="numeric" value="${escapeHtml(exercise.reps)}" aria-label="Reps" />
          <button class="step-button" type="button" data-step="1" aria-label="Add a rep">+</button>
          <span class="muted small">reps</span>
        </div>
        <label class="plan-style">
          <span class="sr-only">How the tracker counts exercise ${index + 1}</span>
          <select data-field="style">
            <option value="single" ${exercise.style === "single" ? "selected" : ""}>Count: 1 movement</option>
            <option value="double" ${exercise.style === "double" ? "selected" : ""}>Count: lift + lower</option>
          </select>
        </label>
        <div class="plan-row-actions">
          <button class="row-button" type="button" data-move="-1" aria-label="Move up" ${index === 0 ? "disabled" : ""}>↑</button>
          <button class="row-button" type="button" data-move="1" aria-label="Move down" ${index === state.plan.length - 1 ? "disabled" : ""}>↓</button>
          <button class="row-button danger" type="button" data-remove aria-label="Remove exercise" ${state.plan.length === 1 ? "disabled" : ""}>${trashIcon}</button>
        </div>
      </div>`,
    )
    .join("") +
    `<datalist id="known-exercises">${Object.keys(KNOWN_EXERCISES)
      .map((name) => `<option value="${escapeHtml(name.replace(/\b\w/g, (c) => c.toUpperCase()))}"></option>`)
      .join("")}</datalist>`;
  elements.planAdd.disabled = state.plan.length >= MAX_PLAN_EXERCISES;
}

function handlePlanInput(event) {
  const row = event.target.closest(".plan-row");
  if (!row) return;
  const exercise = state.plan[Number(row.dataset.index)];
  const field = event.target.dataset.field;
  if (field === "name") {
    exercise.name = event.target.value;
    // Picking a known exercise also sets how the tracker counts it.
    const known = KNOWN_EXERCISES[event.target.value.trim().toLowerCase()];
    if (known && exercise.style !== known) {
      exercise.style = known;
      row.querySelector('[data-field="style"]').value = known;
    }
  } else if (field === "reps") {
    exercise.reps = Number(event.target.value);
  } else if (field === "style") {
    exercise.style = event.target.value;
  }
}

function handlePlanClick(event) {
  const row = event.target.closest(".plan-row");
  if (!row) return;
  const index = Number(row.dataset.index);
  const stepButton = event.target.closest("[data-step]");
  const moveButton = event.target.closest("[data-move]");

  if (stepButton) {
    const exercise = state.plan[index];
    exercise.reps = Math.min(100, Math.max(1, (Number(exercise.reps) || 0) + Number(stepButton.dataset.step)));
    row.querySelector('[data-field="reps"]').value = exercise.reps;
  } else if (moveButton) {
    const target = index + Number(moveButton.dataset.move);
    if (target < 0 || target >= state.plan.length) return;
    [state.plan[index], state.plan[target]] = [state.plan[target], state.plan[index]];
    renderPlan();
  } else if (event.target.closest("[data-remove]") && state.plan.length > 1) {
    state.plan.splice(index, 1);
    renderPlan();
  }
}

function addPlanExercise() {
  if (state.plan.length >= MAX_PLAN_EXERCISES) return;
  state.plan.push({ name: "", reps: 10, style: "single" });
  renderPlan();
  elements.planRows.querySelector(".plan-row:last-of-type input")?.focus();
}

async function savePlan() {
  const exercises = state.plan.map((exercise) => ({
    name: exercise.name.trim(),
    reps: Number(exercise.reps),
    style: exercise.style,
  }));
  elements.planSave.disabled = true;
  elements.planError.hidden = true;
  try {
    const result = await api.savePlan(state.patientId, exercises);
    setPlan(result.plan, result.customPlan);
    showToast("Plan saved. It applies the next time the patient presses Start.", "success");
  } catch (error) {
    if (handleAuthError(error)) return;
    elements.planError.textContent = error.message;
    elements.planError.hidden = false;
  } finally {
    elements.planSave.disabled = false;
  }
}

async function resetPlan() {
  if (!window.confirm("Replace this patient's plan with the default plan?")) return;
  try {
    const result = await api.resetPlan(state.patientId);
    setPlan(result.plan, result.customPlan);
    showToast("This patient now uses the default plan.", "success");
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  }
}

function renderNotes(notes) {
  elements.notesList.innerHTML = notes.length
    ? notes
        .map(
          (note) => `
          <article class="note">
            <p>${escapeHtml(note.body)}</p>
            <div class="note-meta">
              <span>${escapeHtml(note.staffName || "Former staff member")} · ${escapeHtml(formatDate(note.createdAt))}</span>
              <button class="text-button danger-text" type="button" data-delete-note-id="${escapeHtml(note.id)}">Delete</button>
            </div>
          </article>`,
        )
        .join("")
    : '<p class="muted small">No notes yet.</p>';
}

async function addNote(event) {
  event.preventDefault();
  const body = elements.noteText.value.trim();
  if (!body) return;
  const button = elements.noteForm.querySelector("button");
  button.disabled = true;
  try {
    const { notes } = await api.addNote(state.patientId, body);
    elements.noteText.value = "";
    renderNotes(notes);
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  } finally {
    button.disabled = false;
  }
}

async function deleteNote(noteId) {
  if (!window.confirm("Delete this note?")) return;
  try {
    const { notes } = await api.deleteNote(state.patientId, noteId);
    renderNotes(notes);
  } catch (error) {
    if (handleAuthError(error)) return;
    showToast(error.message, "error");
  }
}

function renderPatientHistory(workouts) {
  elements.patientHistoryEmpty.hidden = workouts.length > 0;
  elements.patientHistoryBody.closest(".table-wrap").hidden = workouts.length === 0;
  elements.patientHistoryBody.innerHTML = workouts
    .map(
      (workout) => `
      <tr>
        <td data-label="Date">${escapeHtml(formatDate(workout.startedAt))}</td>
        <td data-label="Status"><span class="history-status ${escapeHtml(workout.status)}">${escapeHtml(statusLabel(workout.status))}</span></td>
        <td data-label="Reps"><span class="reps-cell"><strong>${escapeHtml(workout.totalReps)}</strong> / ${escapeHtml(workout.targetReps)}</span></td>
        <td data-label="Duration">${formatDuration(workout.durationSeconds)}</td>
        <td data-label="Avg. BPM">${workout.averageBpm ?? "–"}</td>
        <td><button class="row-button" type="button" data-session-id="${escapeHtml(workout.id)}" aria-label="View workout details">→</button></td>
      </tr>`,
    )
    .join("");
}

function bindEvents() {
  elements.navItems.forEach((item) => {
    item.addEventListener("click", () => switchView(item.dataset.view));
  });

  document.addEventListener("click", (event) => {
    const noteButton = event.target.closest("[data-delete-note-id]");
    if (noteButton) {
      deleteNote(noteButton.dataset.deleteNoteId);
      return;
    }

    const patientTarget = event.target.closest("[data-patient-id]");
    if (patientTarget) {
      switchView(`patient/${encodeURIComponent(patientTarget.dataset.patientId)}`);
      return;
    }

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
  document.querySelector("#refresh-patients").addEventListener("click", loadPatients);
  document.querySelector("#back-to-patients").addEventListener("click", () => switchView("patients"));
  elements.planRows.addEventListener("input", handlePlanInput);
  elements.planRows.addEventListener("change", handlePlanInput);
  elements.planRows.addEventListener("click", handlePlanClick);
  elements.planAdd.addEventListener("click", addPlanExercise);
  elements.planSave.addEventListener("click", savePlan);
  elements.planReset.addEventListener("click", resetPlan);
  elements.noteForm.addEventListener("submit", addNote);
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
