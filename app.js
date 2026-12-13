/* AI 비서실 대시보드. 비밀값 없음: 세션 토큰은 localStorage 에 두어 30일 동안 로그인 유지(자동 로그인). */
(function () {
  "use strict";

  var CFG = window.AI_OFFICE_CONFIG || {};
  var BASE = String(CFG.RELAY_URL || "").replace(/\/+$/, "");
  var SS = window.sessionStorage; // 탭·화면 상태(모드, 턴 수, 탭 선택, 정리 목록)
  var LS = (function () { try { var ls = window.localStorage; ls.getItem("aio_probe"); return ls; } catch (e) { return SS; } })();
  var KEY = { session: "aio_session", mode: "aio_mode", turns: "aio_turns", hidden: "aio_hidden", tab: "aio_tab", chatSrc: "aio_chat_src" };
  var STALE_MS = 10 * 60 * 1000; // [검토 수정] 10분 넘게 답이 없으면 '멈춤'으로 보여 준다
  var FEED_POLL_MS = 28000;
  var CHAT_FAST_MS = 4000;   // 개별 대화: 답을 기다리는 동안
  var CHAT_SLOW_MS = 20000;  // 개별 대화: 기다리는 답이 없을 때
  var CHAT_SOURCES = ["web", "pickle", "grokbot", "claude"];
  var WAKE_SOURCES = ["grokbot", "claude"]; // 사람이 '다시 깨우기'를 누를 수 있는 AI
  // 웹 버전이 있는 AI 만 '원래 앱 열기'(새 탭). 피클·그록봇은 전용 앱이라 버튼 없음.
  var APP_URLS = { web: "https://muse.ai/", claude: "https://claude.ai/" };
  var TABS = ["chat", "room"]; // 비서실 지시 탭은 2026-12-13 없앰(개별 대화로 통합)

  var state = { feed: [], shown: {}, timers: [], gsiReady: false, gsiInit: false, chat: [], chatTimer: null, chatSeq: 0 };

  // ------------------------------------------------------------ helpers
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function readJSON(key, fallback) {
    try { var raw = SS.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
  }
  function writeJSON(key, value) { try { SS.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ } }
  function timeLabel(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  // ------------------------------------------------------------ view logic (pure, testable)
  var PREFIX = /^\[자동 회의 \d+\/\d+\]\s*(?:주제\s*:\s*)?/;
  function stripMeetingPrefix(text) {
    var out = String(text || "").replace(PREFIX, "");
    var cut = out.indexOf("\n\n직전 의견:");
    return (cut >= 0 ? out.slice(0, cut) : out).trim();
  }
  function bubbleText(item) {
    if (item.turn_index === 1 && item.topic) return item.topic;
    return stripMeetingPrefix(item.message);
  }
  function isRelayTurn(item) { return typeof item.turn_index === "number" && item.turn_index >= 2; }
  function kindOfSource(src) { return src === "pickle" || src === "grokbot" || src === "claude" ? src : "muse"; }
  function speakerOf(item) { return kindOfSource(item.source); }
  function speakerName(kind) { return { pickle: "피클AI", grokbot: "그록봇", claude: "클로드" }[kind] || "메타 뮤즈"; }
  function speakerObj(kind) { return { grokbot: "그록봇을", claude: "클로드를" }[kind] || speakerName(kind) + "을(를)"; }
  function speakerIcon(kind) { return { pickle: "🥒", grokbot: "🤖", claude: "✳️" }[kind] || "🔮"; }
  function relayLabel(item) {
    return "🤝 회의 " + item.turn_index + "/" + item.max_turns + " · " + speakerName(speakerOf(item)) + "에게 전달 중";
  }
  function ageMs(item) {
    var t = Date.parse(item.created_at || "");
    return isNaN(t) ? 0 : Date.now() - t;
  }
  function isStale(item) { return item.status === "pending" && ageMs(item) >= STALE_MS; }
  function meetingBadge(item) {
    return item.meeting_id && item.turn_index ? "회의 " + item.turn_index + "/" + item.max_turns : "";
  }
  window.AIOfficeView = { stripMeetingPrefix: stripMeetingPrefix, bubbleText: bubbleText, relayLabel: relayLabel, speakerOf: speakerOf };

  // ------------------------------------------------------------ session
  function parseSession(raw) {
    if (!raw) return null;
    try { var s = JSON.parse(raw); return s && s.token ? s : null; } catch (e) { return null; }
  }
  function readStore(store, key) { try { return store.getItem(key); } catch (e) { return null; } }
  function removeStore(store, key) { try { store.removeItem(key); } catch (e) { /* ignore */ } }
  function clearSession() {
    removeStore(LS, KEY.session);
    removeStore(SS, KEY.session);
  }
  function setSession(session) {
    try { LS.setItem(KEY.session, JSON.stringify(session)); } catch (e) { try { SS.setItem(KEY.session, JSON.stringify(session)); } catch (e2) { /* ignore */ } }
    if (LS !== SS) removeStore(SS, KEY.session);
  }
  function getSession() {
    var s = parseSession(readStore(LS, KEY.session));
    if (!s) {
      // 예전 sessionStorage 세션이 남아 있으면 localStorage 로 옮긴다.
      var old = parseSession(readStore(SS, KEY.session));
      if (old) { setSession(old); s = old; }
    }
    if (!s) return null;
    if (s.expires_at && s.expires_at * 1000 < Date.now()) { clearSession(); return null; }
    return s;
  }
  function stopTimers() { state.timers.forEach(clearInterval); state.timers = []; stopChatPoll(); }
  function showLogin(message) {
    $("app").hidden = true;
    $("login").hidden = false;
    $("login-error").textContent = message || "";
    initGsi();
  }
  function logout(message) {
    clearSession();
    stopTimers();
    state.feed = [];
    state.shown = {};
    state.chat = [];
    showLogin(message || "");
  }
  // 다른 탭에서 로그아웃하면 이 탭도 로그인 화면으로 돌아간다.
  window.addEventListener("storage", function (ev) {
    if (ev.key === KEY.session && !ev.newValue && !$("app").hidden) logout("");
  });

  // ------------------------------------------------------------ api
  function api(path, options) {
    options = options || {};
    var headers = { "Content-Type": "application/json" };
    var s = getSession();
    if (s) headers.Authorization = "Bearer " + s.token;
    return fetch(BASE + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).then(function (res) {
      if (res.status === 401) {
        logout("로그인이 만료되었어요. 다시 로그인해 주세요.");
        throw new Error("unauthorized");
      }
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          var err = new Error("HTTP " + res.status);
          err.status = res.status;
          err.detail = data && data.detail;
          throw err;
        });
      }
      return res.json();
    });
  }

  // ------------------------------------------------------------ login (Google Identity Services)
  function configured() { return CFG.GOOGLE_CLIENT_ID && CFG.GOOGLE_CLIENT_ID.indexOf("YOUR_") !== 0 && BASE && BASE.indexOf("YOUR-") < 0; }
  function initGsi() {
    if (state.gsiInit) return;
    if (!(window.google && window.google.accounts && window.google.accounts.id)) return;
    if (!configured()) { $("login-error").textContent = "config.js 의 GOOGLE_CLIENT_ID 와 RELAY_URL 을 먼저 설정해 주세요."; return; }
    state.gsiInit = true;
    window.google.accounts.id.initialize({ client_id: CFG.GOOGLE_CLIENT_ID, callback: onCredential, auto_select: false });
    window.google.accounts.id.renderButton($("gsi-button"), { theme: "outline", size: "large", text: "signin_with", locale: "ko", width: 260 });
  }
  window.__gsiLoaded = initGsi;
  function onCredential(response) {
    $("login-error").textContent = "로그인 확인 중…";
    fetch(BASE + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credential: response.credential }),
    })
      .then(function (res) {
        if (res.status === 403) throw new Error("허용되지 않은 계정이에요.");
        if (!res.ok) throw new Error("로그인에 실패했어요. (" + res.status + ")");
        return res.json();
      })
      .then(function (data) {
        setSession({ token: data.token, email: data.email, name: data.name, expires_at: data.expires_at });
        startApp();
      })
      .catch(function (err) { $("login-error").textContent = err.message || "로그인에 실패했어요."; });
  }

  // ------------------------------------------------------------ tabs
  function selectTab(name) {
    if (TABS.indexOf(name) < 0) name = "chat";
    TABS.forEach(function (t) { $("tab-" + t).hidden = t !== name; });
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (btn) {
      var on = btn.getAttribute("data-tab") === name;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    SS.setItem(KEY.tab, name);
    if (name === "room") { loadFeed(); }
    if (name === "chat") { renderPicker(); state.chat = []; renderPchat(); loadChat(true); } else { stopChatPoll(); }
  }


  // ------------------------------------------------------------ 파일 첨부 (2026-12-13)
  // 보내기 전에 /api/attachments 로 하나씩 올리고, 받은 id 를 attachment_ids 로 메시지와 함께 보낸다.
  var MAX_ATT_BYTES = 5 * 1024 * 1024;
  var MAX_ATTS = 5;
  var pendingAtts = { pchat: [], room: [] };
  var attCache = {}; // 첨부 id -> Promise(objectURL). 새로고침마다 다시 받지 않게 보관
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + "B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + "KB";
    return (n / 1024 / 1024).toFixed(1) + "MB";
  }
  function fileIcon(name, type) {
    var t = String(type || ""), n = String(name || "").toLowerCase();
    if (t.indexOf("image/") === 0) return "🖼️";
    if (t === "application/pdf" || /\.pdf$/.test(n)) return "📕";
    if (/\.(xlsx?|csv|tsv)$/.test(n)) return "📊";
    if (/\.(docx?|hwp|hwpx|txt|md)$/.test(n) || t.indexOf("text/") === 0) return "📄";
    if (/\.(zip|7z|rar|gz)$/.test(n)) return "🗜️";
    return "📎";
  }
  function attNote(prefix, text) {
    if (prefix === "pchat") setNote(text); else $("room-status").textContent = text;
  }
  function authHeaders() {
    var s = getSession();
    return s ? { Authorization: "Bearer " + s.token } : {};
  }
  function addFiles(prefix, files) {
    var list = pendingAtts[prefix];
    var skipped = [];
    Array.prototype.forEach.call(files || [], function (f) {
      if (!f) return;
      if (list.length >= MAX_ATTS) { skipped.push(f.name + " (최대 " + MAX_ATTS + "개)"); return; }
      if (f.size > MAX_ATT_BYTES) { skipped.push((f.name || "파일") + " (5MB 초과)"); return; }
      if (!f.size) { skipped.push((f.name || "파일") + " (빈 파일)"); return; }
      var entry = { key: Math.random().toString(36).slice(2), file: f, name: f.name || "붙여넣은 이미지.png", id: null, status: "ready", thumb: null };
      if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) { try { entry.thumb = URL.createObjectURL(f); } catch (e) { /* ignore */ } }
      list.push(entry);
    });
    if (skipped.length) attNote(prefix, "첨부하지 못했어요: " + skipped.join(", "));
    renderPending(prefix);
  }
  function removePending(prefix, key) {
    pendingAtts[prefix] = pendingAtts[prefix].filter(function (e) {
      if (e.key === key && e.thumb) { try { URL.revokeObjectURL(e.thumb); } catch (x) { /* ignore */ } }
      return e.key !== key;
    });
    renderPending(prefix);
  }
  function clearPending(prefix) {
    pendingAtts[prefix].forEach(function (e) { if (e.thumb) { try { URL.revokeObjectURL(e.thumb); } catch (x) { /* ignore */ } } });
    pendingAtts[prefix] = [];
    renderPending(prefix);
  }
  function renderPending(prefix) {
    var box = $(prefix + "-atts");
    var list = pendingAtts[prefix];
    box.textContent = "";
    box.hidden = !list.length;
    list.forEach(function (e) {
      var chip = el("div", "att-chip " + e.status);
      if (e.thumb) {
        var img = el("img", "att-thumb");
        img.src = e.thumb; img.alt = "";
        chip.appendChild(img);
      } else {
        chip.appendChild(el("span", "att-icon", fileIcon(e.name, e.file.type)));
      }
      var info = el("div", "att-info");
      info.appendChild(el("span", "att-name", e.name));
      var st = e.status === "uploading" ? "올리는 중…" : e.status === "done" ? "올림 ✓" : e.status === "error" ? "실패 · 다시 보내기" : fmtSize(e.file.size);
      info.appendChild(el("span", "att-size", st));
      chip.appendChild(info);
      var x = el("button", "att-remove", "×");
      x.type = "button";
      x.setAttribute("aria-label", e.name + " 빼기");
      x.disabled = e.status === "uploading";
      x.addEventListener("click", function () { removePending(prefix, e.key); });
      chip.appendChild(x);
      box.appendChild(chip);
    });
  }
  function uploadOne(entry) {
    var fd = new FormData();
    fd.append("file", entry.file, entry.name);
    return fetch(BASE + "/api/attachments", { method: "POST", headers: authHeaders(), body: fd }).then(function (res) {
      if (res.status === 401) { logout("로그인이 만료되었어요. 다시 로그인해 주세요."); throw new Error("unauthorized"); }
      if (!res.ok) { var err = new Error("HTTP " + res.status); err.status = res.status; throw err; }
      return res.json();
    }).then(function (data) { return data.attachment.id; });
  }
  // 아직 안 올린 첨부만 차례로 올리고 id 목록을 돌려준다(실패한 것은 다음 보내기 때 다시 올린다).
  function uploadPending(prefix) {
    var list = pendingAtts[prefix];
    var chain = Promise.resolve();
    list.forEach(function (e) {
      chain = chain.then(function () {
        if (e.id) return;
        e.status = "uploading"; renderPending(prefix);
        return uploadOne(e).then(function (id) { e.id = id; e.status = "done"; renderPending(prefix); })
          .catch(function (err) { e.status = "error"; renderPending(prefix); throw err; });
      });
    });
    return chain.then(function () { return list.map(function (e) { return e.id; }); });
  }
  function setupAttach(prefix) {
    var input = $(prefix + "-file"), form = $(prefix + "-form"), text = $(prefix + "-text");
    // <label for="..."> 클릭은 브라우저가 직접 파일 창을 연다(input.click() 을 또 부르면 두 번 뜰 수 있어 두지 않는다).
    // 키보드(Enter/Space)만 label 에서 파일 창을 열어 준다.
    var label = $(prefix + "-attach");
    if (label && label.tagName === "LABEL") {
      label.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); input.click(); }
      });
    } else if (label) {
      label.addEventListener("click", function () { input.click(); });
    }
    input.addEventListener("change", function () { addFiles(prefix, input.files); input.value = ""; });
    text.addEventListener("paste", function (ev) {
      var cd = ev.clipboardData;
      if (!cd) return;
      var files = [];
      Array.prototype.forEach.call(cd.items || [], function (it) {
        if (it.kind === "file") { var f = it.getAsFile(); if (f) files.push(f); }
      });
      if (!files.length) return;
      if (!cd.getData("text/plain")) ev.preventDefault();
      addFiles(prefix, files);
    });
    var depth = 0;
    form.addEventListener("dragenter", function (ev) {
      if (!ev.dataTransfer || Array.prototype.indexOf.call(ev.dataTransfer.types || [], "Files") < 0) return;
      ev.preventDefault(); depth++; form.classList.add("dragging");
    });
    form.addEventListener("dragover", function (ev) {
      if (!ev.dataTransfer || Array.prototype.indexOf.call(ev.dataTransfer.types || [], "Files") < 0) return;
      ev.preventDefault(); ev.dataTransfer.dropEffect = "copy";
    });
    form.addEventListener("dragleave", function () { depth = Math.max(0, depth - 1); if (!depth) form.classList.remove("dragging"); });
    form.addEventListener("drop", function (ev) {
      depth = 0; form.classList.remove("dragging");
      if (!ev.dataTransfer || !ev.dataTransfer.files || !ev.dataTransfer.files.length) return;
      ev.preventDefault();
      addFiles(prefix, ev.dataTransfer.files);
    });
  }
  // 말풍선 첨부: 인증 헤더로 받아 blob 주소로 보여 준다(주소에 토큰을 넣지 않는다).
  function attBlobUrl(att) {
    if (!attCache[att.id]) {
      attCache[att.id] = fetch(BASE + (att.download_path || "/api/attachments/" + att.id), { headers: authHeaders() })
        .then(function (res) {
          if (!res.ok) { var err = new Error("HTTP " + res.status); err.status = res.status; throw err; }
          return res.blob();
        })
        .then(function (blob) { return URL.createObjectURL(blob); });
      attCache[att.id].catch(function (err) { if (err.status !== 404) delete attCache[att.id]; });
    }
    return attCache[att.id];
  }
  function downloadAtt(att, btn) {
    if (btn) btn.disabled = true;
    attBlobUrl(att).then(function (url) {
      var a = document.createElement("a");
      a.href = url; a.download = att.name || "file"; a.rel = "noopener";
      document.body.appendChild(a); a.click(); a.remove();
    }).catch(function (err) {
      if (btn) btn.textContent = err.status === 404 ? "만료됨" : "실패";
    }).then(function () { if (btn) btn.disabled = false; });
  }
  function attachmentList(atts) {
    var wrap = el("div", "atts");
    (atts || []).forEach(function (att) {
      if (att.is_image) {
        var fig = el("button", "att-img");
        fig.type = "button";
        fig.title = att.name + " (" + fmtSize(att.size) + ") · 눌러서 크게 보기";
        var ph = el("span", "att-img-ph", "🖼️ " + att.name);
        fig.appendChild(ph);
        attBlobUrl(att).then(function (url) {
          var img = el("img", "");
          img.src = url; img.alt = att.name;
          fig.textContent = ""; fig.appendChild(img);
        }).catch(function (err) { ph.textContent = "🖼️ " + att.name + (err.status === 404 ? " (만료됨)" : " (불러오기 실패)"); });
        fig.addEventListener("click", function () {
          attBlobUrl(att).then(function (url) {
            var w = window.open(url, "_blank");
            if (!w) downloadAtt(att);
          }).catch(function () { /* 위에서 표시 */ });
        });
        wrap.appendChild(fig);
      } else {
        var row = el("div", "att-file");
        row.appendChild(el("span", "att-icon", fileIcon(att.name, att.content_type)));
        var info = el("div", "att-info");
        info.appendChild(el("span", "att-name", att.name));
        info.appendChild(el("span", "att-size", fmtSize(att.size)));
        row.appendChild(info);
        var dl = el("button", "ghost small att-dl", "받기");
        dl.type = "button";
        dl.setAttribute("aria-label", att.name + " 내려받기");
        dl.addEventListener("click", function () { downloadAtt(att, dl); });
        row.appendChild(dl);
        wrap.appendChild(row);
      }
    });
    return wrap;
  }

  // ------------------------------------------------------------ tab 2: 에이전트 채팅방
  function hiddenIds() { return readJSON(KEY.hidden, []); }
  function bubbleRow(kind, text, badge, timeText, atts) {
    var row = el("div", "row " + (kind === "me" ? "me" : kind));
    if (kind !== "me") row.appendChild(el("div", "avatar " + kind, speakerIcon(kind)));
    var col = el("div", "col");
    if (kind !== "me") col.appendChild(el("div", "name " + kind, speakerName(kind)));
    var hasAtts = atts && atts.length;
    if (text || !hasAtts) col.appendChild(el("div", "bubble " + kind, text));
    if (hasAtts) col.appendChild(attachmentList(atts));
    var meta = el("div", "meta");
    if (badge) meta.appendChild(el("span", "badge", badge));
    if (timeText) meta.appendChild(el("span", "", timeText));
    if (meta.childNodes.length) col.appendChild(meta);
    row.appendChild(col);
    return row;
  }
  function renderChat() {
    var chat = $("chat");
    var nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
    var hidden = hiddenIds();
    var visible = state.feed.filter(function (i) { return hidden.indexOf(i.id) < 0; });
    chat.textContent = "";
    if (!visible.length) {
      chat.appendChild(el("div", "empty", state.feed.length ? "정리된 대화예요. '되돌리기'를 누르면 다시 보여요." : "아직 대화가 없어요. 아래에서 질문이나 회의를 시작해 보세요."));
    }
    visible.forEach(function (item) {
      var badge = meetingBadge(item);
      if (isRelayTurn(item)) {
        var line = el("div", "relay-line");
        line.appendChild(el("span", "badge", relayLabel(item)));
        chat.appendChild(line);
      } else {
        chat.appendChild(bubbleRow("me", item.topic === "(첨부 파일)" && !item.message ? "" : bubbleText(item), badge, timeLabel(item.created_at), item.attachments));
      }
      if (item.status === "done" && item.reply) {
        chat.appendChild(bubbleRow(speakerOf(item), item.reply, badge, timeLabel(item.replied_at)));
      }
    });
    var pendings = state.feed.filter(function (i) { return i.status === "pending"; });
    var allStale = pendings.length && pendings.every(isStale);
    $("room-status").textContent = !pendings.length ? "" : allStale ? "답이 10분 넘게 없어요. 피클은 5분마다, 뮤즈는 1분마다 확인해요." : "다음 답변을 기다려요";
    $("clear-btn").textContent = hidden.length ? "되돌리기" : "정리";
    if (nearBottom || state.forceScroll) { chat.scrollTop = chat.scrollHeight; state.forceScroll = false; }
  }
  function loadFeed() {
    if (!getSession()) return Promise.resolve();
    return api("/api/agent-chat/feed")
      .then(function (data) { state.feed = data.items || []; renderChat(); })
      .catch(function () { /* 다음 주기에 재시도 */ });
  }
  // 정리·되돌리기는 이 브라우저 화면만 바꾼다. 서버 데이터는 지우지 않는다.
  function toggleClear() {
    if (hiddenIds().length) writeJSON(KEY.hidden, []);
    else writeJSON(KEY.hidden, state.feed.map(function (i) { return i.id; }));
    renderChat();
  }

  // composer: 1회 질문 / 자동 회의
  function mode() { return SS.getItem(KEY.mode) === "meeting" ? "meeting" : "single"; }
  function turns() { var n = parseInt(SS.getItem(KEY.turns), 10); return [4, 6, 8].indexOf(n) >= 0 ? n : 4; }
  function renderComposer() {
    var m = mode(), n = turns();
    Array.prototype.forEach.call(document.querySelectorAll(".mode"), function (b) {
      var on = b.getAttribute("data-mode") === m;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    $("turn-pills").hidden = m !== "meeting";
    Array.prototype.forEach.call(document.querySelectorAll(".pill"), function (b) {
      var on = parseInt(b.getAttribute("data-turns"), 10) === n;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    if (m === "meeting") {
      $("helper").textContent = n + "턴 동안 메타 뮤즈와 피클AI가 번갈아 의견을 이어 가요. 주제를 적어 주세요.";
      $("room-text").placeholder = "회의 주제를 입력하세요 (" + n + "턴 자동 회의)";
    } else {
      $("helper").textContent = "메타 뮤즈에게 한 번만 질문해요. 답변은 이 방에 나타나요.";
      $("room-text").placeholder = "메타 뮤즈에게 물어볼 내용을 입력하세요";
    }
  }
  function sendRoom(ev) {
    ev.preventDefault();
    var text = $("room-text").value.trim();
    if (!text && !pendingAtts.room.length) return;
    var btn = ev.target.querySelector("button[type=submit]");
    btn.disabled = true;
    uploadPending("room")
      .then(function (ids) {
        var body = { message: text, source: "agent-room", meeting_turns: mode() === "meeting" ? turns() : 1 };
        if (ids.length) body.attachment_ids = ids;
        return api("/api/muse-chat/send", { method: "POST", body: body });
      })
      .then(function () { $("room-text").value = ""; clearPending("room"); state.forceScroll = true; return loadFeed(); })
      .catch(function (err) {
        if (err.message === "unauthorized") return;
        $("room-status").textContent = err.status === 413 ? "파일이 너무 커요(파일당 5MB)." : "보내지 못했어요. 잠시 뒤 다시 시도해 주세요.";
      })
      .then(function () { btn.disabled = false; });
  }

  // ------------------------------------------------------------ tab 2: 개별 대화
  function chatSource() { var s = SS.getItem(KEY.chatSrc); return CHAT_SOURCES.indexOf(s) >= 0 ? s : "web"; }
  function renderPicker() {
    var src = chatSource();
    Array.prototype.forEach.call(document.querySelectorAll(".ai-pick"), function (b) {
      var on = b.getAttribute("data-src") === src;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    $("pchat-text").placeholder = speakerName(kindOfSource(src)) + "에게 보낼 메시지";
    var link = $("open-app");
    link.hidden = !APP_URLS[src];
    link.href = APP_URLS[src] || "#";
  }
  function stopChatPoll() { if (state.chatTimer) { clearTimeout(state.chatTimer); state.chatTimer = null; } }
  function scheduleChat() {
    stopChatPoll();
    if ($("tab-chat").hidden || !getSession()) return;
    // 멈춘(10분 넘은) 대기만 남았으면 빨리 다시 부르지 않는다(요청 한도 보호).
    var waiting = state.chat.some(function (i) { return i.status === "pending" && !isStale(i); });
    state.chatTimer = setTimeout(function () { loadChat(false); }, waiting ? CHAT_FAST_MS : CHAT_SLOW_MS);
  }
  function renderPchat() {
    var box = $("pchat");
    var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    var kind = kindOfSource(chatSource());
    box.textContent = "";
    if (!state.chat.length) {
      box.appendChild(el("div", "empty", speakerName(kind) + "와(과)의 대화가 아직 없어요. 아래에서 말을 걸어 보세요."));
    }
    state.chat.forEach(function (item) {
      box.appendChild(bubbleRow("me", item.message, "", timeLabel(item.created_at), item.attachments));
      if (item.status === "done" && item.reply) {
        box.appendChild(bubbleRow(kind, item.reply, "", timeLabel(item.replied_at)));
      } else if (item.status === "pending") {
        var row = el("div", "row " + kind);
        row.appendChild(el("div", "avatar " + kind, speakerIcon(kind)));
        if (isStale(item)) {
          row.appendChild(stalledBubble(item, kind));
        } else {
          row.appendChild(el("div", "bubble " + kind + " typing", "답변을 기다리는 중…"));
        }
        box.appendChild(row);
      }
    });
    var waiting = state.chat.some(function (i) { return i.status === "pending"; });
    var note = state.note && state.note.until > Date.now() ? state.note.text : "";
    $("pchat-status").textContent = note || (waiting ? speakerName(kind) + " 답변을 기다려요 (자동 새로고침)" : "");
    if (nearBottom || state.forceChatScroll) { box.scrollTop = box.scrollHeight; state.forceChatScroll = false; }
  }
  // 버튼을 누른 뒤 안내는 다음 새로고침에 덮이지 않게 15초 동안 유지한다.
  function setNote(text) { state.note = { text: text, until: Date.now() + 15000 }; $("pchat-status").textContent = text; }
  function stalledBubble(item, kind) {
    var mins = Math.floor(ageMs(item) / 60000);
    var bubble = el("div", "bubble " + kind + " stalled");
    var hint = WAKE_SOURCES.indexOf(kind) >= 0 ? speakerObj(kind) + " 다시 깨울 수 있어요."
      : kind === "pickle" ? "피클 예약 작업(5분 주기)이 멈췄을 수 있어요."
      : "뮤즈 브리지가 꺼졌을 수 있어요.";
    bubble.appendChild(el("div", "", mins + "분째 답이 없어요. " + hint));
    if (WAKE_SOURCES.indexOf(kind) >= 0) {
      var btn = el("button", "ghost small rewake", "다시 깨우기");
      btn.type = "button";
      btn.addEventListener("click", function () {
        btn.disabled = true;
        api("/api/muse-chat/rewake", { method: "POST", body: { id: item.id } })
          .then(function () { setNote(speakerObj(kind) + " 한 번 더 깨웠어요."); })
          .catch(function (err) {
            if (err.message === "unauthorized") return;
            setNote(err.status === 429 ? "최근에 깨웠어요. 10분 뒤에 다시 누를 수 있어요."
              : err.status === 409 ? "이미 답이 왔어요." : "깨우지 못했어요. (" + (err.status || "연결") + ")");
          })
          .then(function () { btn.disabled = false; loadChat(false); });
      });
      bubble.appendChild(btn);
    }
    return bubble;
  }
  function loadChat(scroll) {
    if (!getSession()) return Promise.resolve();
    var src = chatSource();
    var seq = ++state.chatSeq;
    if (scroll) state.forceChatScroll = true;
    return api("/api/chat/history?source=" + encodeURIComponent(src) + "&limit=50")
      .then(function (data) {
        if (seq !== state.chatSeq || src !== chatSource()) return;
        state.chat = data.items || [];
        renderPchat();
        // 화면에 보여 준 답은 ack 해서 서버 정리 대상이 되게 한다(기록 조회는 ack 와 무관).
        var ids = state.chat.filter(function (i) { return i.status === "done" && !i.acked; }).map(function (i) { return i.id; });
        if (ids.length) api("/api/muse-chat/ack", { method: "POST", body: { ids: ids } }).catch(function () {});
      })
      .catch(function () { /* 다음 주기에 재시도 */ })
      .then(function () { if (seq === state.chatSeq) scheduleChat(); });
  }
  function pickSource(src) {
    SS.setItem(KEY.chatSrc, src);
    renderPicker();
    state.chat = [];
    renderPchat();
    loadChat(true);
  }
  function sendPchat(ev) {
    ev.preventDefault();
    var text = $("pchat-text").value.trim();
    if (!text && !pendingAtts.pchat.length) return;
    var btn = ev.target.querySelector("button[type=submit]");
    btn.disabled = true;
    uploadPending("pchat")
      .then(function (ids) {
        var body = { message: text, source: chatSource(), meeting_turns: 1, channel: "chat" };
        if (ids.length) body.attachment_ids = ids;
        return api("/api/muse-chat/send", { method: "POST", body: body });
      })
      .then(function () { $("pchat-text").value = ""; clearPending("pchat"); return loadChat(true); })
      .catch(function (err) {
        if (err.message === "unauthorized") return;
        setNote(err.status === 413 ? "파일이 너무 커요(파일당 5MB)." : "보내지 못했어요. 잠시 뒤 다시 시도해 주세요.");
      })
      .then(function () { btn.disabled = false; });
  }

  // ------------------------------------------------------------ boot
  function startApp() {
    var s = getSession();
    if (!s) { showLogin(""); return; }
    $("login").hidden = true;
    $("app").hidden = false;
    $("who").textContent = s.email || "";
    stopTimers();
    renderComposer();
    selectTab(SS.getItem(KEY.tab) || "chat");
    loadFeed();
    state.timers.push(setInterval(loadFeed, FEED_POLL_MS));
  }

  // ------------------------------------------------------------ theme (애플 블랙/라이트)
  function currentTheme() {
    var t = document.documentElement.getAttribute("data-theme");
    if (t === "light" || t === "dark") return t;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  function renderThemeButton() {
    var dark = currentTheme() === "dark";
    $("theme-toggle").textContent = dark ? "☀️" : "🌙";
    $("theme-toggle").title = dark ? "라이트로 보기" : "다크로 보기";
  }
  function toggleTheme() {
    var next = currentTheme() === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem("biseosil-theme", next); } catch (e) { /* ignore */ }
    renderThemeButton();
  }

  // ------------------------------------------------------------ 설치형 앱(PWA)
  var installPrompt = null;
  var swReloaded = false;
  function setupPwa() {
    if ("serviceWorker" in navigator && location.protocol !== "file:") {
      try {
        var hadController = !!navigator.serviceWorker.controller;
        navigator.serviceWorker.addEventListener("controllerchange", function () {
          // 새 서비스워커가 넘겨받았을 때만 한 번 새로고침(첫 설치 때의 claim 은 건너뜀, 무한 새로고침 금지).
          if (!hadController) { hadController = true; return; }
          if (swReloaded) return;
          swReloaded = true;
          location.reload();
        });
        navigator.serviceWorker.register("sw.js").then(function (reg) {
          if (reg && reg.update) reg.update().catch(function () { /* ignore */ });
        }).catch(function () { /* ignore */ });
      } catch (e) { /* ignore */ }
    }
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();
      installPrompt = e;
      $("install-app").hidden = false;
    });
    window.addEventListener("appinstalled", function () {
      installPrompt = null;
      $("install-app").hidden = true;
    });
    $("install-app").addEventListener("click", function () {
      if (!installPrompt) return;
      var p = installPrompt;
      installPrompt = null;
      $("install-app").hidden = true;
      try { p.prompt(); } catch (e) { /* ignore */ }
    });
  }

  function bind() {
    setupPwa();
    $("theme-toggle").addEventListener("click", toggleTheme);
    renderThemeButton();
    $("logout").addEventListener("click", function () { logout(""); });
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
      b.addEventListener("click", function () { selectTab(b.getAttribute("data-tab")); });
    });
    $("room-form").addEventListener("submit", sendRoom);
    $("clear-btn").addEventListener("click", toggleClear);
    $("pchat-form").addEventListener("submit", sendPchat);
    setupAttach("pchat");
    setupAttach("room");
    Array.prototype.forEach.call(document.querySelectorAll(".ai-pick"), function (b) {
      b.addEventListener("click", function () { pickSource(b.getAttribute("data-src")); });
    });
    $("pchat-text").addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { $("pchat-form").requestSubmit(); }
    });
    Array.prototype.forEach.call(document.querySelectorAll(".mode"), function (b) {
      b.addEventListener("click", function () { SS.setItem(KEY.mode, b.getAttribute("data-mode")); renderComposer(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".pill"), function (b) {
      b.addEventListener("click", function () { SS.setItem(KEY.turns, b.getAttribute("data-turns")); renderComposer(); });
    });
    $("room-text").addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { $("room-form").requestSubmit(); }
    });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && getSession()) { loadFeed(); if (!$("tab-chat").hidden) loadChat(false); }
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    bind();
    if (getSession()) startApp(); else showLogin("");
  });
})();
