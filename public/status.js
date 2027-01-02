// Public status page loader. Renders only the safe fields the
// getPublicStatus action returns; textContent everywhere, no HTML
// injection surface. Polls every 60 seconds while visible
// (reaudit 12) so an open status tab cannot show hour-old state.
// A failed poll marks the last known values stale and the snapshot
// age keeps ticking (reaudit 14), so old values never read as
// current.
(function () {
  function set(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value == null || value === "" ? "Unknown" : String(value);
  }
  function age(sec) {
    if (sec == null || !(sec >= 0)) return "Unknown";
    sec = Math.floor(sec);
    if (sec < 60) return sec + (sec === 1 ? " second" : " seconds");
    if (sec < 3600) {
      var m = Math.floor(sec / 60);
      return m + (m === 1 ? " minute" : " minutes");
    }
    return Math.floor(sec / 3600) + " h " + Math.floor((sec % 3600) / 60) + " min";
  }
  function fmtTime(iso) {
    if (!iso) return "Unknown";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "Unknown";
    try {
      return d.toLocaleString(undefined, {
        dateStyle: "medium", timeStyle: "long",
      });
    } catch (e) {
      return d.toLocaleString();
    }
  }
  function clock(ms) {
    try {
      return new Date(ms).toLocaleTimeString(undefined, {
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      });
    } catch (e) {
      return new Date(ms).toLocaleTimeString();
    }
  }
  // Last successful check: receipt time plus the snapshot age the
  // server reported then, so the displayed age can tick honestly
  // between polls and after a failed poll.
  var lastGoodAt = null;
  var lastAgeSec = null;
  var lastFailedAt = null;
  function renderChecked() {
    var el = document.getElementById("checked");
    if (!el) return;
    if (lastFailedAt && lastGoodAt) {
      el.textContent = "Latest check failed at " + clock(lastFailedAt)
        + ". Showing last known values from " + clock(lastGoodAt)
        + ", which may be stale.";
    } else if (lastFailedAt) {
      el.textContent = "Latest check failed at " + clock(lastFailedAt)
        + ". No successful check yet in this tab.";
    } else if (lastGoodAt) {
      el.textContent = "Last checked " + clock(lastGoodAt) + ".";
    } else {
      el.textContent = "";
    }
  }
  function tickAge() {
    if (lastGoodAt == null || lastAgeSec == null) return;
    var elapsed = Math.max(0, (Date.now() - lastGoodAt) / 1000);
    set("age", age(lastAgeSec + elapsed));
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
    lastGoodAt = Date.now();
    lastAgeSec = typeof r.snapshotAgeSec === "number" ? r.snapshotAgeSec : null;
    lastFailedAt = null;
    set("state", r.state);
    set("last", fmtTime(r.lastSuccessAt));
    tickAge();
    set("next", fmtTime(r.nextExpectedRefreshAt));
    set("tracked", typeof r.launchesTracked === "number"
      ? r.launchesTracked.toLocaleString() : r.launchesTracked);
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
    renderChecked();
  }).catch(function () {
    if (seq !== loadSeq) return;
    lastFailedAt = Date.now();
    set("state", "Status unavailable");
    tickAge();
    renderChecked();
  });
  }
  load();
  setInterval(function () {
    if (!document.hidden) load();
  }, 60000);
  setInterval(tickAge, 15000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) { tickAge(); load(); }
  });
})();
