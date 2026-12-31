// Public status page loader. Renders only the safe fields the
// getPublicStatus action returns; textContent everywhere, no HTML
// injection surface.
(function () {
  function set(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value == null || value === "" ? "Unknown" : String(value);
  }
  function age(sec) {
    if (sec == null || !(sec >= 0)) return "Unknown";
    sec = Math.floor(sec);
    if (sec < 60) return sec + " seconds";
    if (sec < 3600) return Math.floor(sec / 60) + " minutes";
    return Math.floor(sec / 3600) + " h " + Math.floor((sec % 3600) / 60) + " min";
  }
  // AbortSignal.timeout is missing on older Safari; fall back to
  // AbortController + setTimeout so the page never sticks on
  // "Checking" (reaudit 9).
  var signal;
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    signal = AbortSignal.timeout(10000);
  } else if (typeof AbortController !== "undefined") {
    var controller = new AbortController();
    signal = controller.signal;
    setTimeout(function () { controller.abort(); }, 10000);
  }
  fetch("/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "getPublicStatus", args: {} }),
    signal: signal,
  }).then(function (res) { return res.json(); }).then(function (body) {
    var r = body && body.result;
    if (!r || !r.services) throw new Error("no result");
    set("state", r.state);
    set("last", r.lastSuccessAt);
    set("age", age(r.snapshotAgeSec));
    set("next", r.nextExpectedRefreshAt);
    set("tracked", r.launchesTracked);
    var svc = function (k) { return (r.services[k] || {}).state; };
    set("scanner", svc("scanner"));
    set("hookit", svc("hookit") && r.services.hookit.basis
      ? svc("hookit") + " (" + r.services.hookit.basis + ")" : svc("hookit"));
    set("database", svc("database"));
    set("indexer", svc("indexer"));
    set("pro", svc("pro"));
    var q = document.getElementById("quarantine");
    if (q) q.textContent = r.quarantined
      ? "A suspicious refresh candidate was quarantined and not published. The last verified snapshot keeps serving."
      : "No quarantined refresh candidate.";
  }).catch(function () {
    set("state", "Status unavailable");
  });
})();
