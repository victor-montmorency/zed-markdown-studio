"use strict";
// Loaded before the editor: shows and records any error that stops it starting.
(function () {
  var reported = 0;
  function report(message) {
    var status = document.getElementById("status");
    if (status) {
      status.textContent = "Error: " + message.split("\n")[0];
      status.title = message;
    }
    if (reported++ > 5) return;
    var token = new URLSearchParams(location.search).get("token");
    fetch("/s/" + token + "/log", { method: "POST", body: String(message).slice(0, 4000) }).catch(function () {});
  }
  addEventListener(
    "error",
    function (event) {
      var target = event.target;
      if (target && target !== window && (target.src || target.href)) {
        report("could not load " + (target.src || target.href).replace(/\/s\/[0-9a-f]+\//, "/s/…/"));
      } else {
        var error = event.error;
        report((error && (error.stack || error.message)) || event.message || "unknown error");
      }
    },
    true,
  );
  addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    report(String((reason && (reason.stack || reason.message)) || reason));
  });
  setTimeout(function () {
    var status = document.getElementById("status");
    if (status && status.textContent === "Connecting…") report("the editor did not start within 15 seconds; last step: " + (window.startupStage || "loading scripts") + " (" + navigator.userAgent + ")");
  }, 15000);
})();
