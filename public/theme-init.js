// Theme before first paint: saved choice wins, else system preference.
// External file, not inline: the production CSP is script-src 'self',
// which blocks inline scripts and silently lost dark mode on reload.
try {
  var saved = localStorage.getItem("inksentinel-theme");
  var theme = saved === "dark" || saved === "light"
    ? saved
    : (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = theme;
} catch (e) { document.documentElement.dataset.theme = "light"; }
