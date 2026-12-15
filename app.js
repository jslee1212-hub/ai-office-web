/* AI 비서실 대시보드. 비밀값 없음: 세션 토큰은 localStorage 에 두어 30일 동안 로그인 유지(자동 로그인). */
(function () {
  "use strict";

  var CFG = window.AI_OFFICE_CONFIG || {};
  var BASE = String(CFG.RELAY_URL || "").replace(/\/+$/, "");
  var SS = window.sessionStorage; // 탭·화면 상태(모드, 턴 수, 탭 선택, 정리 목록)
  var LS = (function () { try { var ls = window.localStorage; ls.getItem("aio_probe"); return ls; } catch (e) { return SS; } })();
  var KEY = { session: "aio_session", tab: "aio_tab", chatSrc: "aio_chat_src", parts: "aio_parts", mturns: "aio_mturns", summ: "aio_summ", view: "aio_meeting_view" };
  var STALE_MS = 10 * 60 * 1000; // [검토 수정] 10분 넘게 답이 없으면 '멈춤'으로 보여 준다
  var CHAT_FAST_MS = 4000;   // 개별 대화: 답을 기다리는 동안
  var CHAT_SLOW_MS = 20000;  // 개별 대화: 기다리는 답이 없을 때
  var MEET_FAST_MS = 5000;    // 자동 회의: 진행 중인 회의를 보고 있을 때
  var MEET_SLOW_MS = 30000;   // 자동 회의: 진행 중인 회의가 없을 때
    // [2단계] 비서 목록은 릴레이 /api/agents(비서 명부)에서 받는다. 못 받으면 아래 기본값으로 동작.
  var DEFAULT_AGENTS = [
    { id: "web", name: "메타 뮤즈", short: "뮤즈", emoji: "🔮", wake: "poll", app_url: "https://muse.ai/", chat: true, meeting: true, configured: true, est_turn_sec: 90, skip_after_sec: 420 },
    { id: "pickle", name: "피클 AI", short: "피클", emoji: "🥒", wake: "poll", app_url: null, chat: true, meeting: true, configured: true, est_turn_sec: 210, skip_after_sec: 900 },
    { id: "grokbot", name: "그록봇", short: "그록봇", emoji: "🤖", wake: "webhook", app_url: null, chat: true, meeting: true, configured: true, est_turn_sec: 90, skip_after_sec: 900 },
    { id: "claude", name: "클로드", short: "클로드", emoji: "✳️", wake: "trigger", app_url: "https://claude.ai/", chat: true, meeting: true, configured: true, est_turn_sec: 90, skip_after_sec: 900 }
  ];
  var DEFAULT_MEETING_META = { max_turns: 30, turn_options: [4, 8, 12, 20, 30], default_turns: 8, min_participants: 2, max_participants: 6 };
  var TABS = ["chat", "room", "work"]; // 비서실 지시 탭은 2026-12-13 없앰(개별 대화로 통합)

  var state = { timers: [], gsiReady: false, gsiInit: false, chat: [], chatTimer: null, chatSeq: 0,
    agents: DEFAULT_AGENTS, meetingMeta: DEFAULT_MEETING_META, meetings: [], meetTimer: null, meetSeq: 0, forceSetup: false };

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
  function agentById(id) {
    if (id === "agent-room") id = "web";
    for (var i = 0; i < state.agents.length; i++) if (state.agents[i].id === id) return state.agents[i];
    return null;
  }
  function chatAgents() { return state.agents.filter(function (a) { return a.chat; }); }
  function meetingAgents() { return state.agents.filter(function (a) { return a.meeting; }); }
  function kindOfSource(src) { return src === "agent-room" ? "web" : src; }
  function speakerName(kind) {
    if (kind === "jason") return "제이슨";
    if (kind === "chief") return "비서실장";
    var a = agentById(kind);
    return a ? a.name : String(kind || "");
  }
  function speakerShort(kind) {
    if (kind === "jason") return "제이슨";
    if (kind === "chief") return "비서실장";
    var a = agentById(kind);
    return a ? (a.short || a.name) : String(kind || "");
  }
  function speakerIcon(kind) {
    if (kind === "chief") return "🧭";
    var a = agentById(kind); return a && a.emoji ? a.emoji : "🤖";
  }
  // [2단계 비서실장] 배정 글 앞의 표시는 말풍선에서 떼고 배지로 보여 준다.
  var CHIEF_TAG = "[비서실장 배정 · 제이슨 승인 아님]";
  function stripChiefTag(text) {
    text = String(text || "");
    return text.indexOf(CHIEF_TAG) === 0 ? text.slice(CHIEF_TAG.length).replace(/^\s+/, "") : text;
  }
  function hasBatchim(word) {
    var c = String(word || "").charCodeAt(String(word || "").length - 1);
    return c >= 0xac00 && c <= 0xd7a3 && (c - 0xac00) % 28 !== 0;
  }
  function withJosa(word, pair) { return word + (hasBatchim(word) ? pair[0] : pair[1]); }
  function speakerObj(kind) { return withJosa(speakerName(kind), ["을", "를"]); }
  function canRewake(kind) { var a = agentById(kind); return !!a && (a.wake === "webhook" || a.wake === "trigger"); }
  function cssKind(kind) { return kind === "web" ? "muse" : String(kind || "").replace(/[^a-z0-9_-]/g, ""); }
  function ageMs(item) {
    var t = Date.parse(item.created_at || "");
    return isNaN(t) ? 0 : Date.now() - t;
  }
  function isStale(item) { return item.status === "pending" && ageMs(item) >= STALE_MS; }
  var END_REASON = { max_turns: "정한 턴을 다 썼어요", all_pass: "모두 더 보탤 말이 없었어요", consensus: "합의했어요",
    wrapped_by_user: "제이슨이 마무리했어요", stopped_by_user: "제이슨이 멈췄어요",
    wrapped_by_chief: "비서실장이 마무리했어요", stopped_by_chief: "비서실장이 멈췄어요", too_many_skips: "응답 없는 비서가 많아 끝냈어요" };
  // 회의 예상 시간·깨우는 횟수(대략치)
  function meetingEstimate(parts, turns, summarizer) {
    if (!parts.length) return null;
    var secs = 0, wakes = {};
    for (var t = 0; t < turns; t++) {
      var who = parts[t % parts.length];
      var a = agentById(who) || {};
      secs += a.est_turn_sec || 120;
      if (canRewake(who)) wakes[who] = (wakes[who] || 0) + 1;
    }
    var s = agentById(summarizer) || {};
    secs += s.est_turn_sec || 120;
    if (canRewake(summarizer)) wakes[summarizer] = (wakes[summarizer] || 0) + 1;
    return { low: Math.max(1, Math.round(secs * 0.7 / 60)), high: Math.max(2, Math.round(secs * 1.5 / 60)), wakes: wakes };
  }
  window.AIOfficeView = { speakerName: speakerName, withJosa: withJosa, meetingEstimate: meetingEstimate, kindOfSource: kindOfSource };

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
  function stopTimers() { state.timers.forEach(clearInterval); state.timers = []; stopChatPoll(); stopMeetPoll(); }
  function showLogin(message) {
    $("app").hidden = true;
    $("login").hidden = false;
    $("login-error").textContent = message || "";
    initGsi();
  }
  function logout(message) {
    clearSession();
    stopTimers();
    state.meetings = [];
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
    if (name === "room") { renderSetup(); loadMeetings(); } else { stopMeetPoll(); }
    if (name === "chat") { renderPicker(); state.chat = []; renderPchat(); loadChat(true); } else { stopChatPoll(); }
    if (name === "work") { renderWorkForm(); loadWork(); }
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
    if (prefix === "pchat") setNote(text); else setRoomNote(text);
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

  // ------------------------------------------------------------ 공용 말풍선
  function bubbleRow(kind, text, badge, timeText, atts) {
    var ck = kind === "me" ? "me" : cssKind(kind);
    var row = el("div", "row " + ck);
    if (kind !== "me") row.appendChild(el("div", "avatar " + ck, speakerIcon(kind)));
    var col = el("div", "col");
    if (kind !== "me") col.appendChild(el("div", "name " + ck, speakerName(kind)));
    var hasAtts = atts && atts.length;
    if (text || !hasAtts) col.appendChild(el("div", "bubble " + ck, text));
    if (hasAtts) col.appendChild(attachmentList(atts));
    var meta = el("div", "meta");
    if (badge) meta.appendChild(el("span", "badge", badge));
    if (timeText) meta.appendChild(el("span", "", timeText));
    if (meta.childNodes.length) col.appendChild(meta);
    row.appendChild(col);
    return row;
  }
  function lineRow(text, cls) {
    var line = el("div", "relay-line" + (cls ? " " + cls : ""));
    line.appendChild(el("span", "badge", text));
    return line;
  }

  // ------------------------------------------------------------ tab 3: 자동 회의 (2단계)
  function readLS(key, fallback) { try { var raw = LS.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; } }
  function writeLS(key, value) { try { LS.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ } }
  function setRoomNote(text) { state.roomNote = { text: text, until: Date.now() + 6000 }; setTimeout(renderRoomStatus, 6100); renderRoomStatus(); }
  function selectedParts() {
    var ok = meetingAgents().map(function (a) { return a.id; });
    var saved = readLS(KEY.parts, null);
    if (!saved) saved = ["web", "grokbot", "claude"];
    return saved.filter(function (id, i) { return ok.indexOf(id) >= 0 && saved.indexOf(id) === i; });
  }
  function selectedTurns() {
    var opts = state.meetingMeta.turn_options || [4, 8, 12, 20, 30];
    var n = parseInt(readLS(KEY.mturns, state.meetingMeta.default_turns || 8), 10);
    return opts.indexOf(n) >= 0 ? n : (opts.indexOf(8) >= 0 ? 8 : opts[0]);
  }
  function selectedSummarizer(parts) {
    var saved = readLS(KEY.summ, null);
    var ok = meetingAgents().map(function (a) { return a.id; });
    if (saved && ok.indexOf(saved) >= 0) return saved;
    if (parts.indexOf("grokbot") >= 0) return "grokbot";
    return parts[0] || "grokbot";
  }
  function viewedMeeting() {
    if (state.forceSetup) return null;
    var id = SS.getItem(KEY.view);
    var found = null;
    state.meetings.forEach(function (m) { if (m.id === id) found = m; });
    if (found) return found;
    var live = state.meetings.filter(function (m) { return m.status === "running" || m.status === "queued"; });
    return live[0] || state.meetings[0] || null;
  }
  function isLive(m) { return !!m && (m.status === "running" || m.status === "queued"); }
  function renderSetup() {
    var parts = selectedParts();
    var chips = $("part-chips");
    chips.textContent = "";
    meetingAgents().forEach(function (a) {
      var idx = parts.indexOf(a.id);
      var b = el("button", "chip" + (idx >= 0 ? " active" : "") + (a.configured ? "" : " off"));
      b.type = "button";
      b.setAttribute("aria-pressed", idx >= 0 ? "true" : "false");
      if (idx >= 0) b.appendChild(el("span", "chip-no", String(idx + 1)));
      b.appendChild(document.createTextNode((a.emoji ? a.emoji + " " : "") + (a.short || a.name)));
      if (!a.configured) b.title = "아직 연결 전이에요(차례가 오면 건너뛰어질 수 있어요)";
      b.addEventListener("click", function () {
        var cur = selectedParts();
        var at = cur.indexOf(a.id);
        if (at >= 0) cur.splice(at, 1);
        else if (cur.length < (state.meetingMeta.max_participants || 6)) cur.push(a.id);
        writeLS(KEY.parts, cur);
        renderSetup();
      });
      chips.appendChild(b);
    });
    var pills = $("turn-pills");
    pills.textContent = "";
    var n = selectedTurns();
    (state.meetingMeta.turn_options || [4, 8, 12, 20, 30]).forEach(function (t) {
      var p = el("button", "pill" + (t === n ? " active" : ""), t + "턴");
      p.type = "button";
      p.setAttribute("aria-pressed", t === n ? "true" : "false");
      p.addEventListener("click", function () { writeLS(KEY.mturns, t); renderSetup(); });
      pills.appendChild(p);
    });
    var sel = $("summarizer");
    var summ = selectedSummarizer(parts);
    sel.textContent = "";
    meetingAgents().forEach(function (a) {
      var o = el("option", "", (a.emoji ? a.emoji + " " : "") + (a.short || a.name));
      o.value = a.id;
      if (a.id === summ) o.selected = true;
      sel.appendChild(o);
    });
    renderComposer();
  }
  function renderComposer() {
    var m = viewedMeeting();
    var live = isLive(m);
    // 끝난 회의를 볼 때는 설정 칸을 접어 대화가 넓게 보이게 한다(＋ 새 회의를 누르면 펼침).
    $("meeting-setup").hidden = !!m;
    $("room-attach").hidden = live;
    var btn = $("room-send");
    var text = $("room-text");
    if (live) {
      btn.textContent = "보내기";
      text.placeholder = "회의에 한마디 끼어들기 (@이름으로 다음 차례 지목)";
      $("helper").textContent = "끼어든 말은 다음 차례 비서가 읽어요. @이름을 쓰면 그 비서에게 바로 차례가 넘어가요.";
      return;
    }
    var parts = selectedParts();
    var turns = selectedTurns();
    var summ = selectedSummarizer(parts);
    btn.textContent = "시작";
    var min = state.meetingMeta.min_participants || 2;
    var busy = state.meetings.some(function (x) { return x.status === "running"; });
    text.placeholder = parts.length < min ? "참가자를 " + min + "명 이상 골라 주세요"
      : m ? "같은 설정으로 새 회의 주제 입력 (바꾸려면 ＋ 새 회의)" : "회의 주제를 입력하세요 (" + turns + "턴)";
    var est = meetingEstimate(parts, turns, summ);
    var help = "";
    if (parts.length >= min && est) {
      help = parts.map(speakerShort).join(" → ") + " 순서로 " + turns + "턴, 정리 " + speakerShort(summ) + " · 예상 약 " + est.low + "~" + est.high + "분(대략)";
      var w = Object.keys(est.wakes).map(function (k) { return speakerShort(k) + " " + est.wakes[k] + "회"; });
      if (w.length) help += " · 깨움 " + w.join(", ");
      if (busy) help += " · 진행 중인 회의가 끝나면 시작해요";
    } else {
      help = "참가자 칩을 누른 순서대로 발언해요. 금액·계좌·주소는 적지 마세요.";
    }
    $("helper").textContent = help;
  }
  function renderPickList() {
    var sel = $("meeting-pick");
    var cur = viewedMeeting();
    sel.textContent = "";
    var first = el("option", "", state.meetings.length ? "회의 기록 고르기" : "아직 회의가 없어요");
    first.value = "";
    sel.appendChild(first);
    state.meetings.forEach(function (m) {
      var icon = m.status === "running" ? "🟢" : m.status === "queued" ? "⏳" : m.conclusion ? "📌" : "⚪";
      var topic = String(m.topic || "").replace(/\s+/g, " ");
      var o = el("option", "", icon + " " + (topic.length > 22 ? topic.slice(0, 22) + "…" : topic) + " · " + timeLabel(m.created_at));
      o.value = m.id;
      if (cur && cur.id === m.id) o.selected = true;
      sel.appendChild(o);
    });
  }
  function renderRoomStatus() {
    var m = viewedMeeting();
    var note = state.roomNote && state.roomNote.until > Date.now() ? state.roomNote.text : "";
    var text = "";
    if (m) {
      if (m.status === "running") {
        text = (m.phase === "summary" ? "정리 중" : "진행 중 · 턴 " + m.turn_count + "/" + m.max_turns);
        if (m.current) text += " · " + speakerShort(m.current.speaker) + " 차례";
      } else if (m.status === "queued") {
        text = "대기 중 · 앞 회의가 끝나면 시작";
      } else {
        text = "끝남 · " + (END_REASON[m.ended_reason] || "");
      }
    }
    $("room-status").textContent = note || text;
    $("meeting-controls").hidden = !m;
    var running = m && m.status === "running";
    var discuss = running && m.phase !== "summary";
    $("m-extend").hidden = !(discuss || (m && m.status === "queued"));
    $("m-extend").disabled = !!m && m.max_turns + 4 > (state.meetingMeta.max_turns || 30);
    $("m-wrap").hidden = !discuss;
    $("m-stop").hidden = !isLive(m);
  }
  function conclusionCard(m) {
    var c = m.conclusion;
    var card = el("div", "conclusion");
    var head = el("div", "conclusion-head");
    head.appendChild(el("strong", "", "📌 결론 카드"));
    head.appendChild(el("span", "muted", "정리 " + speakerShort(c.by) + " · " + timeLabel(c.at)));
    card.appendChild(head);
    if (c.summary) card.appendChild(el("p", "conclusion-summary", c.summary));
    function list(title, arr) {
      if (!arr || !arr.length) return;
      card.appendChild(el("div", "conclusion-title", title));
      var ul = el("ul", "");
      arr.forEach(function (x) { ul.appendChild(el("li", "", x)); });
      card.appendChild(ul);
    }
    list("결정", c.decided);
    list("보류", c.held);
    var owners = c.owners ? Object.keys(c.owners).map(function (k) { return k + " → " + c.owners[k]; }) : [];
    list("담당", owners);
    if (c.approval_needed) {
      card.appendChild(el("div", "approval", "제이슨 승인 필요" + (typeof c.approval_needed === "string" ? ": " + c.approval_needed : "")));
    }
    return card;
  }
  function waitingRow(m) {
    var cur = m.current;
    var kind = cur.speaker;
    var ck = cssKind(kind);
    var row = el("div", "row " + ck);
    row.appendChild(el("div", "avatar " + ck, speakerIcon(kind)));
    var col = el("div", "col");
    col.appendChild(el("div", "name " + ck, speakerName(kind)));
    // [2판] 읽었는지(비서가 가져갔는지)에 따라 안내가 다르다. 재성님은 언제든 '지금 넘기기'.
    var waited = cur.waiting_sec || 0;
    var leftSec = Math.max(0, (cur.skip_after_sec || 300) - waited);
    var leftText = leftSec < 60 ? "곧" : Math.ceil(leftSec / 60) + "분 뒤";
    var label;
    if (cur.role === "summary") label = cur.picked ? "결론 카드를 쓰는 중…" : "결론 카드 차례 · 아직 안 읽었어요";
    else label = cur.picked ? "읽고 답 쓰는 중…" : "아직 안 읽었어요";
    if (waited >= 60) label += " " + Math.floor(waited / 60) + "분째";
    label += " · " + leftText + " 답이 없으면 넘어가요";
    var bubble = el("div", "bubble " + ck + " typing", label);
    var btn = el("button", "ghost small rewake", "지금 넘기기");
    btn.type = "button";
    btn.addEventListener("click", function () {
      btn.disabled = true;
      meetingCall("/skip", {}, withJosa(speakerShort(kind), ["은", "는"]) + " 건너뛰고 다음 차례로 넘겼어요.");
    });
    bubble.appendChild(btn);
    col.appendChild(bubble);
    row.appendChild(col);
    return row;
  }
  function renderMeeting() {
    var chat = $("chat");
    var nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
    var m = viewedMeeting();
    chat.textContent = "";
    if (!m) {
      chat.appendChild(el("div", "empty", "아래에서 참가자와 턴을 고르고 주제를 적으면 회의가 시작돼요. 결론은 카드로 남아요."));
    } else {
      if (m.conclusion) chat.appendChild(conclusionCard(m));
      var names = m.participants.map(function (p) { return speakerShort(p) + (m.removed && m.removed.indexOf(p) >= 0 ? "(빠짐)" : ""); });
      chat.appendChild(lineRow((m.opened_by === "chief" ? "비서실장이 연 회의(제이슨 승인 아님) · " : "") +
        "참가 " + names.join(" → ") + " · 정리 " + speakerShort(m.summarizer) + " · " + m.max_turns + "턴"));
      var first = true;
      (m.utterances || []).forEach(function (u) {
        if (u.kind === "human") {
          chat.appendChild(bubbleRow("me", u.text, first ? "주제" : "", timeLabel(u.at), first ? m.attachments : null));
          first = false;
        } else if (u.kind === "chief") {
          chat.appendChild(bubbleRow("chief", u.text, first ? "주제" : "비서실장", timeLabel(u.at), first ? m.attachments : null));
          first = false;
        } else if (u.kind === "say") {
          chat.appendChild(bubbleRow(u.speaker, u.text, u.turn ? "턴 " + u.turn : "", timeLabel(u.at)));
        } else if (u.kind === "pass") {
          chat.appendChild(lineRow(speakerShort(u.speaker) + " 패스", "quiet"));
        } else if (u.kind === "skip") {
          var byUser = /재성님|제이슨/.test(u.text || "");
          chat.appendChild(lineRow(speakerShort(u.speaker) + (byUser ? " 차례 넘김(제이슨)" : " 차례 건너뜀(응답 없음)"), byUser ? "quiet" : "warn"));
        } else if (u.kind === "fail") {
          chat.appendChild(lineRow(speakerShort(u.speaker) + " 처리 실패로 건너뜀", "warn"));
        } else if (u.kind === "handoff") {
          chat.appendChild(lineRow(u.text, "quiet"));
        } else if (u.kind === "removed") {
          chat.appendChild(lineRow(u.text, "warn"));
        } else if (u.kind === "conclusion") {
          chat.appendChild(lineRow(withJosa(speakerShort(u.speaker), ["이", "가"]) + " 결론 카드를 남겼어요(맨 위)", "quiet"));
        }
      });
      if (m.status === "running" && m.current) chat.appendChild(waitingRow(m));
      if (m.status === "ended") chat.appendChild(lineRow("회의 끝 · " + (END_REASON[m.ended_reason] || "")));
    }
    renderPickList();
    renderRoomStatus();
    renderComposer();
    // 끝난 회의를 처음 열면 결론 카드(맨 위)부터 보여 준다.
    var viewKey = m ? m.id + ":" + m.status : "";
    var firstLook = viewKey !== state.lastViewKey;
    state.lastViewKey = viewKey;
    if (m && m.status === "ended" && m.conclusion && firstLook) { chat.scrollTop = 0; state.forceScroll = false; }
    else if (nearBottom || state.forceScroll) { chat.scrollTop = chat.scrollHeight; state.forceScroll = false; }
  }
  function stopMeetPoll() { if (state.meetTimer) { clearTimeout(state.meetTimer); state.meetTimer = null; } }
  function scheduleMeetings() {
    stopMeetPoll();
    if ($("tab-room").hidden || !getSession() || document.hidden) return;
    var m = viewedMeeting();
    state.meetTimer = setTimeout(loadMeetings, m && m.status === "running" ? MEET_FAST_MS : MEET_SLOW_MS);
  }
  function loadMeetings() {
    if (!getSession()) return Promise.resolve();
    var seq = ++state.meetSeq;
    return api("/api/meetings?limit=15")
      .then(function (data) {
        if (seq !== state.meetSeq) return;
        state.meetings = data.meetings || [];
        renderMeeting();
      })
      .catch(function () { /* 다음 주기에 재시도 */ })
      .then(function () { if (seq === state.meetSeq) scheduleMeetings(); });
  }
  function meetingCall(path, body, okNote) {
    var m = viewedMeeting();
    if (!m) return;
    api("/api/meetings/" + m.id + path, { method: "POST", body: body || {} })
      .then(function () { if (okNote) setRoomNote(okNote); state.forceScroll = true; return loadMeetings(); })
      .catch(function (err) {
        if (err.message === "unauthorized") return;
        setRoomNote(err.status === 422 ? "턴은 최대 " + (state.meetingMeta.max_turns || 30) + "턴까지예요." : err.status === 409 ? "지금은 할 수 없어요(이미 끝났거나 정리 중)." : "처리하지 못했어요. (" + (err.status || "연결") + ")");
      });
  }
  function sendRoom(ev) {
    ev.preventDefault();
    var m = viewedMeeting();
    var text = $("room-text").value.trim();
    var btn = $("room-send");
    if (isLive(m)) {
      if (!text) return;
      btn.disabled = true;
      api("/api/meetings/" + m.id + "/say", { method: "POST", body: { text: text } })
        .then(function () { $("room-text").value = ""; state.forceScroll = true; return loadMeetings(); })
        .catch(function (err) { if (err.message !== "unauthorized") setRoomNote("보내지 못했어요. (" + (err.status || "연결") + ")"); })
        .then(function () { btn.disabled = false; });
      return;
    }
    var parts = selectedParts();
    if (parts.length < (state.meetingMeta.min_participants || 2)) { setRoomNote("참가자를 2명 이상 골라 주세요."); return; }
    if (!text && !pendingAtts.room.length) { setRoomNote("회의 주제를 적어 주세요."); return; }
    btn.disabled = true;
    uploadPending("room")
      .then(function (ids) {
        var body = { topic: text, participants: parts, max_turns: selectedTurns(), summarizer: $("summarizer").value || selectedSummarizer(parts) };
        if (ids.length) body.attachment_ids = ids;
        return api("/api/meetings", { method: "POST", body: body });
      })
      .then(function (data) {
        $("room-text").value = "";
        clearPending("room");
        state.forceSetup = false;
        if (data && data.meeting) SS.setItem(KEY.view, data.meeting.id);
        state.forceScroll = true;
        setRoomNote(data && data.meeting && data.meeting.status === "queued" ? "앞 회의가 끝나면 시작해요." : "회의를 시작했어요.");
        return loadMeetings();
      })
      .catch(function (err) {
        if (err.message === "unauthorized") return;
        setRoomNote(err.status === 413 ? "파일이 너무 커요(파일당 5MB)." : err.status === 422 ? "참가자·턴을 다시 확인해 주세요." : "시작하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
      })
      .then(function () { btn.disabled = false; });
  }
  function loadAgents() {
    return api("/api/agents")
      .then(function (data) {
        if (data && data.agents && data.agents.length) state.agents = data.agents;
        if (data && data.meeting) state.meetingMeta = data.meeting;
      })
      .catch(function () { /* 기본 명부로 계속 */ });
  }

  // ------------------------------------------------------------ tab 2: 개별 대화
  function chatSource() {
    var s = SS.getItem(KEY.chatSrc);
    var ids = chatAgents().map(function (a) { return a.id; });
    return ids.indexOf(s) >= 0 ? s : (ids[0] || "web");
  }
  function renderPicker() {
    var src = chatSource();
    var box = $("ai-picker");
    box.textContent = "";
    chatAgents().forEach(function (a) {
      var b = el("button", "ai-pick" + (a.id === src ? " active" : "") + (a.configured ? "" : " off"));
      b.type = "button";
      b.setAttribute("data-src", a.id);
      b.setAttribute("aria-pressed", a.id === src ? "true" : "false");
      b.textContent = (a.emoji ? a.emoji + " " : "") + a.name;
      if (!a.configured) b.title = "아직 연결 전이에요";
      b.addEventListener("click", function () { pickSource(a.id); });
      box.appendChild(b);
    });
    $("pchat-text").placeholder = speakerName(src) + "에게 보낼 메시지";
    var agent = agentById(src);
    var link = $("open-app");
    link.hidden = !(agent && agent.app_url);
    link.href = (agent && agent.app_url) || "#";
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
      box.appendChild(el("div", "empty", withJosa(speakerName(kind), ["과", "와"]) + "의 대화가 아직 없어요. 아래에서 말을 걸어 보세요."));
    }
    state.chat.forEach(function (item) {
      if (item.by === "chief") {
        box.appendChild(bubbleRow("chief", stripChiefTag(item.message), "비서실장 배정 · 제이슨 승인 아님", timeLabel(item.created_at), item.attachments));
      } else {
        box.appendChild(bubbleRow("me", item.message, "", timeLabel(item.created_at), item.attachments));
      }
      if (item.status === "done" && item.reply) {
        box.appendChild(bubbleRow(kind, item.reply, "", timeLabel(item.replied_at)));
      } else if (item.status === "pending") {
        var ck = cssKind(kind);
        var row = el("div", "row " + ck);
        row.appendChild(el("div", "avatar " + ck, speakerIcon(kind)));
        if (isStale(item)) {
          row.appendChild(stalledBubble(item, kind));
        } else {
          row.appendChild(el("div", "bubble " + ck + " typing", "답변을 기다리는 중…"));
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
    var bubble = el("div", "bubble " + cssKind(kind) + " stalled");
    var hint = canRewake(kind) ? speakerObj(kind) + " 다시 깨울 수 있어요."
      : kind === "pickle" ? "피클 예약 작업(5분 주기)이 멈췄을 수 있어요."
      : kind === "web" ? "뮤즈 브리지가 꺼졌을 수 있어요."
      : (agentById(kind) || {}).wake === "api" ? "API 응답이 오지 않았어요. 서버가 다시 시작됐을 수 있으니 같은 말을 한 번 더 보내 주세요."
      : withJosa(speakerName(kind), ["이", "가"]) + " 확인하는 주기가 멈췄을 수 있어요.";
    bubble.appendChild(el("div", "", mins + "분째 답이 없어요. " + hint));
    if (canRewake(kind)) {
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

  // ------------------------------------------------------------ 업무 대장 (3단계 2026-12-14, 원본은 릴레이 DB)
  var WORK_STATUS = { todo: "대기", doing: "진행", checking: "확인 중", done: "완료", failed: "실패", held: "보류" };
  var WORK_FILTERS = [["open", "진행 중"], ["checking", "확인 필요"], ["all", "전체"]];
  var work = { filter: "open", tasks: [], counts: {}, open: {} };
  function ownerLabel(o) {
    if (!o) return "담당 없음";
    var a = agentById(o);
    return a ? (a.short || a.name) : (o === "chief" ? "비서실장" : o === "jason" ? "제이슨" : o);
  }
  function renderWorkForm() {
    var sel = $("work-owner");
    if (sel.options.length) return;
    [["", "담당(나중에)"], ["chief", "비서실장"], ["jason", "제이슨"]].concat(
      state.agents.filter(function (a) { return a.id !== "claude"; }).map(function (a) { return [a.id, a.short || a.name]; })
    ).forEach(function (o) { var op = el("option", "", o[1]); op.value = o[0]; sel.appendChild(op); });
  }
  function renderWorkFilters() {
    var box = $("work-filters");
    box.textContent = "";
    WORK_FILTERS.forEach(function (f) {
      var n = f[0] === "open" ? ["todo", "doing", "checking", "held"].reduce(function (s, k) { return s + (work.counts[k] || 0); }, 0)
        : f[0] === "checking" ? (work.counts.checking || 0) : null;
      var b = el("button", "pill" + (work.filter === f[0] ? " active" : ""), f[1] + (n != null ? " " + n : ""));
      b.type = "button";
      b.addEventListener("click", function () { work.filter = f[0]; loadWork(); });
      box.appendChild(b);
    });
  }
  function byLabel(by) { return by === "chief" ? "비서실장" : by === "watch" ? "상시 점검" : by === "relay" ? "릴레이" : "제이슨"; }
  function dayTimeLabel(iso) {
    var d = new Date(iso || "");
    if (isNaN(d.getTime())) return "";
    return (d.getMonth() + 1) + "/" + d.getDate() + " " + timeLabel(iso);
  }
  function loadWork() {
    $("work-status").textContent = "불러오는 중…";
    return api("/api/muse-chat/ledger?status=" + encodeURIComponent(work.filter) + "&limit=100")
      .then(function (data) {
        work.tasks = data.tasks || [];
        work.counts = data.counts || {};
        $("work-status").textContent = data.store === "file" ? "임시 저장소(파일)로 동작 중 — DB 연결 확인 필요" : "";
        renderWork();
      })
      .catch(function (err) {
        $("work-status").textContent = err.status === 503 ? "업무 대장(DB)에 잠시 연결이 안 돼요. 조금 뒤 다시 열어 주세요." : "업무 대장을 못 불러왔어요.";
      });
  }
  function workCall(id, body, note) {
    return api("/api/muse-chat/ledger/" + encodeURIComponent(id) + "/update", { method: "POST", body: body })
      .then(function () { $("work-status").textContent = note || "저장했어요."; return loadWork(); })
      .catch(function (err) { $("work-status").textContent = "저장 못 했어요" + (err.detail ? ": " + err.detail : "."); });
  }
  function renderWork() {
    renderWorkFilters();
    var list = $("work-list");
    list.textContent = "";
    if (!work.tasks.length) {
      list.appendChild(el("div", "empty", work.filter === "open" ? "진행 중인 일이 없어요. 아래에서 새 일을 적거나 비서실장(메인 창)에 맡겨 보세요." : "해당하는 일이 없어요."));
      return;
    }
    work.tasks.forEach(function (t) {
      var card = el("div", "task st-" + t.status);
      var head = el("div", "task-head");
      head.appendChild(el("span", "task-st st-" + t.status, WORK_STATUS[t.status] || t.status));
      head.appendChild(el("span", "task-id", t.id));
      card.appendChild(head);
      card.appendChild(el("div", "task-title", t.title));
      var meta = [ownerLabel(t.owner)];
      if (t.due) meta.push("기한 " + t.due);
      meta.push(byLabel(t.created_by) + " 등록 · " + dayTimeLabel(t.created_at));
      card.appendChild(el("div", "task-meta", meta.join(" · ")));
      if (t.approval) card.appendChild(el("div", "approval", "제이슨 승인 필요: " + t.approval));
      var more = el("div", "task-more");
      more.hidden = !work.open[t.id];
      if (t.request) more.appendChild(el("div", "task-req", t.request));
      if (t.evidence && t.evidence.length) {
        more.appendChild(el("div", "task-sub", "확인한 근거"));
        t.evidence.slice(-5).forEach(function (e) { more.appendChild(el("div", "task-ev", "· " + e.text + " (" + byLabel(e.by) + ")")); });
      }
      var links = t.links || {};
      var nl = (links.item_ids || []).length + (links.meeting_ids || []).length;
      if (nl) more.appendChild(el("div", "task-sub", "연결된 배정·회의 " + nl + "건"));
      var row = el("div", "task-actions");
      var sel = el("select", "task-select");
      Object.keys(WORK_STATUS).forEach(function (k) { var op = el("option", "", WORK_STATUS[k]); op.value = k; op.selected = k === t.status; sel.appendChild(op); });
      sel.setAttribute("aria-label", t.id + " 상태 바꾸기");
      sel.addEventListener("change", function () { workCall(t.id, { status: sel.value }, t.id + " → " + WORK_STATUS[sel.value]); });
      var ev = el("input", "task-input");
      ev.placeholder = "확인한 근거·메모 추가";
      ev.maxLength = 2000;
      var add = el("button", "ghost small", "추가");
      add.type = "button";
      add.addEventListener("click", function () { if (ev.value.trim()) workCall(t.id, { evidence: ev.value.trim() }, "근거를 남겼어요."); });
      row.appendChild(sel); row.appendChild(ev); row.appendChild(add);
      more.appendChild(row);
      card.appendChild(more);
      card.addEventListener("click", function (e) {
        if (e.target.closest(".task-actions")) return;
        work.open[t.id] = !work.open[t.id];
        more.hidden = !work.open[t.id];
      });
      list.appendChild(card);
    });
  }
  function submitWork(e) {
    e.preventDefault();
    var title = $("work-title").value.trim();
    if (!title) return;
    var body = { title: title };
    if ($("work-owner").value) body.owner = $("work-owner").value;
    if ($("work-due").value) body.due = $("work-due").value;
    $("work-add").disabled = true;
    api("/api/muse-chat/ledger", { method: "POST", body: body })
      .then(function (data) {
        $("work-title").value = ""; $("work-due").value = "";
        work.filter = "open";
        $("work-status").textContent = data.task.id + " 등록했어요.";
        return loadWork();
      })
      .catch(function (err) { $("work-status").textContent = "등록 못 했어요" + (err.detail ? ": " + err.detail : "."); })
      .then(function () { $("work-add").disabled = false; });
  }

  // ------------------------------------------------------------ boot
  function startApp() {
    var s = getSession();
    if (!s) { showLogin(""); return; }
    $("login").hidden = true;
    $("app").hidden = false;
    $("who").textContent = s.email || "";
    stopTimers();
    loadAgents().then(function () {
      selectTab(SS.getItem(KEY.tab) || "chat");
    });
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
    $("pchat-form").addEventListener("submit", sendPchat);
    setupAttach("pchat");
    setupAttach("room");
    $("meeting-pick").addEventListener("change", function () {
      var v = $("meeting-pick").value;
      if (!v) return;
      SS.setItem(KEY.view, v);
      state.forceSetup = false;
      state.forceScroll = true;
      renderMeeting();
      scheduleMeetings();
    });
    $("new-meeting").addEventListener("click", function () {
      state.forceSetup = true;
      SS.removeItem(KEY.view);
      renderSetup();
      renderMeeting();
      $("room-text").focus();
    });
    $("summarizer").addEventListener("change", function () { writeLS(KEY.summ, $("summarizer").value); renderComposer(); });
    $("m-extend").addEventListener("click", function () { meetingCall("/extend", { add_turns: 4 }, "4턴 늘렸어요."); });
    $("m-wrap").addEventListener("click", function () { meetingCall("/wrap", {}, "마무리를 요청했어요. 정리 담당이 결론 카드를 써요."); });
    $("m-stop").addEventListener("click", function () {
      var b = $("m-stop");
      if (b.getAttribute("data-confirm") !== "1") {
        b.setAttribute("data-confirm", "1");
        b.textContent = "정말 멈춤?";
        setTimeout(function () { b.removeAttribute("data-confirm"); b.textContent = "멈춤"; }, 4000);
        return;
      }
      b.removeAttribute("data-confirm");
      b.textContent = "멈춤";
      meetingCall("/stop", {}, "회의를 멈췄어요.");
    });
    // Enter = 보내기, Shift+Enter = 줄바꿈. 한글 조합 중 Enter 는 글자 확정이라 보내지 않는다.
    // 터치 화면(휴대폰)은 자판의 Enter 를 줄바꿈으로 두고 '보내기' 버튼으로 보낸다(Ctrl/⌘+Enter 는 어디서나 보내기).
    var touchOnly = !!(window.matchMedia && window.matchMedia("(hover: none) and (pointer: coarse)").matches);
    function enterToSend(textId, formId) {
      $(textId).addEventListener("keydown", function (e) {
        if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
        if (e.shiftKey || e.altKey) return;
        if (touchOnly && !(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        $(formId).requestSubmit();
      });
    }
    enterToSend("pchat-text", "pchat-form");
    enterToSend("room-text", "room-form");
    $("work-form").addEventListener("submit", submitWork);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && getSession()) { if (!$("tab-room").hidden) loadMeetings(); if (!$("tab-chat").hidden) loadChat(false); if (!$("tab-work").hidden) loadWork(); }
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    bind();
    if (getSession()) startApp(); else showLogin("");
  });
})();
