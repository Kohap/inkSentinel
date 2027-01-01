// Public status page loader. Renders only the safe fields the
// getPublicStatus action returns; textContent everywhere, no HTML
// injection surface. Polls every 60 seconds while visible
// (reaudit 12) so an open status tab cannot show hour-old state.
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
  function fmtTime(iso) {
    if (!iso) return "Unknown";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "Unknown";
    try {
      return d.toLocaleString(undefined, {
        dateStyle: "medium", timeStyle: "medium",
      });
    } catch (e) {
      return d.toLocaleString();
    }
  }
  // Poll sequence guard (reaudit 13): overlapping polls (interval,
  // visibility return) must not let an older, slower response land
  // after a newer one and rewind the displayed state.
  var loadSeq = 0;
  function load() {
  var seq = ++loadSeq;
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
    if (seq !== loadSeq) return;
    var r = body && body.result;
    if (!r || !r.services) throw new Error("no result");
    set("state", r.state);
    set("last", fmtTime(r.lastSuccessAt));
    set("age", age(r.snapshotAgeSec));
    set("next", fmtTime(r.nextExpectedRefreshAt));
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
    if (seq !== loadSeq) return;
    set("state", "Status unavailable");
  });
  }
  load();
  setInterval(function () {
    if (!document.hidden) load();
  }, 60000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) load();
  });
})();
