import { request, UnauthorizedError } from "/api.js";

const STATUS_POLL_MS = 1_000;

const api = {
  login: (username, password) =>
    request("/patient/auth/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  logout: () => request("/patient/auth/logout", { method: "POST" }),
  me: () => request("/patient/auth/me", { method: "GET" }),
  plan: () => request("/patient/plan", { method: "GET" }),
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
  // Full-screen live count: which tracker it shows, and the last reps shown
  // (to make the number pop when a rep is counted).
  bigViewDevice: null,
  bigViewReps: null,
  lastTrackers: [],
  lastServerTime: null,
  // Voice: whether it is on, and what has already been said for the current
  // workout, so each rep and message is spoken once.
  voice: { enabled: false, sessionId: null, exerciseIndex: null, reps: 0, message: "" },
};

const VOICE_KEY = "cccare-patient-voice";
const voiceSupported = "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;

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
    connectionStatus: $("#connection-status"),
    planList: $("#plan-list"),
    planStatus: $("#plan-status"),
    refreshPlan: $("#refresh-plan"),
    historyBody: $("#history-body"),
    historyEmpty: $("#history-empty"),
    dialog: $("#workout-dialog"),
    dialogContent: $("#workout-dialog-content"),
    toast: $("#toast"),
    bigView: $("#big-view"),
    bigExercise: $("#big-exercise"),
    bigTime: $("#big-time"),
    bigClose: $("#big-close"),
    bigReps: $("#big-reps"),
    bigTarget: $("#big-target"),
    bigBpm: $("#big-bpm"),
    bigStart: $("#big-start"),
    bigSkip: $("#big-skip"),
    bigEnd: $("#big-end"),
    bigProgress: $("#big-progress"),
    voiceToggle: $("#voice-toggle"),
    bigVoice: $("#big-voice"),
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

  loadPlan();
  loadStatus();
  loadHistory();
  clearInterval(state.timer);
  state.timer = setInterval(loadStatus, STATUS_POLL_MS);
}

