(() => {
  "use strict";

  // Client shell flow: ?room= -> POST /api/rooms -> POST /api/rooms/:id/join
  // -> /ws?room= -> render ring + parcel + reveal. No framework, no polling.
  var myId = null;
  var roomId = null;
  var socket = null;
  var retry = 0;
  var stateCount = null;
  var presenceCount = null;
  var partyEndedShown = false;
  var livenessTimer = null;
  var revealTimer = null;
  var lastRoundState = "lobby";

  // Round audio: Web Audio synth only, no files, no libraries. The context is
  // created lazily on the Start-button gesture (autoplay policy); a short loop
  // plays while passing and each cue is a self-ending oscillator.
  var audioCtx = null;
  var masterGain = null;
  var melodyTimer = null;
  var melodyStep = 0;
  var audioMuted = false;
  var MELODY = [523.25, 587.33, 659.25, 783.99, 880.0];

  function $(id) {
    return document.getElementById(id);
  }

  function roomFromUrl() {
    try {
      return new URLSearchParams(window.location.search).get("room");
    } catch {
      return null;
    }
  }

  // POST /api/rooms creates a fresh room; the browser stores the pid cookie.
  async function createRoom() {
    var res = await fetch("/api/rooms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({}),
    });
    if (!res.ok) throw new Error("create room failed: " + res.status);
    var body = await res.json();
    return body;
  }

  // POST /api/rooms/:id/join attaches the pid cookie to a seat.
  async function joinRoom(id) {
    var res = await fetch("/api/rooms/" + encodeURIComponent(id) + "/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({}),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error("join failed: " + res.status);
    return res.json();
  }

  function seatPoint(i, n) {
    var angle = ((-90 + (360 * i) / n) * Math.PI) / 180;
    var radius = 36;
    return {
      left: (50 + radius * Math.cos(angle)).toFixed(2) + "%",
      top: (50 + radius * Math.sin(angle)).toFixed(2) + "%",
    };
  }

  // The parcel rests just inside the holder's seat rather than on top of it,
  // so the name stays readable and the association is still obvious.
  function parcelPoint(i, n) {
    var angle = ((-90 + (360 * i) / n) * Math.PI) / 180;
    var radius = 23;
    return {
      left: (50 + radius * Math.cos(angle)).toFixed(2) + "%",
      top: (50 + radius * Math.sin(angle)).toFixed(2) + "%",
    };
  }

  function holderIdOf(msg) {
    if (!msg) return null;
    if (typeof msg.holder === "string" && msg.holder !== "") return msg.holder;
    if (Array.isArray(msg.players) && typeof msg.holderIndex === "number") {
      var p = msg.players[msg.holderIndex];
      if (p && p.id != null) return String(p.id);
    }
    return null;
  }

  function playerNameOf(players, id) {
    if (Array.isArray(players)) {
      for (var i = 0; i < players.length; i += 1) {
        var p = players[i] || {};
        if (String(p.id) === String(id)) {
          if (p.name != null && p.name !== "") return String(p.name);
          return String(p.id);
        }
      }
    }
    return String(id);
  }

  function renderRing(players) {
    var ring = $("ring");
    if (!ring) return;
    ring.textContent = "";
    var list = Array.isArray(players) ? players : [];
    for (var i = 0; i < list.length; i += 1) {
      var p = list[i] || {};
      var li = document.createElement("li");
      li.setAttribute("data-id", String(p.id != null ? p.id : i));
      var cls = "seat";
      var isBot = p.bot === true || p.isBot === true;
      if (isBot) cls += " is-bot";
      if (myId && (p.pid === myId || p.id === myId)) cls += " is-self";
      li.className = cls;
      if (list.length > 0) {
        var pt = seatPoint(i, list.length);
        li.style.left = pt.left;
        li.style.top = pt.top;
      }
      var dot = document.createElement("span");
      dot.className = "seat-dot";
      dot.setAttribute("aria-hidden", "true");
      var label = document.createElement("span");
      label.className = "seat-name";
      label.textContent =
        String(p.name != null && p.name !== "" ? p.name : p.id != null ? p.id : "player") +
        (myId && (p.pid === myId || p.id === myId) ? " (you)" : "");
      li.appendChild(dot);
      li.appendChild(label);
      ring.appendChild(li);
    }
  }

  function renderParcel(players, holderId) {
    var parcel = document.querySelector(".parcel");
    if (!parcel) return;
    var list = Array.isArray(players) ? players : [];
    var id = holderId != null ? String(holderId) : "";
    parcel.setAttribute("data-holder", id);
    var idx = -1;
    for (var i = 0; i < list.length; i += 1) {
      var p = list[i] || {};
      if (String(p.id) === id) {
        idx = i;
        break;
      }
    }
    if (idx !== -1 && list.length > 0) {
      var pt = parcelPoint(idx, list.length);
      parcel.style.left = pt.left;
      parcel.style.top = pt.top;
    }
    var ring = $("ring");
    if (ring) {
      var seats = ring.querySelectorAll(".seat");
      for (var s = 0; s < seats.length; s += 1) {
        var el = seats[s];
        if (el.getAttribute("data-id") === id && id !== "") el.classList.add("is-holder");
        else el.classList.remove("is-holder");
      }
    }
  }

  function renderReveal(msg) {
    var card = document.querySelector(".reveal-card");
    if (!card) return;
    var state = msg && msg.state;
    if (state === "revealed") {
      var holderId = holderIdOf(msg);
      var name = holderId != null ? playerNameOf(msg.players, holderId) : "";
      var layers = msg.layers;
      var latest = Array.isArray(msg.reveals) && msg.reveals.length > 0 ? msg.reveals[msg.reveals.length - 1] : null;
      var nameEl = card.querySelector(".reveal-name");
      var giftEl = card.querySelector(".reveal-gift");
      var lineEl = card.querySelector(".reveal-line");
      var layerEl = card.querySelector(".reveal-layers");
      if (nameEl) nameEl.textContent = name ? name + " unwraps" : "unwraps";
      if (giftEl) giftEl.textContent = latest && latest.card ? latest.card : "";
      if (lineEl) lineEl.textContent = latest && latest.line ? latest.line : "";
      if (layerEl) {
        var left = typeof layers === "number" ? layers : null;
        layerEl.textContent = left === null ? "" : left === 0 ? "last layer" : left + (left === 1 ? " layer left" : " layers left");
      }
      card.hidden = false;
      void card.offsetWidth;
      card.classList.add("is-open");
      if (revealTimer) clearTimeout(revealTimer);
      revealTimer = setTimeout(function () {
        card.classList.remove("is-open");
        card.hidden = true;
        revealTimer = null;
      }, 3600);
    } else {
      if (revealTimer) {
        clearTimeout(revealTimer);
        revealTimer = null;
      }
      card.classList.remove("is-open");
      card.hidden = true;
    }
  }

  function renderWinner(msg) {
    var overlay = document.querySelector(".winner");
    if (!overlay) return;
    var state = msg && msg.state;
    if (state !== "finished") {
      overlay.hidden = true;
      return;
    }
    var prize = msg && typeof msg.prize === "string" && msg.prize !== "" ? msg.prize : "Prize";
    var prizeEl = overlay.querySelector(".winner-prize");
    if (prizeEl) prizeEl.textContent = prize;
    else overlay.setAttribute("data-prize", prize);
    var nameEl = overlay.querySelector(".winner-name");
    if (nameEl) nameEl.textContent = msg.winner != null ? playerNameOf(msg.players, msg.winner) : "";
    var lineEl = overlay.querySelector(".winner-line");
    if (lineEl) {
      var revealsArr = msg && Array.isArray(msg.reveals) ? msg.reveals : [];
      var finalReveal = revealsArr.length > 0 ? revealsArr[revealsArr.length - 1] : null;
      lineEl.textContent = finalReveal && finalReveal.line ? finalReveal.line : "";
    }
    var list = overlay.querySelector(".winner-history");
    if (list) {
      list.textContent = "";
      var reveals = msg && Array.isArray(msg.reveals) ? msg.reveals : [];
      for (var i = 0; i < reveals.length; i += 1) {
        var entry = reveals[i] || {};
        var li = document.createElement("li");
        var who = entry.holder != null ? playerNameOf(msg.players, entry.holder) : "";
        var card = entry.card != null && entry.card !== "" ? String(entry.card) : "";
        li.textContent = who !== "" && card !== "" ? who + " unwrapped " + card : card || who;
        list.appendChild(li);
      }
    }
    overlay.hidden = false;
  }

  function updateRoundButtons(state) {
    lastRoundState = state;
    var startBtn = $("start-btn");
    var tapBtn = $("tap-btn");
    if (startBtn) {
      startBtn.disabled = state !== "lobby";
      // A disabled button that still says "Start the music" while music plays
      // reads as broken, so the label follows the round.
      if (state === "lobby") startBtn.textContent = "Start the music";
      else if (state === "passing") startBtn.textContent = "Music playing…";
      else if (state === "stopped") startBtn.textContent = "Music stopped";
      else if (state === "revealed") startBtn.textContent = "Unwrapping…";
      else if (state === "finished") startBtn.textContent = "Round over";
    }
    if (tapBtn) tapBtn.disabled = state !== "passing";
  }

  function renderPresence() {
    var el = $("presence");
    var n = stateCount != null ? stateCount : presenceCount;
    if (el && n != null) el.textContent = n === 1 ? "you are here" : n + " in the room";
    var code = $("room-code");
    if (code && roomId) code.textContent = roomId;
  }

  function setStatus(text, on) {
    var el = $("status");
    if (el) el.textContent = text;
    void on;
  }

  // Lazily creates (or resumes) the shared AudioContext. Null when Web Audio
  // is unavailable; resume rejections are swallowed so audio can never break
  // the round controls.
  function ensureAudio() {
    try {
      if (audioCtx) {
        try {
          var again = audioCtx.resume();
          if (again && typeof again.catch === "function") {
            again.catch(function () {});
          }
        } catch {
          // Resume is best-effort; a suspended context simply stays quiet.
        }
        return audioCtx;
      }
      var AC = window.AudioContext || window.webkitAudioContext;
      if (typeof AC !== "function") return null;
      audioCtx = new AC();
      try {
        var first = audioCtx.resume();
        if (first && typeof first.catch === "function") {
          first.catch(function () {});
        }
      } catch {
        // Resume is best-effort only.
      }
      try {
        masterGain = audioCtx.createGain();
        masterGain.gain.value = audioMuted ? 0 : 1;
        masterGain.connect(audioCtx.destination);
      } catch {
        masterGain = null;
      }
      return audioCtx;
    } catch {
      return null;
    }
  }

  // One short enveloped oscillator; muted or missing context means silence.
  function tone(freq, dur, type, delay) {
    try {
      if (audioMuted) return;
      if (!audioCtx) return;
      var t0 = audioCtx.currentTime + (typeof delay === "number" ? delay : 0);
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = type || "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.4, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      if (masterGain) {
        osc.connect(gain);
        gain.connect(masterGain);
      } else {
        osc.connect(gain);
        gain.connect(audioCtx.destination);
      }
      try {
        osc.start(t0);
      } catch {
        try {
          osc.start();
        } catch {
          // Oscillator start is best-effort only.
        }
      }
      try {
        osc.stop(t0 + dur + 0.05);
      } catch {
        // Oscillator stop is best-effort only.
      }
    } catch {
      // Audio must never break the game path.
    }
  }

  function melodyTick() {
    try {
      if (audioMuted) return;
      if (!audioCtx) return;
      tone(MELODY[melodyStep % MELODY.length], 0.18, "triangle", 0);
      melodyStep += 1;
    } catch {
      // Audio must never break the game path.
    }
  }

  // Loops the passing melody; safe to call when already looping.
  function startMelody() {
    try {
      if (melodyTimer) return;
      if (!audioCtx) return;
      try {
        if (masterGain) masterGain.gain.value = audioMuted ? 0 : 1;
      } catch {
        // Gain restore is best-effort only.
      }
      melodyStep = 0;
      melodyTimer = setInterval(melodyTick, 200);
    } catch {
      // Audio must never break the game path.
    }
  }

  // Halts the loop synchronously; short notes decay on their own so the
  // scheduler falls silent well within 500ms. Gain is left alone so the
  // stop/reveal one-shots fired right after stay audible.
  function stopMelody() {
    try {
      if (melodyTimer) {
        clearInterval(melodyTimer);
        melodyTimer = null;
      }
    } catch {
      melodyTimer = null;
    }
  }

  function playHop() {
    tone(880, 0.09, "square", 0);
  }

  function playStop() {
    tone(220, 0.6, "sawtooth", 0);
    tone(277.18, 0.6, "sawtooth", 0);
    tone(329.63, 0.6, "sawtooth", 0);
  }

  function playShimmer() {
    tone(1318.5, 0.25, "sine", 0);
    tone(1567.98, 0.25, "sine", 0.09);
    tone(2093.0, 0.35, "sine", 0.18);
  }

  // Maps authoritative snapshots to audio so a missed event can never leave
  // music running; finish and lobby always silence the loop.
  function routeStateAudio(state) {
    try {
      if (state === "passing") {
        if (audioCtx && !melodyTimer) startMelody();
      } else if (state === "stopped") {
        stopMelody();
        playStop();
      } else if (state === "revealed") {
        stopMelody();
        playShimmer();
      } else {
        stopMelody();
      }
    } catch {
      // Audio must never break the state path.
    }
  }

  // One-shot cues per event kind; the state snapshot stays the authoritative
  // silencer so the scheduler halts within 500ms of either signal.
  function routeEventAudio(kind) {
    try {
      if (kind === "pass") playHop();
      else if (kind === "stop") {
        stopMelody();
        playStop();
      } else if (kind === "reveal") playShimmer();
      else if (kind === "finish") {
        stopMelody();
        playShimmer();
      }
    } catch {
      // Audio must never break the event path.
    }
  }

  // Reconnect with exponential backoff: a dropped socket surfaces
  // reconnecting status and retries on a growing delay, re-attaching the
  // same pid seat via the cookie handshake. Never shows a failure screen here.
  function scheduleReconnectWithBackoff() {
    // reconnect with exponential backoff
    setTimeout(function () {
      connectRoom(roomId);
    }, 400 * 2 ** retry);
  }

  // Liveness poll: GET /api/rooms/:id with the pid cookie attached
  // (credentials: "same-origin"). Only an explicit 404 means the room is
  // gone; network failures and non-404s stay in reconnecting and retry.
  async function checkRoomAlive() {
    if (!roomId) return true;
    var res;
    try {
      res = await fetch("/api/rooms/" + encodeURIComponent(roomId), {
        method: "GET",
        credentials: "same-origin",
      });
    } catch {
      return true;
    }
    if (res.status === 404) {
      showPartyEnded();
      return false;
    }
    return true;
  }

  function startLivenessPoll() {
    try {
      if (livenessTimer) clearInterval(livenessTimer);
    } catch {
      // Clearing the previous poll is best-effort only.
    }
    livenessTimer = setInterval(checkRoomAlive, 3000);
  }

  // Stale-room overlay: a dead room explains itself with party ended text
  // plus a New room button that POSTs /api/rooms and re-joins. Built
  // dynamically so index.html stays untouched.
  function showPartyEnded() {
    if (partyEndedShown) return;
    partyEndedShown = true;
    try {
      if (livenessTimer) {
        clearInterval(livenessTimer);
        livenessTimer = null;
      }
    } catch {
      // Clearing the poll is best-effort only.
    }
    try {
      if (socket) {
        try {
          socket.onclose = null;
          socket.close();
        } catch {
          // Ignore close failures while showing the overlay.
        }
      }
    } catch {
      // Socket teardown must never break the overlay.
    }
    setStatus("party ended", false);
    try {
      var existing = document.getElementById("party-ended");
      if (existing) {
        existing.hidden = false;
        return;
      }
      var overlay = document.createElement("div");
      overlay.id = "party-ended";
      var msg = document.createElement("p");
      msg.textContent = "party ended";
      overlay.appendChild(msg);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "New room";
      btn.addEventListener("click", function () {
        // POST /api/rooms with credentials, then replaceState to the fresh
        // room and join to re-attach the pid seat before reconnecting.
        createRoom()
          .then(function (made) {
            roomId = made.roomId;
            stateCount = Array.isArray(made.players) ? made.players.length : null;
            window.history.replaceState(null, "", "/?room=" + encodeURIComponent(roomId));
            return joinRoom(roomId);
          })
          .then(function (joined) {
            if (joined) {
              myId = joined.playerId;
              if (Array.isArray(joined.players)) {
                stateCount = joined.players.length;
                renderRing(joined.players);
              }
            }
            renderPresence();
            var code = document.getElementById("room-code");
            if (code && roomId) code.textContent = roomId;
            overlay.hidden = true;
            retry = 0;
            partyEndedShown = false;
            startLivenessPoll();
            connectRoom(roomId);
          })
          .catch(function () {
            // Stay on party ended; the button stays usable.
            setStatus("party ended", false);
          });
      });
      overlay.appendChild(btn);
      if (document.body) document.body.appendChild(overlay);
    } catch {
      // The overlay must never throw the stale-room path.
    }
  }

  function connectRoom(id) {
    // Build the socket URL with the URL API. A hand-concatenated
    // proto + "//" + host has no scheme separator, so the browser resolves it
    // as a relative path and the handshake 400s.
    var socketUrl = new URL("/ws", window.location.href);
    socketUrl.protocol = socketUrl.protocol === "https:" ? "wss:" : "ws:";
    socketUrl.searchParams.set("room", id);
    // The pid cookie travels with the handshake automatically.
    socket = new WebSocket(socketUrl.toString());

    socket.onopen = function () {
      retry = 0;
      setStatus("connected", true);
    };

    socket.onclose = function () {
      setStatus("reconnecting…", false);
      retry = Math.min(retry + 1, 6);
      // Immediate liveness check on every close: only 404 aborts backoff.
      try {
        checkRoomAlive().then(
          function (alive) {
            if (alive === false) return;
            scheduleReconnectWithBackoff();
          },
          function () {
            scheduleReconnectWithBackoff();
          }
        );
      } catch {
        scheduleReconnectWithBackoff();
      }
    };

    socket.onerror = function () {
      try {
        socket.close();
      } catch {
        // onclose schedules the backoff reconnect.
      }
    };

    socket.onmessage = function (event) {
      var msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "hello") {
        if (typeof msg.players === "number") {
          presenceCount = msg.players;
          renderPresence();
        }
        setStatus("connected", true);
      } else if (msg.type === "state") {
        if (Array.isArray(msg.players)) {
          stateCount = msg.players.length;
          renderRing(msg.players);
          try {
            renderParcel(msg.players, holderIdOf(msg));
          } catch {
            // Parcel is decorative; a bad snapshot must never break the ring.
          }
        }
        try {
          renderReveal(msg);
        } catch {
          // Reveal failures must never break the state path.
        }
        try {
          renderWinner(msg);
        } catch {
          // Winner failures must never break the state path.
        }
        try {
          updateRoundButtons(msg.state);
        } catch {
          // Button gating must never break the state path.
        }
        try {
          routeStateAudio(msg.state);
        } catch {
          // Audio must never break the state path.
        }
        renderPresence();
      } else if (msg.type === "presence") {
        if (typeof msg.players === "number") {
          presenceCount = msg.players;
          renderPresence();
        }
      } else if (msg.type === "event") {
        // Game events (pass/stop/reveal/finish) are rendered via state snapshots.
        try {
          routeEventAudio(msg.kind);
        } catch {
          // Audio must never break the event path.
        }
      } else if (msg.type === "error") {
        setStatus("reconnecting…", false);
        checkRoomAlive();
      }
    };
  }

  async function boot() {
    var wanted = roomFromUrl();
    try {
      if (wanted) {
        roomId = wanted;
      } else {
        var made = await createRoom();
        roomId = made.roomId;
        stateCount = Array.isArray(made.players) ? made.players.length : null;
        window.history.replaceState(null, "", "/?room=" + encodeURIComponent(roomId));
        if (Array.isArray(made.players)) renderRing(made.players);
        if (made.playerId) myId = made.playerId;
      }

      var code = $("room-code");
      if (code && roomId) code.textContent = roomId;

      var joined = await joinRoom(roomId);
      if (!joined) {
        showPartyEnded();
        return;
      }
      myId = joined.playerId;
      if (Array.isArray(joined.players)) {
        stateCount = joined.players.length;
        renderRing(joined.players);
      }
      renderPresence();
      connectRoom(roomId);
      startLivenessPoll();
    } catch {
      setStatus("could not load room", false);
    }
  }

  // In-memory mute toggle (no persistence); gates every oscillator so no
  // sound starts while muted. Created here so index.html stays untouched.
  function wireMuteButton() {
    try {
      if ($("mute-btn")) return;
      var tapBtn = $("tap-btn");
      var btn = document.createElement("button");
      btn.id = "mute-btn";
      // Shared ghost-button styling lives in style.css; the hook is best-effort only.
      try {
        btn.classList.add("pill");
      } catch {
        // Class hook is best-effort only.
      }
      btn.type = "button";
      btn.textContent = "Sound off";
      btn.addEventListener("click", function () {
        try {
          audioMuted = !audioMuted;
          try {
            if (masterGain) masterGain.gain.value = audioMuted ? 0 : 1;
          } catch {
            // Gain flip is best-effort only.
          }
          btn.textContent = audioMuted ? "Sound on" : "Sound off";
        } catch {
          // The mute toggle must never throw.
        }
      });
      try {
        if (tapBtn && tapBtn.parentNode) tapBtn.parentNode.insertBefore(btn, tapBtn.nextSibling);
        else if (document.body) document.body.appendChild(btn);
      } catch {
        // Placement is best-effort only.
      }
    } catch {
      // Mute wiring must never break boot.
    }
  }

  function wireCopyLink() {
    var btn = $("copy-link");
    if (!btn) return;
    var original = btn.textContent;
    btn.addEventListener("click", function () {
      var link = window.location.href;
      function done() {
        btn.textContent = "Copied!";
        setTimeout(function () {
          btn.textContent = original;
        }, 1500);
      }
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(link).then(done, function () {
            fallbackCopy(link, done);
          });
        } else {
          fallbackCopy(link, done);
        }
      } catch {
        fallbackCopy(link, done);
      }
    });
  }

  function fallbackCopy(text, done) {
    try {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } catch {
        // Clipboard fallback is best-effort only.
      }
      document.body.removeChild(area);
    } catch {
      // Clipboard fallback is best-effort only.
    }
    done();
  }

  function wireRoundControls() {
    var startBtn = $("start-btn");
    if (startBtn) {
      startBtn.addEventListener("click", function () {
        try {
          ensureAudio();
          startMelody();
        } catch {
          // Audio must never break the start path.
        }
        if (!roomId) {
          setStatus("no room", false);
          return;
        }
        startBtn.disabled = true;
        fetch("/api/rooms/" + encodeURIComponent(roomId) + "/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({}),
        })
          .then(function (res) {
            if (!res.ok && res.status !== 409) setStatus("start failed", false);
          })
          .catch(function () {
            setStatus("start failed", false);
          })
          .finally(function () {
            try {
              updateRoundButtons(lastRoundState);
            } catch {
              // Gating must never throw the control path.
            }
          });
        try {
          if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: "start" }));
        } catch {
          // WS send is fire-and-forget; HTTP is authoritative.
        }
      });
    }
    var tapBtn = $("tap-btn");
    if (tapBtn) {
      tapBtn.addEventListener("click", function () {
        if (!roomId) {
          setStatus("no room", false);
          return;
        }
        tapBtn.disabled = true;
        fetch("/api/rooms/" + encodeURIComponent(roomId) + "/tap", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({}),
        })
          .then(function (res) {
            if (!res.ok && res.status !== 409) setStatus("tap failed", false);
          })
          .catch(function () {
            setStatus("tap failed", false);
          })
          .finally(function () {
            try {
              updateRoundButtons(lastRoundState);
            } catch {
              // Gating must never throw the control path.
            }
          });
        try {
          if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: "tap" }));
        } catch {
          // WS send is fire-and-forget; HTTP is authoritative.
        }
      });
    }
    var againBtn = $("play-again");
    if (againBtn) {
      againBtn.addEventListener("click", function () {
        if (!roomId) {
          setStatus("no room", false);
          return;
        }
        againBtn.disabled = true;
        fetch("/api/rooms/" + encodeURIComponent(roomId) + "/reset", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({}),
        })
          .then(function (res) {
            if (!res.ok) setStatus("replay failed", false);
          })
          .catch(function () {
            setStatus("replay failed", false);
          })
          .finally(function () {
            try {
              againBtn.disabled = false;
            } catch {
              // Gating must never throw the control path.
            }
          });
      });
    }
  }

  function wireWinnerShare() {
    var btn = $("winner-share");
    if (!btn) return;
    var original = btn.textContent;
    btn.addEventListener("click", function () {
      var link = window.location.href;
      function done() {
        btn.textContent = "Copied!";
        setTimeout(function () {
          btn.textContent = original;
        }, 1500);
      }
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(link).then(done, function () {
            fallbackCopy(link, done);
          });
        } else {
          fallbackCopy(link, done);
        }
      } catch {
        fallbackCopy(link, done);
      }
    });
  }

  wireCopyLink();
  wireRoundControls();
  wireWinnerShare();
  wireMuteButton();
  boot();
})();
