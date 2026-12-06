(() => {
  "use strict";

  // Client shell flow: ?room= -> POST /api/rooms -> POST /api/rooms/:id/join
  // -> /ws?room= -> render ring + presence. No framework, no polling.
  var myId = null;
  var roomId = null;
  var socket = null;
  var retry = 0;
  var stateCount = null;
  var presenceCount = null;
  var retriedGoneRoom = false;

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

  function renderPresence() {
    var el = $("presence");
    var n = stateCount != null ? stateCount : presenceCount;
    if (el && n != null) el.textContent = n + " participants";
    var code = $("room-code");
    if (code && roomId) code.textContent = roomId;
  }

  function setStatus(text, on) {
    var el = $("status");
    if (el) el.textContent = text;
    void on;
  }

  function connectRoom(id) {
    var proto = window.location.protocol === "https:" ? "wss" : "ws";
    // The pid cookie travels with the handshake automatically.
    socket = new WebSocket(proto + "//" + window.location.host + "/ws?room=" + encodeURIComponent(id));

    socket.onopen = function () {
      retry = 0;
      setStatus("connected", true);
    };

    socket.onclose = function () {
      setStatus("reconnecting…", false);
      retry = Math.min(retry + 1, 6);
      setTimeout(function () {
        connectRoom(roomId);
      }, 400 * 2 ** retry);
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
        }
        renderPresence();
      } else if (msg.type === "presence") {
        if (typeof msg.players === "number") {
          presenceCount = msg.players;
          renderPresence();
        }
      } else if (msg.type === "event") {
        // Game events (pass/stop/reveal/finish) are out of scope for the shell.
      } else if (msg.type === "error") {
        fallBackToFreshRoom();
      }
    };
  }

  async function fallBackToFreshRoom() {
    if (retriedGoneRoom) return;
    retriedGoneRoom = true;
    try {
      if (socket) {
        try {
          socket.onclose = null;
          socket.close();
        } catch {
          // Ignore close failures during fallback.
        }
      }
      var made = await createRoom();
      roomId = made.roomId;
      stateCount = Array.isArray(made.players) ? made.players.length : null;
      window.history.replaceState(null, "", "/?room=" + encodeURIComponent(roomId));
      var joined = await joinRoom(roomId);
      if (joined) {
        myId = joined.playerId;
        if (Array.isArray(joined.players)) {
          stateCount = joined.players.length;
          renderRing(joined.players);
        }
      }
      renderPresence();
      retry = 0;
      connectRoom(roomId);
    } catch {
      setStatus("could not load room", false);
    }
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
        await fallBackToFreshRoom();
        return;
      }
      myId = joined.playerId;
      if (Array.isArray(joined.players)) {
        stateCount = joined.players.length;
        renderRing(joined.players);
      }
      renderPresence();
      connectRoom(roomId);
    } catch {
      setStatus("could not load room", false);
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

  wireCopyLink();
  boot();
})();
