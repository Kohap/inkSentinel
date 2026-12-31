// Public status page loader. Renders only the safe fields the
// getPublicStatus action returns; textContent everywhere, no HTML
// injection surface.
(function () {
  function set(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value == null || value === "" ? "Unknown" : String(value);
  }
  function age(sec) {
    if (sec == null) return "Unknown";
    if (sec < 60) return sec + " seconds";
    if (sec < 3600) return Math.floor(sec / 60) + " minutes";
    return Math.floor(sec / 3600) + " h " + Math.floor((sec % 3600) / 60) + " min";
  }
  fetch("/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "getPublicStatus", args: {} }),
    signal: AbortSignal.timeout(10000),
  }).then(function (res) { return res.json(); }).then(function (body) {
    var r = body && body.result;
    if (!r || !r.services) throw new Error("no result");
    set("state", r.state);
    set("last", r.lastSuccessAt);
    set("age", age(r.snapshotAgeSec));
    set("next", r.nextExpectedRefreshAt);
    set("tracked", r.launchesTracked);
    set("scanner", r.services.scanner.state);
    set("hookit", r.services.hookit.state + " (" + r.services.hookit.basis + ")");
    set("database", r.services.database.state);
    set("indexer", r.services.indexer.state);
    set("pro", r.services.pro.state);
    var q = document.getElementById("quarantine");
    if (q) q.textContent = r.quarantined
      ? "A suspicious refresh candidate was quarantined and not published. The last verified snapshot keeps serving."
      : "No quarantined refresh candidate.";
  }).catch(function () {
    set("state", "Status unavailable");
  });
})();
