(function () {
  "use strict";

  document.addEventListener("DOMContentLoaded", function () {
    var routeTitle = document.getElementById("route-title");
    var stopsList = document.getElementById("stops-list");
    var stopsSubtitle = document.getElementById("stops-subtitle");
    var loadingCard = document.getElementById("stops-loading");
    var emptyCard = document.getElementById("stops-empty");
    var errorBox = document.getElementById("stops-error");
    var retryButton = document.getElementById("retry-stops-btn");
    var forwardButton = document.getElementById("forward-btn");
    var returnButton = document.getElementById("return-btn");

    var userId = TransitPulseStorage.getUserId();
    var prewarmedGps = null;

    function haversineKmClient(lat1, lon1, lat2, lon2) {
      var r = 6371.0;
      var toRad = Math.PI / 180.0;
      var dLat = (lat2 - lat1) * toRad;
      var dLon = (lon2 - lon1) * toRad;
      var a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad)
        * Math.sin(dLon / 2) * Math.sin(dLon / 2);
      return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
    }

    function stopDistanceKm(coords, stop) {
      if (!coords || !stop) return NaN;
      var sLat = Number(stop.latitude);
      var sLon = Number(stop.longitude);
      if (!isFinite(sLat) || !isFinite(sLon)) return NaN;
      return haversineKmClient(coords.latitude, coords.longitude, sLat, sLon);
    }

    function warmGpsIfGranted() {
      if (!navigator.geolocation || !navigator.permissions || !navigator.permissions.query) return;
      try {
        navigator.permissions.query({ name: "geolocation" }).then(function (perm) {
          if (!perm || perm.state !== "granted") return;
          navigator.geolocation.getCurrentPosition(
            function (pos) {
              if (pos && pos.coords && isFinite(pos.coords.latitude) && isFinite(pos.coords.longitude)) {
                prewarmedGps = {
                  coords: { latitude: pos.coords.latitude, longitude: pos.coords.longitude },
                  accuracy: isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
                  capturedAt: Date.now()
                };
              }
            },
            function () {},
            { enableHighAccuracy: false, timeout: 8000, maximumAge: 30000 }
          );
        }).catch(function () {});
      } catch (e) {}
    }

    function requestPosition(options, guardMs) {
      return new Promise(function (resolve) {
        var done = false;
        var timer = window.setTimeout(function () {
          if (!done) {
            done = true;
            resolve({ coords: null, accuracy: null, code: 3 });
          }
        }, guardMs);
        try {
          navigator.geolocation.getCurrentPosition(
            function (pos) {
              if (done) return;
              done = true;
              window.clearTimeout(timer);
              if (pos && pos.coords && isFinite(pos.coords.latitude) && isFinite(pos.coords.longitude)) {
                resolve({
                  coords: { latitude: pos.coords.latitude, longitude: pos.coords.longitude },
                  accuracy: isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
                  code: 0
                });
              } else {
                resolve({ coords: null, accuracy: null, code: 2 });
              }
            },
            function (err) {
              if (done) return;
              done = true;
              window.clearTimeout(timer);
              resolve({ coords: null, accuracy: null, code: err && err.code ? err.code : 2 });
            },
            options
          );
        } catch (e) {
          if (!done) {
            done = true;
            window.clearTimeout(timer);
            resolve({ coords: null, accuracy: null, code: 2 });
          }
        }
      });
    }

    function watchPositionWithBest(options, durationMs, stop) {
      return new Promise(function (resolve) {
        if (!navigator.geolocation || typeof navigator.geolocation.watchPosition !== "function") {
          requestPosition(options, durationMs + 1000).then(resolve);
          return;
        }
        var done = false;
        var watchId = null;
        var bestFix = null;
        var lastErrCode = 3;

        function finish(result) {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          if (watchId !== null) {
            try { navigator.geolocation.clearWatch(watchId); } catch (e) {}
          }
          resolve(result);
        }

        var timer = window.setTimeout(function () {
          if (bestFix) {
            finish(bestFix);
          } else {
            finish({ coords: null, accuracy: null, code: lastErrCode });
          }
        }, durationMs);

        try {
          watchId = navigator.geolocation.watchPosition(
            function (pos) {
              if (done) return;
              if (!pos || !pos.coords || !isFinite(pos.coords.latitude) || !isFinite(pos.coords.longitude)) return;
              var fix = {
                coords: { latitude: pos.coords.latitude, longitude: pos.coords.longitude },
                accuracy: isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
                code: 0
              };
              if (!bestFix) {
                bestFix = fix;
              } else if (fix.accuracy !== null && (bestFix.accuracy === null || fix.accuracy < bestFix.accuracy)) {
                bestFix = fix;
              }
              var fixDist = stopDistanceKm(fix.coords, stop);
              var crispGps = fix.accuracy !== null && fix.accuracy <= 100;
              var tightAcc = fix.accuracy !== null && fix.accuracy <= 350;
              var closeEnough = !isFinite(fixDist) || fixDist <= 2.5;
              if (crispGps || (tightAcc && closeEnough)) {
                finish(fix);
              }
            },
            function (err) {
              if (done) return;
              var errCode = err && err.code ? err.code : 2;
              lastErrCode = errCode;
              if (errCode === 1) {
                finish({ coords: null, accuracy: null, code: 1 });
              } else if (bestFix) {
                finish(bestFix);
              }
            },
            options
          );
        } catch (e) {
          finish(bestFix || { coords: null, accuracy: null, code: 2 });
        }
      });
    }

    async function captureOptionalGps(stop) {
      if (!navigator.geolocation) return { coords: null, reason: "unsupported" };
      if (prewarmedGps) {
        var ageMs = Date.now() - prewarmedGps.capturedAt;
        var preAccOk = prewarmedGps.accuracy !== null && isFinite(prewarmedGps.accuracy) && prewarmedGps.accuracy <= 500;
        var preDist = stopDistanceKm(prewarmedGps.coords, stop);
        var preInRange = !isFinite(preDist) || preDist <= 2.5;
        if (ageMs <= 20000 && preAccOk && preInRange) {
          return { coords: prewarmedGps.coords, reason: "verified" };
        }
        prewarmedGps = null;
      }

      var isGranted = false;
      try {
        if (navigator.permissions && navigator.permissions.query) {
          var perm = await navigator.permissions.query({ name: "geolocation" });
          if (perm && perm.state === "denied") return { coords: null, reason: "denied" };
          if (perm && perm.state === "granted") isGranted = true;
        }
      } catch (e) {}

      var net = await requestPosition(
        { enableHighAccuracy: false, timeout: 9000, maximumAge: 30000 },
        isGranted ? 9500 : 90000
      );
      if (net.code === 1) return { coords: null, reason: "denied" };

      if (net.coords) {
        var netDist = stopDistanceKm(net.coords, stop);
        var isCoarse = net.accuracy === null || !isFinite(net.accuracy) || net.accuracy > 600;
        var isFarFromStop = isFinite(netDist) && netDist > 2.5;
        if (!isCoarse && !isFarFromStop) {
          prewarmedGps = { coords: net.coords, accuracy: net.accuracy, capturedAt: Date.now() };
          return { coords: net.coords, reason: "verified" };
        }
      }

      var gps = await watchPositionWithBest(
        { enableHighAccuracy: true, timeout: 16000, maximumAge: 15000 },
        16000,
        stop
      );
      if (gps.coords) {
        prewarmedGps = { coords: gps.coords, accuracy: gps.accuracy, capturedAt: Date.now() };
        return { coords: gps.coords, reason: "verified" };
      }
      if (net.coords) {
        return { coords: net.coords, reason: "verified" };
      }
      if (gps.code !== 1) {
        var cached = await requestPosition(
          { enableHighAccuracy: false, timeout: 4000, maximumAge: 300000 },
          4500
        );
        if (cached.coords) {
          prewarmedGps = { coords: cached.coords, accuracy: cached.accuracy, capturedAt: Date.now() };
          return { coords: cached.coords, reason: "verified" };
        }
      }
      var reason = gps.code === 1 ? "denied" : gps.code === 3 ? "timeout" : "unavailable";
      return { coords: null, reason: reason };
    }

    var qrBanner = document.getElementById("commuter-qr-banner");
    var qrCloseBtn = document.getElementById("commuter-qr-close-btn");
    var qrDismissBtn = document.getElementById("commuter-qr-dismiss-btn");
    var qrSignupLink = document.getElementById("commuter-qr-signup-link");

    if (qrBanner && !userId) {
      var isDismissed = sessionStorage.getItem("tp_dismiss_commuter_banner") === "1";
      if (!isDismissed) {
        qrBanner.classList.remove("is-hidden");
        if (qrSignupLink) {
          var returnPath = window.location.pathname.split("/").pop() + window.location.search;
          qrSignupLink.href = "register.html?mode=signup&return=" + encodeURIComponent(returnPath);
        }
      }
      function dismissQrBanner() {
        qrBanner.classList.add("is-hidden");
        try {
          sessionStorage.setItem("tp_dismiss_commuter_banner", "1");
        } catch (e) {}
      }
      if (qrCloseBtn) qrCloseBtn.addEventListener("click", dismissQrBanner);
      if (qrDismissBtn) qrDismissBtn.addEventListener("click", dismissQrBanner);
    }

    var params = new URLSearchParams(window.location.search);
    var routeId = params.get("route_id");
    var routeName = params.get("route_name");

    if (!routeId || !/^\d+$/.test(routeId)) {
      window.location.href = "routes.html";
      return;
    }

    routeTitle.textContent = routeName || "Route";

    var forwardLabel = "Forward";
    var returnLabel = "Return";
    if (routeName && routeName.indexOf("-") !== -1) {
      var parts = routeName.split("-");
      forwardLabel = "To " + parts[1].trim() + " →";
      returnLabel = "← To " + parts[0].trim();
    }
    forwardButton.textContent = forwardLabel;
    returnButton.textContent = returnLabel;

    forwardButton.classList.remove("is-active");
    returnButton.classList.remove("is-active");
    forwardButton.setAttribute("aria-pressed", "false");
    returnButton.setAttribute("aria-pressed", "false");

    var selectedDirection = null;
    var selectedStop = null;
    var stops = [];
    var sightingCooldownActive = false;
    var operators = [];
    var selectedOperatorId = null;
    var selectedCrowdLevel = null;
    var currentEtaStop = null;
    var preselectStopId = params.get("stop");
    if (preselectStopId && !/^\d+$/.test(preselectStopId)) preselectStopId = null;
    var confirmTripParam = params.get("confirm_trip") === "1";
    var showWaypoints = false;


    var tickTimer = null;
    var refetchTimer = null;
    var countdownStopId = null;
    var countdownEndAt = null;
    var REFETCH_MS = 45000;

    var COOLDOWN_KEY = "tp_sighting_cooldown_until";
    var cooldownTimer = null;

    function getCooldownSecondsLeft() {
      var until = parseInt(localStorage.getItem(COOLDOWN_KEY), 10);
      if (!until || isNaN(until)) return 0;
      var diff = Math.ceil((until - Date.now()) / 1000);
      return diff > 0 ? diff : 0;
    }

    function checkCooldown() {
      var left = getCooldownSecondsLeft();
      if (left > 0) {
        startCooldown(left);
      } else {
        localStorage.removeItem(COOLDOWN_KEY);
        sightingCooldownActive = false;
        var reportButtons = document.querySelectorAll(".report-button");
        reportButtons.forEach(function (btn) {
          btn.disabled = false;
          var card = btn.closest(".stop-card");
          var stopId = card ? card.dataset.routeStopId : null;
          var stopObj = stops.find(function (s) { return String(s.route_stop_id) === String(stopId); });
          btn.textContent = getReportButtonLabel(stopObj);
          btn.classList.remove("is-warning", "is-success");
        });
      }
    }

    function startCooldown(customSeconds) {
      if (customSeconds === undefined) {
        var until = Date.now() + (180 * 1000);
        localStorage.setItem(COOLDOWN_KEY, String(until));
      }
      sightingCooldownActive = true;

      window.clearInterval(cooldownTimer);

      function updateLabels() {
        var left = getCooldownSecondsLeft();
        var reportButtons = document.querySelectorAll(".report-button");

        if (left <= 0) {
          window.clearInterval(cooldownTimer);
          cooldownTimer = null;
          sightingCooldownActive = false;
          localStorage.removeItem(COOLDOWN_KEY);

          reportButtons.forEach(function (btn) {
            btn.disabled = false;
            var card = btn.closest(".stop-card");
            var stopId = card ? card.dataset.routeStopId : null;
            var stopObj = stops.find(function (s) { return String(s.route_stop_id) === String(stopId); });
            btn.textContent = getReportButtonLabel(stopObj);
            btn.classList.remove("is-warning", "is-success", "is-cooldown");
          });
          return;
        }

        sightingCooldownActive = true;
        reportButtons.forEach(function (btn) {
          btn.disabled = true;
          btn.textContent = "Reported • wait " + left + "s";
          btn.classList.add("is-cooldown");
        });
      }

      updateLabels();
      cooldownTimer = window.setInterval(updateLabels, 1000);
    }

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) {
        prewarmedGps = null;
        checkCooldown();
      }
    });
    window.addEventListener("pageshow", function () {
      prewarmedGps = null;
      checkCooldown();
    });

    function stopCountdown() {
      window.clearInterval(tickTimer);
      window.clearInterval(refetchTimer);
      tickTimer = null;
      refetchTimer = null;
      countdownStopId = null;
      countdownEndAt = null;
      document.querySelectorAll(".eta-value").forEach(function (v) {
        v.classList.remove("is-ticking", "is-arriving");
      });
    }

    function parseEta(eta) {
      if (!eta) return null;
      if (eta.is_arriving || eta.arriving_now) return { sec: 0, precise: true, is_arriving: true };
      var secs = Number(eta["eta seconds"] !== undefined ? eta["eta seconds"] : eta.eta_seconds);
      if (isFinite(secs)) {
        if (secs > 0) return { sec: secs, precise: true, is_arriving: false };
        if (secs <= 0 && secs >= -180) return { sec: 0, precise: true, is_arriving: true };
      }
      var mins = Number(eta["eta minutes"]);
      if (isFinite(mins)) {
        if (mins > 0) return { sec: mins * 60, precise: false, is_arriving: false };
        if (mins === 0) return { sec: 0, precise: false, is_arriving: true };
      }
      return null;
    }

    function formatRelativeAgo(mins) {
      if (mins === undefined || mins === null) return "";
      if (mins <= 0) return "just now";
      if (mins < 60) return mins + " min ago";
      var hrs = Math.floor(mins / 60);
      return hrs + (hrs === 1 ? " hr ago" : " hrs ago");
    }

    function getHeadwaySchedule(isOrigin) {
      var now = new Date();
      var utc = now.getTime() + (now.getTimezoneOffset() * 60000);
      var ist = new Date(utc + (3600000 * 5.5));
      var hour = ist.getHours() + ist.getMinutes() / 60.0;

      if (hour >= 6.0 && hour < 10.0) {
        return {
          headway: isOrigin ? 15 : 22,
          tier: "Peak morning",
          description: isOrigin ? "departures every ~15 min" : "corridor frequency ~22 min",
          isNight: false
        };
      } else if (hour >= 10.0 && hour < 12.0) {
        return {
          headway: 30,
          tier: "Midday",
          description: "departures every ~30 min",
          isNight: false
        };
      } else if (hour >= 12.0 && hour < 14.0) {
        return {
          headway: isOrigin ? 35 : 40,
          tier: "Afternoon slump",
          description: isOrigin ? "departures every 35-40 min" : "corridor frequency 35-40 min",
          isNight: false
        };
      } else if (hour >= 14.0 && hour < 18.0) {
        return {
          headway: isOrigin ? 25 : 30,
          tier: "Evening corridor",
          description: "departures every ~30 min",
          isNight: false
        };
      } else if (hour >= 18.0 && hour <= 20.0) {
        return {
          headway: isOrigin ? 35 : 40,
          tier: "Late evening",
          description: "final departures until 8:00 PM (last bus leaves 8:00 PM)",
          isNight: false
        };
      } else {
        return {
          headway: 0,
          tier: "Service Closed",
          description: "service ended for today (regular service runs 6:00 AM - 8:00 PM)",
          isNight: true
        };
      }
    }

    function getCorridorSlots() {
      var slots = [];
      for (var t = 6 * 60; t <= 10 * 60; t += 15) slots.push(t);
      for (var t = 10 * 60 + 30; t <= 12 * 60; t += 30) slots.push(t);
      for (var t = 12 * 60 + 35; t <= 14 * 60; t += 35) slots.push(t);
      for (var t = 14 * 60 + 30; t <= 18 * 60; t += 30) slots.push(t);
      for (var t = 18 * 60 + 40; t <= 20 * 60; t += 40) slots.push(t);
      return slots;
    }

    function formatClock12h(totalMinutes) {
      totalMinutes = totalMinutes % (24 * 60);
      var h = Math.floor(totalMinutes / 60);
      var m = totalMinutes % 60;
      var period = h < 12 ? "AM" : "PM";
      var h12 = h % 12 || 12;
      return h12 + ":" + (m < 10 ? "0" : "") + m + " " + period;
    }

    function getDepartureSlotsInfo() {
      var now = new Date();
      var utc = now.getTime() + (now.getTimezoneOffset() * 60000);
      var ist = new Date(utc + (3600000 * 5.5));
      var totalMins = ist.getHours() * 60 + ist.getMinutes();
      var slots = getCorridorSlots();

      if (totalMins > 20 * 60 || totalMins < 6 * 60) {
        var isBeforeMorning = totalMins < 6 * 60;
        var minsToMorning = isBeforeMorning ? (6 * 60 - totalMins) : (24 * 60 - totalMins + 6 * 60);
        return {
          currentSlotTime: isBeforeMorning ? "6:00 AM" : "NO BUS",
          currentSlotMinutes: isBeforeMorning ? minsToMorning : 0,
          upcomingSlots: [],
          previousSlotTime: "8:00 PM",
          isClosed: true,
          message: isBeforeMorning
            ? "Service starts at 6:00 AM · First bus in ~" + minsToMorning + " min"
            : "Last bus from depot departs by 8:00 PM"
        };
      }

      var upcoming = slots.filter(function (s) { return s >= totalMins; });
      if (upcoming.length === 0) {
        return {
          currentSlotTime: "NO BUS",
          currentSlotMinutes: 0,
          upcomingSlots: [],
          previousSlotTime: "8:00 PM",
          isClosed: true,
          message: "Last bus from depot departs by 8:00 PM"
        };
      }

      var currentSlot = upcoming[0];
      var nextSlots = upcoming.slice(1, 3);
      if (nextSlots.length === 0) nextSlots = [slots[0]];
      var prevSlots = slots.filter(function (s) { return s < totalMins; });
      var prevSlot = prevSlots.length > 0 ? prevSlots[prevSlots.length - 1] : null;

      return {
        currentSlotTime: formatClock12h(currentSlot),
        currentSlotMinutes: Math.max(0, currentSlot - totalMins),
        upcomingSlots: nextSlots.map(formatClock12h),
        previousSlotTime: prevSlot !== null ? formatClock12h(prevSlot) : null,
        isClosed: false
      };
    }

    function getPrimaryStops() {
      var primary = stops.filter(function (s) { return !s.is_waypoint; });
      return primary.length > 0 ? primary : stops;
    }

    function getStopRole(stop) {
      if (!stop) return "intermediate";
      if (stop.is_waypoint) return "waypoint";
      var primary = getPrimaryStops();
      if (!primary || primary.length < 2 || !selectedDirection) return "intermediate";
      var trunkPrimary = primary.filter(function (s) { return !s.branch_group; });
      var firstStop = trunkPrimary.length > 0 ? trunkPrimary[0] : primary[0];
      var lastStop = primary[primary.length - 1];
      var stopId = String(stop.route_stop_id);
      var isBranch = Boolean(stop.branch_group);
      var name = (stop.name || "").toLowerCase();

      if (selectedDirection === "return") {
        if (isBranch || stopId === String(lastStop.route_stop_id) || name.indexOf("delhi") !== -1 || name.indexOf("anand vihar") !== -1 || name.indexOf("kaushambi") !== -1) {
          if (stopId !== String(firstStop.route_stop_id)) return "start_terminus";
        }
        if (stopId === String(firstStop.route_stop_id) || name.indexOf("hapur") !== -1) {
          if (!isBranch && stopId !== String(lastStop.route_stop_id)) return "final_terminus";
        }
      } else if (selectedDirection === "forward") {
        if (stopId === String(firstStop.route_stop_id) || name.indexOf("hapur") !== -1) {
          if (!isBranch && stopId !== String(lastStop.route_stop_id)) return "start_terminus";
        }
        if (isBranch || stopId === String(lastStop.route_stop_id) || name.indexOf("delhi") !== -1 || name.indexOf("anand vihar") !== -1 || name.indexOf("kaushambi") !== -1) {
          if (stopId !== String(firstStop.route_stop_id)) return "final_terminus";
        }
      }
      return "intermediate";
    }

    function isOriginStop(stop) {
      if (!stop || stop.is_waypoint || !selectedDirection) return false;
      var primary = getPrimaryStops();
      if (!primary || primary.length === 0) return false;
      var trunkPrimary = primary.filter(function (s) { return !s.branch_group; });
      var firstStop = trunkPrimary.length > 0 ? trunkPrimary[0] : primary[0];
      var lastStop = primary[primary.length - 1];
      var stopId = String(stop.route_stop_id);
      var isBranch = Boolean(stop.branch_group);
      var name = (stop.name || "").toLowerCase();

      if (selectedDirection === "forward") {
        if (stopId === String(firstStop.route_stop_id)) return true;
        if (name.indexOf("hapur") !== -1) return true;
      } else if (selectedDirection === "return") {
        if (isBranch) return true;
        if (stopId === String(lastStop.route_stop_id)) return true;
        if (name.indexOf("delhi") !== -1 || name.indexOf("anand vihar") !== -1 || name.indexOf("kaushambi") !== -1) return true;
      }
      return false;
    }

    function getReportButtonLabel(stop) {
      if (isOriginStop(stop)) {
        return "Bus Departed";
      }
      return "I see the bus";
    }

    function buildLiveMetaText(eta) {
      var parts = [];
      var speed = Number(eta.live_speed_kmh);
      if (eta.traffic_status === "heavy" && isFinite(speed) && speed > 0) {
        parts.push("Slow traffic (" + Math.round(speed) + " km/h)");
      } else if (eta.traffic_status === "moderate" && isFinite(speed) && speed > 0) {
        parts.push("Moderate traffic (" + Math.round(speed) + " km/h)");
      }

      if (eta["spotted at"]) {
        parts.push("Spotted at " + eta["spotted at"]);
      } else {
        var reports = eta.reports_count || 1;
        parts.push("Based on " + reports + (reports === 1 ? " report" : " reports"));
      }

      var ago = formatRelativeAgo(eta.seen_ago_minutes);
      if (ago) parts.push(ago);

      if (eta.traffic_status === "smooth" && isFinite(speed) && speed > 0) {
        parts.push(Math.round(speed) + " km/h");
      }

      var sub = eta["subsequent bus"];
      if (sub && sub["spotted at"] && sub["eta minutes"] !== undefined) {
        parts.push("Next from " + sub["spotted at"] + " in ~" + sub["eta minutes"] + " min");
      }

      return parts.join(" · ");
    }

    function buildConfidenceText(eta) {
      var parts = [];

      var reports = eta.reports_count || 0;
      if (reports > 0) {
        var reportText = reports + (reports === 1 ? " report" : " reports");
        var ago = formatRelativeAgo(eta.seen_ago_minutes);
        parts.push(ago ? reportText + ", " + ago : reportText);
      }

      var riders = eta.riders_helped_today || 0;
      if (riders > 0) {
        parts.push(riders + (riders === 1 ? " rider helped today" : " riders helped today"));
      }

      return parts.length > 0 ? " · " + parts.join(" · ") : "";
    }

    function formatDistanceAway(km) {
      if (km === undefined || km === null || !isFinite(Number(km)) || Number(km) <= 0) return "";
      var val = Number(km);
      if (val < 0.2) return "< 0.2 km away";
      return val.toFixed(1) + " km away";
    }

    function startCountdown(stop, eta, etaValue, etaMeta) {
      var liveIndicator = etaValue.parentElement ? etaValue.parentElement.querySelector(".live-indicator") : null;
      var upcomingEl = etaValue.parentElement ? etaValue.parentElement.querySelector(".eta-upcoming") : null;
      var parsed = parseEta(eta);
      if (!parsed) {
        if (liveIndicator) liveIndicator.classList.add("is-hidden");
        return false;
      }

      var role = getStopRole(stop);
      var terminatesSuffix = getStopRole(stop) === "final_terminus" ? " · Bus terminates here" : "";
      var liveMeta = buildLiveMetaText(eta) + terminatesSuffix;
      var metaClass = eta.traffic_status === "heavy" ? "eta-meta eta-meta-warning" : "eta-meta";
      var initialDistKm = (eta.distance_km !== undefined && eta.distance_km !== null && isFinite(Number(eta.distance_km)) && Number(eta.distance_km) > 0)
        ? Number(eta.distance_km)
        : null;
      var initialSec = Math.max(1, parsed.sec);

      function updateDistanceAnchor(remSec) {
        if (!upcomingEl) return;
        if (remSec <= 0) {
          upcomingEl.textContent = formatDistanceAway(0.1);
          upcomingEl.classList.remove("is-hidden");
          return;
        }
        if (initialDistKm === null) {
          upcomingEl.textContent = "";
          upcomingEl.classList.add("is-hidden");
          return;
        }
        var curKm = Math.max(0.1, initialDistKm * Math.min(1, remSec / initialSec));
        upcomingEl.textContent = formatDistanceAway(curKm);
        upcomingEl.classList.remove("is-hidden");
      }

      function scheduleRefetch(stopTarget, targetVal, targetMeta) {
        if (refetchTimer) {
          window.clearInterval(refetchTimer);
          refetchTimer = null;
        }
        refetchTimer = window.setInterval(async function () {
          if (document.hidden) return;
          try {
            var fresh = await TransitPulseAPI.getEta(stopTarget.route_stop_id, selectedDirection);
            if (countdownStopId !== String(stopTarget.route_stop_id)) return;
            if (fresh && (fresh.status === "live" || fresh.is_arriving)) {
              startCountdown(stopTarget, fresh, targetVal, targetMeta);
            } else {
              var elapsedSinceEnd = countdownEndAt ? (Date.now() - countdownEndAt) : 999999;
              if (elapsedSinceEnd >= 0 && elapsedSinceEnd < 120000) {
                return;
              }
              stopCountdown();
              renderEtaState(fresh, targetVal, targetMeta, stopTarget);
            }
          } catch (e) {}
        }, REFETCH_MS);
      }

      if (parsed.is_arriving || parsed.sec <= 0 || eta.is_arriving) {
        stopCountdown();
        if (liveIndicator) liveIndicator.classList.remove("is-hidden");
        etaValue.textContent = (role === "start_terminus" || eta.is_departure) ? "Departing" : "Arriving";
        etaValue.classList.remove("is-ticking");
        etaValue.classList.add("is-arriving");
        updateDistanceAnchor(0);
        etaMeta.className = metaClass;
        etaMeta.textContent = eta.message || liveMeta;
        countdownStopId = String(stop.route_stop_id);
        countdownEndAt = Date.now();
        scheduleRefetch(stop, etaValue, etaMeta);
        return true;
      }

      var sameStop = countdownStopId === String(stop.route_stop_id) && countdownEndAt !== null;
      var left = sameStop ? (countdownEndAt - Date.now()) / 1000 : -1;

      if (sameStop && !parsed.precise && left > 0 && Math.abs(left - parsed.sec) <= 60) {
        if (liveIndicator) liveIndicator.classList.remove("is-hidden");
        etaMeta.className = metaClass;
        etaMeta.textContent = eta.message || liveMeta;
        return true;
      }

      stopCountdown();
      if (liveIndicator) liveIndicator.classList.remove("is-hidden");
      countdownEndAt = Date.now() + parsed.sec * 1000;
      countdownStopId = String(stop.route_stop_id);
      etaValue.classList.remove("is-arriving");
      etaValue.classList.add("is-ticking");

      function tick() {
        var remaining = Math.round((countdownEndAt - Date.now()) / 1000);
        if (remaining <= 0) {
          etaValue.textContent = (role === "start_terminus" || eta.is_departure) ? "Departing" : "Arriving";
          etaValue.classList.remove("is-ticking");
          etaValue.classList.add("is-arriving");
          updateDistanceAnchor(0);
          if (remaining < -120) {
            window.clearInterval(tickTimer);
            tickTimer = null;
          }
          return;
        }
        var m = Math.floor(remaining / 60);
        var sec = remaining % 60;
        etaValue.textContent = m + ":" + (sec < 10 ? "0" : "") + sec;
        updateDistanceAnchor(remaining);
      }

      tick();
      tickTimer = window.setInterval(tick, 1000);
      etaMeta.className = metaClass;
      etaMeta.textContent = eta.message || liveMeta;

      scheduleRefetch(stop, etaValue, etaMeta);
      return true;
    }

    forwardButton.addEventListener("click", function () {
      setDirection("forward");
    });

    returnButton.addEventListener("click", function () {
      setDirection("return");
    });

    retryButton.addEventListener("click", loadStops);

    
    function openAuthModal(message) {
      var modal = document.getElementById("auth-modal");
      if (!modal) {
        var returnUrl = window.location.pathname + window.location.search;
        window.location.href = "register.html?return=" + encodeURIComponent(returnUrl);
        return;
      }
      var copy = document.getElementById("auth-modal-copy");
      if (copy && message) copy.textContent = message;
      modal.classList.remove("is-hidden");
      window.requestAnimationFrame(function () { modal.classList.add("is-open"); });
    }

    function closeAuthModal() {
      var modal = document.getElementById("auth-modal");
      if (!modal) return;
      modal.classList.remove("is-open");
      window.setTimeout(function () { modal.classList.add("is-hidden"); }, 200);
    }

    var authContinue = document.getElementById("auth-modal-continue");
    if (authContinue) {
      authContinue.addEventListener("click", function () {
        var returnUrl = window.location.pathname + window.location.search;
        window.location.href = "register.html?return=" + encodeURIComponent(returnUrl);
      });
    }

    var authCancel = document.getElementById("auth-modal-cancel");
    if (authCancel) {
      authCancel.addEventListener("click", closeAuthModal);
    }
    var authModal = document.getElementById("auth-modal");
    if (authModal) {
      authModal.addEventListener("click", function (e) {
        if (e.target === authModal) closeAuthModal();
      });
    }

    var savedDir = null;
    try {
      savedDir = localStorage.getItem("tp_dir_" + routeId);
    } catch (e) {}
    var initialDirection = "forward";
    if (savedDir === "forward" || savedDir === "return") {
      initialDirection = savedDir;
    } else {
      var currentHour = new Date().getHours();
      initialDirection = (currentHour < 13) ? "forward" : "return";
    }
    setDirection(initialDirection);

    loadStops();
    loadOperators();

    async function loadOperators() {
      try {
        operators = await TransitPulseAPI.getOperators();
      } catch (e) {
        console.warn("Could not load operators", e);
      }
    }

    async function loadStops() {
      setLoadingState(true);
      TransitPulseUI.clearMessage(errorBox);

      try {
        var response = await TransitPulseAPI.getStops(routeId);
        if (!Array.isArray(response)) {
          throw new Error("The server returned an invalid stops response.");
        }

        stops = response;
        selectedStop = null;
        renderStops();
        setLoadingState(false);
      } catch (error) {
        console.error("Could not load stops:", error);
        setLoadingState(false);
        TransitPulseUI.showMessage(errorBox, getStopsError(error), "error");
        retryButton.classList.remove("is-hidden");
      }
    }

    function renderCheckpointToggle(waypointCount) {
      var head = document.querySelector(".route-section-head");
      if (!head) return;
      var btn = document.getElementById("checkpoint-toggle-btn");
      if (waypointCount <= 0) {
        if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
        return;
      }
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.id = "checkpoint-toggle-btn";
        btn.className = "checkpoint-toggle-btn";
        btn.addEventListener("click", function () {
          showWaypoints = !showWaypoints;
          renderStops();
        });
        head.appendChild(btn);
      }
      btn.setAttribute("aria-pressed", String(showWaypoints));
      btn.classList.toggle("is-active", showWaypoints);
      btn.textContent = showWaypoints
        ? "Hide checkpoints"
        : ("Show " + waypointCount + (waypointCount === 1 ? " checkpoint" : " checkpoints"));
    }

    function createRailSpan(extraClass, styleText) {
      var track = document.createElement("span");
      track.className = "rail-track" + (extraClass ? " " + extraClass : "");
      track.style.cssText = styleText;
      track.setAttribute("aria-hidden", "true");
      return track;
    }

    function createBranchBridge(kind) {
      var wrap = document.createElement("div");
      wrap.className = "branch-bridge";
      wrap.setAttribute("aria-hidden", "true");
      var ns = "http://www.w3.org/2000/svg";
      var svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "0 0 48 22");
      var trunkPath = document.createElementNS(ns, "path");
      trunkPath.setAttribute("d", "M 12.5 0 L 12.5 22");
      trunkPath.setAttribute("stroke", "#2a3643");
      trunkPath.setAttribute("stroke-width", "3");
      trunkPath.setAttribute("fill", "none");
      var curvePath = document.createElementNS(ns, "path");
      curvePath.setAttribute(
        "d",
        kind === "fork"
          ? "M 12.5 0 C 12.5 13, 34.5 9, 34.5 22"
          : "M 34.5 0 C 34.5 13, 12.5 9, 12.5 22"
      );
      curvePath.setAttribute("stroke", "#2a3643");
      curvePath.setAttribute("stroke-width", "3");
      curvePath.setAttribute("fill", "none");
      svg.appendChild(trunkPath);
      svg.appendChild(curvePath);
      wrap.appendChild(svg);
      return wrap;
    }

    function appendRailSegments(top, details, railConfig) {
      if (!railConfig) return;
      var topType = railConfig.top;
      var bottomType = railConfig.bottom;

      if (topType === "main") {
        top.appendChild(createRailSpan("", "top:0;height:50%;"));
      } else if (topType === "both") {
        top.appendChild(createRailSpan("", "top:0;height:50%;"));
        top.appendChild(createRailSpan("branch-col", "top:0;bottom:0;"));
      } else if (topType === "branch-stop") {
        top.appendChild(createRailSpan("branch-col", "top:0;height:50%;"));
      } else if (topType === "branch-through") {
        top.appendChild(createRailSpan("branch-col", "top:0;bottom:0;"));
      }

      if (bottomType === "main") {
        top.appendChild(createRailSpan("", "top:50%;bottom:0;"));
        details.appendChild(createRailSpan(railConfig.branchCard ? "rail-tail rail-tail-branch-main" : "rail-tail", ""));
      } else if (bottomType === "branch-only") {
        top.appendChild(createRailSpan("branch-col", "top:0;bottom:0;"));
        details.appendChild(createRailSpan("rail-tail rail-tail-spur", ""));
      } else if (bottomType === "branch-start") {
        top.appendChild(createRailSpan("branch-col", "top:50%;bottom:0;"));
        details.appendChild(createRailSpan("rail-tail rail-tail-spur", ""));
      } else if (bottomType === "both") {
        top.appendChild(createRailSpan("", "top:50%;bottom:0;"));
        top.appendChild(createRailSpan("branch-col", "top:0;bottom:0;"));
        details.appendChild(createRailSpan("rail-tail rail-tail-branch-main", ""));
        details.appendChild(createRailSpan("rail-tail rail-tail-spur", ""));
      }
    }

    function buildBranchLayout(visibleStops) {
      var trunkStops = visibleStops.filter(function (s) { return !s.branch_group; });
      var branchOrder = [];
      var branchBuckets = {};
      visibleStops.forEach(function (s) {
        if (s.branch_group) {
          if (!branchBuckets[s.branch_group]) {
            branchBuckets[s.branch_group] = [];
            branchOrder.push(s.branch_group);
          }
          branchBuckets[s.branch_group].push(s);
        }
      });

      if (branchOrder.length < 2) {
        stopsList.classList.remove("has-y-branch");
        return visibleStops.map(function (s) { return { type: "stop", stop: s, rail: null }; });
      }

      stopsList.classList.add("has-y-branch");
      var mainGroup = branchBuckets[branchOrder[0]];
      var spurGroup = branchBuckets[branchOrder[1]];
      var extraGroups = branchOrder.slice(2).map(function (g) { return branchBuckets[g]; });
      var items = [];

      if (selectedDirection === "return") {
        var revSpur = spurGroup.slice().reverse();
        revSpur.forEach(function (s, idx) {
          items.push({
            type: "stop",
            stop: s,
            rail: {
              branchCard: true,
              spur: true,
              top: idx === 0 ? false : "branch-stop",
              bottom: "branch-start"
            }
          });
        });

        var revMain = mainGroup.slice().reverse();
        revMain.forEach(function (s, idx) {
          var isLastMain = idx === revMain.length - 1;
          items.push({
            type: "stop",
            stop: s,
            rail: {
              branchCard: true,
              spur: false,
              top: idx === 0 ? "branch-through" : "both",
              bottom: isLastMain ? "both" : "both"
            }
          });
        });

        extraGroups.forEach(function (grp) {
          grp.slice().reverse().forEach(function (s) {
            items.push({
              type: "stop",
              stop: s,
              rail: { branchCard: true, spur: true, top: "branch-through", bottom: "both" }
            });
          });
        });

        items.push({ type: "bridge", kind: "merge" });

        var revTrunk = trunkStops.slice().reverse();
        revTrunk.forEach(function (s, idx) {
          items.push({
            type: "stop",
            stop: s,
            rail: {
              branchCard: false,
              spur: false,
              top: "main",
              bottom: idx === revTrunk.length - 1 ? false : "main"
            }
          });
        });
        return items;
      }

      trunkStops.forEach(function (s, idx) {
        items.push({
          type: "stop",
          stop: s,
          rail: {
            branchCard: false,
            spur: false,
            top: idx === 0 ? false : "main",
            bottom: "main"
          }
        });
      });

      items.push({ type: "bridge", kind: "fork" });

      mainGroup.forEach(function (s, idx) {
        items.push({
          type: "stop",
          stop: s,
          rail: {
            branchCard: true,
            spur: false,
            top: "both",
            bottom: idx === mainGroup.length - 1 ? "branch-only" : "both"
          }
        });
      });

      spurGroup.forEach(function (s, idx) {
        items.push({
          type: "stop",
          stop: s,
          rail: {
            branchCard: true,
            spur: true,
            top: "branch-stop",
            bottom: idx === spurGroup.length - 1 ? false : "branch-start"
          }
        });
      });

      extraGroups.forEach(function (grp) {
        grp.forEach(function (s) {
          items.push({
            type: "stop",
            stop: s,
            rail: { branchCard: true, spur: true, top: "branch-stop", bottom: false }
          });
        });
      });

      return items;
    }

    function renderStops() {
      var prevSelectedId = selectedStop ? String(selectedStop.route_stop_id) : null;
      stopsList.innerHTML = "";

      if (stops.length === 0) {
        stopsList.classList.remove("has-y-branch");
        emptyCard.classList.remove("is-hidden");
        stopsSubtitle.textContent = "No stops available";
        renderCheckpointToggle(0);
        return;
      }

      emptyCard.classList.add("is-hidden");

      var primaryStops = getPrimaryStops();
      var waypointCount = stops.filter(function (s) { return Boolean(s.is_waypoint); }).length;

      if (preselectStopId) {
        var preStop = stops.find(function (s) { return String(s.route_stop_id) === String(preselectStopId); });
        if (preStop && preStop.is_waypoint) showWaypoints = true;
      }

      stopsSubtitle.textContent = primaryStops.length + (primaryStops.length === 1 ? " stop" : " stops");
      renderCheckpointToggle(waypointCount);

      var visibleStops = showWaypoints ? stops : primaryStops;
      var layoutItems = buildBranchLayout(visibleStops);
      layoutItems.forEach(function (item) {
        if (item.type === "bridge") {
          stopsList.appendChild(createBranchBridge(item.kind));
        } else {
          stopsList.appendChild(createStopCard(item.stop, item.rail));
        }
      });

      checkCooldown();

      if (preselectStopId) {
        var target = stopsList.querySelector('[data-route-stop-id="' + preselectStopId + '"]');
        preselectStopId = null;
        if (target) {
          target.querySelector(".stop-select-button").click();
          target.scrollIntoView({ block: "center" });
          var etaBtn = target.querySelector(".wide-button-primary");
          if (etaBtn) etaBtn.click();
        }
      } else if (prevSelectedId) {
        var reopen = stopsList.querySelector('[data-route-stop-id="' + prevSelectedId + '"]');
        if (reopen) {
          reopen.querySelector(".stop-select-button").click();
        }
      }
    }

    function createStopCard(stop, railConfig) {
      var isWp = Boolean(stop.is_waypoint);
      var card = document.createElement("article");
      card.className = "stop-card"
        + (isWp ? " is-waypoint-card" : "")
        + (railConfig && railConfig.branchCard ? " is-branch-card" : "")
        + (railConfig && railConfig.spur ? " is-branch-spur" : "");
      card.dataset.routeStopId = String(stop.route_stop_id);

      var top = document.createElement("button");
      top.type = "button";
      top.className = "stop-select-button";
      top.setAttribute("aria-pressed", "false");

      var indicator = document.createElement("span");
      indicator.className = "stop-indicator" + (isWp ? " is-waypoint-indicator" : "");
      indicator.setAttribute("aria-hidden", "true");

      var text = document.createElement("span");
      text.className = "stop-text";

      var name = document.createElement("strong");
      name.textContent = getDisplayValue(stop.name, "Unnamed stop");

      if (isWp) {
        var wpTag = document.createElement("span");
        wpTag.className = "waypoint-tag";
        wpTag.textContent = "CHECKPOINT";
        text.appendChild(wpTag);
      }

      var landmark = document.createElement("small");
      landmark.textContent = getDisplayValue(stop.landmark, isWp ? "Highway timing checkpoint" : "No landmark provided");

      text.appendChild(name);
      text.appendChild(landmark);

      var chevron = document.createElement("span");
      chevron.className = "stop-chevron";
      chevron.textContent = "›";
      chevron.setAttribute("aria-hidden", "true");

      top.appendChild(indicator);
      top.appendChild(text);
      top.appendChild(chevron);

      var details = document.createElement("div");
      details.className = "stop-details is-hidden";

      appendRailSegments(top, details, railConfig);

      var etaPanel = document.createElement("div");
      etaPanel.className = "eta-panel";

      var etaLabel = document.createElement("span");
      etaLabel.className = "eta-label";
      etaLabel.textContent = "ETA";

      var etaValueWrap = document.createElement("div");
      etaValueWrap.className = "eta-value-wrap";

      var liveIndicator = document.createElement("div");
      liveIndicator.className = "live-indicator is-hidden";

      var liveDot = document.createElement("span");
      liveDot.className = "live-dot";
      liveDot.setAttribute("aria-hidden", "true");

      var liveText = document.createElement("span");
      liveText.className = "live-text";
      liveText.textContent = "LIVE";

      liveIndicator.appendChild(liveDot);
      liveIndicator.appendChild(liveText);

      var etaValue = document.createElement("strong");
      etaValue.className = "eta-value";
      etaValue.textContent = "—";

      var etaUpcoming = document.createElement("span");
      etaUpcoming.className = "eta-upcoming is-hidden";

      etaValueWrap.appendChild(liveIndicator);
      etaValueWrap.appendChild(etaValue);
      etaValueWrap.appendChild(etaUpcoming);

      etaPanel.appendChild(etaLabel);
      etaPanel.appendChild(etaValueWrap);

      var etaMeta = document.createElement("p");
      etaMeta.className = "eta-meta";

      var initialRole = getStopRole(stop);
      var actions = document.createElement("div");
      actions.className = "stop-actions";

      var etaButton = document.createElement("button");
      etaButton.type = "button";
      etaButton.className = "wide-button wide-button-primary";

      if (initialRole === "final_terminus") {
        etaLabel.textContent = "DESTINATION";
        etaValue.textContent = "—";
        etaMeta.textContent = "Final Stop · Bus terminates here. Tap Check ETA.";
        etaButton.textContent = "Check ETA";
      } else if (initialRole === "start_terminus") {
        etaLabel.textContent = "DEPARTURE";
        etaValue.textContent = "—";
        etaValue.classList.remove("has-clock");
        etaUpcoming.textContent = "";
        etaUpcoming.classList.add("is-hidden");
        etaMeta.textContent = "Ready to check the latest departure for this stop.";
        etaButton.textContent = "Check Departure";
      } else {
        etaLabel.textContent = "ETA";
        etaValue.textContent = "—";
        etaValue.classList.remove("has-clock");
        etaUpcoming.textContent = "";
        etaUpcoming.classList.add("is-hidden");
        etaMeta.textContent = selectedDirection
          ? "Ready to check the latest ETA for this stop."
          : "Select direction above, then check ETA.";
        etaButton.textContent = "Check ETA";
      }
      etaButton.addEventListener("click", function () {
        loadEta(stop, etaButton, etaValue, etaMeta);
      });

      var reportButton = document.createElement("button");
      reportButton.type = "button";
      reportButton.className = "wide-button wide-button-secondary report-button";
      reportButton.textContent = getReportButtonLabel(stop);
      reportButton.addEventListener("click", function () {
        reportSighting(stop, reportButton, etaValue, etaMeta);
      });

      actions.appendChild(etaButton);
      actions.appendChild(reportButton);

      details.appendChild(etaPanel);
      details.appendChild(etaMeta);
      details.appendChild(actions);

      top.addEventListener("click", function () {
        selectStop(stop, card, top, details);
      });

      card.appendChild(top);
      card.appendChild(details);

      if (!isWp) {
        var star = document.createElement("button");
        star.type = "button";
        star.className = "star-button";
        function paintStar() {
          var on = window.TransitPulseFavorites.isStarred(stop.route_stop_id);
          star.classList.toggle("is-starred", on);
          star.textContent = on ? "\u2605" : "\u2606";
          star.setAttribute("aria-pressed", String(on));
          star.setAttribute("aria-label", (on ? "Remove " : "Add ") + getDisplayValue(stop.name, "stop") + (on ? " from" : " to") + " starred");
        }
        star.addEventListener("click", function (event) {
          event.stopPropagation();
          if (!TransitPulseStorage.getUserId()) {
            openAuthModal("Verify your number once to save your favourite stops across devices.");
            return;
          }
          window.TransitPulseFavorites.toggle({
            route_stop_id: stop.route_stop_id,
            route_id: routeId,
            route_name: routeName || "",
            name: stop.name,
            landmark: stop.landmark
          });
          paintStar();
        });
        paintStar();
        card.appendChild(star);
      }

      return card;
    }

    function selectStop(stop, card, top, details) {
      stopCountdown();
      selectedStop = stop;

      document.querySelectorAll(".stop-card").forEach(function (item) {
        item.classList.remove("is-selected");
        var selectButton = item.querySelector(".stop-select-button");
        var itemDetails = item.querySelector(".stop-details");
        if (selectButton) selectButton.setAttribute("aria-pressed", "false");
        if (itemDetails) itemDetails.classList.add("is-hidden");
      });

      card.classList.add("is-selected");
      top.setAttribute("aria-pressed", "true");
      details.classList.remove("is-hidden");

      var selectedEta = details.querySelector(".eta-value");
      var selectedMeta = details.querySelector(".eta-meta");
      var selectedUpcoming = details.querySelector(".eta-upcoming");
      var selectedIndicator = details.querySelector(".live-indicator");
      if (selectedIndicator) selectedIndicator.classList.add("is-hidden");
      if (selectedUpcoming) {
        selectedUpcoming.textContent = "";
        selectedUpcoming.classList.add("is-hidden");
      }
      if (selectedEta) {
        selectedEta.textContent = "—";
        selectedEta.classList.remove("has-clock");
      }
      if (selectedMeta) {
        selectedMeta.className = "eta-meta";
        var selRole = getStopRole(stop);
        if (!selectedDirection) {
          selectedMeta.textContent = "Select direction above, then check ETA.";
        } else if (selRole === "start_terminus") {
          selectedMeta.textContent = "Ready to check the latest departure for this stop.";
        } else if (selRole === "final_terminus") {
          selectedMeta.textContent = "Final Stop · Bus terminates here. Tap Check ETA.";
        } else {
          selectedMeta.textContent = "Ready to check the latest ETA for this stop.";
        }
      }
    }

    function setDirection(direction) {
      var changed = selectedDirection !== direction;
      stopCountdown();
      selectedDirection = direction;
      try {
        localStorage.setItem("tp_dir_" + routeId, direction);
      } catch (e) {}
      forwardButton.classList.toggle("is-active", direction === "forward");
      returnButton.classList.toggle("is-active", direction === "return");
      forwardButton.setAttribute("aria-pressed", String(direction === "forward"));
      returnButton.setAttribute("aria-pressed", String(direction === "return"));

      if (changed && stops.length > 0 && stops.some(function (s) { return Boolean(s.branch_group); })) {
        renderStops();
      }

      var picker = document.getElementById("sighting-picker");
      if (picker) {
        var fBtn = picker.querySelector(".picker-dir-forward");
        var rBtn = picker.querySelector(".picker-dir-return");
        if (fBtn) fBtn.classList.toggle("is-active", direction === "forward");
        if (rBtn) rBtn.classList.toggle("is-active", direction === "return");
      }

      document.querySelectorAll(".eta-value").forEach(function (value) {
        value.textContent = "—";
      });
      updateStopRoles();
    }

    function updateStopRoles() {
      if (!stopsList) return;
      stopsList.querySelectorAll(".stop-card").forEach(function (card) {
        var id = card.dataset.routeStopId;
        var stopObj = stops.find(function (s) { return String(s.route_stop_id) === String(id); });
        if (!stopObj) return;
        var role = getStopRole(stopObj);
        var label = card.querySelector(".eta-label");
        var val = card.querySelector(".eta-value");
        var meta = card.querySelector(".eta-meta");
        var indicator = card.querySelector(".live-indicator");
        if (indicator) indicator.classList.add("is-hidden");

        var btn = card.querySelector(".wide-button-primary");
        var reportBtn = card.querySelector(".report-button");
        var upcomingEl = card.querySelector(".eta-upcoming");

        if (reportBtn && !sightingCooldownActive) {
          reportBtn.textContent = getReportButtonLabel(stopObj);
        }

        if (role === "final_terminus") {
          if (upcomingEl) {
            upcomingEl.textContent = "";
            upcomingEl.classList.add("is-hidden");
          }
          if (val) {
            val.textContent = "—";
            val.classList.remove("has-clock");
          }
          if (label) label.textContent = "DESTINATION";
          if (meta) {
            meta.className = "eta-meta";
            meta.textContent = "Final Stop · Bus terminates here. Tap Check ETA.";
          }
          if (btn) btn.textContent = "Check ETA";
        } else if (role === "start_terminus") {
          if (upcomingEl) {
            upcomingEl.textContent = "";
            upcomingEl.classList.add("is-hidden");
          }
          if (val) {
            val.textContent = "—";
            val.classList.remove("has-clock");
          }
          if (label) label.textContent = "DEPARTURE";
          if (meta) {
            meta.className = "eta-meta";
            meta.textContent = "Ready to check the latest departure for this stop.";
          }
          if (btn) btn.textContent = "Check Departure";
        } else {
          if (upcomingEl) {
            upcomingEl.textContent = "";
            upcomingEl.classList.add("is-hidden");
          }
          if (val) {
            val.textContent = "—";
            val.classList.remove("has-clock");
          }
          if (label) label.textContent = "ETA";
          if (meta) {
            meta.className = "eta-meta";
            meta.textContent = "Ready to check the latest ETA for this stop.";
          }
          if (btn) btn.textContent = "Check ETA";
        }
      });
    }

    async function loadEta(stop, button, etaValue, etaMeta) {
      if (!selectedStop || String(selectedStop.route_stop_id) !== String(stop.route_stop_id)) {
        showInlineInstruction("Please select this stop first.");
        return;
      }

      if (!selectedDirection) {
        etaMeta.className = "eta-meta eta-meta-warning";
        etaMeta.textContent = "Please select a direction (To Delhi / To Hapur) first.";
        var dirCard = document.querySelector(".direction-card");
        if (dirCard) dirCard.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }

      var role = getStopRole(stop);
      var btnLabel = role === "start_terminus" ? "Check Departure" : "Check ETA";
      setButtonLoading(button, role === "start_terminus" ? "Checking Departure..." : "Checking ETA...");
      if (countdownStopId !== String(stop.route_stop_id)) {
        etaValue.textContent = "…";
        etaMeta.textContent = "Getting the latest result from TransitPulse.";
      }

      try {
        var eta = await TransitPulseAPI.getEta(stop.route_stop_id, selectedDirection);
        currentEtaStop = stop;
        renderEtaState(eta, etaValue, etaMeta, stop);
      } catch (error) {
        console.error("ETA error:", error);
        etaValue.textContent = "—";
        etaMeta.textContent = getEtaError(error);
        etaMeta.className = "eta-meta eta-meta-error";
      } finally {
        resetButton(button, btnLabel);
      }
    }

    function renderEtaState(eta, etaValue, etaMeta, stop) {
      etaMeta.className = "eta-meta";
      var liveIndicator = etaValue.parentElement ? etaValue.parentElement.querySelector(".live-indicator") : null;

      if (!eta || !eta.status) {
        if (liveIndicator) liveIndicator.classList.add("is-hidden");
        etaValue.textContent = "—";
        etaMeta.textContent = "The server returned an unexpected ETA response.";
        etaMeta.classList.add("eta-meta-error");
        return;
      }

      var role = stop ? getStopRole(stop) : (currentEtaStop ? getStopRole(currentEtaStop) : "intermediate");
      var terminatesSuffix = role === "final_terminus" ? " · Bus terminates here" : "";
      var card = etaValue.closest(".stop-card");
      var upcomingEl = card ? card.querySelector(".eta-upcoming") : null;

      if (eta.status === "closed" || eta.clock_time === "NO BUS" || eta.is_closed) {
        stopCountdown();
        if (liveIndicator) liveIndicator.classList.add("is-hidden");
        if (upcomingEl) {
          upcomingEl.textContent = "";
          upcomingEl.classList.add("is-hidden");
        }
        etaValue.textContent = "NO BUS";
        etaValue.classList.add("has-clock");
        var originLabel = selectedDirection === "return" ? "Delhi (Anand Vihar / Kaushambi)" : "Hapur";
        var defMeta = role === "start_terminus"
          ? "Last bus from depot departs by 8:00 PM"
          : (role === "final_terminus" ? "Last bus terminates here by ~9:30 PM" : "Last bus from " + originLabel + " departs by 8:00 PM");
        etaMeta.textContent = eta.message || defMeta;
        return;
      }

      if (eta.status === "live") {
        if (role === "start_terminus" || eta.is_departure) {
          var labelEl = etaValue.closest(".eta-panel") ? etaValue.closest(".eta-panel").querySelector(".eta-label") : null;
          if (labelEl) labelEl.textContent = "NEXT DEPARTURE";
          if (eta.clock_time) {
            etaValue.textContent = eta.clock_time;
            etaValue.classList.add("has-clock");
          } else {
            etaValue.textContent = getDisplayValue(eta["eta minutes"], "—") + " min";
            etaValue.classList.remove("has-clock");
          }
          if (upcomingEl) {
            if (eta.upcoming_text && eta.upcoming_text.trim() !== "Upcoming:") {
              upcomingEl.textContent = eta.upcoming_text;
              upcomingEl.classList.remove("is-hidden");
            } else {
              upcomingEl.textContent = "";
              upcomingEl.classList.add("is-hidden");
            }
          }
          if (liveIndicator) liveIndicator.classList.remove("is-hidden");
          etaMeta.textContent = eta.message || (buildLiveMetaText(eta) + terminatesSuffix);
          return;
        }

        if (upcomingEl) {
          upcomingEl.textContent = "";
          upcomingEl.classList.add("is-hidden");
        }
        etaValue.classList.remove("has-clock");

        if (currentEtaStop && startCountdown(currentEtaStop, eta, etaValue, etaMeta)) return;
        stopCountdown();
        if (liveIndicator) liveIndicator.classList.remove("is-hidden");
        if (eta.is_arriving || eta["eta minutes"] === 0) {
          etaValue.textContent = (role === "start_terminus" || eta.is_departure) ? "Departing" : "Arriving";
          etaValue.classList.remove("is-ticking");
          etaValue.classList.add("is-arriving");
          if (upcomingEl) {
            upcomingEl.textContent = formatDistanceAway(0.1);
            upcomingEl.classList.remove("is-hidden");
          }
        } else {
          etaValue.textContent = getDisplayValue(eta["eta minutes"], "—") + " min";
          var distText = formatDistanceAway(eta.distance_km);
          if (upcomingEl && distText) {
            upcomingEl.textContent = distText;
            upcomingEl.classList.remove("is-hidden");
          }
        }
        etaMeta.className = eta.traffic_status === "heavy" ? "eta-meta eta-meta-warning" : "eta-meta";
        etaMeta.textContent = eta.message || (buildLiveMetaText(eta) + terminatesSuffix);
        return;
      }

      if (liveIndicator) liveIndicator.classList.add("is-hidden");

      if (role === "start_terminus") {
        stopCountdown();
        var slots = getDepartureSlotsInfo();
        etaValue.textContent = eta.clock_time || slots.currentSlotTime;
        etaValue.classList.add("has-clock");
        if (upcomingEl) {
          var upText = eta.upcoming_text !== undefined ? eta.upcoming_text : (slots.upcomingSlots.length > 0 ? "Upcoming: " + slots.upcomingSlots.join(" · ") : "");
          if (upText && upText.trim() !== "Upcoming:") {
            upcomingEl.textContent = upText;
            upcomingEl.classList.remove("is-hidden");
          } else {
            upcomingEl.textContent = "";
            upcomingEl.classList.add("is-hidden");
          }
        }
        var mins = eta["eta minutes"] !== undefined ? eta["eta minutes"] : slots.currentSlotMinutes;
        etaMeta.textContent = eta.message || (slots.isClosed ? "Last bus from depot departs by 8:00 PM" : ("Scheduled slot · Departs in ~" + mins + " min"));
        return;
      }

      if (upcomingEl) {
        upcomingEl.textContent = "";
        upcomingEl.classList.add("is-hidden");
      }
      etaValue.classList.remove("has-clock");

      if (eta.status === "passed") {
        stopCountdown();
        var approxMins = eta["next bus approx mins"] || eta["eta minutes"] || 15;
        if (eta.seen_ago_minutes !== undefined && eta.seen_ago_minutes <= 2) {
          etaValue.textContent = role === "final_terminus" ? "Just arrived" : "Just passed";
          etaMeta.textContent = (eta.message || (role === "final_terminus"
            ? "Bus just arrived · Next bus in ~" + approxMins + " min"
            : "Bus just passed · Next bus in ~" + approxMins + " min")) + terminatesSuffix;
        } else {
          etaValue.textContent = "~" + approxMins + " min";
          etaMeta.textContent = (eta.message || (role === "final_terminus"
            ? "Bus arrived " + formatRelativeAgo(eta.seen_ago_minutes) + " · Next in ~" + approxMins + " min"
            : "Bus passed " + formatRelativeAgo(eta.seen_ago_minutes) + " · Next in ~" + approxMins + " min")) + terminatesSuffix;
        }
        return;
      }

      if (eta.status === "scheduled" || eta.status === "stale" || eta.status === "no data") {
        stopCountdown();
        var mins = Number.isFinite(eta["eta minutes"]) ? eta["eta minutes"] : 15;
        etaValue.textContent = mins <= 0 ? "Due now" : "~" + mins + " min";
        if (upcomingEl) {
          if (eta.upcoming_text && eta.upcoming_text.trim() !== "Upcoming:") {
            upcomingEl.textContent = eta.upcoming_text;
            upcomingEl.classList.remove("is-hidden");
          } else {
            upcomingEl.textContent = "";
            upcomingEl.classList.add("is-hidden");
          }
        }
        etaMeta.textContent = eta.message || ("About " + mins + " min (usual timing)" + terminatesSuffix);
        return;
      }

      etaValue.textContent = "—";
      etaMeta.textContent = eta.message || "The ETA could not be determined.";
      etaMeta.classList.add("eta-meta-error");
    }

    function getStopTravelMinutes(stop) {
      if (!stop) return 0;
      var raw = selectedDirection === "return"
        ? stop.return_travel_minutes
        : stop.forward_travel_minutes;
      var val = Number(raw);
      return isFinite(val) && val > 0 ? Math.round(val) : 0;
    }

    function getClosedServiceMessage(stop) {
      var now = new Date();
      var utc = now.getTime() + (now.getTimezoneOffset() * 60000);
      var ist = new Date(utc + (3600000 * 5.5));
      var totalMins = ist.getHours() * 60 + ist.getMinutes();
      if (totalMins < 345 || totalMins >= 1350) {
        return "Service has ended for today (sightings reopen at 6:00 AM IST).";
      }
      if (isOriginStop(stop) && totalMins > 1230) {
        return "Departures have closed for today (service runs 6:00 AM - 8:00 PM IST).";
      }
      var cumMins = getStopTravelMinutes(stop);
      if (totalMins > (1230 + cumMins)) {
        return "Service has ended at this stop for today (last bus ~" + formatClock12h(1200 + cumMins) + " IST; reopens 6:00 AM).";
      }
      return null;
    }

    async function reportSighting(stop, button, etaValue, etaMeta) {
      if (!TransitPulseStorage.getUserId()) {
        openAuthModal("Verify your number once to earn your Scout badge and prevent spam.");
        return;
      }
      if (sightingCooldownActive) {
        etaMeta.className = "eta-meta eta-meta-warning";
        etaMeta.textContent = "A sighting was recently reported. Please wait before reporting again.";
        return;
      }

      if (!selectedStop || String(selectedStop.route_stop_id) !== String(stop.route_stop_id)) {
        showInlineInstruction("Please select this stop first.");
        return;
      }

      var closedMsg = getClosedServiceMessage(stop);
      if (closedMsg) {
        etaMeta.className = "eta-meta eta-meta-warning";
        etaMeta.textContent = closedMsg;
        return;
      }

      showSightingPicker(stop, button, etaValue, etaMeta);
    }

    function showSightingPicker(stop, button, etaValue, etaMeta) {
      var existingPicker = document.getElementById("sighting-picker");
      if (existingPicker) existingPicker.remove();
      warmGpsIfGranted();

      var picker = document.createElement("div");
      picker.id = "sighting-picker";
      picker.style.cssText = "margin-top:12px;display:flex;flex-direction:column;gap:10px;";

      var dirLabel = document.createElement("div");
      dirLabel.className = "section-label";
      dirLabel.textContent = "Which direction is the bus heading?";

      var dirRow = document.createElement("div");
      dirRow.style.cssText = "display:flex;gap:8px;";

      var forwardDirBtn = document.createElement("button");
      forwardDirBtn.type = "button";
      forwardDirBtn.className = "direction-button picker-dir-forward" + (selectedDirection === "forward" ? " is-active" : "");
      forwardDirBtn.textContent = forwardLabel;
      forwardDirBtn.addEventListener("click", function () {
        forwardDirBtn.classList.add("is-active");
        returnDirBtn.classList.remove("is-active");
        setDirection("forward");
      });

      var returnDirBtn = document.createElement("button");
      returnDirBtn.type = "button";
      returnDirBtn.className = "direction-button picker-dir-return" + (selectedDirection === "return" ? " is-active" : "");
      returnDirBtn.textContent = returnLabel;
      returnDirBtn.addEventListener("click", function () {
        returnDirBtn.classList.add("is-active");
        forwardDirBtn.classList.remove("is-active");
        setDirection("return");
      });

      dirRow.appendChild(forwardDirBtn);
      dirRow.appendChild(returnDirBtn);

      var opLabel = document.createElement("div");
      opLabel.className = "section-label";
      opLabel.textContent = "Which operator?";

      var opRow = document.createElement("div");
      opRow.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;";

      operators.forEach(function (op) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "direction-button";
        btn.textContent = op.short_code || op.name;
        btn.dataset.operatorId = op.id;
        btn.addEventListener("click", function () {
          opRow.querySelectorAll("button").forEach(function (b) {
            b.classList.remove("is-active");
          });
          btn.classList.add("is-active");
          selectedOperatorId = op.id;
        });
        opRow.appendChild(btn);
      });

      var privateBtn = document.createElement("button");
      privateBtn.type = "button";
      privateBtn.className = "direction-button";
      privateBtn.textContent = "Private";
      privateBtn.addEventListener("click", function () {
        opRow.querySelectorAll("button").forEach(function (b) {
          b.classList.remove("is-active");
        });
        privateBtn.classList.add("is-active");
        selectedOperatorId = null;
      });
      opRow.appendChild(privateBtn);

      var crowdLabel = document.createElement("div");
      crowdLabel.className = "section-label";
      crowdLabel.textContent = "How crowded?";

      var crowdRow = document.createElement("div");
      crowdRow.style.cssText = "display:flex;gap:8px;";

      var CROWD_LABELS = { empty: "Empty seats", moderate: "Standing only", packed: "Fully packed" };
      ["empty", "moderate", "packed"].forEach(function (level) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "direction-button";
        btn.textContent = CROWD_LABELS[level];
        btn.addEventListener("click", function () {
          crowdRow.querySelectorAll("button").forEach(function (b) {
            b.classList.remove("is-active");
          });
          btn.classList.add("is-active");
          selectedCrowdLevel = level;
        });
        crowdRow.appendChild(btn);
      });

      var isOrigin = isOriginStop(stop);
      var defaultSubmitText = isOrigin ? "Confirm Departure" : "Confirm & Submit";
      var submitBtn = document.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = "wide-button wide-button-secondary report-button";
      submitBtn.textContent = defaultSubmitText;
      submitBtn.addEventListener("click", async function () {
        if (!selectedDirection) {
          etaMeta.className = "eta-meta eta-meta-warning";
          etaMeta.textContent = "Please choose which direction the bus is heading.";
          dirRow.scrollIntoView({ behavior: "smooth", block: "nearest" });
          return;
        }

        if (typeof navigator.vibrate === "function") {
          try { navigator.vibrate(18); } catch (e) {}
        }
        setButtonLoading(submitBtn, "Checking location...");

        try {
          var gpsResult = await captureOptionalGps(stop);
          setButtonLoading(submitBtn, "Sending...");
          var sightingPayload = {
            route_stop_id: stop.route_stop_id,
            direction: selectedDirection,
            operator_id: selectedOperatorId,
            crowd_level: selectedCrowdLevel,
            gps_status: gpsResult && gpsResult.reason ? gpsResult.reason : "missing"
          };
          if (gpsResult && gpsResult.coords) {
            sightingPayload.latitude = gpsResult.coords.latitude;
            sightingPayload.longitude = gpsResult.coords.longitude;
          }
          var sightingResult = await TransitPulseAPI.reportSighting(sightingPayload);

          picker.remove();
          stopCountdown();
          startCooldown();
          showThankYou(sightingResult && sightingResult.new_badges, stop, isOrigin);
          button.disabled = true;
          button.textContent = "Reported • wait 3 min";
          button.classList.add("is-cooldown");
          etaValue.textContent = "—";
          etaMeta.className = "eta-meta eta-meta-success";
          etaMeta.textContent = isOrigin
            ? "Departure reported. Tap Check Departure to get the latest."
            : "Sighting shared. Tap Check ETA to get the latest.";
        } catch (error) {
          console.error("Sighting error:", error);

          if (error && error.status === 429) {
            button.classList.add("is-cooldown");
            button.disabled = true;
            etaMeta.className = "eta-meta eta-meta-warning";
            etaMeta.textContent = "You've recently reported a sighting. Please wait.";
            startCooldown();
            picker.remove();
            return;
          }

          resetButton(submitBtn, defaultSubmitText);

          if (error && error.data && error.data.code === "GPS_TOO_FAR") {
            prewarmedGps = null;
            etaMeta.className = "eta-meta eta-meta-error";
            etaMeta.textContent = "Please choose the stop you are currently at.";
            showWrongStopPopup(
              error.data.stop_name || getDisplayValue(stop && stop.name, "Selected stop"),
              error.data.gps_distance_km
            );
            return;
          }

          etaMeta.className = "eta-meta eta-meta-error";
          etaMeta.textContent = getSightingError(error);
        }
      });

      var gpsNote = document.createElement("div");
      gpsNote.className = "gps-privacy-note";
      gpsNote.innerHTML =
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>' +
        '<span><strong>Quick location check:</strong> Confirms you\'re at this stop once — never tracked or saved.</span>';

      picker.appendChild(dirLabel);
      picker.appendChild(dirRow);
      picker.appendChild(opLabel);
      picker.appendChild(opRow);
      picker.appendChild(crowdLabel);
      picker.appendChild(crowdRow);
      picker.appendChild(gpsNote);
      picker.appendChild(submitBtn);

      button.parentNode.insertBefore(picker, button.nextSibling);
    }

    var thanksTimer = null;
    var stampScale = (window.devicePixelRatio || 1) >= 2 ? 3 : 2;
    var stampW = 260 * stampScale;
    var stampH = 96 * stampScale;
    var stampCache = [];
    var stampLastIdx = -1;
    var stampPrepPromise = null;

    function stampHash(x, y, s) {
      var h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(s, 1013904223);
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      h ^= h >>> 16;
      return (h >>> 0) / 4294967296;
    }

    function stampNoise(x, y, s) {
      var xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
      var u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
      var a = stampHash(xi, yi, s), b = stampHash(xi + 1, yi, s), c = stampHash(xi, yi + 1, s), d = stampHash(xi + 1, yi + 1, s);
      return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
    }

    function stampRoundRect(ctx, x, y, w, h, r) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    }

    function bakeStampVariant(variant, labelText, inkRgb) {
      var txt = labelText || "SIGHTING LOGGED";
      var ink = inkRgb || [42, 69, 196];
      var src = document.createElement("canvas");
      src.width = stampW;
      src.height = stampH;
      var c = src.getContext("2d");
      var inkCss = "rgb(" + ink.join(",") + ")";
      c.strokeStyle = inkCss;
      c.fillStyle = inkCss;
      c.lineJoin = "round";
      c.lineWidth = 5.5 * stampScale;
      stampRoundRect(c, 4 * stampScale, 4 * stampScale, 252 * stampScale, 88 * stampScale, 7 * stampScale);
      c.stroke();
      c.lineWidth = 2.4 * stampScale;
      stampRoundRect(c, 13 * stampScale, 13 * stampScale, 234 * stampScale, 70 * stampScale, 3 * stampScale);
      c.stroke();

      c.font = '800 ' + (40 * stampScale) + 'px "Barlow Condensed", "Arial Narrow", sans-serif';
      c.textAlign = "center";
      c.textBaseline = "alphabetic";
      var w = c.measureText(txt).width;
      var sx = w > 0 ? Math.max(0.7, Math.min(1.15, (206 * stampScale) / w)) : 1;
      c.save();
      c.translate(130 * stampScale, 62 * stampScale);
      c.scale(sx, 1);
      c.fillText(txt, 0, 0);
      c.restore();

      var sd = c.getImageData(0, 0, stampW, stampH).data;
      var out = c.createImageData(stampW, stampH);
      var od = out.data;
      var seed = 11 + variant * 37;
      var amp = 0.55 * stampScale;
      var blockSize = 8;
      var bw = Math.ceil(stampW / blockSize);
      var bh = Math.ceil(stampH / blockSize);
      var occ = new Uint8Array(bw * bh);
      var x, y;
      for (y = 0; y < stampH; y++) {
        for (x = 0; x < stampW; x++) {
          if (sd[(y * stampW + x) * 4 + 3] > 8) {
            occ[((y / blockSize) | 0) * bw + ((x / blockSize) | 0)] = 1;
          }
        }
      }
      var near = new Uint8Array(bw * bh);
      var bx, by, i, j;
      for (by = 0; by < bh; by++) {
        for (bx = 0; bx < bw; bx++) {
          for (j = -1; j <= 1; j++) {
            for (i = -1; i <= 1; i++) {
              var nx = bx + i, ny = by + j;
              if (nx >= 0 && ny >= 0 && nx < bw && ny < bh && occ[ny * bw + nx]) {
                near[by * bw + bx] = 1;
              }
            }
          }
        }
      }
      for (y = 0; y < stampH; y++) {
        for (x = 0; x < stampW; x++) {
          if (!near[((y / blockSize) | 0) * bw + ((x / blockSize) | 0)]) continue;
          var dx = (stampNoise(x / (4 * stampScale), y / (4 * stampScale), seed) - 0.5) * 2 * amp;
          var dy = (stampNoise(x / (4 * stampScale), y / (4 * stampScale), seed + 3) - 0.5) * 2 * amp;
          var px = Math.round(x + dx), py = Math.round(y + dy);
          if (px < 0 || py < 0 || px >= stampW || py >= stampH) continue;
          var a = sd[(py * stampW + px) * 4 + 3];
          if (!a) continue;
          var m = 1.5 * stampNoise(x / (10 * stampScale), y / (12 * stampScale), seed + 21) + 0.35;
          m = m < 0.72 ? 0.72 : m > 1 ? 1 : m;
          if (stampHash(x, y, seed + 40) < 0.012) m *= 0.55;
          var o = (y * stampW + x) * 4;
          od[o] = ink[0];
          od[o + 1] = ink[1];
          od[o + 2] = ink[2];
          od[o + 3] = a * m;
        }
      }
      var res = document.createElement("canvas");
      res.width = stampW;
      res.height = stampH;
      res.getContext("2d").putImageData(out, 0, 0);
      if (!labelText && !inkRgb) {
        stampCache[variant] = res;
      }
      return res;
    }

    function prepareStampCache() {
      if (stampPrepPromise) return stampPrepPromise;
      var fontWait = (document.fonts && document.fonts.load)
        ? Promise.race([
            Promise.all([
              document.fonts.load('800 40px "Barlow Condensed"', "SIGHTING LOGGED"),
              document.fonts.load('400 15px "Public Sans"')
            ]),
            new Promise(function (r) { window.setTimeout(r, 1200); })
          ]).catch(function () {})
        : Promise.resolve();
      stampPrepPromise = fontWait.then(function () {
        if (!stampCache[0]) {
          bakeStampVariant(0);
          [1, 2].forEach(function (v, n) {
            window.setTimeout(function () {
              if (!stampCache[v]) bakeStampVariant(v);
            }, 120 + n * 160);
          });
        }
      });
      return stampPrepPromise;
    }

    window.setTimeout(prepareStampCache, 250);

    function showWrongStopPopup(stopName, distanceKm) {
      var old = document.getElementById("thanks-toast");
      if (old) old.remove();
      window.clearTimeout(thanksTimer);

      var el = document.createElement("div");
      el.id = "thanks-toast";
      el.className = "thanks-toast";
      el.setAttribute("role", "dialog");
      el.setAttribute("aria-modal", "true");
      el.setAttribute("aria-labelledby", "thanks-ticket-title");

      var distLabel = (distanceKm !== undefined && distanceKm !== null && isFinite(Number(distanceKm)))
        ? Number(distanceKm).toFixed(1) + " km away"
        : "Too far away";

      el.innerHTML =
        '<i class="thanks-beat" aria-hidden="true"></i>' +
        '<div class="thanks-ticket">' +
          '<div class="thanks-ticket-top">' +
            '<div class="thanks-brand">' +
              '<img class="thanks-brand-icon" src="icons/icon.svg" width="30" height="30" alt="">' +
              '<span>TransitPulse</span>' +
            '</div>' +
            '<h2 id="thanks-ticket-title">Oops! Too far from stop</h2>' +
            '<p class="thanks-ticket-copy">It looks like you aren\'t near this stop. Pick the stop you\'re actually at and try again.</p>' +
            '<dl>' +
              '<div class="thanks-kv"><dt>Selected</dt><dd class="js-oops-stop"></dd></div>' +
              '<div class="thanks-kv"><dt>Your distance</dt><dd class="js-oops-dist"></dd></div>' +
            '</dl>' +
            '<canvas class="thanks-conductor-stamp" aria-hidden="true"></canvas>' +
          '</div>' +
          '<div class="thanks-tear" aria-hidden="true"></div>' +
          '<div class="thanks-ticket-foot">' +
            '<button class="thanks-done-btn" type="button">Change stop</button>' +
          '</div>' +
        '</div>';

      el.querySelector(".js-oops-stop").textContent = stopName;
      el.querySelector(".js-oops-dist").textContent = distLabel;

      var doneBtn = el.querySelector(".thanks-done-btn");
      var stampCanvas = el.querySelector(".thanks-conductor-stamp");
      stampCanvas.width = stampW;
      stampCanvas.height = stampH;

      el.style.setProperty("--rot", (-(4 + Math.random() * 4)).toFixed(1) + "deg");
      el.style.setProperty("--dx", ((Math.random() - 0.5) * 10).toFixed(1) + "px");
      el.style.setProperty("--dy", ((Math.random() - 0.5) * 6).toFixed(1) + "px");

      document.body.appendChild(el);

      function hide() {
        document.removeEventListener("keydown", onKeyDown);
        el.classList.add("is-closing");
        window.setTimeout(function () {
          el.remove();
          if (stopsList) stopsList.scrollIntoView({ behavior: "smooth", block: "start" });
        }, 180);
      }

      function onKeyDown(e) {
        if (e.key === "Escape") hide();
      }

      doneBtn.addEventListener("click", hide);
      el.addEventListener("click", function (e) {
        if (e.target === el) hide();
      });
      document.addEventListener("keydown", onKeyDown);

      prepareStampCache().then(function () {
        var oopsBitmap = bakeStampVariant(0, "WRONG STOP", [163, 54, 31]);
        stampCanvas.getContext("2d").drawImage(oopsBitmap, 0, 0);
        if (!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) {
          void el.offsetWidth;
          el.classList.add("is-playing");
        }
      });
    }

    function showThankYou(newBadges, reportedStop, isOriginSighting) {
      var old = document.getElementById("thanks-toast");
      if (old) old.remove();
      window.clearTimeout(thanksTimer);

      var unlocked = Array.isArray(newBadges) ? newBadges : [];
      var nowTime = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      var stopLabel = getDisplayValue(reportedStop && reportedStop.name, "Selected stop");
      var routeLabel = getDisplayValue(routeName, "Bus route");

      var el = document.createElement("div");
      el.id = "thanks-toast";
      el.className = "thanks-toast";
      el.setAttribute("role", "dialog");
      el.setAttribute("aria-modal", "true");
      el.setAttribute("aria-labelledby", "thanks-ticket-title");

      el.innerHTML =
        '<i class="thanks-beat" aria-hidden="true"></i>' +
        '<div class="thanks-ticket">' +
          '<div class="thanks-ticket-top">' +
            '<div class="thanks-brand">' +
              '<img class="thanks-brand-icon" src="icons/icon.svg" width="30" height="30" alt="">' +
              '<span>TransitPulse</span>' +
            '</div>' +
            '<h2 id="thanks-ticket-title"></h2>' +
            '<p class="thanks-ticket-copy"></p>' +
            '<dl>' +
              '<div class="thanks-kv"><dt>Route</dt><dd class="js-ticket-route"></dd></div>' +
              '<div class="thanks-kv"><dt>Seen at</dt><dd class="js-ticket-stop"></dd></div>' +
              '<div class="thanks-kv"><dt>Time</dt><dd class="js-ticket-time"></dd></div>' +
            '</dl>' +
            '<canvas class="thanks-conductor-stamp" aria-hidden="true"></canvas>' +
          '</div>' +
          '<div class="thanks-ticket-foot">' +
            '<button class="thanks-done-btn" type="button">Done</button>' +
          '</div>' +
        '</div>';

      el.querySelector("#thanks-ticket-title").textContent = isOriginSighting ? "Departure logged" : "Thanks for the update";
      el.querySelector(".thanks-ticket-copy").textContent = isOriginSighting
        ? "Riders ahead on the route now know this bus has departed."
        : "Riders at the next stops can now see this bus is on its way.";
      el.querySelector(".js-ticket-route").textContent = routeLabel;
      el.querySelector(".js-ticket-stop").textContent = stopLabel;
      el.querySelector(".js-ticket-time").textContent = nowTime;

      var ticketEl = el.querySelector(".thanks-ticket");
      var footEl = el.querySelector(".thanks-ticket-foot");
      var doneBtn = el.querySelector(".thanks-done-btn");
      var stampCanvas = el.querySelector(".thanks-conductor-stamp");
      stampCanvas.width = stampW;
      stampCanvas.height = stampH;

      if (unlocked.length) {
        var tear = document.createElement("div");
        tear.className = "thanks-tear";
        tear.setAttribute("aria-hidden", "true");
        ticketEl.insertBefore(tear, footEl);

        var box = document.createElement("div");
        box.className = "thanks-badges";

        var icons = document.createElement("div");
        icons.className = "thanks-badge-icons";
        unlocked.slice(0, 3).forEach(function (b, i) {
          if (window.TransitPulseBadgeArt) {
            icons.appendChild(window.TransitPulseBadgeArt.stamp(b.id, true, window.TransitPulseBadgeArt.tilt(i * 3)));
          }
        });
        box.appendChild(icons);

        var meta = document.createElement("div");
        meta.className = "thanks-badge-meta";

        var heading = document.createElement("p");
        heading.className = "thanks-badges-title";
        heading.textContent = unlocked.length === 1 ? "Badge unlocked" : unlocked.length + " badges unlocked";
        meta.appendChild(heading);

        var copy = document.createElement("p");
        copy.className = "thanks-badge-copy";
        var names = unlocked.map(function (b) { return b.name; }).join(", ");
        copy.appendChild(document.createTextNode(names + " · "));
        var link = document.createElement("a");
        link.className = "thanks-badges-link";
        link.href = "profile.html";
        link.textContent = "See badges →";
        copy.appendChild(link);
        meta.appendChild(copy);

        box.appendChild(meta);
        ticketEl.insertBefore(box, footEl);
      }

      el.style.setProperty("--rot", (-(4 + Math.random() * 4)).toFixed(1) + "deg");
      el.style.setProperty("--dx", ((Math.random() - 0.5) * 10).toFixed(1) + "px");
      el.style.setProperty("--dy", ((Math.random() - 0.5) * 6).toFixed(1) + "px");

      document.body.appendChild(el);

      function triggerHaptic() {
        if (typeof navigator.vibrate === "function") {
          try { navigator.vibrate([25, 35, 15]); } catch (e) {}
        }
      }

      el.addEventListener("animationend", function (e) {
        if (e.animationName === "tpStampBeat") {
          triggerHaptic();
        }
      });

      function hide() {
        window.clearTimeout(thanksTimer);
        document.removeEventListener("keydown", onKeyDown);
        el.classList.add("is-closing");
        window.setTimeout(function () { el.remove(); }, 180);
      }

      function onKeyDown(e) {
        if (e.key === "Escape") hide();
      }

      doneBtn.addEventListener("click", hide);
      el.addEventListener("click", function (e) {
        if (e.target === el) hide();
      });
      document.addEventListener("keydown", onKeyDown);

      var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      prepareStampCache().then(function () {
        var ready = [];
        for (var idx = 0; idx < 3; idx++) {
          if (stampCache[idx] && idx !== stampLastIdx) ready.push(idx);
        }
        var chosenIdx = ready.length ? ready[Math.floor(Math.random() * ready.length)] : 0;
        stampLastIdx = chosenIdx;
        var chosenBitmap = stampCache[chosenIdx] || bakeStampVariant(0);
        stampCanvas.getContext("2d").drawImage(chosenBitmap, 0, 0);

        if (reducedMotion) {
          triggerHaptic();
        } else {
          void el.offsetWidth;
          el.classList.add("is-playing");
        }
      });
    }

    function showInlineInstruction(message) {
      var selectedCard = document.querySelector(".stop-card.is-selected");
      if (!selectedCard) {
        TransitPulseUI.showMessage(errorBox, message, "error");
        return;
      }
      var meta = selectedCard.querySelector(".eta-meta");
      if (meta) {
        meta.textContent = message;
        meta.className = "eta-meta eta-meta-warning";
      }
    }

    function setButtonLoading(button, label) {
      if (!button) return;
      button.disabled = true;
      button.textContent = label;
    }

    function resetButton(button, label) {
      if (!button) return;
      button.disabled = false;
      button.textContent = label;
    }

    function setLoadingState(isLoading) {
      loadingCard.classList.toggle("is-hidden", !isLoading);
      stopsList.setAttribute("aria-busy", String(isLoading));
      if (isLoading) {
        emptyCard.classList.add("is-hidden");
        retryButton.classList.add("is-hidden");
      }
    }

    var NETWORK_MESSAGE = "Can't reach TransitPulse right now. Check your internet and tap again. If the app was idle, the first try can take a minute.";

    function getDisplayValue(value, fallback) {
      if (value === undefined || value === null || String(value).trim() === "") return fallback;
      return String(value);
    }

    function getStopsError(error) {
      if (error && error.isNetworkError) return NETWORK_MESSAGE;
      return error && error.message ? error.message : "Could not load stops.";
    }

    function getEtaError(error) {
      if (error && error.isNetworkError) return NETWORK_MESSAGE;
      return error && error.message ? error.message : "Could not load the ETA.";
    }

    function getSightingError(error) {
      if (error && error.isNetworkError) return "Could not send the sighting because the server could not be reached.";
      return error && error.message ? error.message : "Could not send the sighting.";
    }
  });
})();