const API_ROOT = "/api/v1";

async function request(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(`${API_ROOT}${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...options.headers,
      },
    });

    const data = await response.json().catch(() => ({}));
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
  getDashboard() {
    return request("/dashboard", { method: "GET" });
  },

  getWorkouts(limit = 50) {
    return request(`/workouts?limit=${encodeURIComponent(limit)}`, { method: "GET" });
  },

  getWorkout(id) {
    return request(`/workouts/${encodeURIComponent(id)}`, { method: "GET" });
  },

  startWorkout(payload) {
    return request("/workouts/start", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  updateWorkout(payload) {
    return request("/workouts/update", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  completeWorkout(payload) {
    return request("/workouts/complete", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
};
