// Light / dark theme, shared by the staff and patient pages. Loaded in <head>
// so the saved theme is applied before the page is drawn (no flash).
// The dark theme is the default; the choice is remembered on this device.
(() => {
  const KEY = "cccare-theme";
  const root = document.documentElement;

  const saved = () => {
    try {
      return localStorage.getItem(KEY) === "light" ? "light" : "dark";
    } catch {
      return "dark"; // storage can be blocked
    }
  };

  const apply = (theme) => {
    root.dataset.theme = theme;
    for (const button of document.querySelectorAll("[data-theme-toggle]")) {
      const next = theme === "light" ? "dark" : "light";
      button.setAttribute("aria-label", `Switch to ${next} mode`);
      button.title = `Switch to ${next} mode`;
    }
  };

  apply(saved());

  document.addEventListener("DOMContentLoaded", () => {
    apply(root.dataset.theme === "light" ? "light" : "dark");
    for (const button of document.querySelectorAll("[data-theme-toggle]")) {
      button.addEventListener("click", () => {
        const next = root.dataset.theme === "light" ? "dark" : "light";
        try {
          localStorage.setItem(KEY, next);
        } catch {
          // Not remembered, but still switches for this visit.
        }
        apply(next);
      });
    }
  });

  // Keep other open tabs in step.
  window.addEventListener("storage", (event) => {
    if (event.key === KEY) apply(saved());
  });
})();