function showSignedOut(message = "") {
  closeBigView();
  if (voiceSupported) window.speechSynthesis.cancel();
  Object.assign(state.voice, { sessionId: null, exerciseIndex: null, reps: 0, message: "" });
  state.lastTrackers = [];
  state.patient = null;
  clearInterval(state.timer);
  state.timer = null;
  state.liveStates.clear();
  state.sending.clear();
  state.shownSeconds.clear();
  state.workouts = [];
  elements.planList.replaceChildren();
  elements.planStatus.textContent = "";
  elements.refreshPlan.disabled = false;
  elements.connectionStatus.hidden = true;
  elements.connectionStatus.textContent = "";
  elements.patientName.textContent = "";
  elements.greeting.textContent = "Your workout";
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

/* ---------- Assigned plan ---------- */

async function loadPlan() {
  const patient = state.patient;
  if (!patient || elements.refreshPlan.disabled) return;
  elements.refreshPlan.disabled = true;
  elements.planStatus.textContent = "Loading your exercise plan…";
  elements.planList.replaceChildren();
  try {
    const { plan } = await api.plan();
    if (state.patient !== patient) return;
    for (const exercise of plan) {
      const item = document.createElement("li");
      const name = document.createElement("strong");
      name.textContent = exercise.name;
      const target = document.createElement("span");
      target.textContent = `${exercise.reps} reps`;
      item.append(name, target);
      elements.planList.append(item);
    }
    elements.planStatus.textContent = plan.length ? "" : "No exercises are assigned yet.";
  } catch (error) {
    if (state.patient !== patient || handleAuthError(error)) return;
    elements.planStatus.textContent = "Could not load your plan. Select Refresh plan to try again.";
  } finally {
    if (state.patient === patient) elements.refreshPlan.disabled = false;
  }
}

/* ---------- Live tracker ---------- */

async function loadStatus() {
  if (state.statusLoading || !state.patient) return;
  const patient = state.patient;
  state.statusLoading = true;
  try {
    const { trackers, serverTime } = await api.status();
    if (state.patient !== patient) return;
    elements.connectionStatus.hidden = true;
    renderTrackers(trackers, serverTime);

    // Refresh history when a workout finishes, so it shows up straight away.
    for (const tracker of trackers) {
      const liveState = tracker.live?.state ?? "ready";
      const previous = state.liveStates.get(tracker.deviceId);
      if (previous === "active" && liveState !== "active") loadHistory();
      state.liveStates.set(tracker.deviceId, liveState);
    }
  } catch (error) {
    if (state.patient !== patient || handleAuthError(error)) return;
    elements.connectionStatus.textContent = "Could not refresh tracker status. Workout controls are paused until the connection returns.";
    elements.connectionStatus.hidden = false;
    elements.trackerList.querySelectorAll("[data-command]").forEach((button) => { button.disabled = true; });
    elements.bigView.querySelectorAll("[data-command]").forEach((button) => { button.disabled = true; });
    state.trackerHtml = "";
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

// Shared by the tracker card and the full-screen view.
function trackerFlags(tracker) {
  const live = tracker.live;
  const liveState = live?.state ?? "ready";
  const active = liveState === "active";
  const finished = liveState === "finished";
  // Another patient is working out on this shared tracker.
  const inUse = liveState === "in_use";
  const sending = state.sending.has(tracker.deviceId);
  const waiting = ["pending", "sent"].includes(tracker.lastCommand?.status);
  const busy = sending || waiting || !tracker.online || inUse;
  return { live, liveState, active, finished, inUse, busy };
}

function trackerCard(tracker, serverTime) {
  const { live, liveState, active, finished, inUse, busy } = trackerFlags(tracker);

  const percentage = active && live.targetReps
    ? Math.min(100, Math.round((live.currentReps / live.targetReps) * 100))
    : 0;
  const exercise = inUse
    ? "Tracker in use"
    : active ? live.exerciseName || "Getting ready" : finished ? "Workout finished" : "Ready when you are";
  const message = inUse
    ? "Someone else is using this tracker. You can start when their workout ends."
    : active
      ? live.message || "Keep going!"
      : finished ? "Check your recorded reps in Past workouts." : "Press Start to begin your workout.";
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

      <div class="live-numbers" data-big-view="${deviceId}" role="button" tabindex="0"
        aria-label="Show the live rep count full screen" title="Show the live rep count full screen">
        <div><strong>${active ? escapeHtml(live.currentReps) : "–"}</strong><span>of ${active ? escapeHtml(live.targetReps) : "–"} reps</span></div>
        <div><strong>${active && live.bpm ? escapeHtml(live.bpm) : "–"}</strong><span>estimated BPM</span></div>
        <div><strong>${active ? formatDuration(displayedSeconds(live, serverTime)) : finished ? formatDuration(live.elapsedSeconds) : "00:00"}</strong><span>time</span></div>
      </div>

      <div class="card-progress"><i style="width:${percentage}%"></i></div>
      <button class="text-button big-view-link" type="button" data-big-view="${deviceId}">⤢ Show the count full screen</button>

      <div class="patient-controls">
        <button class="button button-primary start-button" type="button" data-command="start" data-device-id="${deviceId}"
          ${busy || active ? "disabled" : ""}>${finished ? "Start new workout" : "Start workout"}</button>
        <button class="button button-secondary" type="button" data-command="skip" data-device-id="${deviceId}"
          ${busy || !active ? "disabled" : ""}>Skip exercise</button>
        <button class="button button-danger" type="button" data-command="end" data-device-id="${deviceId}"
          ${busy || !active ? "disabled" : ""}>End workout</button>
      </div>

      ${tracker.online ? "" : `<p class="offline-help">Your tracker is not connected. Check that it is switched on, then ask your CCCARE team for help if it stays offline.</p>`}
      <p class="command-feedback ${feedback.kind}">${escapeHtml(feedback.text)}</p>
    </article>`;
}

function renderTrackers(trackers, serverTime) {
  elements.noTracker.hidden = trackers.length > 0;
  elements.trackerList.hidden = trackers.length === 0;
  const html = trackers.map((tracker) => trackerCard(tracker, serverTime)).join("");
  // Update only on change and keep keyboard focus on the equivalent control.
  if (html !== state.trackerHtml) {
    const focused = document.activeElement;
    const command = elements.trackerList.contains(focused) ? focused.dataset.command : null;
    const deviceId = command ? focused.dataset.deviceId : null;
    elements.trackerList.innerHTML = html;
    if (command) {
      const replacement = [...elements.trackerList.querySelectorAll("[data-command]")]
        .find((button) => button.dataset.command === command && button.dataset.deviceId === deviceId);
      if (replacement && !replacement.disabled) replacement.focus({ preventScroll: true });
    }
    state.trackerHtml = html;
  }
  state.lastTrackers = trackers;
  state.lastServerTime = serverTime;
  renderBigView(trackers, serverTime);
  updateVoice(trackers);
}

/* ---------- Voice ---------- */

function loadVoicePreference() {
  try {
    state.voice.enabled = voiceSupported && localStorage.getItem(VOICE_KEY) === "on";
  } catch {
    // Storage can be blocked; voice then starts off.
  }
  updateVoiceButtons();
}

function setVoice(enabled) {
  state.voice.enabled = voiceSupported && enabled;
  try {
    localStorage.setItem(VOICE_KEY, state.voice.enabled ? "on" : "off");
  } catch {
    // Not remembered, but still works for this visit.
  }
  if (voiceSupported) window.speechSynthesis.cancel();
  // Saying something straight away confirms the speaker works. Browsers also
  // only allow speech after a click, and this runs from one.
  speak("Voice on.");
  updateVoiceButtons();
}

function updateVoiceButtons() {
  const on = state.voice.enabled;
  elements.voiceToggle.hidden = !voiceSupported;
  elements.bigVoice.hidden = !voiceSupported;
  // Drawn icons follow the theme's text colour; emoji speakers draw in a fixed
  // grey that disappears on the light theme.
  const icon = `<svg viewBox="0 0 24 24" class="voice-icon" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" />${
    on ? '<path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" />' : '<path d="m16.5 9.5 4.5 5m0-5-4.5 5" />'
  }</svg>`;
  elements.voiceToggle.innerHTML = `${icon}<span>${on ? "Voice on" : "Voice off"}</span>`;
  elements.bigVoice.innerHTML = icon;
  elements.bigVoice.setAttribute("aria-label", on ? "Turn voice off" : "Turn voice on");
  for (const button of [elements.voiceToggle, elements.bigVoice]) {
    button.setAttribute("aria-pressed", String(on));
    button.classList.toggle("on", on);
  }
}

function speak(text, { interrupt = false } = {}) {
  if (!state.voice.enabled || !voiceSupported) return;
  const clean = String(text ?? "").trim();
  if (!clean || clean.length > 200) return;
  // A new rep number cuts off whatever is still being said so the count keeps up.
  if (interrupt) window.speechSynthesis.cancel();
  window.speechSynthesis.resume(); // Chrome can be left paused
  window.speechSynthesis.speak(new SpeechSynthesisUtterance(clean));
}

// Says each new rep and each new coaching message from the tracker
// ("Next exercise: ...", "Halfway done", "Workout complete") once. What has
// been said is tracked even while voice is off, so turning it on does not
// replay old messages.
function updateVoice(trackers) {
  const voice = state.voice;
  const tracker = trackers.find((item) => item.live?.mine && item.live.sessionId);
  if (!tracker) {
    voice.sessionId = null;
    return;
  }
  const live = tracker.live;
  const reps = Number(live.currentReps) || 0;
  const message = live.message || "";

  if (live.sessionId !== voice.sessionId) {
    // A workout seen for the first time: greet it if it is running, but stay
    // quiet about one that finished before the page was opened.
    Object.assign(voice, { sessionId: live.sessionId, exerciseIndex: live.exerciseIndex, reps, message });
    if (live.state === "active") speak(message);
    return;
  }
  if (live.exerciseIndex !== voice.exerciseIndex) {
    voice.exerciseIndex = live.exerciseIndex;
    voice.reps = 0;
  }
  if (live.state === "active" && reps > voice.reps) speak(String(reps), { interrupt: true });
  voice.reps = reps;
  if (message && message !== voice.message) speak(message);
  voice.message = message;
}

/* ---------- Full-screen live count ---------- */

function openBigView(deviceId) {
  state.bigViewDevice = deviceId;
  state.bigViewReps = null;
  elements.bigView.hidden = false;
  document.body.classList.add("big-view-open");
  // Real full screen suits a projector. Some browsers (iPhone Safari) do not
  // allow it, and the view still covers the whole page there.
  try {
    document.documentElement.requestFullscreen?.()?.catch(() => {});
  } catch {
    // Not supported.
  }
  renderBigView(state.lastTrackers, state.lastServerTime);
  elements.bigClose.focus();
}

function closeBigView() {
  if (!state.bigViewDevice) return;
  const deviceId = state.bigViewDevice;
  state.bigViewDevice = null;
  state.bigViewReps = null;
  elements.bigView.hidden = true;
  document.body.classList.remove("big-view-open");
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  // Return keyboard focus to the box that opened it.
  elements.trackerList.querySelector(`.live-numbers[data-big-view="${CSS.escape(deviceId)}"]`)?.focus({ preventScroll: true });
}

function renderBigView(trackers, serverTime) {
  if (!state.bigViewDevice) return;
  const tracker = trackers.find((item) => item.deviceId === state.bigViewDevice);
  if (!tracker) {
    closeBigView();
    return;
  }
  const { live, active, finished, inUse, busy } = trackerFlags(tracker);
  const viewState = !tracker.online ? "offline" : inUse ? "in_use" : active ? "active" : finished ? "finished" : "ready";
  elements.bigView.dataset.state = viewState;

  elements.bigExercise.textContent = {
    offline: "",
    in_use: "Tracker in use",
    active: active ? live.exerciseName || "Getting ready" : "",
    finished: "Workout finished",
    ready: "Ready when you are",
  }[viewState];
  elements.bigTime.textContent = active
    ? formatDuration(displayedSeconds(live, serverTime))
    : finished ? formatDuration(live.elapsedSeconds) : "00:00";

  const reps = active ? Number(live.currentReps) || 0 : null;
  elements.bigReps.textContent = active ? String(reps) : finished ? "Done!" : "0";
  elements.bigReps.classList.toggle("word", !active && finished);
  // Pop the number each time a rep is counted.
  if (active && state.bigViewReps !== null && reps > state.bigViewReps) {
    elements.bigReps.classList.remove("bump");
    void elements.bigReps.offsetWidth;
    elements.bigReps.classList.add("bump");
  }
  state.bigViewReps = reps;

  elements.bigTarget.textContent = {
    offline: "Turn on the tracker to start",
    in_use: "Someone else is using it",
    active: active ? `of ${live.targetReps} reps` : "",
    finished: "Great work!",
    ready: "Press Start to begin",
  }[viewState];
  elements.bigBpm.textContent = active && live.bpm ? String(live.bpm) : "–";
  elements.bigProgress.style.width =
    `${active && live.targetReps ? Math.min(100, Math.round((reps / live.targetReps) * 100)) : 0}%`;

  // Start when idle; Skip and End during a workout.
  elements.bigStart.hidden = active;
  elements.bigSkip.hidden = !active;
  elements.bigEnd.hidden = !active;
  elements.bigStart.textContent = finished ? "Start new workout" : "Start workout";
  for (const button of [elements.bigStart, elements.bigSkip, elements.bigEnd]) {
    button.dataset.deviceId = tracker.deviceId;
    button.disabled = busy;
  }
}

async function sendCommand(button) {
  const { command, deviceId } = button.dataset;
  const patient = state.patient;
  if (!patient || state.sending.has(deviceId) || !elements.connectionStatus.hidden) return;

  state.sending.add(deviceId);
  button.disabled = true;
  try {
    await api.command(command, deviceId);
  } catch (error) {
    if (state.patient !== patient || handleAuthError(error)) return;
    showToast(error.message, "error");
  } finally {
    if (state.patient === patient) {
      state.sending.delete(deviceId);
      state.trackerHtml = "";
      loadStatus();
    }
  }
}

/* ---------- History ---------- */

async function loadHistory() {
  const patient = state.patient;
  if (!patient) return;
  try {
    const { workouts } = await api.workouts();
    if (state.patient !== patient) return;
    state.workouts = workouts;
    renderHistory(workouts);
  } catch (error) {
    if (state.patient !== patient || handleAuthError(error)) return;
    showToast(error.message, "error");
  }
}

function repSummary(workout) {
  const exercises = workout.exercises ?? [];
  if (!exercises.length || workout.status === "active") return "";
  const short = exercises.filter((exercise) => exercise.actualReps < exercise.targetReps).length;
  return short ? `${short} of ${exercises.length} exercises below target` : "All saved exercise targets reached";
}

function renderHistory(workouts) {
  elements.historyEmpty.hidden = workouts.length > 0;
  elements.historyBody.closest(".table-wrap").hidden = workouts.length === 0;
  elements.historyBody.innerHTML = workouts
    .map(
      (workout) => `
      <tr>
        <td data-label="Date">${escapeHtml(formatDate(workout.startedAt))}</td>
        <td data-label="Status"><span class="history-status ${escapeHtml(workout.status)}">${escapeHtml(workout.status === "completed" ? "Session finished" : statusLabel(workout.status))}</span></td>
        <td data-label="Reps"><span><strong>${escapeHtml(workout.totalReps)}</strong> / ${escapeHtml(workout.targetReps)}</span><small>${escapeHtml(repSummary(workout))}</small></td>
        <td data-label="Duration">${formatDuration(workout.durationSeconds)}</td>
        <td data-label="Avg. BPM">${escapeHtml(workout.averageBpm ?? "–")}</td>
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
      <div><strong>${escapeHtml(workout.averageBpm ?? "–")}</strong><span>Est. avg. BPM</span></div>
    </div>
    <span class="history-status ${escapeHtml(workout.status)}">${escapeHtml(workout.status === "completed" ? "Session finished" : statusLabel(workout.status))}</span>
    <p>${escapeHtml(repSummary(workout))}</p>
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
  elements.refreshPlan.addEventListener("click", loadPlan);

  document.addEventListener("click", (event) => {
    const commandButton = event.target.closest("[data-command]");
    if (commandButton && !commandButton.disabled) {
      sendCommand(commandButton);
      return;
    }
    const bigViewTarget = event.target.closest("[data-big-view]");
    if (bigViewTarget) {
      openBigView(bigViewTarget.dataset.bigView);
      return;
    }
    const workoutButton = event.target.closest("[data-workout-id]");
    if (workoutButton) openWorkout(workoutButton.dataset.workoutId);
  });

  elements.bigClose.addEventListener("click", closeBigView);
  elements.voiceToggle.addEventListener("click", () => setVoice(!state.voice.enabled));
  elements.bigVoice.addEventListener("click", () => setVoice(!state.voice.enabled));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.bigViewDevice) {
      closeBigView();
      return;
    }
    // The live numbers box acts as a button for keyboard users too.
    const box = event.target.closest?.(".live-numbers[data-big-view]");
    if (box && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      openBigView(box.dataset.bigView);
    }
  });
  // Leaving browser full screen (for example with Esc) also closes the view.
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && state.bigViewDevice) closeBigView();
  });
}

async function initialize() {
  cacheElements();
  bindEvents();
  loadVoicePreference();
  try {
    const { patient } = await api.me();
    showSignedIn(patient);
  } catch (error) {
    showSignedOut(error instanceof UnauthorizedError ? "" : error.message);
  }
}

initialize();
