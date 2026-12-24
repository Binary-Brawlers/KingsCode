// Runs before the first paint, so a saved dark theme never flashes light. Light is the default, as
// on kingscode.dev.
document.documentElement.dataset.theme =
  localStorage.getItem("kingscode-stats-theme") === "dark" ? "dark" : "light";
