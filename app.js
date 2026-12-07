(() => {
  const TZ = "America/Toronto";
  const DB_NAME = "recorder-pat";
  const DB_VERSION = 1;
  const STORE = "takes";
  const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
  const cfg = window.RECORDER_CONFIG || {};

  const el = {
    recBtn: document.getElementById("rec-btn"),
    timer: document.getElementById("timer"),
    hint: document.getElementById("rec-hint"),
    permError: document.getElementById("perm-error"),
    takesList: document.getElementById("takes-list"),
    archivesBlock: document.getElementById("archives-block"),
    archivesList: document.getElementById("archives-list"),
    archivesCount: document.getElementById("archives-count"),
    driveStatus: document.getElementById("drive-status"),
    installTip: document.getElementById("install-tip"),
    dismissTip: document.getElementById("dismiss-tip"),
    modal: document.getElementById("modal"),
    modalTitle: document.getElementById("modal-title"),
    modalText: document.getElementById("modal-text"),
    modalInput: document.getElementById("modal-input"),
    modalCancel: document.getElementById("modal-cancel"),
    modalOk: document.getElementById("modal-ok"),
  };

  let db;
  let recorder = null;
  let recStream = null;
  let recChunks = [];
  let recMime = "";
  let recStartedAt = 0;
  let recTimer = null;
  let recWakeLock = null;
  let isRecording = false;
  let audioEl = null;
  let playingId = null;
  let uploadBusy = false;
  let cachedFolderId = localStorage.getItem("recorderPat.folderId.jams") || "";
  let oauthState = "";

  function config() {
    return {
      driveFolderId: (cfg.driveFolderId || cachedFolderId || "").trim(),
      googleClientId: (cfg.googleClientId || "").trim(),
      driveFolderName: cfg.driveFolderName || "Jams",
      driveParentName: cfg.driveParentName || "Studio",
    };
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function partsFor(date) {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const bag = {};
    for (const p of fmt.formatToParts(date)) bag[p.type] = p.value;
    return bag;
  }

  function formatTitle(date) {
    const p = partsFor(date);
    return `${p.year}-${p.month}-${p.day} ${p.hour} h ${p.minute}`;
  }

  function formatFilename(date, ext) {
    const p = partsFor(date);
    const folder = config().driveFolderName;
    return `${p.year}-${p.month}-${p.day}_${p.hour}h${p.minute}_${folder}.${ext}`;
  }

  function dayKey(date) {
    const p = partsFor(date);
    return `${p.year}-${p.month}-${p.day}`;
  }

  function yesterdayKey() {
    const now = new Date();
    const today = dayKey(now);
    for (let i = 20; i <= 36; i++) {
      const cand = new Date(now.getTime() - i * 3600 * 1000);
      const key = dayKey(cand);
      if (key !== today) return key;
    }
    return dayKey(new Date(now.getTime() - 24 * 3600 * 1000));
  }

  function dayLabel(date) {
    const key = dayKey(date);
    if (key === dayKey(new Date())) return "Aujourd’hui";
    if (key === yesterdayKey()) return "Hier";
    return new Intl.DateTimeFormat("fr-CA", {
      timeZone: TZ,
      weekday: "long",
      day: "numeric",
      month: "long",
    }).format(date);
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function pickMimeType() {
    if (!window.MediaRecorder) return "";
    const types = [
      "audio/mp4",
      "audio/mp4;codecs=mp4a.40.2",
      "audio/aac",
      "audio/webm;codecs=opus",
      "audio/webm",
    ];
    return types.find((t) => MediaRecorder.isTypeSupported(t)) || "";
  }

  function extFor(mime) {
    if (!mime) return "m4a";
    if (mime.includes("webm")) return "webm";
    if (mime.includes("ogg")) return "ogg";
    return "m4a";
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function putTake(take) {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(take);
    await txDone(tx);
  }

  async function getTake(id) {
    return new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function deleteTake(id) {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(id);
    await txDone(tx);
  }

  async function allTakes() {
    return new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
      req.onsuccess = () => {
        const rows = req.result || [];
        rows.sort((a, b) => b.createdAt - a.createdAt);
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
  }

  function showPermError(msg) {
    el.permError.hidden = !msg;
    el.permError.textContent = msg || "";
  }

  function setRecordingUi(on) {
    isRecording = on;
    el.recBtn.classList.toggle("recording", on);
    el.recBtn.setAttribute("aria-label", on ? "Arrêter l’enregistrement" : "Enregistrer");
    el.hint.textContent = on ? "Touche pour arrêter" : "Touche pour enregistrer";
    if (!on) el.timer.textContent = "00:00";
  }

  function tickTimer() {
    el.timer.textContent = formatDuration(Date.now() - recStartedAt);
  }

  async function requestMic() {
    const precise = {
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    };
    try {
      return await navigator.mediaDevices.getUserMedia(precise);
    } catch (err) {
      if (err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
        return navigator.mediaDevices.getUserMedia({ audio: true });
      }
      throw err;
    }
  }

  async function startRecording() {
    showPermError("");
    if (!window.MediaRecorder) {
      showPermError("Cet appareil ne peut pas enregistrer dans Safari. Essaie de mettre iOS à jour.");
      return;
    }
    let stream;
    try {
      stream = await requestMic();
    } catch (err) {
      if (err && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")) {
        showPermError("Le micro est bloqué. Dans Réglages, ouvre Safari → Micro, autorise l’accès, puis reviens ici.");
      } else if (err && err.name === "NotFoundError") {
        showPermError("Aucun micro n’a été trouvé sur cet appareil.");
      } else {
        showPermError("Impossible d’accéder au micro. Réessaie dans une seconde.");
      }
      return;
    }

    recMime = pickMimeType();
    recChunks = [];
    recStream = stream;
    try {
      recorder = recMime
        ? new MediaRecorder(stream, { mimeType: recMime })
        : new MediaRecorder(stream);
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      showPermError("Impossible de démarrer l’enregistrement. Réessaie dans une seconde.");
      return;
    }
    recMime = recorder.mimeType || recMime;
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size) recChunks.push(ev.data);
    };
    recorder.start(1000);
    recStartedAt = Date.now();
    tickTimer();
    recTimer = setInterval(tickTimer, 250);
    setRecordingUi(true);
    try {
      if (navigator.wakeLock) recWakeLock = await navigator.wakeLock.request("screen");
    } catch (_) {
      recWakeLock = null;
    }
  }

  async function stopRecording() {
    if (!recorder || recorder.state === "inactive") return;
    const startedAt = recStartedAt;
    const mime = recMime || "audio/mp4";
    const chunks = recChunks;
    const rec = recorder;
    const stream = recStream;
    clearInterval(recTimer);
    recTimer = null;
    if (recWakeLock) {
      try { await recWakeLock.release(); } catch (_) {}
      recWakeLock = null;
    }
    await new Promise((resolve) => {
      rec.addEventListener("stop", resolve, { once: true });
      try { rec.stop(); } catch (_) { resolve(); }
    });
    if (stream) stream.getTracks().forEach((t) => t.stop());
    recorder = null;
    recStream = null;
    recChunks = [];
    setRecordingUi(false);

    const blob = new Blob(chunks, { type: mime.split(";")[0] });
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (!blob.size) {
      showPermError("La prise est vide. Réessaie, et garde l’écran allumé pendant l’enregistrement.");
      return;
    }
    const created = new Date(startedAt);
    const ext = extFor(mime);
    const take = {
      id: crypto.randomUUID(),
      createdAt: startedAt,
      title: formatTitle(created),
      note: "",
      durationMs,
      mimeType: blob.type || mime,
      ext,
      blob,
      archived: false,
      archivedAt: null,
      uploadStatus: "pending",
      driveFileId: null,
      driveError: null,
      filename: formatFilename(created, ext),
    };
    await putTake(take);
    await render();
    queueMicrotask(() => processUploadQueue());
  }

  async function toggleRecord() {
    if (isRecording) await stopRecording();
    else await startRecording();
  }

  function stopPlayback() {
    if (audioEl) {
      audioEl.pause();
      audioEl.src = "";
      audioEl = null;
    }
    playingId = null;
  }

  async function togglePlay(id) {
    if (playingId === id) {
      stopPlayback();
      render();
      return;
    }
    const take = await getTake(id);
    if (!take || !take.blob) return;
    stopPlayback();
    const url = URL.createObjectURL(take.blob);
    audioEl = new Audio(url);
    playingId = id;
    audioEl.onended = () => {
      URL.revokeObjectURL(url);
      playingId = null;
      audioEl = null;
      render();
    };
    audioEl.onpause = () => {
      if (audioEl && audioEl.ended === false && audioEl.currentTime > 0 && !audioEl.seeking) {
        /* ignore brief pauses */
      }
    };
    try {
      await audioEl.play();
    } catch (err) {
      URL.revokeObjectURL(url);
      playingId = null;
      audioEl = null;
      showPermError("Impossible de lire la prise. Réessaie.");
    }
    render();
  }

  function openModal({ title, text, input, okLabel, danger }) {
    return new Promise((resolve) => {
      el.modalTitle.textContent = title;
      if (text) {
        el.modalText.hidden = false;
        el.modalText.textContent = text;
      } else {
        el.modalText.hidden = true;
        el.modalText.textContent = "";
      }
      if (input !== undefined && input !== false) {
        el.modalInput.hidden = false;
        el.modalInput.value = typeof input === "string" ? input : "";
      } else {
        el.modalInput.hidden = true;
        el.modalInput.value = "";
      }
      el.modalOk.textContent = okLabel || "OK";
      el.modalOk.classList.toggle("danger", !!danger);
      el.modal.hidden = false;
      if (!el.modalInput.hidden) setTimeout(() => el.modalInput.focus(), 50);

      const close = (value) => {
        el.modal.hidden = true;
        el.modalCancel.onclick = null;
        el.modalOk.onclick = null;
        el.modal.onmousedown = null;
        resolve(value);
      };
      el.modalCancel.onclick = () => close(null);
      el.modalOk.onclick = () => close(el.modalInput.hidden ? true : el.modalInput.value);
      el.modal.onmousedown = (ev) => {
        if (ev.target === el.modal) close(null);
      };
    });
  }

  async function renameTake(id) {
    const take = await getTake(id);
    if (!take) return;
    const value = await openModal({
      title: "Note",
      text: "Un nom optionnel, par exemple « riff plaine ».",
      input: take.note || "",
      okLabel: "Enregistrer",
    });
    if (value === null) return;
    take.note = String(value).trim();
    await putTake(take);
    await render();
  }

  async function shareTake(id) {
    const take = await getTake(id);
    if (!take) return;
    const file = new File([take.blob], take.filename, { type: take.mimeType || "audio/mp4" });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: take.note || take.title });
        return;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
    const url = URL.createObjectURL(take.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = take.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function archiveTake(id) {
    const take = await getTake(id);
    if (!take) return;
    if (playingId === id) stopPlayback();
    take.archived = true;
    take.archivedAt = Date.now();
    await putTake(take);
    await render();
  }

  async function restoreTake(id) {
    const take = await getTake(id);
    if (!take) return;
    take.archived = false;
    take.archivedAt = null;
    await putTake(take);
    await render();
  }

  async function confirmDelete(id) {
    const take = await getTake(id);
    if (!take) return;
    const ok = await openModal({
      title: "Supprimer",
      text: "Supprimer cette prise pour de bon ? Ça ne se récupère pas.",
      input: false,
      okLabel: "Supprimer",
      danger: true,
    });
    if (!ok) return;
    if (playingId === id) stopPlayback();
    await deleteTake(id);
    await render();
  }

  function statusLabel(take) {
    if (take.uploadStatus === "sent") return { text: "Envoyé dans Drive ✓", cls: "sent" };
    if (take.uploadStatus === "uploading") return { text: "Envoi vers Drive…", cls: "" };
    if (take.uploadStatus === "error") return { text: "Envoi échoué · Réessayer", cls: "err" };
    if (!config().googleClientId) return { text: "Enregistré sur l’appareil", cls: "" };
    if (!getAccessToken()) return { text: "En attente de connexion Drive", cls: "" };
    return { text: "En attente d’envoi", cls: "" };
  }

  function takeRow(take, archived) {
    const row = document.createElement("article");
    row.className = "take";
    row.dataset.id = take.id;
    const status = statusLabel(take);
    const playLabel = playingId === take.id ? "Pause" : "Lecture";
    row.innerHTML = `
      <div class="take-head">
        <div>
          <div class="take-title">${escapeHtml(take.title)}</div>
          ${take.note ? `<div class="take-note">${escapeHtml(take.note)}</div>` : ""}
        </div>
        <div class="take-dur">${escapeHtml(formatDuration(take.durationMs))}</div>
      </div>
      <div class="take-status ${status.cls}">${escapeHtml(status.text)}</div>
      <div class="take-actions"></div>
    `;
    const actions = row.querySelector(".take-actions");
    const add = (label, handler, cls) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "icon-btn" + (cls ? " " + cls : "");
      b.textContent = label;
      b.addEventListener("click", handler);
      actions.appendChild(b);
    };
    add(playLabel, () => togglePlay(take.id));
    add("Note", () => renameTake(take.id));
    add("Partager", () => shareTake(take.id));
    if (take.uploadStatus !== "sent") {
      add("Renvoyer au Drive", () => retryUpload(take.id));
    }
    if (archived) {
      add("Restaurer", () => restoreTake(take.id));
      add("Supprimer", () => confirmDelete(take.id), "danger");
    } else {
      add("Archiver", () => archiveTake(take.id));
    }
    return row;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function render() {
    const takes = await allTakes();
    const active = takes.filter((t) => !t.archived);
    const archived = takes.filter((t) => t.archived);
    el.takesList.innerHTML = "";
    if (!active.length) {
      const p = document.createElement("p");
      p.className = "empty";
      p.textContent = "Aucune prise pour le moment.";
      el.takesList.appendChild(p);
    } else {
      let lastDay = "";
      for (const take of active) {
        const key = dayKey(new Date(take.createdAt));
        if (key !== lastDay) {
          lastDay = key;
          const h = document.createElement("div");
          h.className = "day-label";
          h.textContent = dayLabel(new Date(take.createdAt));
          el.takesList.appendChild(h);
        }
        el.takesList.appendChild(takeRow(take, false));
      }
    }
    el.archivesList.innerHTML = "";
    el.archivesCount.textContent = archived.length ? `(${archived.length})` : "";
    el.archivesBlock.hidden = archived.length === 0;
    for (const take of archived) {
      el.archivesList.appendChild(takeRow(take, true));
    }
    renderDriveStatus();
  }

  function renderDriveStatus() {
    const { googleClientId } = config();
    const box = el.driveStatus;
    box.hidden = false;
    box.innerHTML = "";
    if (!googleClientId) {
      box.hidden = true;
      return;
    }
    if (getAccessToken()) {
      const span = document.createElement("span");
      span.className = "ok";
      span.textContent = `Drive · ${config().driveFolderName}`;
      box.appendChild(span);
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Connecter Drive";
      btn.addEventListener("click", () => startGoogleSignIn());
      box.appendChild(btn);
    }
  }

  /* ——— Google Drive ——— */

  function tokenKey() {
    return "recorderPat.accessToken";
  }

  function getAccessToken() {
    try {
      const raw = localStorage.getItem(tokenKey());
      if (!raw) return "";
      const data = JSON.parse(raw);
      if (!data.token || Date.now() >= data.expiresAt) {
        localStorage.removeItem(tokenKey());
        return "";
      }
      return data.token;
    } catch (_) {
      return "";
    }
  }

  function saveAccessToken(token, expiresIn) {
    const expiresAt = Date.now() + Math.max(30, Number(expiresIn) || 3600) * 1000 - 30 * 1000;
    localStorage.setItem(tokenKey(), JSON.stringify({ token, expiresAt }));
  }

  function consumeOAuthHash() {
    if (!location.hash || !location.hash.includes("access_token")) return;
    const params = new URLSearchParams(location.hash.slice(1));
    const error = params.get("error");
    const token = params.get("access_token");
    const expires = params.get("expires_in");
    const state = params.get("state");
    history.replaceState({}, "", location.pathname + location.search);
    const expected = sessionStorage.getItem("recorderPat.oauthState");
    sessionStorage.removeItem("recorderPat.oauthState");
    if (error) {
      showPermError("Connexion Google annulée ou refusée. On pourra réessayer plus tard.");
      return;
    }
    if (token && (!expected || expected === state)) {
      saveAccessToken(token, expires);
    }
  }

  function startGoogleSignIn() {
    const { googleClientId } = config();
    if (!googleClientId) return;
    oauthState = crypto.randomUUID();
    sessionStorage.setItem("recorderPat.oauthState", oauthState);
    const redirectUri = new URL("./", location.href).href;
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.searchParams.set("client_id", googleClientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "token");
    url.searchParams.set("scope", DRIVE_SCOPE);
    url.searchParams.set("state", oauthState);
    url.searchParams.set("include_granted_scopes", "true");
    url.searchParams.set("prompt", "select_account");
    location.assign(url.toString());
  }

  async function driveFetch(url, options = {}) {
    const token = getAccessToken();
    if (!token) throw new Error("not-connected");
    const headers = new Headers(options.headers || {});
    headers.set("Authorization", "Bearer " + token);
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      localStorage.removeItem(tokenKey());
      throw new Error("unauthorized");
    }
    return res;
  }

  async function driveQuery(q) {
    const url = new URL("https://www.googleapis.com/drive/v3/files");
    url.searchParams.set("q", q);
    url.searchParams.set("pageSize", "10");
    url.searchParams.set("fields", "files(id,name)");
    url.searchParams.set("spaces", "drive");
    const res = await driveFetch(url.toString());
    if (!res.ok) throw new Error("lookup-failed");
    const data = await res.json();
    return data.files || [];
  }

  async function driveCreateFolder(name, parentId) {
    const body = {
      name,
      mimeType: "application/vnd.google-apps.folder",
    };
    if (parentId) body.parents = [parentId];
    const res = await driveFetch("https://www.googleapis.com/drive/v3/files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error("folder-create-failed");
    return res.json();
  }

  async function resolveFolderId() {
    const c = config();
    if (c.driveFolderId) return c.driveFolderId;
    const parents = await driveQuery(
      `name = '${c.driveParentName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    let parent = parents[0];
    if (!parent) parent = await driveCreateFolder(c.driveParentName);
    const kids = await driveQuery(
      `name = '${c.driveFolderName}' and mimeType = 'application/vnd.google-apps.folder' and '${parent.id}' in parents and trashed = false`
    );
    let folder = kids[0];
    // Ne jamais créer un dossier « Jam » (faute de frappe). Seulement « Jams », et seulement s'il manque.
    if (!folder) {
      if (c.driveFolderName === "Jam") {
        throw new Error("folder-name-blocked");
      }
      folder = await driveCreateFolder(c.driveFolderName, parent.id);
    }
    cachedFolderId = folder.id;
    localStorage.setItem("recorderPat.folderId.jams", folder.id);
    return folder.id;
  }

  async function uploadTakeToDrive(take) {
    const folderId = await resolveFolderId();
    const metadata = {
      name: take.filename,
      parents: [folderId],
    };
    const boundary = "recorderpat_" + crypto.randomUUID().replace(/-/g, "");
    const metaPart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`;
    const fileHead = `--${boundary}\r\nContent-Type: ${take.mimeType || "audio/mp4"}\r\n\r\n`;
    const tail = `\r\n--${boundary}--`;
    const body = new Blob([metaPart, fileHead, take.blob, tail], {
      type: "multipart/related; boundary=" + boundary,
    });
    const res = await driveFetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name",
      { method: "POST", body }
    );
    if (!res.ok) {
      const text = await res.text();
      throw new Error(text.slice(0, 180) || "upload-failed");
    }
    return res.json();
  }

  async function resetStaleUploads() {
    const takes = await allTakes();
    for (const take of takes) {
      if (take.uploadStatus === "uploading") {
        take.uploadStatus = "pending";
        take.driveError = null;
        await putTake(take);
      }
    }
  }

  async function retryUpload(id) {
    const take = await getTake(id);
    if (!take) return;
    if (!getAccessToken()) {
      startGoogleSignIn();
      return;
    }
    take.uploadStatus = "pending";
    take.driveError = null;
    await putTake(take);
    await render();
    await processUploadQueue();
  }

  async function processUploadQueue() {
    if (!db || uploadBusy) return;
    if (!config().googleClientId || !getAccessToken() || !navigator.onLine) {
      try { if (db) await render(); } catch (_) {}
      return;
    }
    uploadBusy = true;
    try {
      const takes = await allTakes();
      const pending = takes.filter((t) => t.uploadStatus !== "sent");
      for (const item of pending) {
        const take = await getTake(item.id);
        if (!take || take.uploadStatus === "sent") continue;
        take.uploadStatus = "uploading";
        await putTake(take);
        await render();
        try {
          const file = await uploadTakeToDrive(take);
          const latest = await getTake(take.id);
          if (!latest) continue;
          latest.uploadStatus = "sent";
          latest.driveFileId = file.id;
          latest.driveError = null;
          await putTake(latest);
        } catch (err) {
          const latest = await getTake(take.id);
          if (!latest) continue;
          latest.uploadStatus = "error";
          latest.driveError = String(err && err.message ? err.message : err);
          await putTake(latest);
          if (latest.driveError === "unauthorized" || latest.driveError === "not-connected") break;
        }
        await render();
      }
    } finally {
      uploadBusy = false;
      await render();
    }
  }

  function maybeShowInstallTip() {
    const standalone =
      window.navigator.standalone === true ||
      window.matchMedia("(display-mode: standalone)").matches;
    if (standalone) return;
    if (localStorage.getItem("recorderPat.hideTip") === "1") return;
    el.installTip.hidden = false;
  }

  async function handleVisibilitySave() {
    if (isRecording && document.visibilityState === "hidden") {
      try { await stopRecording(); } catch (_) {}
    }
  }

  el.recBtn.addEventListener("click", () => toggleRecord());
  el.dismissTip.addEventListener("click", () => {
    localStorage.setItem("recorderPat.hideTip", "1");
    el.installTip.hidden = true;
  });
  el.modalInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") el.modalOk.click();
  });

  document.addEventListener("visibilitychange", () => {
    handleVisibilitySave();
    if (document.visibilityState === "visible") processUploadQueue();
  });
  window.addEventListener("pagehide", handleVisibilitySave);
  window.addEventListener("pageshow", () => processUploadQueue());
  window.addEventListener("online", () => processUploadQueue());

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js?v=3").catch(() => {});
  }

  consumeOAuthHash();

  (async function init() {
    try {
      if (navigator.storage && navigator.storage.persist) {
        await navigator.storage.persist();
      }
    } catch (_) {}
    db = await openDb();
    await resetStaleUploads();
    maybeShowInstallTip();
    await render();
    await processUploadQueue();
  })().catch((err) => {
    showPermError("Impossible de préparer l’enregistreur. Recharge la page.");
    console.error(err);
  });
})();
