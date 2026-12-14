/* SoundDeck - iPad YouTube Deck + iPhone WebRTC Remote */
(function (root) {
  "use strict";

  const PEER_PREFIX = "sounddeck-v1-";
  const STORAGE_QUEUE = "sounddeck_queue_v1";
  const STORAGE_ROOM = "sounddeck_room_v1";
  const STORAGE_ROLE = "sounddeck_role_v1";
  const STORAGE_LAST_ROOM = "sounddeck_last_room_v1";
  // shortcut: uses public Piped API instances for keyless YouTube search; add YouTube Data API proxy if both go down
  const SEARCH_ENDPOINTS = [
    "https://api.piped.private.coffee",
    "https://pipedapi.ducks.party",
  ];

  function parseYouTubeId(raw) {
    if (!raw || typeof raw !== "string") return null;
    const text = raw.trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(text)) return text;

    let url;
    try {
      url = new URL(text.startsWith("http") ? text : "https://" + text);
    } catch {
      return null;
    }

    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      const v = url.searchParams.get("v");
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length >= 2 && ["shorts", "embed", "live", "v"].includes(parts[0])) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
    return null;
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const total = Math.floor(sec);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m + ":" + String(s).padStart(2, "0");
  }

  function randomRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  function thumbUrl(videoId) {
    return "https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg";
  }

  function normalizePipedResults(items) {
    if (!Array.isArray(items)) return [];
    const results = [];
    for (const item of items) {
      if (!item || item.type !== "stream" || !item.url) continue;
      const id = parseYouTubeId("https://youtube.com" + item.url);
      if (!id) continue;
      results.push({
        id,
        title: String(item.title || id),
        author: String(item.uploaderName || ""),
        duration: Number.isFinite(item.duration) && item.duration > 0 ? item.duration : 0,
      });
      if (results.length >= 8) break;
    }
    return results;
  }

  // Export pure helpers for Node self-tests
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { parseYouTubeId, formatTime, randomRoomCode, thumbUrl, normalizePipedResults };
    return;
  }

  // --- Browser UI ---
  const $ = (id) => document.getElementById(id);

  const state = {
    mode: null,
    room: "",
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    volume: 80,
    muted: false,
    unlocked: false,
  };

  let peer = null;
  const hostConns = new Map();
  let remoteConn = null;
  let ytPlayer = null;
  let ytReady = false;
  let pendingLoadId = null;
  let syncTimer = null;
  let reconnectTimer = null;
  let autoReconnect = false;
  let isSeeking = false;

  function setTopStatus(text, isLive) {
    const el = $("topbarStatus");
    el.textContent = text;
    el.classList.toggle("is-live", Boolean(isLive));
  }

  function showView(name) {
    $("viewPicker").classList.toggle("hidden", name !== "picker");
    $("viewDeck").classList.toggle("hidden", name !== "deck");
    $("viewRemote").classList.toggle("hidden", name !== "remote");
  }

  function loadSavedQueue() {
    try {
      const raw = localStorage.getItem(STORAGE_QUEUE);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        state.queue = parsed.filter((t) => t && parseYouTubeId(t.id));
      }
    } catch {
      state.queue = [];
    }
  }

  function saveQueue() {
    try {
      localStorage.setItem(STORAGE_QUEUE, JSON.stringify(state.queue));
    } catch {
      // Ignore storage quota errors
    }
  }

  async function fetchVideoTitle(videoId) {
    try {
      const res = await fetch(
        "https://www.youtube.com/oembed?url=" +
          encodeURIComponent("https://www.youtube.com/watch?v=" + videoId) +
          "&format=json"
      );
      if (!res.ok) return "YouTube (" + videoId + ")";
      const data = await res.json();
      return data.title || "YouTube (" + videoId + ")";
    } catch {
      return "YouTube (" + videoId + ")";
    }
  }

  async function searchYouTube(query) {
    const q = encodeURIComponent(query.trim());
    for (const base of SEARCH_ENDPOINTS) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      try {
        const res = await fetch(base + "/search?q=" + q + "&filter=videos", {
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (!res.ok) continue;
        const data = await res.json();
        const list = normalizePipedResults(data && data.items);
        if (list.length > 0) return list;
      } catch {
        clearTimeout(timer);
      }
    }
    return null;
  }

  function renderSearchResults(listEl, results, onPick) {
    listEl.innerHTML = "";
    if (!results || results.length === 0) {
      listEl.classList.add("hidden");
      return;
    }

    results.forEach((item) => {
      const li = document.createElement("li");
      li.className = "search-item";

      const img = document.createElement("img");
      img.className = "queue-thumb";
      img.src = thumbUrl(item.id);
      img.alt = "";

      const meta = document.createElement("div");
      meta.className = "search-meta";

      const title = document.createElement("span");
      title.className = "search-title";
      title.textContent = item.title;

      const sub = document.createElement("span");
      sub.className = "search-sub tabular";
      const dur = item.duration > 0 ? formatTime(item.duration) : "Live";
      sub.textContent = item.author ? item.author + " · " + dur : dur;

      meta.append(title, sub);

      const btns = document.createElement("div");
      btns.className = "search-btns";

      const playBtn = document.createElement("button");
      playBtn.type = "button";
      playBtn.className = "btn-mini btn-mini-play";
      playBtn.textContent = "เล่นเลย";
      playBtn.addEventListener("click", () => onPick(item, true));

      const queueBtn = document.createElement("button");
      queueBtn.type = "button";
      queueBtn.className = "btn-mini btn-mini-queue";
      queueBtn.textContent = "+ คิว";
      queueBtn.addEventListener("click", () => onPick(item, false));

      btns.append(playBtn, queueBtn);
      li.append(img, meta, btns);
      listEl.appendChild(li);
    });

    listEl.classList.remove("hidden");
  }

  function renderQueueList(listEl, countEl, onSelect, onRemove) {
    countEl.textContent = String(state.queue.length);
    listEl.innerHTML = "";

    if (state.queue.length === 0) {
      const li = document.createElement("li");
      li.className = "queue-empty";
      li.textContent = "ยังไม่มีเพลงในคิว";
      listEl.appendChild(li);
      return;
    }

    state.queue.forEach((item, idx) => {
      const li = document.createElement("li");
      li.className = "queue-item" + (idx === state.currentIndex ? " is-active" : "");

      const img = document.createElement("img");
      img.className = "queue-thumb";
      img.src = thumbUrl(item.id);
      img.alt = "";

      const titleBtn = document.createElement("button");
      titleBtn.type = "button";
      titleBtn.className = "queue-title";
      titleBtn.textContent = item.title || item.id;
      titleBtn.addEventListener("click", () => onSelect(idx));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn-text";
      delBtn.textContent = "ลบ";
      delBtn.setAttribute("aria-label", "ลบเพลงออกจากคิว");
      delBtn.addEventListener("click", () => onRemove(idx));

      li.append(img, titleBtn, delBtn);
      listEl.appendChild(li);
    });
  }

  // --- iPad Deck Mode ---
  function initDeckMode() {
    state.mode = "deck";
    try { localStorage.setItem(STORAGE_ROLE, "deck"); } catch {}
    showView("deck");
    loadSavedQueue();

    const savedRoom = localStorage.getItem(STORAGE_ROOM);
    state.room = savedRoom && /^[A-Z0-9]{4}$/.test(savedRoom) ? savedRoom : randomRoomCode();
    localStorage.setItem(STORAGE_ROOM, state.room);
    $("deckRoomCode").textContent = state.room;

    const remoteUrl = buildRemoteUrl(state.room);
    renderQr(remoteUrl);
    renderDeckUI();
    initYouTubePlayer();
    initDeckPeer();
    requestWakeLock();
  }

  function buildRemoteUrl(room) {
    const base = window.location.origin + window.location.pathname;
    return base + "?mode=remote&room=" + encodeURIComponent(room);
  }

  function renderQr(url) {
    const box = $("qrContainer");
    box.innerHTML = "";
    if (typeof root.QRCode === "function") {
      new root.QRCode(box, {
        text: url,
        width: 148,
        height: 148,
        colorDark: "#0e1012",
        colorLight: "#ffffff",
        correctLevel: root.QRCode.CorrectLevel.M,
      });
    } else {
      box.textContent = state.room;
    }
  }

  function requestWakeLock() {
    if ("wakeLock" in navigator) {
      navigator.wakeLock.request("screen").catch(() => {});
    }
  }

  function initYouTubePlayer() {
    if (root.YT && root.YT.Player) {
      createPlayer();
    } else {
      root.onYouTubeIframeAPIReady = createPlayer;
    }
  }

  function createPlayer() {
    if (ytPlayer) return;
    ytPlayer = new root.YT.Player("ytPlayer", {
      width: "100%",
      height: "100%",
      playerVars: {
        playsinline: 1,
        rel: 0,
        modestbranding: 1,
        controls: 1,
      },
      events: {
        onReady: () => {
          ytReady = true;
          ytPlayer.setVolume(state.volume);
          if (pendingLoadId) {
            ytPlayer.loadVideoById(pendingLoadId);
            pendingLoadId = null;
          }
          startSyncLoop();
        },
        onStateChange: (ev) => {
          const YTState = root.YT.PlayerState;
          if (ev.data === YTState.PLAYING) {
            state.isPlaying = true;
            const data = ytPlayer.getVideoData ? ytPlayer.getVideoData() : null;
            if (data && data.title && state.queue[state.currentIndex]) {
              state.queue[state.currentIndex].title = data.title;
              saveQueue();
            }
          } else if (ev.data === YTState.PAUSED) {
            state.isPlaying = false;
          } else if (ev.data === YTState.ENDED) {
            state.isPlaying = false;
            playNextTrack();
          }
          updateTimeFromPlayer();
          renderDeckUI();
          broadcastState();
        },
      },
    });
  }

  function initDeckPeer() {
    if (typeof root.Peer !== "function") {
      setTopStatus("โหลดระบบเชื่อมต่อไม่สำเร็จ", false);
      return;
    }
    setTopStatus("กำลังเปิดห้อง " + state.room, false);
    // shortcut: uses public PeerJS cloud signaling server; move to self-hosted PeerServer if heavy traffic
    peer = new root.Peer(PEER_PREFIX + state.room);

    peer.on("open", () => {
      setTopStatus("ห้อง " + state.room + " พร้อมรับรีโมต", true);
    });

    peer.on("connection", (conn) => {
      conn.on("open", () => {
        hostConns.set(conn.peer, conn);
        updatePeerCount();
        conn.send({ type: "state", payload: getSnapshot() });
      });

      conn.on("data", (msg) => {
        handleRemoteCommand(msg);
      });

      conn.on("close", () => {
        hostConns.delete(conn.peer);
        updatePeerCount();
      });
    });

    peer.on("disconnected", () => {
      setTopStatus("กำลังเชื่อมต่อห้อง " + state.room + " ใหม่...", false);
      if (peer && !peer.destroyed) {
        setTimeout(() => {
          if (peer && !peer.destroyed && peer.disconnected) peer.reconnect();
        }, 2000);
      }
    });

    peer.on("error", (err) => {
      if (err && err.type === "unavailable-id") {
        state.room = randomRoomCode();
        localStorage.setItem(STORAGE_ROOM, state.room);
        $("deckRoomCode").textContent = state.room;
        renderQr(buildRemoteUrl(state.room));
        peer.destroy();
        initDeckPeer();
        return;
      }
      setTopStatus("เชื่อมต่อเซิร์ฟเวอร์ขัดข้อง", false);
    });
  }

  function updatePeerCount() {
    const count = hostConns.size;
    $("deckPeerInfo").textContent =
      count > 0 ? "เชื่อมต่อ iPhone แล้ว " + count + " เครื่อง" : "รอ iPhone เชื่อมต่อ...";
  }

  function getSnapshot() {
    return {
      room: state.room,
      queue: state.queue,
      currentIndex: state.currentIndex,
      isPlaying: state.isPlaying,
      currentTime: state.currentTime,
      duration: state.duration,
      volume: state.volume,
      muted: state.muted,
    };
  }

  function broadcastState() {
    const msg = { type: "state", payload: getSnapshot() };
    hostConns.forEach((conn) => {
      if (conn.open) conn.send(msg);
    });
  }

  function updateTimeFromPlayer() {
    if (!ytReady || !ytPlayer) return;
    if (typeof ytPlayer.getCurrentTime === "function") {
      state.currentTime = ytPlayer.getCurrentTime() || 0;
    }
    if (typeof ytPlayer.getDuration === "function") {
      state.duration = ytPlayer.getDuration() || 0;
    }
  }

  function startSyncLoop() {
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = setInterval(() => {
      if (!ytReady || !ytPlayer) return;
      updateTimeFromPlayer();
      if (!isSeeking) {
        $("deckCurrentTime").textContent = formatTime(state.currentTime);
        $("deckDuration").textContent = formatTime(state.duration);
        $("deckSeek").max = String(Math.max(1, Math.floor(state.duration)));
        $("deckSeek").value = String(Math.floor(state.currentTime));
      }
      if (state.isPlaying && hostConns.size > 0) {
        broadcastState();
      }
    }, 500);
  }

  function loadTrackAt(index, autoPlay) {
    if (index < 0 || index >= state.queue.length) return;
    state.currentIndex = index;
    const track = state.queue[index];
    $("videoEmpty").classList.add("hidden");

    if (ytReady && ytPlayer) {
      if (autoPlay) {
        ytPlayer.loadVideoById(track.id);
      } else {
        ytPlayer.cueVideoById(track.id);
      }
    } else {
      pendingLoadId = track.id;
    }
    renderDeckUI();
    broadcastState();
  }

  function togglePlayPause() {
    if (state.queue.length === 0) return;
    if (state.currentIndex < 0) {
      loadTrackAt(0, true);
      return;
    }
    if (!ytReady || !ytPlayer) return;
    if (state.isPlaying) {
      ytPlayer.pauseVideo();
    } else {
      ytPlayer.playVideo();
    }
  }

  function playNextTrack() {
    if (state.queue.length === 0) return;
    const next = state.currentIndex + 1;
    if (next < state.queue.length) {
      loadTrackAt(next, true);
    }
  }

  function playPrevTrack() {
    if (state.queue.length === 0) return;
    if (state.currentTime > 3 && ytReady && ytPlayer) {
      ytPlayer.seekTo(0, true);
      return;
    }
    const prev = Math.max(0, state.currentIndex - 1);
    loadTrackAt(prev, true);
  }

  async function addTrackToQueue(rawInput, playNow, presetTitle) {
    const id = parseYouTubeId(rawInput);
    if (!id) return false;
    const title = presetTitle || (await fetchVideoTitle(id));
    const entry = { id, title };
    state.queue.push(entry);
    saveQueue();

    const newIdx = state.queue.length - 1;
    if (playNow || state.currentIndex === -1) {
      loadTrackAt(newIdx, true);
    } else {
      renderDeckUI();
      broadcastState();
    }
    return true;
  }

  function removeTrackAt(index) {
    if (index < 0 || index >= state.queue.length) return;
    state.queue.splice(index, 1);
    saveQueue();

    if (state.queue.length === 0) {
      state.currentIndex = -1;
      state.isPlaying = false;
      if (ytReady && ytPlayer) ytPlayer.stopVideo();
    } else if (index === state.currentIndex) {
      const nextIdx = Math.min(index, state.queue.length - 1);
      loadTrackAt(nextIdx, state.isPlaying);
    } else if (index < state.currentIndex) {
      state.currentIndex -= 1;
    }
    renderDeckUI();
    broadcastState();
  }

  function clearQueue() {
    state.queue = [];
    state.currentIndex = -1;
    state.isPlaying = false;
    saveQueue();
    if (ytReady && ytPlayer) ytPlayer.stopVideo();
    renderDeckUI();
    broadcastState();
  }

  function setDeckVolume(vol) {
    const clamped = Math.max(0, Math.min(100, Number(vol) || 0));
    state.volume = clamped;
    if (ytReady && ytPlayer) {
      ytPlayer.setVolume(clamped);
      if (clamped > 0 && state.muted) {
        ytPlayer.unMute();
        state.muted = false;
      }
    }
    $("deckVolume").value = String(clamped);
    broadcastState();
  }

  function toggleDeckMute() {
    if (!ytReady || !ytPlayer) return;
    state.muted = !state.muted;
    if (state.muted) ytPlayer.mute();
    else ytPlayer.unMute();
    broadcastState();
  }

  function handleRemoteCommand(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "togglePlay":
        togglePlayPause();
        break;
      case "next":
        playNextTrack();
        break;
      case "prev":
        playPrevTrack();
        break;
      case "seek":
        if (ytReady && ytPlayer) {
          ytPlayer.seekTo(Math.max(0, Number(msg.time) || 0), true);
          state.currentTime = Math.max(0, Number(msg.time) || 0);
          broadcastState();
        }
        break;
      case "seekDelta":
        if (ytReady && ytPlayer) {
          const target = Math.max(0, (ytPlayer.getCurrentTime() || 0) + (Number(msg.delta) || 0));
          ytPlayer.seekTo(target, true);
          state.currentTime = target;
          broadcastState();
        }
        break;
      case "volume":
        setDeckVolume(msg.value);
        break;
      case "toggleMute":
        toggleDeckMute();
        break;
      case "add":
        addTrackToQueue(msg.url, Boolean(msg.playNow), msg.title);
        break;
      case "select":
        loadTrackAt(Number(msg.index), true);
        break;
      case "remove":
        removeTrackAt(Number(msg.index));
        break;
      case "clear":
        clearQueue();
        break;
    }
  }

  function renderDeckUI() {
    const current = state.queue[state.currentIndex];
    $("deckTrackTitle").textContent = current ? current.title : "รอรับเพลงจากรีโมต";
    $("deckPlayPause").textContent = state.isPlaying ? "หยุด" : "เล่น";
    $("deckVolume").value = String(state.volume);
    $("videoEmpty").classList.toggle("hidden", !state.unlocked || state.queue.length > 0);
    renderQueueList(
      $("deckQueueList"),
      $("deckQueueCount"),
      (idx) => loadTrackAt(idx, true),
      (idx) => removeTrackAt(idx)
    );
  }

  // --- iPhone Remote Mode ---
  function initRemoteMode(roomParam) {
    state.mode = "remote";
    try { localStorage.setItem(STORAGE_ROLE, "remote"); } catch {}
    showView("remote");
    const saved = roomParam || (function () {
      try { return localStorage.getItem(STORAGE_LAST_ROOM) || ""; } catch { return ""; }
    })();
    if (saved) {
      const clean = saved.trim().toUpperCase();
      $("remoteRoomInput").value = clean;
      connectToDeck(clean);
    } else {
      setTopStatus("กรอกรหัสห้องจาก iPad", false);
    }
  }

  function scheduleReconnect(roomCode) {
    if (!autoReconnect || state.mode !== "remote") return;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      if (autoReconnect && (!remoteConn || !remoteConn.open)) {
        connectToDeck(roomCode, true);
      }
    }, 3000);
  }

  function connectToDeck(roomCode, isRetry) {
    const clean = roomCode.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,6}$/.test(clean)) {
      $("remoteConnectMsg").textContent = "กรุณากรอกรหัสห้อง 4 ตัวอักษร";
      return;
    }

    autoReconnect = true;
    state.room = clean;
    try { localStorage.setItem(STORAGE_LAST_ROOM, clean); } catch {}
    if (reconnectTimer) clearTimeout(reconnectTimer);

    $("remoteConnectMsg").textContent = isRetry
      ? "รอ iPad ห้อง " + clean + " เปิดใช้งาน... (ลองใหม่ทุก 3 วินาที)"
      : "กำลังเชื่อมต่อไปยังห้อง " + clean + "...";
    setTopStatus("กำลังเชื่อมต่อห้อง " + clean + "...", false);

    if (peer) peer.destroy();
    peer = new root.Peer();

    peer.on("open", () => {
      remoteConn = peer.connect(PEER_PREFIX + clean, { reliable: true });

      remoteConn.on("open", () => {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        $("remoteConnectBox").classList.add("hidden");
        $("remoteControls").classList.remove("hidden");
        $("remoteConnectMsg").textContent = "";
        setTopStatus("เชื่อมต่อห้อง " + clean + " แล้ว", true);
      });

      remoteConn.on("data", (msg) => {
        if (msg && msg.type === "state" && msg.payload) {
          applyRemoteSnapshot(msg.payload);
        }
      });

      remoteConn.on("close", () => {
        setTopStatus("กำลังเชื่อมต่อใหม่...", false);
        $("remoteConnectBox").classList.remove("hidden");
        $("remoteControls").classList.add("hidden");
        $("remoteConnectMsg").textContent = "การเชื่อมต่อหลุด กำลังต่อห้อง " + clean + " ให้อัตโนมัติ...";
        scheduleReconnect(clean);
      });
    });

    peer.on("error", () => {
      setTopStatus("รอ iPad ห้อง " + clean, false);
      $("remoteConnectMsg").textContent = "ยังไม่พบ iPad ห้อง " + clean + " กำลังลองเชื่อมต่ออัตโนมัติ...";
      scheduleReconnect(clean);
    });
  }

  function sendCmd(payload) {
    if (remoteConn && remoteConn.open) {
      remoteConn.send(payload);
    }
  }

  function applyRemoteSnapshot(snap) {
    state.queue = Array.isArray(snap.queue) ? snap.queue : [];
    state.currentIndex = typeof snap.currentIndex === "number" ? snap.currentIndex : -1;
    state.isPlaying = Boolean(snap.isPlaying);
    state.currentTime = Number(snap.currentTime) || 0;
    state.duration = Number(snap.duration) || 0;
    state.volume = Number(snap.volume) || 0;
    state.muted = Boolean(snap.muted);

    const current = state.queue[state.currentIndex];
    const thumb = $("remoteThumb");
    if (current) {
      $("remoteTrackTitle").textContent = current.title || current.id;
      thumb.src = thumbUrl(current.id);
      thumb.classList.remove("hidden");
    } else {
      $("remoteTrackTitle").textContent = "ยังไม่มีเพลงที่เล่นอยู่";
      thumb.classList.add("hidden");
    }

    $("remoteStateText").textContent = state.isPlaying ? "กำลังเล่น" : "หยุดชั่วคราว";
    $("remotePlayPause").textContent = state.isPlaying ? "หยุด" : "เล่น";
    $("remoteMute").textContent = state.muted ? "เปิดเสียง" : "ปิดเสียง";
    $("remoteVolume").value = String(state.volume);
    $("remoteVolVal").textContent = state.volume + "%";

    if (!isSeeking) {
      $("remoteCurrentTime").textContent = formatTime(state.currentTime);
      $("remoteDuration").textContent = formatTime(state.duration);
      $("remoteSeek").max = String(Math.max(1, Math.floor(state.duration)));
      $("remoteSeek").value = String(Math.floor(state.currentTime));
    }

    renderQueueList(
      $("remoteQueueList"),
      $("remoteQueueCount"),
      (idx) => sendCmd({ type: "select", index: idx }),
      (idx) => sendCmd({ type: "remove", index: idx })
    );
  }

  // --- Wire Events ---
  function bindEvents() {
    $("btnChooseDeck").addEventListener("click", initDeckMode);
    $("btnChooseRemote").addEventListener("click", () => initRemoteMode(""));

    $("btnUnlockAudio").addEventListener("click", () => {
      state.unlocked = true;
      $("audioGate").classList.add("hidden");
      if (state.queue.length > 0 && state.currentIndex === -1) {
        loadTrackAt(0, true);
      } else if (ytReady && ytPlayer && state.currentIndex >= 0) {
        ytPlayer.playVideo();
      }
      renderDeckUI();
    });

    $("deckPlayPause").addEventListener("click", togglePlayPause);
    $("deckNext").addEventListener("click", playNextTrack);
    $("deckPrev").addEventListener("click", playPrevTrack);
    $("deckClearQueue").addEventListener("click", clearQueue);

    $("deckVolume").addEventListener("input", (e) => setDeckVolume(e.target.value));
    $("deckSeek").addEventListener("pointerdown", () => { isSeeking = true; });
    $("deckSeek").addEventListener("change", (e) => {
      isSeeking = false;
      if (ytReady && ytPlayer) {
        ytPlayer.seekTo(Number(e.target.value) || 0, true);
      }
    });

    $("deckAddForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = $("deckUrlInput");
      const msg = $("deckSearchMsg");
      const list = $("deckSearchResults");
      const query = input.value.trim();
      if (!query) return;

      if (parseYouTubeId(query)) {
        const ok = await addTrackToQueue(query, false);
        if (ok) {
          input.value = "";
          list.classList.add("hidden");
          msg.textContent = "";
        }
        return;
      }

      msg.textContent = "กำลังค้นหาเพลง...";
      const results = await searchYouTube(query);
      if (!results) {
        msg.textContent = "ค้นหาไม่สำเร็จ ลองวางลิงก์ YouTube โดยตรง";
        list.classList.add("hidden");
        return;
      }
      msg.textContent = "";
      renderSearchResults(list, results, (item, playNow) => {
        addTrackToQueue(item.id, playNow, item.title);
        list.classList.add("hidden");
        input.value = "";
      });
    });

    $("btnCopyLink").addEventListener("click", async () => {
      const url = buildRemoteUrl(state.room);
      try {
        await navigator.clipboard.writeText(url);
        $("btnCopyLink").textContent = "คัดลอกแล้ว";
        setTimeout(() => { $("btnCopyLink").textContent = "คัดลอกลิงก์รีโมต"; }, 1800);
      } catch {
        $("deckPeerInfo").textContent = url;
      }
    });

    // Remote events
    $("remoteConnectForm").addEventListener("submit", (e) => {
      e.preventDefault();
      connectToDeck($("remoteRoomInput").value);
    });

    $("remotePlayPause").addEventListener("click", () => sendCmd({ type: "togglePlay" }));
    $("remoteNext").addEventListener("click", () => sendCmd({ type: "next" }));
    $("remotePrev").addEventListener("click", () => sendCmd({ type: "prev" }));
    $("remoteBack10").addEventListener("click", () => sendCmd({ type: "seekDelta", delta: -10 }));
    $("remoteFwd10").addEventListener("click", () => sendCmd({ type: "seekDelta", delta: 10 }));
    $("remoteMute").addEventListener("click", () => sendCmd({ type: "toggleMute" }));
    $("remoteClearQueue").addEventListener("click", () => sendCmd({ type: "clear" }));

    $("remoteVolume").addEventListener("input", (e) => {
      $("remoteVolVal").textContent = e.target.value + "%";
      sendCmd({ type: "volume", value: Number(e.target.value) });
    });

    $("remoteSeek").addEventListener("pointerdown", () => { isSeeking = true; });
    $("remoteSeek").addEventListener("change", (e) => {
      isSeeking = false;
      sendCmd({ type: "seek", time: Number(e.target.value) || 0 });
    });

    $("remoteAddForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = $("remoteUrlInput");
      const msg = $("remoteAddMsg");
      const list = $("remoteSearchResults");
      const query = input.value.trim();
      if (!query) return;

      if (parseYouTubeId(query)) {
        submitRemoteAdd(false);
        list.classList.add("hidden");
        return;
      }

      msg.textContent = "กำลังค้นหาเพลง...";
      const results = await searchYouTube(query);
      if (!results) {
        msg.textContent = "ค้นหาไม่สำเร็จ ลองวางลิงก์ YouTube โดยตรง";
        list.classList.add("hidden");
        return;
      }
      msg.textContent = "";
      renderSearchResults(list, results, (item, playNow) => {
        sendCmd({ type: "add", url: item.id, title: item.title, playNow });
        msg.textContent = playNow ? "ส่งเล่นบน iPad แล้ว" : "เพิ่มลงคิวบน iPad แล้ว";
        list.classList.add("hidden");
        input.value = "";
        setTimeout(() => { msg.textContent = ""; }, 2000);
      });
    });

    $("remotePlayNow").addEventListener("click", () => submitRemoteAdd(true));

    $("remoteDisconnect").addEventListener("click", () => {
      autoReconnect = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try { localStorage.removeItem(STORAGE_LAST_ROOM); } catch {}
      if (remoteConn) remoteConn.close();
      $("remoteConnectBox").classList.remove("hidden");
      $("remoteControls").classList.add("hidden");
      $("remoteConnectMsg").textContent = "";
      setTopStatus("กรอกรหัสห้องจาก iPad", false);
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (state.mode === "deck" && peer && !peer.destroyed && peer.disconnected) {
        peer.reconnect();
      } else if (state.mode === "remote" && autoReconnect && state.room && (!remoteConn || !remoteConn.open)) {
        connectToDeck(state.room, true);
      }
    });
  }

  function submitRemoteAdd(playNow) {
    const input = $("remoteUrlInput");
    const msg = $("remoteAddMsg");
    const id = parseYouTubeId(input.value);
    if (!id) {
      msg.textContent = "ลิงก์ YouTube ไม่ถูกต้อง";
      return;
    }
    sendCmd({ type: "add", url: input.value.trim(), playNow });
    input.value = "";
    msg.textContent = playNow ? "ส่งคำสั่งเล่นทันทีแล้ว" : "เพิ่มลงคิวบน iPad แล้ว";
    setTimeout(() => { msg.textContent = ""; }, 2000);
  }

  function boot() {
    bindEvents();
    const params = new URLSearchParams(window.location.search);
    if (params.get("reset") === "1") {
      try { localStorage.removeItem(STORAGE_ROLE); } catch {}
      showView("picker");
      return;
    }
    const mode = params.get("mode");
    const room = params.get("room") || "";
    let savedRole = "";
    try { savedRole = localStorage.getItem(STORAGE_ROLE) || ""; } catch {}

    if (mode === "remote") {
      initRemoteMode(room);
    } else if (mode === "deck") {
      initDeckMode();
    } else if (savedRole === "deck") {
      initDeckMode();
    } else if (savedRole === "remote") {
      initRemoteMode("");
    } else {
      showView("picker");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})(typeof window !== "undefined" ? window : globalThis);
