const API_ROOT = "/api/v1";

export class UnauthorizedError extends Error {}

export async function request(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(`${API_ROOT}${path}`, {
      ...options,
      credentials: "same-origin",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...options.headers,
      },
    });

    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      throw new UnauthorizedError(data.error || "Please sign in to continue.");
    }
    if (!response.ok) {
      throw new Error(data.error || `Request failed with status ${response.status}.`);
    }
    return data;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("The server took too long to respond.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export const api = {
  login(username, password) {
    return request("/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
  },

  logout() {
    return request("/auth/logout", { method: "POST" });
  },

  getCurrentStaff() {
    return request("/auth/me", { method: "GET" });
  },

  getDashboard() {
    return request("/dashboard", { method: "GET" });
  },

  getWorkouts(limit = 50) {
    return request(`/workouts?limit=${encodeURIComponent(limit)}`, { method: "GET" });
  },

  getWorkout(id) {
    return request(`/workouts/${encodeURIComponent(id)}`, { method: "GET" });
  },

  deleteWorkout(id) {
    return request(`/workouts/${encodeURIComponent(id)}`, { method: "DELETE" });
  },

  getPatients() {
    return request("/patients", { method: "GET" });
  },

  getPatient(id) {
    return request(`/patients/${encodeURIComponent(id)}`, { method: "GET" });
  },

  savePlan(id, exercises) {
    return request(`/patients/${encodeURIComponent(id)}/plan`, {
      method: "PUT",
      body: JSON.stringify({ exercises }),
    });
  },

  resetPlan(id) {
    return request(`/patients/${encodeURIComponent(id)}/plan`, {
      method: "PUT",
      body: JSON.stringify({ reset: true }),
    });
  },

  addNote(id, body) {
    return request(`/patients/${encodeURIComponent(id)}/notes`, {
      method: "POST",
      body: JSON.stringify({ body }),
    });
  },

  deleteNote(id, noteId) {
    return request(`/patients/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`, {
      method: "DELETE",
    });
  },
};
