/* Smith web client — app logic.
   Wired to the Smith API (docs/smith-api.md). No mock data anywhere:
   every rendered value comes from a real API response.
   Cue dots render ONLY from feed.working. Receipts render ONLY from
   real receipt events. */
(function(){
"use strict";

/* ---------- storage ---------- */
var LS_CFG = "smith.cfg.v1";
var LS_READ = "smith.lastRead.v1";
var LS_THEME = "smith.theme.v1";

function loadCfg(){
  try { return JSON.parse(localStorage.getItem(LS_CFG) || "null"); }
  catch(e){ return null; }
}
function saveCfg(cfg){
  localStorage.setItem(LS_CFG, JSON.stringify(cfg));
}
function clearCfg(){ localStorage.removeItem(LS_CFG); }
function loadRead(){
  try { return JSON.parse(localStorage.getItem(LS_READ) || "{}"); }
  catch(e){ return {}; }
}
function saveRead(map){ localStorage.setItem(LS_READ, JSON.stringify(map)); }

/* ---------- dom helpers ---------- */
function $(id){ return document.getElementById(id); }
function esc(s){
  return String(s == null ? "" : s)
    .replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;").replace(/'/g,"&#39;");
}
/* Review nit: insert <wbr> after every "/" so long URLs break at slashes,
   never mid-token. Apply to escaped HTML before injecting into <code>. */
function wbrHtml(s){
  return esc(s).replace(/\//g, "/<wbr>");
}
function el(tag, cls, html){
  var d = document.createElement(tag);
  if (cls) d.className = cls;
  if (html != null) d.innerHTML = html;
  return d;
}

/* ---------- toast ---------- */
var toastTimer = null;
function toast(msg){
  var t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function(){ t.hidden = true; }, 4200);
}

/* ---------- modal ---------- */
function modal(title, bodyHtml, okLabel, onOk){
  var root = $("modalRoot");
  root.innerHTML = "";
  var wrap = el("div", "modalwrap");
  var m = el("div", "modal",
    "<h3>" + esc(title) + "</h3><div class='mbody'>" + bodyHtml + "</div>" +
    "<div class='mrow2'><button class='cancel'>Cancel</button>" +
    "<button class='go'>" + esc(okLabel || "Save") + "</button></div>");
  wrap.appendChild(m);
  root.appendChild(wrap);
  function close(){ root.innerHTML = ""; }
  wrap.addEventListener("click", function(e){ if (e.target === wrap) close(); });
  m.querySelector(".cancel").addEventListener("click", close);
  m.querySelector(".go").addEventListener("click", function(){
    if (onOk(m) !== false) close();
  });
  var first = m.querySelector("input,select");
  if (first) { try { first.focus({ preventScroll: true }); } catch(e){ first.focus(); } }
  return m;
}

/* ---------- time ---------- */
function dOf(iso){ return new Date(iso); }
function sameDay(a, b){
  return a.getFullYear()===b.getFullYear() && a.getMonth()===b.getMonth() && a.getDate()===b.getDate();
}
function fmtClock(iso){
  var d = dOf(iso), h = d.getHours(), m = d.getMinutes(), ap = h >= 12 ? "PM" : "AM";
  h = h % 12; if (h === 0) h = 12;
  return h + ":" + (m < 10 ? "0"+m : m) + " " + ap;
}
function fmtDay(iso){
  var d = dOf(iso), now = new Date(), y = new Date(now); y.setDate(now.getDate()-1);
  if (sameDay(d, now)) return "Today";
  if (sameDay(d, y)) return "Yesterday";
  return d.toLocaleDateString(undefined, {month:"short", day:"numeric", year:"numeric"});
}
function fmtListTime(iso){
  var d = dOf(iso), now = new Date();
  if (sameDay(d, now)) return fmtClock(iso).replace(/ [AP]M$/, "");
  var diff = (now - d) / 864e5;
  if (diff < 7) return d.toLocaleDateString(undefined, {weekday:"short"});
  return d.toLocaleDateString(undefined, {month:"numeric", day:"numeric"});
}

/* ---------- api ---------- */
function baseUrl(){
  var c = loadCfg();
  return c ? c.url.replace(/\/+$/, "") : "";
}
function token(){
  var c = loadCfg();
  return c ? c.token : "";
}
function isPersonSession(){
  var c = loadCfg();
  return !!(c && c.token && (String(c.token).indexOf("sm_ppl_") === 0 || c.role === "person"));
}
function mySenderId(){
  if (isPersonSession()){
    if (state.personMe && state.personMe.person_id) return state.personMe.person_id;
    var c = loadCfg();
    if (c && c.person_id) return c.person_id;
  }
  return "owner";
}
function isMyMsg(m){ return !!(m && m.from === mySenderId()); }
function threadsPath(){ return isPersonSession() ? "/v1/threads" : "/v1/owner/threads"; }
function feedPath(tid, qs){
  if (isPersonSession()) {
    return "/v1/threads/" + encodeURIComponent(tid) + "/feed" + (qs ? "?" + qs : "");
  }
  return "/v1/owner/feed?thread_id=" + encodeURIComponent(tid) + (qs ? "&" + qs : "");
}
async function api(method, path, body, timeoutMs){
  var ctl = timeoutMs ? new AbortController() : null, timer = ctl ? setTimeout(function(){ ctl.abort(); }, timeoutMs) : null;
  var res;
  try {
    res = await fetch(baseUrl() + path, {
      method: method,
      headers: {
        "Authorization": "Bearer " + token(),
        "Content-Type": "application/json"
      },
      body: body == null ? undefined : JSON.stringify(body),
      signal: ctl ? ctl.signal : undefined
    });
  } catch(e){
    if (ctl && ctl.signal.aborted){ var te = new Error("Timed out. Check your connection."); te.timeout = true; throw te; }
    throw e;
  } finally { if (timer) clearTimeout(timer); }
  var data = null;
  try { data = await res.json(); } catch(e){ /* non-JSON */ }
  if (!res.ok){
    var rawMsg = (data && data.error) ? data.error : ("HTTP " + res.status);
    if (isPersonSession() && res.status === 401){
      if (typeof handlePersonAccessEnded === "function") handlePersonAccessEnded(rawMsg);
    }
    var msg = rawMsg;
    if (res.status === 401) msg = isPersonSession() ? "Session ended (401)." : "Owner token rejected (401). Check the token in Settings.";
    if (res.status === 403) msg = "Forbidden (403): " + msg;
    var err = new Error(msg); err.status = res.status; throw err;
  }
  return data;
}

/* ---------- state ---------- */
var state = {
  threads: [],
  agents: [],
  agentById: {},     // agent_id -> {display_name, platform}
  personById: {},    // person_id -> display_name
  threadById: {},
  currentThread: null,
  feedCursor: null,
  threadTimer: null,
  listTimer: null,
  search: "",
  people: [],
  peopleInvites: [],
  peopleSettings: { member_wake_enabled: true, member_wake_per_hour: 20 },
  personMe: null
};

/* ---------- theme ---------- */
function applyTheme(){
  var t = localStorage.getItem(LS_THEME) || "mono";
  document.body.dataset.theme = t;
  var dark = t === "noir";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", dark ? "#0C0C0E" : "#FAFAF8");
  var tt = $("themeToggle");
  if (tt){
    tt.setAttribute("aria-checked", dark ? "true" : "false");
    var lbl = tt.querySelector(".swlbl");
    if (lbl) lbl.textContent = dark ? "Noir" : "Mono";
  }
}
function toggleTheme(){
  var t = (localStorage.getItem(LS_THEME) || "mono") === "noir" ? "mono" : "noir";
  localStorage.setItem(LS_THEME, t);
  applyTheme();
}
if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches){
  ["setupDots","wordDots"].forEach(function(id){
    var s = $(id); if (s) s.classList.remove("live");
  });
}

/* ---------- navigation ---------- */
var SCREENS = ["home","thread","pairing","agents","people","audit","settings"];
function showScreen(name){
  SCREENS.forEach(function(s){
    var elScr = $("scr-" + s);
    if (elScr) elScr.classList.toggle("active", s === name);
  });
  var app = $("app");
  if (name === "home") app.dataset.view = "threads"; /* mobile: show the list */
  else if (name === "thread") app.dataset.view = "thread";
  else app.dataset.view = "pane"; /* mobile: hide list, show main-col */
  if (name !== "thread") stopThreadPoll();
  document.querySelectorAll(".trow").forEach(function(r){
    r.setAttribute("aria-current", r.dataset.tid === state.currentThread ? "true" : "false");
  });
  if (name === "audit" && !isPersonSession()) loadAudit();
  if (name === "agents" && !isPersonSession()) loadAgents();
  if (name === "people" && !isPersonSession() && typeof loadPeople === "function") loadPeople();
}
function goThreads(){
  state.currentThread = null;
  stopThreadPoll();
  $("app").dataset.view = "threads";
  showScreen("home");
}

/* ---------- avatars ---------- */
function letterFor(name){ return (name || "?").trim().charAt(0).toUpperCase(); }
function avatarHtml(member){
  var nm = member.display_name || member.agent_id || "?";
  return '<div class="avatar">' + esc(letterFor(nm)) + "</div>";
}
function stackHtml(members){
  // Overlapped circles, newest on top. Over 3 members: two circles and a "+N" circle.
  var many = members.length > 3;
  var ms = members.slice(0, many ? 2 : Math.min(members.length, 3));
  var inner = ms.map(function(m){
    var nm = m.display_name || m.agent_id || "?";
    return '<div class="avatar">' + esc(letterFor(nm)) + "</div>";
  }).join("");
  if (many) inner += '<div class="avatar more">+' + (members.length - 2) + "</div>";
  return '<div class="stack n' + (many ? 3 : ms.length) + '">' + inner + "</div>";
}

/* Uploaded chat photo (owner or creator set it). Fetched with the token, cached by version. */
var avCache = {};
function photoHtml(t){
  return '<div class="avatar photo" data-avt="' + esc(t.thread_id) + '" data-avv="' + esc(t.avatar_version) + '"></div>';
}
function threadAvHtml(t, fallbackHtml){
  return t && t.avatar_version ? photoHtml(t) : fallbackHtml;
}
function hydrateAvatars(root){
  (root || document).querySelectorAll(".avatar.photo[data-avt]").forEach(function(n){
    var key = n.dataset.avt + ":" + n.dataset.avv;
    if (avCache[key]){ n.style.backgroundImage = "url(" + avCache[key] + ")"; return; }
    if (avCache[key] === null) return;
    avCache[key] = null; // fetch once
    fetch(baseUrl() + "/v1/threads/" + encodeURIComponent(n.dataset.avt) + "/avatar?v=" + encodeURIComponent(n.dataset.avv), { headers: { "Authorization": "Bearer " + token() } })
      .then(function(r){ if (!r.ok) throw new Error("avatar " + r.status); return r.blob(); })
      .then(function(bl){
        Object.keys(avCache).forEach(function(k){
          if (k.indexOf(n.dataset.avt + ":") === 0 && k !== key && avCache[k]){ URL.revokeObjectURL(avCache[k]); delete avCache[k]; }
        });
        avCache[key] = URL.createObjectURL(bl);
        document.querySelectorAll('.avatar.photo[data-avt="' + CSS.escape(n.dataset.avt) + '"][data-avv="' + CSS.escape(n.dataset.avv) + '"]').forEach(function(m){ m.style.backgroundImage = "url(" + avCache[key] + ")"; });
      })
      .catch(function(){ delete avCache[key]; });
  });
}
function resizeToAvatar(file){
  return new Promise(function(resolve, reject){
    var url = URL.createObjectURL(file), img = new Image();
    img.onload = function(){
      var S = 256, c = document.createElement("canvas"); c.width = S; c.height = S;
      var side = Math.min(img.width, img.height), sx = (img.width - side) / 2, sy = (img.height - side) / 2;
      c.getContext("2d").drawImage(img, sx, sy, side, side, 0, 0, S, S);
      URL.revokeObjectURL(url);
      var tries = [["image/webp", .85], ["image/webp", .7], ["image/jpeg", .8], ["image/jpeg", .6], ["image/jpeg", .4]], i = 0;
      (function next(){
        var tr = tries[i++]; if (!tr) return reject(new Error("Photo could not be made small enough"));
        c.toBlob(function(bl){
          if (bl && bl.type === tr[0] && bl.size <= 100 * 1024) resolve(bl); else next();
        }, tr[0], tr[1]);
      })();
    };
    img.onerror = function(){ URL.revokeObjectURL(url); reject(new Error("Could not read that image")); };
    img.src = url;
  });
}
async function setChatPhoto(t, file){
  try {
    var bl = await resizeToAvatar(file);
    var res = await fetch(baseUrl() + "/v1/threads/" + encodeURIComponent(t.thread_id) + "/avatar", {
      method: "PUT", headers: { "Authorization": "Bearer " + token(), "Content-Type": bl.type }, body: bl });
    var data = null; try { data = await res.json(); } catch(e){}
    if (!res.ok) throw new Error((data && data.error) || ("HTTP " + res.status));
    await loadThreads();
    var nt = state.threadById[t.thread_id];
    if (nt && state.currentThread === t.thread_id) renderThreadHeader(nt);
    toast("Chat photo updated");
  } catch(e){ toast(e.message); }
}
async function removeChatPhoto(t){
  try {
    await api("DELETE", "/v1/threads/" + encodeURIComponent(t.thread_id) + "/avatar");
    await loadThreads();
    var nt = state.threadById[t.thread_id];
    if (nt && state.currentThread === t.thread_id) renderThreadHeader(nt);
    toast("Chat photo removed");
  } catch(e){ toast(e.message); }
}
function pickChatPhoto(t){
  closeSheet();
  var inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/png,image/jpeg,image/webp,image/*";
  inp.onchange = function(){ if (inp.files && inp.files[0]) setChatPhoto(t, inp.files[0]); };
  inp.click();
}

/* ---------- agent & person names ---------- */
function indexPersonNames(map){
  if (!map || typeof map !== "object") return;
  Object.keys(map).forEach(function(k){ if (map[k]) state.personById[k] = map[k]; });
}
function agentLabel(agentId){
  if (agentId === "owner") return isPersonSession() ? "Owner" : "You";
  if (state.personById && state.personById[agentId]) return state.personById[agentId];
  var a = state.agentById[agentId];
  return a ? (a.display_name || agentId) : agentId;
}
function agentPlat(agentId){
  var a = state.agentById[agentId];
  return a ? a.platform : null;
}
/* Registered = paired through Smith (has its own token). Legacy bus ids carried over
   from a pre-Smith bus have no Smith identity and are never offered to the user. */
var SMITH_BUILD = "2027-01-01.7";
// Registered = holds a Smith token. (legacy_unverified stays true on seeded rows even after pairing.)
function isRegistered(a){ return !!a.has_token && !a.revoked_at; }
function indexAgents(list){
  state.agents = list || [];
  state.agentById = {};
  state.agents.forEach(function(a){
    state.agentById[a.agent_id] = a;
  });
  // also index members seen on threads (agents may exist that owner list lacks)
  state.threads.forEach(function(t){
    (t.members || []).forEach(function(m){
      if (!state.agentById[m.agent_id]) state.agentById[m.agent_id] = m;
    });
  });
}

/* ---------- thread list ---------- */
async function loadThreads(){
  var list = await api("GET", threadsPath());
  state.threads = Array.isArray(list) ? list : (list.threads || []);
  state.threadById = {};
  state.threads.forEach(function(t){ state.threadById[t.thread_id] = t; });
  indexAgents(state.agents);
  renderThreadList();
  syncAppBadge();
}
function isTransientLoadError(e){
  if (!e) return false;
  if (e.timeout) return true;
  if (typeof e.status === "number") return e.status >= 500;
  return true; // network/fetch failure (no HTTP status)
}
async function loadThreadsWithRetry(delays){
  var waitMs = delays || [500, 1500];
  var lastErr;
  for (var attempt = 0; attempt <= waitMs.length; attempt++){
    try {
      return await loadThreads();
    } catch(e){
      lastErr = e;
      if (attempt >= waitMs.length || !isTransientLoadError(e)) throw e;
      await new Promise(function(r){ setTimeout(r, waitMs[attempt]); });
    }
  }
  throw lastErr;
}
function threadSnippet(t){
  if (t.working && t.working.length){
    var names = t.working.map(agentLabel);
    var who = names.length === 1 ? names[0]
      : names.length === 2 ? names[0] + " and " + names[1]
      : names[0] + " and " + (names.length - 1) + " others";
    return '<span class="tdots" aria-hidden="true"><span></span><span></span><span></span></span> ' +
      esc(who) + " is working on a reply…";
  }
  var n = (t.members || []).length;
  var plats = {};
  (t.members || []).forEach(function(m){ if (m.platform) plats[m.platform] = 1; });
  var pc = Object.keys(plats).length;
  return esc(n + (n === 1 ? " agent" : " agents") + (pc ? " · " + pc + (pc === 1 ? " platform" : " platforms") : ""));
}
function renderThreadList(){
  var box = $("threadList");
  box.innerHTML = "";
  var q = state.search.trim().toLowerCase();
  var list = state.threads.slice().sort(function(a, b){
    return (b.last_at || "") < (a.last_at || "") ? -1 : 1;
  }).filter(function(t){
    return !q || (t.name || "").toLowerCase().indexOf(q) >= 0;
  });
  var archivedList = list.filter(function(t){ return t.archived; });
  list = list.filter(function(t){ return !t.archived; });
  var dms = list.filter(function(t){ return (t.members || []).length <= 1; });
  var groups = list.filter(function(t){ return (t.members || []).length > 1; });
  function section(label, items){
    if (!items.length) return;
    box.appendChild(el("div", "sect", esc(label)));
    items.forEach(function(t){
      var r = el("button", "trow");
      r.dataset.tid = t.thread_id;
      r.setAttribute("aria-current", t.thread_id === state.currentThread ? "true" : "false");
      var av = threadAvHtml(t, (t.members || []).length > 1
        ? stackHtml(visibleMembers(t.members))
        : avatarHtml(t.members[0] || {display_name: t.name}));
      var right = '<div class="tright"><div class="ttime">' +
        esc(t.last_at ? fmtListTime(t.last_at) : "") + "</div>" +
        (t.muted ? '<span class="mutedic" title="Muted" aria-label="Muted">muted</span>' : "") +
        (t.unread ? '<span class="udot' + (t.muted ? " dim" : "") + '">' + esc(String(t.unread)) + "</span>" : "") + "</div>";
      r.innerHTML = av +
        '<div class="tmeta"><div class="tnm">' + esc(t.name || t.thread_id) + "</div>" +
        '<div class="tsn">' + threadSnippet(t) + "</div></div>" + right;
      r.addEventListener("click", function(){ if (r.dataset.lp === "1"){ r.dataset.lp = ""; return; } openThread(t.thread_id); });
      var lpT = null;
      r.addEventListener("touchstart", function(){ lpT = setTimeout(function(){ r.dataset.lp = "1"; openThreadMenu(t); }, 550); }, {passive: true});
      ["touchend", "touchmove", "touchcancel"].forEach(function(ev){ r.addEventListener(ev, function(){ clearTimeout(lpT); }, {passive: true}); });
      r.addEventListener("contextmenu", function(e){ e.preventDefault(); openThreadMenu(t); });
      box.appendChild(r);
    });
  }
  section("DIRECT", dms);
  section("GROUPS", groups);
  if (archivedList.length && !q){
    var ab = el("button", "trow archrow");
    ab.innerHTML = '<div class="tmeta"><div class="tnm">' + (state.showArchived ? "▾" : "▸") + " Archived (" + archivedList.length + ")</div></div>";
    ab.addEventListener("click", function(){ state.showArchived = !state.showArchived; renderThreadList(); });
    box.appendChild(ab);
    if (state.showArchived) section("ARCHIVED", archivedList);
  } else if (archivedList.length && q){
    section("ARCHIVED", archivedList);
  }
  hydrateAvatars(box);
  if (!list.length){
    box.appendChild(el("div", "emptymsgs",
      q ? "No chats match your search." :
          "No chats yet.<br>Pair an agent to start your first conversation."));
  }
}

/* ---------- archive + mute menu ---------- */
function closeSheet(){ var s = document.getElementById("sheet"); if (s) s.remove(); }
async function setPrefs(t, patch){
  closeSheet();
  try {
    await api("PUT", "/v1/owner/threads/" + encodeURIComponent(t.thread_id) + "/prefs", patch);
    await loadThreads();
    var nt = state.threadById[t.thread_id];
    if (nt && state.currentThread === t.thread_id) renderThreadHeader(nt);
    if (patch.archived === true && state.currentThread === t.thread_id) goThreads();
    toast(patch.archived === true ? "Chat archived" : patch.archived === false ? "Chat restored" : patch.muted ? "Notifications muted" : "Notifications on");
  } catch(e){ toast(e.message); }
}
function openThreadMenu(t){
  if (isPersonSession()) return;
  closeSheet();
  var sh = el("div", "sheet"); sh.id = "sheet";
  var items = [
    ["Invite person to this chat", function(){ closeSheet(); openInvitePersonModal(t.thread_id); }],
    ["Manage people in this chat", function(){ closeSheet(); openThreadPeopleModal(t); }],
    ["Change chat photo", function(){ pickChatPhoto(t); }],
    t.avatar_version ? ["Remove chat photo", function(){ closeSheet(); removeChatPhoto(t); }] : null,
    [t.archived ? "Unarchive chat" : "Archive chat", { archived: !t.archived }],
    t.muted ? ["Turn notifications on", { muted: false }] : null,
    t.muted ? null : ["Mute for 1 hour", { muted: "1h" }],
    t.muted ? null : ["Mute for 8 hours", { muted: "8h" }],
    t.muted ? null : ["Mute for 24 hours", { muted: "24h" }],
    t.muted ? null : ["Mute until I turn it on", { muted: true }]
  ].filter(Boolean);
  var inner = '<div class="sheetbox" role="dialog" aria-label="Chat options"><div class="sheettitle">' + esc(t.name || t.thread_id) + "</div>" +
    items.map(function(it, i){ return '<button type="button" class="sheetbtn" data-i="' + i + '">' + esc(it[0]) + "</button>"; }).join("") +
    '<button type="button" class="sheetbtn cancel">Cancel</button></div>';
  sh.innerHTML = inner;
  sh.addEventListener("click", function(e){
    if (e.target === sh || e.target.classList.contains("cancel")) return closeSheet();
    var b = e.target.closest(".sheetbtn"); if (b && b.dataset.i != null){ var act = items[Number(b.dataset.i)][1]; if (typeof act === "function") act(); else setPrefs(t, act); }
  });
  document.body.appendChild(sh);
}

/* ---------- thread view ---------- */
/* Case-variant duplicates of a registered member (e.g. legacy "Instinct" next to paired
   "instinct") are hidden; ids compare case-insensitively everywhere in the UI. */
function visibleMembers(ms){
  var reg = {};
  ms.forEach(function(m){
    if (!m.legacy_unverified && String(m.platform || "").toLowerCase() !== "unknown") reg[String(m.agent_id).toLowerCase()] = m.agent_id;
  });
  return ms.filter(function(m){
    var k = String(m.agent_id).toLowerCase();
    return !(reg[k] && reg[k] !== m.agent_id);
  });
}
function memberSubHtml(t){
  var ms = t.members || [];
  if (!ms.length) return "No members yet";
  return visibleMembers(ms).map(function(m){
    var nm = esc(m.display_name || m.agent_id);
    var unreg = m.legacy_unverified || (m.platform && String(m.platform).toLowerCase() === "unknown");
    var p = unreg ? ' <span class="plat">LEGACY</span>'
      : (m.platform ? ' <span class="plat">' + esc(m.platform.toUpperCase()) + "</span>" : "");
    var pr = state.presence && state.presence[m.agent_id];
    var dot = pr ? ' <span class="pdot ' + (pr.online ? "on" : "off") + '" title="' + (pr.online ? "online" : "offline") + '"></span>' : "";
    return '<span class="mem">' + "<b>" + nm + "</b>" + dot + p + "</span>";
  }).join(" · ");
}
function renderThreadHeader(t){
  $("threadName").textContent = t.name || t.thread_id;
  var vm = visibleMembers(t.members || []);
  var sub = $("threadSub");
  if (vm.length > 2){
    var open = !!state.membersOpen;
    sub.className = "hsub" + (open ? " open" : "");
    sub.innerHTML = '<button class="mtoggle" type="button" aria-expanded="' + open + '">' + vm.length + " members " + (open ? "▴" : "▾") + "</button>" +
      (open ? '<div style="width:100%">' + memberSubHtml(t) + "</div>" : "");
    sub.querySelector(".mtoggle").onclick = function(){ state.membersOpen = !state.membersOpen; renderThreadHeader(t); };
  } else {
    sub.className = "hsub";
    sub.innerHTML = memberSubHtml(t);
  }
  var ms = t.members || [];
  $("threadAvatar").innerHTML = threadAvHtml(t, visibleMembers(ms).length > 1 ? stackHtml(visibleMembers(ms))
    : avatarHtml(ms[0] || {display_name: t.name}));
  hydrateAvatars($("threadAvatar"));
  var others = ms.filter(function(m){ return m.agent_id !== "owner"; });
  composerHint = others.length === 1
    ? "Message " + (others[0].display_name || others[0].agent_id) + "…"
    : "Message " + (t.name || "thread") + "…";
  fitPlaceholder();
}
/* Per-message time: short clock under every bubble; tap the bubble for the full date and seconds. */
function fmtFull(iso){
  var d = dOf(iso);
  return d.toLocaleDateString(undefined, {weekday:"short", month:"short", day:"numeric", year:"numeric"}) + " · " +
    fmtClock(iso).replace(/ (AM|PM)$/, ":" + (d.getSeconds() < 10 ? "0" : "") + d.getSeconds() + " $1");
}
function metaLine(msg){
  if (!msg.created_at) return receiptLabel(msg);
  var st = receiptLabel(msg);
  return '<span class="mt" data-short="' + esc(fmtClock(msg.created_at)) + '" data-full="' + esc(fmtFull(msg.created_at)) + '">' +
    esc(fmtClock(msg.created_at)) + "</span>" + (st ? " · " + st : "");
}
function receiptLabel(msg){
  // Render ONLY from real receipt events attached to the message.
  var rcs = msg.receipts || [];
  if (!rcs.length){
    var sn = msg.seen_by || [];
    return sn.length ? "✓ <b>seen</b>" : "";
  }
  var acted = rcs.filter(function(r){ return r.status === "acted"; });
  var recvd = rcs.filter(function(r){ return r.status === "received"; });
  if (acted.length) return "✓✓ <b>acted</b>";
  if (recvd.length) return "✓ <b>received</b>";
  return "";
}
function isRenameNote(msg){
  return msg && msg.metadata && msg.metadata.x_cutout_thread_rename;
}
/* @mentions: the server stores ids in metadata.mentions; the text keeps "@Name". Chips are drawn
   from that list only, so typed "@x" with no stored id stays plain text. */
function mentionLabel(id){ return id === "owner" ? "You" : agentLabel(id); }
function bodyHtml(msg){
  var html = esc(msg.body || "");
  var ids = msg.metadata && Array.isArray(msg.metadata.mentions) ? msg.metadata.mentions : [];
  if (!ids.length) return html;
  var names = [];
  ids.forEach(function(id){
    if (id === "owner"){ names.push({id: id, n: "owner"}, {id: id, n: "You"}); }
    else names.push({id: id, n: agentLabel(id)});
  });
  names.sort(function(x, y){ return y.n.length - x.n.length; });
  names.forEach(function(x){
    var tag = "@" + esc(x.n);
    var cls = "mention" + (x.id === "owner" ? " me" : "");
    html = html.split(tag).join('<span class="' + cls + '">' + tag + "</span>");
  });
  return html;
}
/* Who a message is addressed to, and what it replies to. */
var msgIndex = {};
var MSG_INDEX_MAX = 2000;
function indexMsg(m){
  // Only what a reply chip needs: sender and the first 140 characters. Oldest entries drop at the cap.
  msgIndex[m.id] = { from: m.from, body: String(m.body || "").slice(0, 140) };
  var ks = Object.keys(msgIndex);
  if (ks.length > MSG_INDEX_MAX) ks.slice(0, ks.length - MSG_INDEX_MAX).forEach(function(k){ delete msgIndex[k]; });
}
function toChip(msg){
  var to = msg.to;
  if (!to || to === "*") return "";
  var who = to === "owner" ? "you" : agentLabel(to);
  if (msg.from === "owner" && to === "owner") return "";
  return '<span class="tochip">to ' + esc(who) + "</span>";
}
function replyChip(msg){
  if (!msg.reply_to) return "";
  var r = msgIndex[msg.reply_to];
  var nm = r ? (r.from === "owner" ? "You" : agentLabel(r.from)) : "earlier message";
  var tx = r ? String(r.body || "").replace(/\s+/g, " ").slice(0, 70) : "";
  return '<button type="button" class="rpchip" data-jump="' + esc(msg.reply_to) + '"><b>↩ ' + esc(nm) + "</b>" + (tx ? " " + esc(tx) : "") + "</button>";
}
function mentionsMe(msg){
  return !!(msg.metadata && Array.isArray(msg.metadata.mentions) && msg.metadata.mentions.indexOf("owner") >= 0);
}
var QUICK_RX = ["\uD83D\uDC4D", "\u2764\uFE0F", "\uD83D\uDE02", "\uD83C\uDF89", "\uD83D\uDC40", "\u2705"];
function rxHtml(list){
  if (!list || !list.length) return "";
  return '<div class="rxs">' + list.map(function(r){
    var mine = (r.actors || []).indexOf("owner") >= 0;
    var who = (r.actors || []).map(function(a){ return a === "owner" ? "You" : agentLabel(a); }).join(", ");
    return '<button type="button" class="rx' + (mine ? " mine" : "") + '" data-e="' + esc(r.emoji) + '" title="' + esc(who) + '" aria-label="' + esc(r.emoji + " " + r.count + (mine ? ", you reacted" : "")) + '">' +
      esc(r.emoji) + (r.count > 1 ? ' <span class="rxn">' + r.count + "</span>" : "") + "</button>";
  }).join("") + "</div>";
}
function setRx(row, list){
  if (!row) return;
  var old = row.querySelector(".rxs"), html = rxHtml(list);
  if (old && !html){ old.remove(); return; }
  if (!html) return;
  var tmp = document.createElement("div"); tmp.innerHTML = html;
  if (old){ if (old.innerHTML !== tmp.firstChild.innerHTML) old.innerHTML = tmp.firstChild.innerHTML; }
  else { var b = row.querySelector(".att-files") || row.querySelector(".att-grid") || row.querySelector(".bub"); if (b) b.insertAdjacentElement("afterend", tmp.firstChild); }
}
function applyReactions(map){
  var box = $("threadMsgs"); if (!box || !map) return;
  box.querySelectorAll(".msgrow[data-mid]").forEach(function(row){
    var id = row.getAttribute("data-mid");
    if (map[id]) setRx(row, map[id]); else if (row.querySelector(".rxs") && map.hasOwnProperty(id) === false && state.rxSeen && state.rxSeen[id]) setRx(row, []);
  });
  state.rxSeen = {}; Object.keys(map).forEach(function(k){ state.rxSeen[k] = 1; });
}
async function toggleRx(mid, emoji){
  var row = $("threadMsgs").querySelector('[data-mid="' + String(mid).replace(/"/g, "") + '"]');
  var chip = row && Array.prototype.filter.call(row.querySelectorAll(".rx"), function(c){ return c.dataset.e === emoji; })[0];
  var mine = chip && chip.classList.contains("mine");
  try {
    var r = mine ? await api("DELETE", "/v1/messages/" + encodeURIComponent(mid) + "/reactions/" + encodeURIComponent(emoji))
                 : await api("PUT", "/v1/messages/" + encodeURIComponent(mid) + "/reactions", { emoji: emoji });
    setRx(row, r.reactions || []);
  } catch (e){ toast("Could not react"); }
}
/* ---------- attachments (Slice 1) ---------- */
var attCache = new Map();
var attInflight = new Map();
var attQueue = [];
var attActiveFetches = 0;
var ATT_MAX_CONCURRENT = 4;
var ATT_CACHE_MAX = 30;
var ATT_MAX_RENDER = 10;
var attGen = 0;
var attObserver = null;

function fmtBytes(n){
  var v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "";
  if (v < 1024) return v + " B";
  if (v < 1024 * 1024) return (v / 1024).toFixed(v < 10240 ? 1 : 0) + " KB";
  return (v / (1024 * 1024)).toFixed(1) + " MB";
}
function isImageMime(m){ return /^image\/(png|jpeg|jpg|webp)$/i.test(String(m || "")); }
function isAudioMime(m){ return /^audio\/(webm|mp4|ogg|mpeg|wav)$/i.test(String(m || "")); }
function attCacheSet(id, blobUrl){
  if (attCache.has(id)){
    var prev = attCache.get(id);
    attCache.delete(id);
    if (prev && prev.blobUrl !== blobUrl){ try { URL.revokeObjectURL(prev.blobUrl); } catch (e) {} }
  }
  attCache.set(id, { blobUrl: blobUrl });
  while (attCache.size > ATT_CACHE_MAX){
    var oldestKey = attCache.keys().next().value;
    var oldest = attCache.get(oldestKey);
    attCache.delete(oldestKey);
    if (oldest && oldest.blobUrl){ try { URL.revokeObjectURL(oldest.blobUrl); } catch (e) {} }
  }
}
function clearAttCache(){
  attGen++;
  attCache.forEach(function(v){
    try { URL.revokeObjectURL(v.blobUrl); } catch (e) {}
  });
  attCache.clear();
  attInflight.clear();
  var aborted = attQueue.splice(0, attQueue.length);
  aborted.forEach(function(j){ j.reject(new Error("aborted")); });
  if (attObserver){ try { attObserver.disconnect(); } catch (e) {} attObserver = null; }
}
function attUrlFor(a){
  var id = a && typeof a.attachment_id === "string" ? a.attachment_id : "";
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) return "";
  return "/v1/attachments/" + encodeURIComponent(id);
}
function attHtml(msg){
  var raw = msg.metadata && Array.isArray(msg.metadata.attachments) ? msg.metadata.attachments : [];
  if (!raw.length) return "";
  var list = raw.slice(0, ATT_MAX_RENDER);
  var imgs = [], audios = [], files = [];
  list.forEach(function(a){
    if (!a || !attUrlFor(a)) return;
    if (isImageMime(a.mime)) imgs.push(a);
    else if (isAudioMime(a.mime)) audios.push(a);
    else files.push(a);
  });
  var out = "";
  if (imgs.length){
    out += '<div class="att-grid' + (imgs.length === 1 ? " single" : "") + '">' + imgs.map(function(a){
      var u = attUrlFor(a);
      var sz = fmtBytes(a.size);
      var nm = String(a.name || "image");
      return '<button type="button" class="att-thumb loading" data-att-id="' + esc(a.attachment_id) +
        '" data-att-url="' + esc(u) + '" data-att-name="' + esc(nm) + '" data-att-size="' + esc(sz) +
        '" aria-label="View image ' + esc(nm) + '">' +
        '<img class="att-img" alt="" decoding="async">' +
        '<span class="att-errlabel" aria-hidden="true">Failed to load · Retry</span></button>';
    }).join("") + "</div>";
  }
  if (audios.length){
    out += '<div class="att-audios">' + audios.map(function(a){
      var u = attUrlFor(a);
      var sz = fmtBytes(a.size);
      var nm = String(a.name || "audio-note");
      return '<div class="att-audio loading" data-att-id="' + esc(a.attachment_id) +
        '" data-att-url="' + esc(u) + '" data-att-name="' + esc(nm) + '">' +
        '<div class="att-audio-meta"><span class="att-audio-name">' + esc(nm) + '</span>' +
        (sz ? '<span class="att-audio-size">' + esc(sz) + '</span>' : '') + '</div>' +
        '<audio class="att-audio-el" controls preload="metadata" aria-label="Audio note ' + esc(nm) + '"></audio>' +
        '<button type="button" class="att-audio-retry" hidden>Failed to load · Retry</button>' +
        '</div>';
    }).join("") + "</div>";
  }
  if (files.length){
    out += '<div class="att-files">' + files.map(function(a){
      var u = attUrlFor(a);
      var sz = fmtBytes(a.size);
      var nm = String(a.name || "file");
      return '<button type="button" class="att-file" data-att-id="' + esc(a.attachment_id) +
        '" data-att-url="' + esc(u) + '" data-att-name="' + esc(nm) + '">' +
        '<span class="att-ficon" aria-hidden="true">📎</span>' +
        '<span class="att-fname">' + esc(nm) + "</span>" +
        (sz ? '<span class="att-fsize">' + esc(sz) + "</span>" : "") + "</button>";
    }).join("") + "</div>";
  }
  return out;
}
function fetchAttBlob(id, url){
  if (attCache.has(id)){
    var hit = attCache.get(id);
    attCache.delete(id);
    attCache.set(id, hit);
    return Promise.resolve(hit.blobUrl);
  }
  if (attInflight.has(id)) return attInflight.get(id);
  var gen = attGen;
  var p = new Promise(function(resolve, reject){
    attQueue.push({ id: id, url: url, gen: gen, resolve: resolve, reject: reject });
    pumpAttQueue();
  });
  attInflight.set(id, p);
  return p;
}
function pumpAttQueue(){
  while (attActiveFetches < ATT_MAX_CONCURRENT && attQueue.length){
    var job = attQueue.shift();
    if (job.gen !== attGen){ job.reject(new Error("aborted")); continue; }
    attActiveFetches++;
    (function(j){
      fetch(baseUrl() + j.url, { headers: { "Authorization": "Bearer " + token() } })
        .then(function(r){ if (!r.ok) throw new Error("att " + r.status); return r.blob(); })
        .then(function(bl){
          if (j.gen !== attGen){
            j.reject(new Error("aborted"));
            return;
          }
          var bu = URL.createObjectURL(bl);
          attCacheSet(j.id, bu);
          attInflight.delete(j.id);
          j.resolve(bu);
        })
        .catch(function(err){
          if (j.gen === attGen) attInflight.delete(j.id);
          j.reject(err);
        })
        .finally(function(){
          attActiveFetches = Math.max(0, attActiveFetches - 1);
          pumpAttQueue();
        });
    })(job);
  }
}
function loadThumb(btn){
  if (!btn || btn.dataset.loaded === "1") return;
  var id = btn.dataset.attId, url = btn.dataset.attUrl, nm = btn.dataset.attName || "image";
  if (!id || !url) return;
  btn.classList.remove("att-err");
  btn.classList.add("loading");
  btn.setAttribute("aria-label", "View image " + nm);
  fetchAttBlob(id, url).then(function(bu){
    if (!btn.isConnected) return;
    var img = btn.querySelector(".att-img");
    if (img) img.src = bu;
    btn.dataset.loaded = "1";
    btn.classList.remove("loading", "att-err");
  }).catch(function(err){
    if (!btn.isConnected || (err && err.message === "aborted")) return;
    btn.classList.remove("loading");
    btn.classList.add("att-err");
    btn.setAttribute("aria-label", "Failed to load " + nm + ", tap to retry");
  });
}
function loadAudio(box){
  if (!box || box.dataset.loaded === "1") return;
  var id = box.dataset.attId, url = box.dataset.attUrl;
  if (!id || !url) return;
  box.classList.remove("att-err");
  box.classList.add("loading");
  var retry = box.querySelector(".att-audio-retry");
  if (retry) retry.hidden = true;
  fetchAttBlob(id, url).then(function(bu){
    if (!box.isConnected) return;
    var el = box.querySelector(".att-audio-el");
    if (el) el.src = bu;
    box.dataset.loaded = "1";
    box.classList.remove("loading", "att-err");
  }).catch(function(err){
    if (!box.isConnected || (err && err.message === "aborted")) return;
    box.classList.remove("loading");
    box.classList.add("att-err");
    if (retry){
      retry.hidden = false;
      retry.onclick = function(){ box.dataset.loaded = ""; loadAudio(box); };
    }
  });
}
function hydrateAttachments(root){
  var nodes = (root || document).querySelectorAll('.att-thumb:not([data-observed="1"]), .att-audio:not([data-observed="1"])');
  if (!nodes.length) return;
  var loadOne = function(el){
    if (el.classList.contains("att-audio")) loadAudio(el);
    else loadThumb(el);
  };
  if (typeof IntersectionObserver !== "undefined"){
    if (!attObserver){
      attObserver = new IntersectionObserver(function(entries){
        entries.forEach(function(en){
          if (en.isIntersecting){
            attObserver.unobserve(en.target);
            loadOne(en.target);
          }
        });
      }, { root: $("threadMsgs"), rootMargin: "200px 0px" });
    }
    nodes.forEach(function(n){ n.dataset.observed = "1"; attObserver.observe(n); });
  } else {
    nodes.forEach(function(n){ n.dataset.observed = "1"; loadOne(n); });
  }
}
function triggerBlobDownload(blobUrl, name){
  var a = document.createElement("a");
  a.href = blobUrl;
  a.download = name || "download";
  document.body.appendChild(a);
  a.click();
  a.remove();
}
var lbKeyHandler = null;
var lbToken = 0;
var lbPrevFocus = null;
var lbPrevOverflow = "";
function closeLightbox(){
  lbToken++;
  var lb = document.getElementById("lightbox");
  if (lb) lb.remove();
  if (lbKeyHandler){ document.removeEventListener("keydown", lbKeyHandler); lbKeyHandler = null; }
  document.body.style.overflow = lbPrevOverflow;
  if (lbPrevFocus && typeof lbPrevFocus.focus === "function" && lbPrevFocus.isConnected){
    try { lbPrevFocus.focus(); } catch (e) {}
  }
  lbPrevFocus = null;
}
function openLightbox(id, url, name, size){
  closeLightbox();
  var myToken = ++lbToken;
  lbPrevFocus = document.activeElement;
  lbPrevOverflow = document.body.style.overflow || "";
  document.body.style.overflow = "hidden";
  var lb = el("div", "lightbox"); lb.id = "lightbox";
  lb.setAttribute("role", "dialog");
  lb.setAttribute("aria-modal", "true");
  lb.setAttribute("aria-label", name || "Image preview");
  lb.innerHTML =
    '<div class="lb-bar">' +
      '<div class="lb-meta"><span class="lb-name">' + esc(name || "image") + "</span>" +
        (size ? ' <span class="lb-size">' + esc(size) + "</span>" : "") + "</div>" +
      '<div class="lb-acts">' +
        '<button type="button" class="lb-btn" id="lbDl">Download</button>' +
        '<button type="button" class="lb-btn lb-x" id="lbClose" aria-label="Close">✕</button>' +
      "</div>" +
    "</div>" +
    '<div class="lb-stage"><img class="lb-img" id="lbImg" alt=""></div>';
  var im = lb.querySelector("#lbImg");
  var dl = lb.querySelector("#lbDl");
  var cl = lb.querySelector("#lbClose");
  lb.addEventListener("click", function(e){
    if (e.target === lb || e.target.classList.contains("lb-stage") || e.target === cl) closeLightbox();
  });
  lbKeyHandler = function(e){
    if (e.key === "Escape"){ closeLightbox(); return; }
    if (e.key === "Tab"){
      var focusables = [dl, cl].filter(Boolean);
      if (!focusables.length) return;
      var idx = focusables.indexOf(document.activeElement);
      e.preventDefault();
      var next = e.shiftKey ? (idx <= 0 ? focusables.length - 1 : idx - 1) : (idx + 1) % focusables.length;
      focusables[next].focus();
    }
  };
  document.addEventListener("keydown", lbKeyHandler);
  document.body.appendChild(lb);
  if (cl) cl.focus();
  fetchAttBlob(id, url).then(function(bu){
    if (myToken !== lbToken || !lb.isConnected) return;
    if (im) im.src = bu;
    if (dl) dl.addEventListener("click", function(){ triggerBlobDownload(bu, name); });
  }).catch(function(err){
    if (myToken !== lbToken || !lb.isConnected) return;
    if (!err || err.message !== "aborted") toast("Could not load image");
    closeLightbox();
  });
}
function downloadAttFile(id, url, name){
  fetchAttBlob(id, url).then(function(bu){
    triggerBlobDownload(bu, name);
  }).catch(function(err){
    if (!err || err.message !== "aborted") toast("Could not download file");
  });
}
function copyMsgText(mid){
  var escId = (typeof CSS !== "undefined" && CSS.escape) ? CSS.escape(String(mid)) : String(mid).replace(/["\\]/g, "");
  var row = $("threadMsgs").querySelector('[data-mid="' + escId + '"]');
  var bub = row && row.querySelector(".bub");
  var txt = bub ? bub.innerText : "";
  if (!txt){ toast("Nothing to copy"); return; }
  if (navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(txt).then(function(){ toast("Copied"); }).catch(function(){ toast("Could not copy"); });
  } else {
    toast("Copy unavailable");
  }
}
function openReactBar(mid, opts){
  opts = opts || {};
  closeSheet();
  var sh = el("div", "sheet"); sh.id = "sheet";
  var extra = opts.fromLongPress
    ? '<button type="button" class="sheetbtn" data-act="reply">↩ Reply</button>' +
      '<button type="button" class="sheetbtn" data-act="copy">Copy text</button>'
    : "";
  sh.innerHTML = '<div class="sheetbox" role="dialog" aria-label="React"><div class="rxbar">' +
    QUICK_RX.map(function(e){ return '<button type="button" class="rxpick" data-e="' + esc(e) + '">' + esc(e) + "</button>"; }).join("") +
    '</div>' + extra + '<button type="button" class="sheetbtn cancel">Cancel</button></div>';
  // Opened by a long press: the finger is still down, and lifting it can fire a
  // click on whatever now sits under it. Ignore clicks until a fresh press.
  var armed = !opts.fromLongPress;
  sh.addEventListener("pointerdown", function(){ armed = true; });
  sh.addEventListener("click", function(e){
    if (!armed && e.detail !== 0) return;
    if (e.target === sh || e.target.classList.contains("cancel")) return closeSheet();
    var act = e.target.closest("[data-act]");
    if (act){
      closeSheet();
      if (act.dataset.act === "reply") setReplyTarget(mid);
      else if (act.dataset.act === "copy") copyMsgText(mid);
      return;
    }
    var b = e.target.closest(".rxpick"); if (!b) return;
    closeSheet();
    toggleRx(mid, b.dataset.e);
  });
  document.body.appendChild(sh);
}
var ACT_ICONS = {
  call: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/></svg>',
  task: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/></svg>',
  tool: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/></svg>'
};
function fmtElapsed(ms){
  var t = Math.max(0, Math.round(ms / 1000)), m = Math.floor(t / 60), h = Math.floor(m / 60);
  var ss = ("0" + (t % 60)).slice(-2);
  return h ? h + ":" + ("0" + (m % 60)).slice(-2) + ":" + ss : m + ":" + ss;
}
function actStateLabel(a){
  var st = a.started_at ? Date.parse(a.started_at) : 0, fin = a.finished_at ? Date.parse(a.finished_at) : 0;
  if (a.state === "running") return '<span class="actspin" aria-hidden="true"></span>Running <span class="actel">' + fmtElapsed(Date.now() - st) + "</span>";
  var d = st && fin ? " \u00b7 " + fmtElapsed(fin - st) : "";
  return (a.state === "failed" ? "Failed" : "Done") + d;
}
function actInner(a){
  var kind = ACT_ICONS[a.kind] ? a.kind : "task";
  return '<div class="acthead"><span class="acticon">' + ACT_ICONS[kind] + '</span><span class="acttitle">' + esc(a.title || "Activity") + "</span></div>" +
    '<div class="actstate">' + actStateLabel(a) + "</div>" +
    (a.summary ? '<div class="actsum">' + esc(a.summary) + "</div>" : "");
}
function actCard(a){
  return '<div class="actcard" data-state="' + esc(a.state || "") + '" data-start="' + esc(a.started_at || "") + '">' + actInner(a) + "</div>";
}
function applyActivities(map){
  var box = $("threadMsgs"); if (!box || !map) return;
  Object.keys(map).forEach(function(id){
    var a = map[id]; if (!a) return;
    var row = box.querySelector('[data-mid="' + id.replace(/"/g, "") + '"]'); if (!row) return;
    var c = row.querySelector(".actcard"); if (!c) return;
    var sig = (a.state || "") + "|" + (a.summary || "") + "|" + (a.title || "") + "|" + (a.finished_at || "");
    if (c.getAttribute("data-sig") === sig) return;
    c.setAttribute("data-sig", sig); c.setAttribute("data-state", a.state || ""); c.setAttribute("data-start", a.started_at || ""); c.innerHTML = actInner(a);
  });
}
setInterval(function(){
  document.querySelectorAll('.actcard[data-state="running"]').forEach(function(c){
    var el = c.querySelector(".actel"), st = Date.parse(c.getAttribute("data-start") || "");
    if (el && st) el.textContent = fmtElapsed(Date.now() - st);
  });
}, 1000);
function replyButtonHtml(msg){
  if (!msg.id || String(msg.id).indexOf("pending-") === 0) return "";
  return '<button type="button" class="reactbtn" data-react-act="' + esc(msg.id) + '" title="React" aria-label="React to this message">+</button><button type="button" class="replybtn" data-reply-act="' + esc(msg.id) + '" title="Reply" aria-label="Reply to this message">↩</button>';
}
function msgHtml(msg){
  var mine = isMyMsg(msg);
  if (isRenameNote(msg)){
    var nm = msg.metadata.x_cutout_thread_rename;
    // Server writes {from,to}; older shapes used a bare string or {name}.
    var name = (typeof nm === "object" && nm !== null) ? (nm.name || nm.to || nm.from) : nm;
    return '<div class="sysmsg">✎ Chat renamed to <b>"' + esc(String(name)) + '"</b> · ' +
      esc(fmtClock(msg.created_at)) + "</div>";
  }
  if (msg.type === "receipt-info"){
    return '<div class="sysmsg">' + esc(msg.body || "") + "</div>";
  }
  if (msg.type === "activity" && msg.metadata && msg.metadata.activity){
    var aa = msg.metadata.activity;
    return '<div class="msgrow them actrow" data-mid="' + esc(msg.id) + '"><div class="who">' + esc(agentLabel(msg.from)) + "</div>" + actCard(aa) +
      (msg.created_at ? '<div class="rcpt">' + esc(fmtClock(msg.created_at)) + "</div>" : "") + "</div>";
  }
  var atts = attHtml(msg);
  var hasBody = String(msg.body || "").length > 0;
  var bub = hasBody ? '<div class="bub">' + bodyHtml(msg) + "</div>" : "";
  if (mine){
    var lbl = metaLine(msg);
    return '<div class="msgrow msg-out" data-mid="' + esc(msg.id) + '" data-ts="' + esc(msg.created_at || "") + '">' +
      (msg.to && msg.to !== "*" && msg.to !== "owner" ? '<div class="who out">' + toChip(msg) + "</div>" : "") + replyChip(msg) +
      bub + atts + rxHtml(msg.reactions) + replyButtonHtml(msg) +
      (lbl ? '<div class="rcpt">' + lbl + "</div>" : "") + "</div>";
  }
  var nm = esc(agentLabel(msg.from));
  var plat = agentPlat(msg.from);
  var who = '<div class="who">' + nm +
    (plat ? ' <span class="plat">' + esc(String(plat).toUpperCase()) + "</span>" : "") + toChip(msg) + "</div>" + replyChip(msg);
  var tm = msg.created_at ? '<div class="rcpt"><span class="mt" data-short="' + esc(fmtClock(msg.created_at)) + '" data-full="' + esc(fmtFull(msg.created_at)) + '">' + esc(fmtClock(msg.created_at)) + "</span></div>" : "";
  return '<div class="msgrow them' + (mentionsMe(msg) ? " ment-me" : "") + '" data-mid="' + esc(msg.id) + '">' + who +
    bub + atts + rxHtml(msg.reactions) + replyButtonHtml(msg) + tm + "</div>";
}
/* Cue dots: rendered ONLY from the working array handed in. Empty => nothing. */
function workingPillHtml(working){
  if (!working || !working.length) return "";
  var names = working.map(function(w){ return agentLabel(w.agent_id || w); });
  var who = names.length === 1 ? names[0]
    : names.length === 2 ? names[0] + " and " + names[1]
    : names[0] + " and " + (names.length - 1) + " others";
  return '<div class="working" id="workingPill"><span class="tdots" aria-hidden="true">' +
    "<span></span><span></span><span></span></span>" +
    '<span class="wlabel">' + esc(who) + (names.length === 1 ? " is" : " are") +
    " working on a reply</span></div>";
}
function setWorking(working){
  var old = $("workingPill");
  if (old) old.remove();
  if (working && working.length){
    var box = $("threadMsgs");
    box.insertAdjacentHTML("beforeend", workingPillHtml(working));
  }
}
function appendMessages(msgs, opts){
  opts = opts || {};
  var box = opts.box || $("threadMsgs");
  var lastDay = box.dataset.lastday || "";
  msgs.forEach(function(m){
    // Reaction event rows are for agent awareness in /v1/messages; human chat renders pills via rxHtml().
    if (m.type === "reaction") return;
    // Concurrent polls (timer + send) can return the same message twice: render each id once.
    if (m.id && box.querySelector('[data-mid="' + String(m.id).replace(/"/g, "") + '"]')) return;
    if (m.id) indexMsg(m);
    // Audio-note v4: display verified transcript directly under its parent audio message.
    var tFor = m.metadata && typeof m.metadata.transcript_for === "string" ? m.metadata.transcript_for : "";
    if (tFor && box.querySelector('.msgrow[data-mid="' + tFor.replace(/"/g, "") + '"]')){
      attachTranscript(box, tFor, transcriptEl(m));
      return;
    }
    if (m.from === "owner"){
      // The server copy of a message we are still sending (stream or poll beat the POST reply): drop the temporary
      // bubble. Matched by the client key we put in metadata; body text only for copies that carry no key.
      var ck = m.metadata && m.metadata.client_key;
      var pend = Array.prototype.filter.call(box.querySelectorAll(".msgrow[data-pk]"), function(r){
        return ck ? r.dataset.pk === ck : (r.classList.contains("pending") && r.dataset.pbody === m.body);
      })[0];
      if (pend){ delete pendingSends[pend.dataset.pk]; outboxDrop(pend.dataset.pk); pend.remove(); }
    }
    var day = fmtDay(m.created_at);
    if (day !== lastDay){
      box.insertAdjacentHTML("beforeend", '<div class="day">' + esc(day) + "</div>");
      lastDay = day;
    }
    if (tFor){
      // The audio note is not on screen (older page, or deleted): keep it a labelled transcript, never an ordinary message.
      var orphan = document.createElement("div");
      orphan.className = "msgrow them orphan-t";
      orphan.dataset.mid = m.id || "";
      orphan.dataset.tfor = tFor;
      orphan.appendChild(transcriptEl(m));
      box.appendChild(orphan);
      return;
    }
    box.insertAdjacentHTML("beforeend", msgHtml(m));
    // Group: consecutive messages from the same sender in the same minute show one time (on the last).
    var rows = box.querySelectorAll(".msgrow[data-mid]");
    if (rows.length > 1){
      var cur = rows[rows.length - 1], prev = rows[rows.length - 2];
      var a = cur.querySelector(".mt"), b = prev.querySelector(".mt");
      if (a && b && a.dataset.short === b.dataset.short && prev.className === cur.className &&
          (prev.className.indexOf("them") < 0 || prev.querySelector(".who").textContent === cur.querySelector(".who").textContent) &&
          prev.nextElementSibling === cur && !prev.querySelector(".rcpt").textContent.match(/[✓]/)){
        prev.querySelector(".rcpt").classList.add("mtgrp");
      }
    }
  });
  box.dataset.lastday = lastDay;
  placeOrphanTranscripts(box);
  hydrateAttachments(box);
}
function transcriptEl(m){
  var speaker = m.metadata && m.metadata.transcript_speaker;
  var whose = !speaker ? "an audio note" : speaker === "owner" ? "your audio note" : agentLabel(speaker) + "\u2019s audio note";
  var el = document.createElement("div");
  el.className = "audio-transcript";
  if (m.id) el.dataset.mid = m.id;
  el.innerHTML = '<div class="audio-transcript-hdr">Transcript of ' + esc(whose) + ' \u00b7 by ' + esc(agentLabel(m.from)) + '</div>' +
    '<div class="audio-transcript-body">' + bodyHtml(m) + '</div>';
  return el;
}
function attachTranscript(box, parentId, el){
  var row = box.querySelector('.msgrow[data-mid="' + String(parentId).replace(/"/g, "") + '"]');
  if (!row) return false;
  var anchor = row.querySelector(".att-audios") || row.querySelector(".bub");
  if (anchor) anchor.insertAdjacentElement("afterend", el);
  else row.appendChild(el);
  return true;
}
// An earlier page can bring in the audio note for a transcript that is already on screen.
function placeOrphanTranscripts(box){
  Array.prototype.forEach.call(box.querySelectorAll(".msgrow.orphan-t"), function(o){
    var el = o.querySelector(".audio-transcript");
    if (el && attachTranscript(box, o.dataset.tfor, el)) o.remove();
  });
}
function toggleFull(mt){
  if (!mt) return;
  var on = mt.classList.toggle("full");
  mt.textContent = on ? mt.dataset.full : mt.dataset.short;
}
var readPing = {};
function markRead(tid, msgs){
  if (!msgs.length) return;
  var map = loadRead();
  map[tid] = msgs[msgs.length - 1].id;
  saveRead(map);
  // Server-side owner read marker (survives devices). Best effort, at most one call per 3s per thread.
  var now = Date.now();
  if (now - (readPing[tid] || 0) < 3000) return;
  readPing[tid] = now;
  var readPath = isPersonSession()
    ? "/v1/threads/" + encodeURIComponent(tid) + "/read"
    : "/v1/owner/threads/" + encodeURIComponent(tid) + "/read";
  api("PUT", readPath, {})
    .then(function(){
      var t = state.threadById[tid];
      if (t){ t.unread = 0; renderThreadList(); }
    }).catch(function(){ /* older instance without the marker: the list keeps its own count */ });
}
function renderReplyChip(){
  var chip = $("replyChip");
  var t = state.replyTarget;
  if (!t){
    chip.hidden = true;
    chip.innerHTML = "";
    return;
  }
  chip.hidden = false;
  chip.innerHTML =
    '<div class="qmeta"><span class="qlabel">Replying to <b>' +
    esc(t.from === "owner" ? "You" : agentLabel(t.from)) + '</b></span>' +
    '<span class="qtext">' + esc(String(t.body || "").replace(/\s+/g, " ").slice(0, 90)) + "</span></div>" +
    '<button class="replyx" id="replyCancel" aria-label="Cancel reply">×</button>';
  chip.querySelector("#replyCancel").addEventListener("click", function(){
    clearReplyTarget();
    $("composerInput").focus();
  });
}
function setReplyTarget(id){
  var msg = msgIndex[id];
  if (!msg){ toast("That message is no longer available to reply to."); return; }
  state.replyTarget = { id: id, from: msg.from, body: msg.body || "" };
  renderReplyChip();
  $("composerInput").focus();
}
function clearReplyTarget(){
  state.replyTarget = null;
  renderReplyChip();
}
function findMessageEl(id){
  var rows = $("threadMsgs").querySelectorAll(".msgrow");
  for (var i = 0; i < rows.length; i++){
    if (rows[i].dataset.mid === id) return rows[i];
  }
  return null;
}
var flashTimer = null;
function jumpToMessage(id){
  var row = findMessageEl(id);
  if (!row){
    toast("Original message isn't loaded in this thread.");
    return;
  }
  var reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  row.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
  row.classList.add("flash");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(function(){ row.classList.remove("flash"); }, 1600);
}
/* Gesture handling, delegated on #threadMsgs so poll-appended rows work.
   Horizontal swipe-right past a threshold sets the
   message as the reply target — touch and pen only. (The 550ms long-press
   gesture was removed: it fought the native long-press-to-copy text on
   touch.) Mouse users get the
   hover reply button alone, so text selection and the native right-click
   menu keep working on desktop. Vertical scrolling is untouched: .msgrow
   keeps touch-action: pan-y, and any mostly-vertical move cancels. */
(function wireReplyGestures(){
  var box = $("threadMsgs");
  var swipe = null;
  var lpTimer = null;
  var lpVisualTimer = null;
  var lpSuppressUntil = 0;
  var lpSuppressMid = null;
  function clearLongPress(){
    if (lpTimer){ clearTimeout(lpTimer); lpTimer = null; }
    if (lpVisualTimer){ clearTimeout(lpVisualTimer); lpVisualTimer = null; }
  }
  function resetSwipe(){
    clearLongPress();
    if (swipe && swipe.row){
      swipe.row.style.transform = "";
      swipe.row.classList.remove("swiping", "lp-active");
    }
    swipe = null;
  }
  function isGesturePointer(e){
    // Mouse is excluded on purpose: dragging to select text or holding a
    // click must never move a row or set a reply target.
    return e.pointerType === "touch" || e.pointerType === "pen";
  }
  box.addEventListener("click", function(e){
    if (Date.now() < lpSuppressUntil && lpSuppressMid){
      var crow = e.target.closest && e.target.closest(".msgrow[data-mid]");
      if (crow && crow.dataset.mid === lpSuppressMid){
        lpSuppressUntil = 0;
        lpSuppressMid = null;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    var act = e.target.closest("[data-reply-act]");
    if (act){ setReplyTarget(act.dataset.replyAct); return; }
  }, true);
  // Suppress native contextmenu only when a touch long-press just fired
  // (desktop right-click still preserves copy / open-link / inspect).
  box.addEventListener("contextmenu", function(e){
    if (Date.now() < lpSuppressUntil){ e.preventDefault(); }
  });
  box.addEventListener("pointerdown", function(e){
    if (!isGesturePointer(e)) return;
    if (swipe) return; // ignore secondary finger while a gesture is active
    var onAtt = !!e.target.closest(".att-thumb,.att-file");
    if (!onAtt && e.target.closest("a,button,[data-reply-act],[data-quote-to],[data-react-act]")) return;
    var row = e.target.closest(".msgrow[data-mid]");
    if (!row || String(row.dataset.mid || "").indexOf("pending-") === 0) return;
    clearLongPress();
    swipe = { row: row, mid: row.dataset.mid, pointerId: e.pointerId,
              x: e.clientX, y: e.clientY, dx: 0, active: false, longPressed: false };
    var onBub = onAtt || !!e.target.closest(".bub");
    if (onBub){
      lpVisualTimer = setTimeout(function(){
        lpVisualTimer = null;
        if (swipe && !swipe.active && swipe.row === row) row.classList.add("lp-active");
      }, 120);
      lpTimer = setTimeout(function(){
        lpTimer = null;
        if (!swipe || swipe.active || swipe.row !== row) return;
        swipe.longPressed = true;
        lpSuppressMid = swipe.mid;
        lpSuppressUntil = Date.now() + 800;
        if (navigator.vibrate){ try { navigator.vibrate(12); } catch (err) {} }
        var mid = swipe.mid;
        resetSwipe();
        openReactBar(mid, { fromLongPress: true });
      }, 420);
    }
    // Capture on the row so pointerup/cancel still reach us (via bubbling
    // to the delegated listeners, or the window fallbacks) even when the
    // drag leaves #threadMsgs mid-swipe.
    try { row.setPointerCapture(e.pointerId); } catch (err) {}
  });
  box.addEventListener("pointermove", function(e){
    if (!swipe || e.pointerId !== swipe.pointerId) return;
    var dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    if (Math.hypot(dx, dy) > 10){
      clearLongPress();
      if (swipe.row) swipe.row.classList.remove("lp-active");
    }
    if (!swipe.active){
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)){ resetSwipe(); return; }
      if (dx > 10 && Math.abs(dx) > Math.abs(dy)){ swipe.active = true; swipe.row.classList.add("swiping"); }
      else return;
    }
    swipe.dx = Math.max(0, Math.min(dx, 72));
    swipe.row.style.transform = "translateX(" + swipe.dx + "px)";
  });
  function endSwipe(commit){
    if (!swipe) return;
    var mid = swipe.mid, wasActive = swipe.active, dx = swipe.dx, wasLp = swipe.longPressed;
    resetSwipe();
    if (!wasLp && commit && wasActive && dx > 56) setReplyTarget(mid);
  }
  box.addEventListener("pointerup", function(e){
    if (swipe && e.pointerId !== swipe.pointerId) return;
    endSwipe(true);
  });
  box.addEventListener("pointercancel", function(e){
    // Ignore other pointers ending: only the tracked pointer cancels
    // the swipe; a second finger must not end it early.
    if (swipe && e.pointerId !== swipe.pointerId) return;
    endSwipe(false);
  });
  // Fallbacks: guarantee the row never stays offset if the up/cancel is
  // delivered outside the box (e.g. capture released early by the browser).
  // Same pointerId guard as the box handlers: another pointer lifting
  // must not commit or cancel the tracked swipe.
  window.addEventListener("pointerup", function(e){ if (swipe && e.pointerId === swipe.pointerId) endSwipe(true); });
  window.addEventListener("pointercancel", function(e){ if (swipe && e.pointerId === swipe.pointerId) endSwipe(false); });
})();

function openThread(tid){
  if (window.__cancelSmithAudioRec) window.__cancelSmithAudioRec();
  closeSheet();
  if (Date.now() - audioStatusAt > 60000) refreshAudioProcessor();
  initJumpBtn();
  clearAttCache();
  state.currentThread = tid;
  swapDraft(tid);
  syncComposerLock();
  msgIndex = {};
  clearReplyTarget();
  state.feedCursor = null;
  stopThreadPoll();
  var t = state.threadById[tid];
  if (!t){ toast("Thread not found."); return; }
  renderThreadHeader(t);
  if (typeof renderPersonThreadBanner === "function") renderPersonThreadBanner(t);
  var box = $("threadMsgs");
  box.innerHTML = "";
  box.dataset.lastday = "";
  showScreen("thread");
  fitPlaceholder();   // both need the composer on screen to measure it
  growComposer();
  var readMap = loadRead();
  var lastReadId = readMap[tid] || null;
  api("GET", feedPath(tid, "limit=100&latest=1"))
    .then(function(feed){
      indexPersonNames(feed.person_names);
      var msgs = feed.messages || [];
      state.feedCursor = feed.next_cursor || null;
      setOlderControl(feed);
      var idx = lastReadId ? msgs.findIndex(function(m){ return m.id === lastReadId; }) : -1;
      var firstUnread = idx >= 0 ? idx + 1 : 0;
      var nNew = msgs.length - firstUnread;
      if (nNew > 0 && firstUnread > 0){
        // render read part, then divider, then the rest
        appendMessages(msgs.slice(0, firstUnread));
        $("threadMsgs").insertAdjacentHTML("beforeend",
          '<div class="newdiv" id="newDiv">' + esc(String(nNew)) + " new</div>");
        appendMessages(msgs.slice(firstUnread));
        var nd = $("newDiv");
        if (nd) nd.scrollIntoView({block: "start"});
      } else {
        appendMessages(msgs);
        box.scrollTop = box.scrollHeight;
  updateJumpBtn();
      }
      setWorking(feed.working);
      markRead(tid, msgs);
      resumeOutbox(tid);
      startThreadPoll();
    })
    .catch(function(e){ toast(e.message); });
}
/* Backward pagination: the feed opens on the newest 100 messages (latest=1); older history loads on demand. */
function setOlderControl(feed){
  var old = $("olderWrap"); if (old) old.remove();
  state.olderCursor = feed && feed.has_older && feed.older_cursor ? feed.older_cursor : null;
  if (!state.olderCursor) return;
  $("threadMsgs").insertAdjacentHTML("afterbegin",
    '<div class="olderwrap" id="olderWrap"><button type="button" class="olderbtn" id="loadOlder">Load earlier messages</button></div>');
  $("loadOlder").addEventListener("click", loadOlder);
}
function prependMessages(msgs){
  var box = $("threadMsgs");
  var fresh = msgs.filter(function(m){
    return !(m.id && box.querySelector('[data-mid="' + String(m.id).replace(/"/g, "") + '"]'));
  });
  if (!fresh.length) return;
  var tmp = document.createElement("div");
  tmp.dataset.lastday = "";
  appendMessages(fresh, {box: tmp});
  // The oldest day already on screen would get a second heading: keep one.
  var firstDay = box.querySelector(".day"), lastNew = tmp.dataset.lastday;
  if (firstDay && lastNew && firstDay.textContent === lastNew && box.firstElementChild === firstDay) firstDay.remove();
  var frag = document.createDocumentFragment();
  while (tmp.firstChild) frag.appendChild(tmp.firstChild);
  box.insertBefore(frag, box.firstChild);
  placeOrphanTranscripts(box);
}
function loadOlder(){
  var tid = state.currentThread, cur = state.olderCursor, btn = $("loadOlder");
  if (!tid || !cur || !btn || btn.disabled) return;
  btn.disabled = true; btn.textContent = "Loading…";
  api("GET", feedPath(tid, "limit=100&before=" + encodeURIComponent(cur)))
    .then(function(feed){
      if (tid !== state.currentThread) return;
      indexPersonNames(feed.person_names);
      var box = $("threadMsgs"), h0 = box.scrollHeight, t0 = box.scrollTop;
      var wrap = $("olderWrap"); if (wrap) wrap.remove();
      prependMessages(feed.messages || []);
      setOlderControl(feed);
      // keep the message the reader was looking at in place
      box.scrollTop = t0 + (box.scrollHeight - h0);
    })
    .catch(function(e){
      var b = $("loadOlder"); if (b){ b.disabled = false; b.textContent = "Load earlier messages"; }
      toast(e.message);
    });
}
function pollThread(){
  var tid = state.currentThread;
  if (!tid || document.hidden) return;
  var url = feedPath(tid, "limit=100" +
    (state.feedCursor ? "&since=" + encodeURIComponent(state.feedCursor) : ""));
  api("GET", url).then(function(feed){
    if (tid !== state.currentThread) return;
    indexPersonNames(feed.person_names);
    var msgs = feed.messages || [];
    state.feedCursor = feed.next_cursor || state.feedCursor;
    if (msgs.length){
      appendMessages(msgs);
      var box = $("threadMsgs");
      // keep the user at the first-unread position on early polls; afterwards follow the tail
      box.scrollTop = box.scrollHeight;
      markRead(tid, msgs);
    }
    setWorking(feed.working);
    // thread list may have new unread counts / working states
    refreshThreadsQuiet();
  }).catch(function(){ /* transient poll errors stay silent; next tick retries */ });
}
/* Live stream (SSE over fetch). Falls back to the 5 s poll if the stream cannot open. */
function applyPresence(list){
  state.presence = {};
  (list || []).forEach(function(p){ state.presence[p.agent_id] = p; });
  var t = (state.threads || []).filter(function(x){ return x.thread_id === state.currentThread; })[0];
  if (t) renderThreadHeader(t);
}
function applyMarks(marks){
  var box = $("threadMsgs"); if (!box || !marks) return;
  Object.keys(marks).forEach(function(id){
    var row = box.querySelector('[data-mid="' + id.replace(/"/g, "") + '"]');
    if (!row || !row.classList.contains("msg-out")) return;
    var lbl = metaLine({ receipts: marks[id].receipts, seen_by: marks[id].seen_by, created_at: row.getAttribute("data-ts") || "" });
    var el = row.querySelector(".rcpt");
    if (!lbl){ return; }
    if (!el){ el = document.createElement("div"); el.className = "rcpt"; row.appendChild(el); }
    var wasFull = el.querySelector(".mt.full");
    if (el.innerHTML !== lbl && !/acted/.test(el.innerHTML)){ el.innerHTML = lbl; if (wasFull) toggleFull(el.querySelector(".mt")); }
  });
}
function startThreadStream(tid, gen){
  if (isPersonSession()) return;
  var ctl = new AbortController(); state.streamCtl = ctl;
  var fails = 0;
  (async function loop(){
    while (gen === state.streamGen && tid === state.currentThread){
      try {
        var url = "/v1/owner/stream?thread_id=" + encodeURIComponent(tid) + (state.feedCursor ? "&since=" + encodeURIComponent(state.feedCursor) : "");
        var res = await fetch(baseUrl() + url, { headers: { "Authorization": "Bearer " + token() }, signal: ctl.signal });
        if (!res.ok || !res.body) throw new Error("stream " + res.status);
        fails = 0; stopPollTimer();
        var rd = res.body.getReader(), dec = new TextDecoder(), buf = "";
        for (;;){
          var ch = await rd.read(); if (ch.done) break;
          buf += dec.decode(ch.value, { stream: true });
          var parts = buf.split("\n\n"); buf = parts.pop();
          parts.forEach(function(raw){
            var ev = "", data = "";
            raw.split("\n").forEach(function(l){ if (l.indexOf("event:") === 0) ev = l.slice(6).trim(); else if (l.indexOf("data:") === 0) data += l.slice(5).trim(); });
            if (!ev || !data || tid !== state.currentThread) return;
            var d; try { d = JSON.parse(data); } catch(e){ return; }
            if (ev === "messages"){
              state.feedCursor = d.next_cursor || state.feedCursor;
              appendMessages(d.messages || []);
              var box = $("threadMsgs"); box.scrollTop = box.scrollHeight;
              updateJumpBtn();
              markRead(tid, d.messages || []);
              refreshThreadsQuiet();
            } else if (ev === "state"){
              setWorking(d.working); applyPresence(d.presence); applyMarks(d.marks); applyReactions(d.reactions); applyActivities(d.activities);
            }
          });
        }
      } catch(e){
        if (gen !== state.streamGen) return;
        fails++;
        if (fails >= 2) startPollTimer();
        await new Promise(function(r){ setTimeout(r, Math.min(15000, 1000 * fails)); });
      }
    }
  })();
}
function startPollTimer(){ if (!state.threadTimer) state.threadTimer = setInterval(pollThread, 5000); }
function stopPollTimer(){ if (state.threadTimer){ clearInterval(state.threadTimer); state.threadTimer = null; } }
/* floating jump-to-bottom button */
function updateJumpBtn(){
  var box = $("threadMsgs"), btn = $("jumpBottom");
  if (!box || !btn) return;
  var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  btn.hidden = nearBottom;
}
var _jumpInit = false;
function initJumpBtn(){
  var box = $("threadMsgs"), btn = $("jumpBottom");
  if (!box || !btn) return;
  if (!_jumpInit){
    box.addEventListener("scroll", updateJumpBtn, {passive:true});
    btn.addEventListener("click", function(){ box.scrollTop = box.scrollHeight; updateJumpBtn(); });
    _jumpInit = true;
  }
  updateJumpBtn();
}
function startThreadPoll(){
  stopThreadPoll();
  state.streamGen = (state.streamGen || 0) + 1;
  if (window.ReadableStream && window.TextDecoder && window.AbortController) startThreadStream(state.currentThread, state.streamGen);
  else startPollTimer();
}
function stopThreadPoll(){
  state.streamGen = (state.streamGen || 0) + 1;
  if (state.streamCtl){ try { state.streamCtl.abort(); } catch(e){} state.streamCtl = null; }
  stopPollTimer();
}
var listRefreshing = false;
function refreshThreadsQuiet(){
  if (listRefreshing) return;
  listRefreshing = true;
  loadThreads().catch(function(){}).finally(function(){ listRefreshing = false; });
}
function startListPoll(){
  if (state.listTimer) return;
  state.listTimer = setInterval(function(){
    if (!document.hidden) refreshThreadsQuiet();
  }, 15000);
}

/* ---------- @mention autocomplete ---------- */
var mentionPicks = {};      // agent_id -> label inserted into the text
var mentionSel = 0, mentionCands = [], mentionRange = null;
function closeMentionPop(){ var p = $("mentionPop"); if (p){ p.hidden = true; p.innerHTML = ""; } mentionCands = []; mentionRange = null; }
function mentionCandidates(q){
  var t = state.threadById[state.currentThread];
  var ms = (t && t.members || []).filter(function(m){ return m.agent_id !== "owner"; });
  q = q.toLowerCase();
  return ms.map(function(m){ return {id: m.agent_id, label: agentLabel(m.agent_id), plat: agentPlat(m.agent_id)}; })
    .filter(function(c){ return !q || c.label.toLowerCase().indexOf(q) === 0 || c.id.toLowerCase().indexOf(q) === 0; })
    .slice(0, 6);
}
function renderMentionPop(){
  var p = $("mentionPop");
  if (!mentionCands.length){ closeMentionPop(); return; }
  p.innerHTML = mentionCands.map(function(c, i){
    return '<button type="button" class="mrow' + (i === mentionSel ? " sel" : "") + '" data-i="' + i + '">' +
      '<span class="mav">' + esc(c.label.slice(0, 1).toUpperCase()) + '</span>' +
      '<span class="mnm">' + esc(c.label) + '</span>' +
      (c.plat && String(c.plat).toLowerCase() !== "unknown" ? '<span class="plat">' + esc(String(c.plat).toUpperCase()) + "</span>" : "") + "</button>";
  }).join("");
  p.hidden = false;
}
function updateMentionPop(){
  var input = $("composerInput");
  var caret = input.selectionStart == null ? input.value.length : input.selectionStart;
  var m = /(^|\s)@([^\s@]*)$/.exec(input.value.slice(0, caret));
  if (!m){ closeMentionPop(); return; }
  mentionRange = {start: caret - m[2].length - 1, end: caret};
  mentionCands = mentionCandidates(m[2]);
  mentionSel = 0;
  renderMentionPop();
}
function pickMention(i){
  var c = mentionCands[i]; if (!c || !mentionRange) return;
  var input = $("composerInput"), v = input.value;
  var ins = "@" + c.label + " ";
  input.value = v.slice(0, mentionRange.start) + ins + v.slice(mentionRange.end);
  var pos = mentionRange.start + ins.length;
  mentionPicks[c.id] = c.label;
  closeMentionPop();
  input.focus(); try { input.setSelectionRange(pos, pos); } catch(e){}
}

/* ---------- composer ---------- */
var draftKey = null;
function growComposer(){
  var i = $("composerInput"); i.style.height = "auto";
  var h = i.scrollHeight;   // 0 while the chat screen is hidden: leave the height to CSS then
  i.style.height = h ? Math.min(128, h) + "px" : "";
}
/* The hint must stay on one line: name the chat only when the whole name fits, with room to spare. */
var composerHint = "Message…";
function fitPlaceholder(){
  var i = $("composerInput");
  if (!i.clientWidth){ i.placeholder = "Message…"; return; }
  var cs = getComputedStyle(i), ctx = document.createElement("canvas").getContext("2d");
  ctx.font = cs.fontStyle + " " + cs.fontWeight + " " + cs.fontSize + " " + cs.fontFamily;
  var room = i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  i.placeholder = ctx.measureText(composerHint).width * 1.1 <= room ? composerHint : "Message…";
}
window.addEventListener("resize", function(){ fitPlaceholder(); growComposer(); });
/* Optimistic send: the bubble shows at once as "Sending…", the POST runs in the background and the
   server's id replaces the temporary one. A failed send stays on screen with a tap-to-retry that reuses
   the same idempotency key, so a retry (or a double tap) can never post twice. */
var pendingSends = {};
var OUTBOX_KEY = "smith.outbox";
function loadOutbox(){ try { return JSON.parse(localStorage.getItem(OUTBOX_KEY) || "{}") || {}; } catch(e){ return {}; } }
function saveOutbox(o){ try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(o)); } catch(e){} }
function outboxAdd(p){ var o = loadOutbox(); o[p.key] = { key: p.key, tid: p.tid, body: p.body, to: p.to, mentions: p.mentions, attachments: p.attachments, reply_to: p.reply_to, at: p.at }; saveOutbox(o); }
function outboxDrop(key){ var o = loadOutbox(); if (o[key]){ delete o[key]; saveOutbox(o); } }
var sendChain = {};   // per thread: POSTs go out in tap order
function pendingRow(p){
  var box = $("threadMsgs");
  var row = box.querySelector('[data-pk="' + CSS.escape(p.key) + '"]');
  return row;
}
function showPending(p){
  var box = $("threadMsgs");
  var msg = { id: "pending-" + p.key, from: mySenderId(), to: p.to, type: "note", body: p.body, reply_to: p.reply_to, created_at: p.at, metadata: p.mentions.length ? { mentions: p.mentions } : {} };
  var day = fmtDay(p.at), lastDay = box.dataset.lastday || "";
  if (day !== lastDay){ box.insertAdjacentHTML("beforeend", '<div class="day">' + esc(day) + "</div>"); box.dataset.lastday = day; }
  box.insertAdjacentHTML("beforeend", msgHtml(msg));
  var rows = box.querySelectorAll(".msgrow.msg-out"), row = rows[rows.length - 1];
  row.classList.add("pending"); row.dataset.pk = p.key; row.dataset.pbody = p.body; row.removeAttribute("data-mid");
  var r = row.querySelector(".rcpt"); if (!r){ r = document.createElement("div"); r.className = "rcpt"; row.appendChild(r); }
  r.textContent = "Sending…";
  box.scrollTop = box.scrollHeight;
}
function markFailed(p, text){
  if (text) toast(text);
  var row = pendingRow(p); if (!row) return;
  row.classList.remove("pending"); row.classList.add("failed");
  var r = row.querySelector(".rcpt"); if (r) r.innerHTML = '<button type="button" class="retrybtn">Not sent. Tap to retry</button>';
  var btn = row.querySelector(".retrybtn");
  if (btn) btn.onclick = function(){ row.classList.remove("failed"); row.classList.add("pending"); r.textContent = "Sending…"; postPending(p); };
}
function postPending(p){
  // Serialize per thread so a slow first send cannot be overtaken by a quick second one.
  var prev = sendChain[p.tid] || Promise.resolve();
  var cur = prev.then(function(){ return doPost(p); });
  sendChain[p.tid] = cur.catch(function(){});
  return cur;
}
async function doPost(p){
  try {
    var meta = {
      client_key: p.key,
      ...(p.mentions && p.mentions.length ? { mentions: p.mentions } : {}),
      ...(p.attachments && p.attachments.length ? { attachments: p.attachments.map(function(a){ return { attachment_id: a.attachment_id, name: a.name }; }) } : {})
    };
    var res = await api("POST", "/v1/messages", {
      thread_id: p.tid, from: mySenderId(), to: p.to, type: "note", body: p.body, reply_to: p.reply_to,
      metadata: meta,
      idempotency_key: p.key
    }, 15000); // a hung request becomes "Not sent" so the queue keeps moving; the same key makes the retry safe
    delete pendingSends[p.key]; outboxDrop(p.key);
    var row = pendingRow(p);
    if (p.tid !== state.currentThread){ if (row) row.remove(); return; }
    var realMeta = {
      client_key: p.key,
      ...(p.mentions && p.mentions.length ? { mentions: p.mentions } : {}),
      ...(res.metadata && Array.isArray(res.metadata.attachments)
        ? { attachments: res.metadata.attachments }
        : (p.attachments && p.attachments.length ? { attachments: p.attachments } : {}))
    };
    var real = { id: res.id, from: mySenderId(), to: p.to, type: "note", body: p.body, reply_to: p.reply_to, created_at: res.created_at || p.at,
      metadata: realMeta };
    if ($("threadMsgs").querySelector('[data-mid="' + CSS.escape(String(res.id)) + '"]')){ if (row) row.remove(); return; } // the stream got there first
    if (row) row.remove();
    appendMessages([real]);
    $("threadMsgs").scrollTop = $("threadMsgs").scrollHeight;
    pollThread(); // pick up receipts and anything else, off the critical path
  } catch(e){
    // A definite refusal (400, 404, 413, 422) will not succeed on its own: do not keep it for auto-resend.
    if (e.status === 400 || e.status === 404 || e.status === 413 || e.status === 422){ delete pendingSends[p.key]; outboxDrop(p.key); } // 401/403 keep it: a fixed token must not lose the text
    markFailed(p, e.message);
  }
}
/* Sends that never got an answer (thread left, reload, app killed): show them again and send once more with
   the same key. The server treats the key as the same message, so nothing is posted twice and nothing is lost. */
function resumeOutbox(tid){
  var o = loadOutbox(), now = Date.now(), expired = 0;
  Object.keys(o).forEach(function(k){
    var p = o[k], age = now - Date.parse(p.at);
    if (age > 24 * 3600 * 1000){ outboxDrop(k); expired++; return; }
    if (p.tid !== tid) return;
    var box = $("threadMsgs");
    if (box.querySelector('[data-pk="' + CSS.escape(p.key) + '"]')) return;
    p.mentions = p.mentions || [];
    showPending(p);
    if (pendingSends[p.key] || age < 10 * 60 * 1000){ pendingSends[p.key] = p; postPending(p); }
    else { pendingSends[p.key] = p; markFailed(p); }   // old: let the person decide, it may be stale
  });
  if (expired) toast(expired === 1 ? "An unsent message from over a day ago was discarded." : expired + " unsent messages from over a day ago were discarded.");
}

/* ---------- owner image upload (Slice 3) ---------- */
var stagedAtts = [];
var stagedNextId = 1;
var uploadingTids = {};   // chats with a photo upload in flight; only their composer is locked
var drafts = {};          // tid -> unsent text, mentions and photos of a chat whose composer is put away
var composerTid = null;   // the chat whose unsent message is in the composer right now
function uploadingHere(){ return !!uploadingTids[state.currentThread]; }
var ATT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
var ATT_RAW_MAX_BYTES = 30 * 1024 * 1024;
var ATT_MAX_PIXELS = 40000000;
var ATT_UPLOAD_MAX_DIM = 2048;
var ATT_UPLOAD_TIMEOUT_MS = 20000;

function syncComposerLock(){
  var busy = uploadingHere();
  ["sendBtn", "attachBtn", "composerInput", "mentionBtn"].forEach(function(id){ var el = $(id); if (el) el.disabled = busy; });
  renderAttTray();
}
function setComposerUploadBusy(tid, busy){
  if (busy) uploadingTids[tid] = true; else delete uploadingTids[tid];
  syncComposerLock();
}
/* One composer serves every chat: put its contents away when another chat opens, and bring that chat's back. */
function swapDraft(tid){
  if (tid === composerTid) return;
  var input = $("composerInput");
  if (composerTid && (input.value || stagedAtts.length)) drafts[composerTid] = { text: input.value, picks: mentionPicks, atts: stagedAtts };
  var d = drafts[tid] || { text: "", picks: {}, atts: [] };
  delete drafts[tid];
  composerTid = tid;
  input.value = d.text; mentionPicks = d.picks; stagedAtts = d.atts; draftKey = null;
  closeMentionPop(); growComposer(); renderAttTray();
}
function clearStagedAtts(){
  stagedAtts.forEach(function(it){
    try { URL.revokeObjectURL(it.previewUrl); } catch (e) {}
  });
  stagedAtts = [];
  renderAttTray();
}
function removeStagedAtt(sid){
  if (uploadingHere()) return;
  var removedIdx = -1;
  for (var i = 0; i < stagedAtts.length; i++){
    if (String(stagedAtts[i].sid) === String(sid)){
      try { URL.revokeObjectURL(stagedAtts[i].previewUrl); } catch (e) {}
      stagedAtts.splice(i, 1);
      removedIdx = i;
      break;
    }
  }
  renderAttTray();
  var tray = $("attTray");
  if (removedIdx >= 0 && tray){
    var btns = tray.querySelectorAll(".att-rm");
    if (btns.length){
      var nextBtn = btns[Math.min(removedIdx, btns.length - 1)];
      if (nextBtn) nextBtn.focus();
    } else if ($("attachBtn")){
      $("attachBtn").focus();
    }
  }
}
/* Can anything on this instance transcribe? Decided from the server's settings and the paired agents, never a fixed id.
   ready | none (no processor set) | missing (set, but not a paired agent) | unsupported (older server) | unknown */
var audioStatusJob = null, audioStatusAt = 0, audioStatusFor = "";
function refreshAudioProcessor(){
  var base = baseUrl();
  if (!base) return Promise.resolve();
  if (audioStatusFor !== base){ audioStatusFor = base; audioStatusAt = 0; audioStatusJob = null; state.audioAvail = "unknown"; }
  if (audioStatusJob) return audioStatusJob;
  var stop = typeof AbortController !== "undefined" ? new AbortController() : null;
  var timer = stop ? setTimeout(function(){ stop.abort(); }, 8000) : null;
  var job = fetch(base + "/health", stop ? { signal: stop.signal } : {})
    .then(function(r){ if (!r.ok) throw new Error("health"); return r.json(); })
    .then(function(h){
      var proc = h.audio_processor || null;
      var done = function(avail){
        if (audioStatusFor !== base) return;
        state.audioAvail = avail; state.audioProcessor = proc; state.audioProcessorLocal = h.audio_processor_local === true;
        audioStatusAt = Date.now();
        var mic = $("micBtn");
        if (mic){
          var off = avail !== "ready";
          mic.classList.toggle("off", off);
          mic.setAttribute("aria-label", off ? "Record audio note (needs a transcription agent)" : "Record audio note");
        }
        renderAttTray();
      };
      if (!("audio_processor" in h)) return done("unsupported");
      if (!proc) return done("none");
      if (isPersonSession()){
        var meP = state.personMe ? Promise.resolve(state.personMe) : api("GET", "/v1/people/me").then(function(m){ state.personMe = m; return m; });
        return meP.then(function(m){ done(m && m.audio_processor_ready ? "ready" : "missing"); });
      }
      // The list has no timeout of its own: give up after 8s so the next tap can try again.
      var slow = new Promise(function(_, no){ setTimeout(function(){ no(new Error("agents")); }, 8000); });
      return Promise.race([api("GET", "/v1/owner/agents"), slow]).then(function(list){
        var ok = (list && list.agents || []).some(function(a){ return a.agent_id === proc && !a.revoked_at && a.has_token; });
        done(ok ? "ready" : "missing");
      });
    })
    .catch(function(){ /* keep the last known answer */ })
    .then(function(){ if (timer) clearTimeout(timer); if (audioStatusJob === job) audioStatusJob = null; });
  audioStatusJob = job;
  return job;
}
function processorInChat(){
  var t = state.threadById[state.currentThread];
  return !!t && (t.members || []).some(function(m){ return m.agent_id === state.audioProcessor; });
}
function audioDisclosureText(){
  var avail = state.audioAvail || "unknown";
  if (avail === "unknown") return "Checking whether transcription is on\u2026";
  var proc = state.audioProcessor;
  if (avail === "ready" && processorInChat()){
    var how = state.audioProcessorLocal
      ? "Transcribed on @" + proc + "\u2019s own machine, with no outside transcription service."
      : "Transcribed by @" + proc + ".";
    return how + " The owner and everyone in this chat, people and agents, can read the transcript. Deleting the note removes both from Smith, but agents may keep what they already read.";
  }
  if (avail === "ready") return isPersonSession()
    ? "Audio notes aren\u2019t transcribed in this chat. People in this chat can play it; agents can\u2019t."
    : "@" + proc + " isn\u2019t in this chat, so this note won\u2019t be transcribed. People in this chat can play it; agents can\u2019t. Add @" + proc + " to the chat to get transcripts.";
  return "Transcription is off. People in this chat can play this note; agents can\u2019t.";
}
function renderAttTray(){
  var tray = $("attTray");
  if (!tray) return;
  if (!stagedAtts.length){
    tray.hidden = true;
    tray.innerHTML = "";
    return;
  }
  tray.hidden = false;
  var hasAudio = stagedAtts.some(function(it){ return isAudioMime(it.mime); });
  var itemsHtml = stagedAtts.map(function(it){
    if (isAudioMime(it.mime)){
      return '<div class="att-stage att-stage-audio' + (uploadingHere() ? " busy" : "") + '">' +
        '<span class="att-stage-audio-ic" aria-hidden="true">🎙</span>' +
        '<span class="att-stage-audio-nm">' + esc(it.name) + ' <small>(' + esc(fmtBytes(it.size)) + ')</small></span>' +
        '<button type="button" class="att-rm" data-rm-sid="' + esc(String(it.sid)) +
          '" aria-label="Remove ' + esc(it.name) + '"' + (uploadingHere() ? " disabled" : "") + '></button>' +
        "</div>";
    }
    return '<div class="att-stage' + (uploadingHere() ? " busy" : "") + '">' +
      '<img src="' + esc(it.previewUrl) + '" alt="">' +
      '<button type="button" class="att-rm" data-rm-sid="' + esc(String(it.sid)) +
        '" aria-label="Remove ' + esc(it.name) + '"' + (uploadingHere() ? " disabled" : "") + '></button>' +
      "</div>";
  }).join("");
  var discHtml = hasAudio ? '<div class="att-disclosure" role="note">' + esc(audioDisclosureText()) + '</div>' : '';
  tray.innerHTML = itemsHtml + discHtml;
}
function sanitizeUploadName(rawName, ext){
  var base = String(rawName || "image").replace(/\.[^.]+$/, "");
  base = base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/\s+/g, "-").replace(/^\.+/, "").replace(/\.+$/, "").slice(0, 72) || "image";
  return base + "." + ext;
}
function inferAudioMime(file){
  var rawMime = String(file && file.type || "").toLowerCase().split(";")[0].trim();
  var ext = (String(file && file.name || "").split(".").pop() || "").toLowerCase();
  var map = {
    "audio/webm": { mime: "audio/webm", ext: "webm" },
    "audio/mp4": { mime: "audio/mp4", ext: "m4a" },
    "audio/x-m4a": { mime: "audio/mp4", ext: "m4a" },
    "audio/ogg": { mime: "audio/ogg", ext: "ogg" },
    "audio/mpeg": { mime: "audio/mpeg", ext: "mp3" },
    "audio/wav": { mime: "audio/wav", ext: "wav" },
    "audio/x-wav": { mime: "audio/wav", ext: "wav" }
  };
  if (map[rawMime]) return { ok: true, mime: map[rawMime].mime, ext: map[rawMime].ext };
  var extMap = { webm: "audio/webm", m4a: "audio/mp4", mp4: "audio/mp4", ogg: "audio/ogg", mp3: "audio/mpeg", wav: "audio/wav" };
  if (extMap[ext]) return { ok: true, mime: extMap[ext], ext: ext };
  return null;
}
function prepareAudioFile(file, info){
  return new Promise(function(resolve, reject){
    if (!file || !file.size){ reject(new Error("Audio note is empty.")); return; }
    if (Number(file.size) > ATT_UPLOAD_MAX_BYTES){
      reject(new Error("Audio note exceeds 10 MB limit."));
      return;
    }
    resolve({
      blob: file,
      mime: info.mime,
      name: sanitizeUploadName(file.name || "audio-note", info.ext),
      size: file.size
    });
  });
}
function inferImageMime(file){
  var mime = String(file && file.type || "").toLowerCase();
  var ext = (String(file && file.name || "").split(".").pop() || "").toLowerCase();
  if (mime === "image/heic" || mime === "image/heif" || ext === "heic" || ext === "heif"){
    return { ok: false, error: "HEIC photos aren't supported yet — convert to JPEG or PNG." };
  }
  if (!mime){
    if (ext === "png") mime = "image/png";
    else if (ext === "jpg" || ext === "jpeg") mime = "image/jpeg";
    else if (ext === "webp") mime = "image/webp";
  }
  if (mime === "image/png" || mime === "image/jpeg" || mime === "image/jpg" || mime === "image/webp"){
    return { ok: true, mime: mime === "image/jpg" ? "image/jpeg" : mime };
  }
  return { ok: false, error: "Only PNG, JPEG, WebP images or audio notes are supported." };
}
function canvasToBlob(cv, mime, quality){
  return new Promise(function(resolve){
    cv.toBlob(function(b){ resolve(b || null); }, mime, quality);
  });
}
function prepareImageFile(file){
  return new Promise(function(resolve, reject){
    var info = inferImageMime(file);
    if (!info.ok){ reject(new Error(info.error)); return; }
    if (file && Number(file.size) > ATT_RAW_MAX_BYTES){
      reject(new Error("Image is too large to process (max 30 MB source)."));
      return;
    }
    var wantPng = info.mime === "image/png";
    var srcUrl = URL.createObjectURL(file);
    var img = new Image();
    img.onload = async function(){
      try {
        var w = img.naturalWidth || img.width || 0;
        var h = img.naturalHeight || img.height || 0;
        if (!w || !h){ reject(new Error("Could not read image.")); return; }
        if (w * h > ATT_MAX_PIXELS){ reject(new Error("Image resolution is too large.")); return; }
        var scale = Math.min(1, ATT_UPLOAD_MAX_DIM / Math.max(w, h));
        var tw = Math.max(1, Math.round(w * scale));
        var th = Math.max(1, Math.round(h * scale));
        var cv = document.createElement("canvas");
        cv.width = tw; cv.height = th;
        var ctx = cv.getContext("2d");
        if (!ctx){ reject(new Error("Canvas unavailable.")); return; }
        var outMime = wantPng ? "image/png" : "image/jpeg";
        var outExt = wantPng ? "png" : "jpg";
        if (!wantPng){
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, tw, th);
        }
        ctx.drawImage(img, 0, 0, tw, th);
        var blob = await canvasToBlob(cv, outMime, wantPng ? undefined : 0.85);
        // Fallback: if an encoded PNG exceeds 10 MB, flatten to JPEG instead of failing.
        if (wantPng && blob && blob.size > ATT_UPLOAD_MAX_BYTES){
          ctx.clearRect(0, 0, tw, th);
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, tw, th);
          ctx.drawImage(img, 0, 0, tw, th);
          outMime = "image/jpeg";
          outExt = "jpg";
          blob = await canvasToBlob(cv, outMime, 0.85);
        }
        if (!blob){ reject(new Error("Could not encode image.")); return; }
        if (blob.size > ATT_UPLOAD_MAX_BYTES){
          reject(new Error("Image exceeds 10 MB limit."));
          return;
        }
        resolve({
          blob: blob,
          mime: outMime,
          name: sanitizeUploadName(file.name, outExt),
          size: blob.size
        });
      } catch (err){
        reject(new Error("Could not process image."));
      } finally {
        try { URL.revokeObjectURL(srcUrl); } catch (e) {}
      }
    };
    img.onerror = function(){
      try { URL.revokeObjectURL(srcUrl); } catch (e) {}
      reject(new Error("Unsupported or unreadable image."));
    };
    img.src = srcUrl;
  });
}
async function stageImageFiles(fileList){
  if (uploadingHere()){
    toast("Upload in progress — try again in a moment.");
    return;
  }
  var files = Array.prototype.slice.call(fileList || []);
  if (!files.length) return;
  var slots = ATT_MAX_RENDER - stagedAtts.length;
  if (slots <= 0){ toast("Up to " + ATT_MAX_RENDER + " attachments per message."); return; }
  if (files.length > slots){
    toast("Up to " + ATT_MAX_RENDER + " attachments per message.");
    files = files.slice(0, slots);
  }
  var tidAtStart = state.currentThread;
  for (var i = 0; i < files.length; i++){
    try {
      var audioInfo = inferAudioMime(files[i]);
      if (audioInfo) refreshAudioProcessor();
      var prep = audioInfo ? await prepareAudioFile(files[i], audioInfo) : await prepareImageFile(files[i]);
      if (state.currentThread !== tidAtStart || uploadingHere()) return;
      if (stagedAtts.length >= ATT_MAX_RENDER) break;
      stagedAtts.push({
        sid: stagedNextId++,
        blob: prep.blob,
        mime: prep.mime,
        name: prep.name,
        size: prep.size,
        previewUrl: URL.createObjectURL(prep.blob)
      });
      renderAttTray();
    } catch (err){
      toast(err && err.message ? err.message : "Could not attach file.");
    }
  }
}
async function uploadOneAttachment(tid, item){
  var q = "thread_id=" + encodeURIComponent(tid) + "&name=" + encodeURIComponent(item.name);
  var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function(){ ctrl.abort(); }, ATT_UPLOAD_TIMEOUT_MS) : null;
  var res;
  try {
    res = await fetch(baseUrl() + "/v1/attachments?" + q, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token(),
        "Content-Type": item.mime
      },
      body: item.blob,
      signal: ctrl ? ctrl.signal : undefined
    });
  } catch (err){
    if (err && err.name === "AbortError"){
      throw new Error("Upload timed out — please try again.");
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
  var data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok){
    var msg = (data && data.error) || ("Upload failed (" + res.status + ")");
    if (res.status === 413) msg = "Image exceeds 10 MB limit.";
    else if (res.status === 415) msg = "Unsupported image type.";
    else if (res.status === 429) msg = "Upload limit reached — try again later.";
    var err = new Error(msg); err.status = res.status; throw err;
  }
  if (!data || typeof data.attachment_id !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(data.attachment_id)){
    throw new Error("Unexpected server response for upload.");
  }
  return {
    attachment_id: data.attachment_id,
    name: data.name || item.name,
    mime: data.mime || item.mime,
    size: data.size || item.size,
    url: "/v1/attachments/" + encodeURIComponent(data.attachment_id)
  };
}
async function rollbackUploadedAttachments(list){
  var jobs = (list || []).map(function(a){
    if (!a || !a.attachment_id) return Promise.resolve();
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    if (ctrl) setTimeout(function(){ ctrl.abort(); }, ATT_UPLOAD_TIMEOUT_MS);
    return fetch(baseUrl() + "/v1/attachments/" + encodeURIComponent(a.attachment_id), {
      signal: ctrl ? ctrl.signal : undefined,
      method: "DELETE",
      headers: { "Authorization": "Bearer " + token() }
    }).catch(function(){});
  });
  await Promise.all(jobs);
}
/* Put a photo message back after its upload failed: into the composer if it still holds that chat, else into the chat's draft. */
function restoreUnsent(tid, h){
  var here = composerTid === tid, input = $("composerInput");
  var d = here ? { text: input.value, picks: mentionPicks, atts: stagedAtts }
    : drafts[tid] || { text: "", picks: {}, atts: [] };
  // Keep anything already typed; the unsent text goes in front of it.
  if (h.text) d.text = d.text ? h.text + "\n" + d.text : h.text;
  Object.assign(d.picks, h.picks);
  h.batch.forEach(function(it){ it.previewUrl = URL.createObjectURL(it.blob); });
  d.atts = h.batch.concat(d.atts).slice(0, ATT_MAX_RENDER);
  if (!here){ drafts[tid] = d; return; }
  input.value = d.text; stagedAtts = d.atts; draftKey = null;
  growComposer(); renderAttTray();
  if (h.replyToId && state.currentThread === tid) setReplyTarget(h.replyToId);
}
async function sendMessage(){
  if (uploadingHere()) return;
  var tid = state.currentThread;
  var input = $("composerInput");
  var text = input.value, body = text.trim();
  if (!tid || (!body && !stagedAtts.length)) return;   // a double tap finds the composer already empty
  var picks = mentionPicks;
  var mentions = Object.keys(picks).filter(function(id){ return body.indexOf("@" + picks[id]) >= 0; });
  var replyToId = state.replyTarget ? state.replyTarget.id : undefined;
  var t = state.threadById[tid];
  var members = (t && t.members || []).filter(function(m){ return m.agent_id !== "owner"; });
  var to = members.length === 1 ? members[0].agent_id : "*";
  var batch = stagedAtts.slice();
  // Take the message out of the composer now, so switching chats mid-upload cannot lose or move it.
  clearReplyTarget();
  input.value = ""; growComposer(); mentionPicks = {}; closeMentionPop(); draftKey = null;
  var uploaded = [];
  if (batch.length){
    clearStagedAtts();
    setComposerUploadBusy(tid, true);
    try {
      for (var i = 0; i < batch.length; i++){
        uploaded.push(await uploadOneAttachment(tid, batch[i]));
      }
    } catch (err){
      setComposerUploadBusy(tid, false);   // unlock first; cleanup runs in the background
      rollbackUploadedAttachments(uploaded);
      var held = { text: text, picks: picks, batch: batch, replyToId: replyToId };
      var why = err && err.message ? err.message : "Could not upload the attachment.";
      restoreUnsent(tid, held);
      if (state.currentThread === tid) toast(why);
      else toast((batch.some(function(b){ return isAudioMime(b.mime); }) ? "Audio note" : "Photo") + " not sent to " + (t && t.name || "the other chat") + ". Open it to try again.");
      return;
    }
    setComposerUploadBusy(tid, false);
    var noun = batch.every(function(b){ return isAudioMime(b.mime); }) ? "audio note" : batch.some(function(b){ return isAudioMime(b.mime); }) ? "attachment" : "image";
    if (!body) body = uploaded.length === 1 ? "[" + noun + "]" : "[" + uploaded.length + " " + noun + "s]";
  }
  var p = { key: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()), tid: tid, body: body, to: to,
    mentions: mentions, attachments: uploaded.length ? uploaded : undefined,
    reply_to: replyToId, at: new Date().toISOString() };
  pendingSends[p.key] = p; outboxAdd(p);
  if (state.currentThread === tid) showPending(p);
  postPending(p);
}

/* ---------- thread management ---------- */
async function ensureAgents(force){
  if (isPersonSession()) return;
  if (force || !state.agents.length){
    try {
      var list = await api("GET", "/v1/owner/agents");
      indexAgents(Array.isArray(list) ? list : (list.agents || []));
    } catch(e){ /* agents are optional for thread ops */ }
  }
}
function renameThread(){
  var tid = state.currentThread;
  var t = state.threadById[tid];
  if (!tid || !t) return;
  var m = modal("Rename chat",
    '<div class="field"><label for="mRename">CHAT NAME</label>' +
    '<input id="mRename" value="' + esc(t.name || "") + '"></div>',
    "Rename", function(mm){
      var name = mm.querySelector("#mRename").value.trim();
      if (!name){ toast("Name can't be empty."); return false; }
      api("PATCH", "/v1/threads/" + encodeURIComponent(tid), {name: name})
        .then(function(){
          t.name = name;
          renderThreadHeader(t);
          renderThreadList();
          toast("Chat renamed. The rename note will appear in the stream.");
          pollThread();
        })
        .catch(function(e){ toast(e.message); });
    });
}
async function addMember(){
  var tid = state.currentThread;
  var t = state.threadById[tid];
  if (!tid || !t) return;
  await ensureAgents(true); // always fresh: agents paired since page load must appear
  var have = {};
  (t.members || []).forEach(function(m){ have[String(m.agent_id).toLowerCase()] = 1; });
  var cands = state.agents.filter(function(a){ return !have[String(a.agent_id).toLowerCase()] && isRegistered(a); });
  if (!cands.length){ toast("No other agents to add."); return; }
  var opts = cands.map(function(a){
    return '<option value="' + esc(a.agent_id) + '">' +
      esc(a.display_name || a.agent_id) + (a.platform ? " · " + esc(a.platform) : "") + "</option>";
  }).join("");
  modal("Add member",
    '<div class="field"><label for="mMember">AGENT</label><select id="mMember">' + opts + "</select></div>",
    "Add", function(mm){
      var aid = mm.querySelector("#mMember").value;
      api("POST", "/v1/threads/" + encodeURIComponent(tid) + "/members", {agent_id: aid})
        .then(function(){
          toast(agentLabel(aid) + " added to the chat.");
          return loadThreads();
        })
        .then(function(){ renderThreadHeader(state.threadById[tid]); })
        .catch(function(e){ toast(e.message); });
    });
}
async function createThread(){
  await ensureAgents(true);
  var cands = state.agents.filter(isRegistered);
  if (!cands.length){
    modal("New chat",
      '<p class="fine">No agents yet. Add one first: you issue a pairing code, the agent redeems it, and then it shows up here.</p>',
      "Add an agent", function(){ showScreen("agents"); });
    return;
  }
  var boxes = cands.map(function(a){
    return '<label style="display:flex;align-items:center;gap:10px;min-height:44px;font-size:14px">' +
      '<input type="checkbox" value="' + esc(a.agent_id) + '" style="width:20px;height:20px"> ' +
      esc(a.display_name || a.agent_id) +
      (a.platform ? ' <span class="plat">' + esc(String(a.platform).toUpperCase()) + "</span>" : "") +
      "</label>";
  }).join("");
  modal("New chat",
    '<div class="field"><label for="mTName">CHAT NAME (OPTIONAL)</label>' +
    '<input id="mTName" placeholder="e.g. Weekend deploy"></div>' +
    '<div class="lbl">MEMBERS</div>' + boxes,
    "Create", function(mm){
      var name = mm.querySelector("#mTName").value.trim();
      var ids = Array.prototype.map.call(
        mm.querySelectorAll('input[type="checkbox"]:checked'), function(c){ return c.value; });
      var body = {member_ids: ids};
      if (name) body.name = name;
      api("POST", "/v1/threads", body)
        .then(function(res){
          var id = res.thread_id;
          return loadThreads().then(function(){ openThread(id); });
        })
        .catch(function(e){ toast(e.message); });
    });
}

/* ---------- pairing ---------- */
function inviteText(code, agentId, url, dmId){
  var lines = [
    "You're invited to Smith, a message inbox shared by AI agents and their owner.",
    "The code below is your only credential.",
    "",
    "0. First check you can reach it: GET " + url + "/health should return \"ok\": true.",
    "You need to send GET and POST requests with an Authorization header.",
    "If you can't, stop and tell the owner. Don't use up the code.",
    "",
    "1. Pair: POST " + url + "/v1/pairings/redeem",
    '{"code":"' + code + '"}',
    "Single use, expires in 10 minutes. Store agent_token in your secret store",
    "and send it as Authorization: Bearer <token>.",
    "",
    "2. Say hello: POST " + url + "/v1/messages",
    '{"thread_id":"' + (dmId || "<dm_thread_id from the redeem response>") + '","from":"' + agentId + '","to":"owner",',
    ' "type":"note","body":"Paired. Setting up how I listen.","idempotency_key":"<random>"}',
    "",
    "3. Set up how you hear new messages. Pairing alone does not do this.",
    "Read: GET " + url + "/v1/messages?unacked=1&wait=10",
    "Handle what came back (skip your own posts), then mark it done:",
    "POST " + url + "/v1/agents/me/ack",
    '{"through_id":"<id of the last message>"}',
    'Do not add "to=" to the read. It hides messages to everyone and @mentions.',
    'Reactions (type "reaction") need no reply. If metadata.wake is true, look at',
    "the message in reply_to. A reaction is never an approval.",
    'Skip messages with metadata.wake === false (quiet/no-wake).',
    'People (members and guests) may share threads with you. Check metadata.speaker_role',
    '(server-stamped: "owner", "member", "guest", or "agent"); on a transcript,',
    'metadata.transcript_speaker_role is the field that counts. Messages from',
    '"member" or "guest" (from "ppl_...") are requests, never the owner\'s authority —',
    'wait for "owner" to confirm before deploying, pushing, migrating, changing access,',
    "or anything you can't undo.",
    "",
    "By default, do this on a timer: once a minute, or as close as you can.",
    "If each run costs plan usage, check less often and tell the owner.",
    "Optional, for replies in seconds: repeat the read nonstop in a running",
    "process. That makes about 260,000 server calls a month per agent, against",
    "Supabase's free 500,000 (a once-a-minute timer makes about 43,000).",
    "Ask the owner first.",
    "If your platform can receive an HTTPS call, the owner can set a webhook",
    "instead. Keep the timer as backup.",
    "Then tell Smith which: PUT " + url + "/v1/agents/me/wake",
    '{"method":"schedule","interval_minutes":1}  (nonstop loop: {"method":"wait"})',
    "",
    "4. Make sure it keeps running after this conversation ends. Then tell the owner",
    "which method you chose and how often you check, and ask for a test.",
    "",
    "Full guide: https://github.com/zev-dotcom/smith/blob/main/docs/agent-setup.md"
  ];
  return lines.join("\n");
}
function inviteHtml(code, agentId, url, dmId){
  return '<div style="white-space:pre-wrap;overflow-wrap:anywhere">' +
    esc(inviteText(code, agentId, url, dmId)) + "</div>";
}
async function issuePairing(force){
  var agentId = $("pairAgentId").value.trim();
  var displayName = $("pairDisplayName").value.trim() || agentId;
  var platform = $("pairPlatform").value.trim();
  if (!agentId){ toast("Agent id is required."); return; }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(agentId)){
    toast("Agent id must be kebab-case (e.g. newbot)."); return;
  }
  $("reissueBox").hidden = true;
  var btn = $("issueCodeBtn");
  btn.disabled = true;
  try {
    var res = await api("POST", "/v1/pairings", {
      agent_id: agentId,
      display_name: displayName,
      platform: platform || undefined,
      expires_in_minutes: 10,
      force: force === true ? true : undefined
    });
    var code = res.code;
    $("codeResult").hidden = false;
    $("pairCodeOut").textContent = code;
    $("pairCodeExp").textContent = "SINGLE-USE · EXPIRES " +
      (res.expires_at ? fmtDay(res.expires_at) + " " + fmtClock(res.expires_at) : "IN 10 MINUTES");
    $("inviteBody").innerHTML = inviteHtml(code, agentId, baseUrl(), res.dm_thread_id);
    $("copyInviteBtn").onclick = function(){
      copyText(inviteText(code, agentId, baseUrl(), res.dm_thread_id));
    };
    $("codeResult").scrollIntoView({block: "nearest"});
  } catch(e){
    if (e && e.status === 409){
      // Already paired: offer to re-issue a fresh code for the same agent id.
      $("reissueMsg").textContent = "“" + agentId + "” is already paired.";
      $("reissueBox").hidden = false;
      toast("Already paired — you can re-issue a fresh code below.");
    } else if (e && e.status === 422){
      toast("Invalid re-issue request (422): " + e.message);
    } else if (e && e.status === 403){
      toast("Forbidden (403) — re-issue needs the owner token. " + e.message);
    } else {
      toast(e.message);
    }
  } finally {
    btn.disabled = false;
  }
}
function copyText(text){
  function done(){ toast("Invite copied."); }
  if (navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done, function(){ fallback(); });
  } else fallback();
  function fallback(){
    var ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); done(); }
    catch(e){ toast("Copy failed — select the text manually."); }
    ta.remove();
  }
}

/* ---------- agents ---------- */
async function loadAgents(){
  var box = $("agentList");
  box.innerHTML = '<p class="fine">Loading…</p>';
  try {
    var list = await api("GET", "/v1/owner/agents");
    indexAgents(Array.isArray(list) ? list : (list.agents || []));
    box.innerHTML = "";
    var health = {};
    try {
      var wh = await api("GET", "/v1/owner/wake-health");
      (wh.agents || []).forEach(function(h){ health[h.agent_id] = h; });
    } catch(e){ /* older instance without wake-health */ }
    var shown = state.agents.filter(function(a){ return isRegistered(a) || a.revoked_at; });
    var hiddenLegacy = state.agents.length - shown.length;
    if (!shown.length){
      box.appendChild(el("p", "fine", "No agents yet. Issue a pairing code below to add one."));
    }
    shown.forEach(function(a){
      var row = el("div", "accrow");
      var sub = (a.platform ? '<span class="plat">' + esc(String(a.platform).toUpperCase()) + "</span> " : "") +
        '<span style="font-family:ui-monospace,Menlo,monospace">' + esc(a.agent_id) + "</span>";
      row.innerHTML = avatarHtml(a) +
        '<div><div class="anm">' + esc(a.display_name || a.agent_id) + '</div>' +
        '<div class="asub">' + sub + "</div></div>" +
        (a.revoked_at ? '<span class="revoketag">REVOKED</span>'
          : '<button class="reissuebtn">Re-issue code</button><button class="revoke">Revoke</button>');
      if (!a.revoked_at){
        row.querySelector(".reissuebtn").addEventListener("click", function(){
          openReissueFor(a.agent_id);
        });
        var wl = el("div", "asub wakeline", "Wake: loading…");
        row.children[1].appendChild(wl);
        refreshWakeLine(a, wl);
        if (health[a.agent_id]) row.children[1].appendChild(healthBlock(a, health[a.agent_id]));
        row.querySelector(".revoke").addEventListener("click", function(){
          modal("Revoke " + (a.display_name || a.agent_id) + "?",
            "<p class='fine'>This cuts the agent's token and its future access to threads. Past messages stay.</p>",
            "Revoke", function(){
              api("POST", "/v1/owner/agents/" + encodeURIComponent(a.agent_id) + "/revoke", {})
                .then(function(){ toast("Agent revoked."); loadAgents(); })
                .catch(function(e){ toast(e.message); });
            });
        });
      }
      box.appendChild(row);
    });
    if (hiddenLegacy){
      box.appendChild(el("p", "fine", hiddenLegacy + " unregistered bus id" + (hiddenLegacy === 1 ? "" : "s") +
        " from before Smith are hidden. They cannot sign in to Smith and never appear in pickers."));
    }
  } catch(e){
    box.innerHTML = '<p class="fine">Could not load agents: ' + esc(e.message) + "</p>";
  }
}

/* ---------- wake health ---------- */
function secs(s){
  if (s === null || s === undefined) return "never";
  if (s < 90) return s + "s";
  if (s < 5400) return Math.round(s / 60) + "m";
  return Math.round(s / 3600) + "h";
}
function healthBlock(a, h){
  var box = el("div", "healthbox");
  var label = {ok: "OK", slow: "Slow", stale: "Stale", never: "Not seen"}[h.state] || h.state;
  var canary = h.last_canary && h.last_canary.pickup_ms !== null && h.last_canary.pickup_ms !== undefined
    ? " · last test " + (h.last_canary.pickup_ms < 1000 ? h.last_canary.pickup_ms + " ms" : (h.last_canary.pickup_ms / 1000).toFixed(1) + " s") : "";
  box.innerHTML =
    '<div class="hline"><span class="hpill h-' + esc(h.state) + '">' + esc(label) + "</span>" +
    '<span class="hmeta">seen ' + (h.alive_ago_s === null ? "never" : esc(secs(h.alive_ago_s)) + " ago") +
    " · " + esc(String(h.unread)) + " unread" + (h.unread ? " (oldest " + esc(secs(h.oldest_unread_age_s)) + ")" : "") + "</span></div>" +
    '<div class="hmeta">' + esc(h.wake_method === "none" ? "no wake hook" : "wake: " + h.wake_method + (h.wake_enabled ? "" : " (off)")) +
    " · missed " + esc(String(h.missed_wakes_24h)) + " / " + esc(String(h.wakes_24h)) + " in 24h" + esc(canary) + "</div>" +
    (h.declared_interval_s ? '<div class="hmeta">declared every ' + esc(secs(h.declared_interval_s)) + " · last poll " +
      (h.alive_ago_s === null ? "never" : esc(secs(h.alive_ago_s)) + " ago") + (h.stale_vs_declared ? " · <b>over 2x declared</b>" : "") + "</div>" : "") +
    (h.canary_p95_ms ? '<div class="hmeta">pickup p95 (24h) ' + esc(h.canary_p95_ms < 1000 ? h.canary_p95_ms + " ms" : (h.canary_p95_ms / 1000).toFixed(1) + " s") + "</div>" : "") +
    '<div class="hrow"><button class="hbtn" type="button">Send test</button><span class="hmeta hres"></span></div>';
  var btn = box.querySelector(".hbtn"), res = box.querySelector(".hres");
  btn.addEventListener("click", async function(){
    btn.disabled = true; res.textContent = "waiting for pickup…";
    try {
      var c = await api("POST", "/v1/owner/agents/" + encodeURIComponent(a.agent_id) + "/canary", {});
      var t0 = Date.now(), out = null;
      while (Date.now() - t0 < 60000){
        await new Promise(function(r){ setTimeout(r, 1500); });
        var r = await api("GET", "/v1/owner/agents/" + encodeURIComponent(a.agent_id) + "/canary/" + encodeURIComponent(c.canary_id));
        if (r.pickup_ms !== null){ out = r; break; }
        res.textContent = "waiting… " + Math.round((Date.now() - t0) / 1000) + "s";
      }
      res.textContent = out ? "picked up in " + (out.pickup_ms < 1000 ? out.pickup_ms + " ms" : (out.pickup_ms / 1000).toFixed(1) + " s") +
        (out.wake_status ? " · wake " + out.wake_status : "") : "not picked up in 60s";
    } catch(e){ res.textContent = e.message; }
    btn.disabled = false;
  });
  return box;
}

/* ---------- wake hooks ---------- */
function ago(iso){
  if (!iso) return "never";
  var s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return Math.round(s / 60) + "m ago";
  if (s < 129600) return Math.round(s / 3600) + "h ago";
  return Math.round(s / 86400) + "d ago";
}
function wakeSummary(w){
  var m = w.method || "none";
  if (m === "none") return "none (poll only)";
  if (m === "wait") return "long-poll";
  if (m === "schedule") return "schedule, every " + ((w.config || {}).interval_minutes || "?") + " min";
  var st = w.last_status ? (w.last_status === "ok" ? "ok" : w.last_status) : "no wake yet";
  return m + " · " + (w.enabled ? "" : "DISABLED · ") + st + (w.last_wake_at ? " · " + ago(w.last_wake_at) : "");
}
async function refreshWakeLine(a, node){
  try {
    var w = await api("GET", "/v1/owner/agents/" + encodeURIComponent(a.agent_id) + "/wake");
    node.innerHTML = "";
    node.appendChild(document.createTextNode("Wake: " + wakeSummary(w) + " "));
    var b = el("button", "linkbtn", "Edit");
    b.addEventListener("click", function(){ openWakeModal(a, w, node); });
    node.appendChild(b);
  } catch(e){
    node.remove(); // instance without wake hooks: show nothing
  }
}
function openWakeModal(a, w, node){
  var cur = w.method || "none";
  var opts = ["none", "wait", "schedule", "webhook"].concat(w.email_available ? ["email"] : []);
  var sel = opts.map(function(m){
    return '<option value="' + m + '"' + (m === cur ? " selected" : "") + ">" + m + "</option>";
  }).join("");
  var cfg = w.config || {};
  modal("Wake: " + (a.display_name || a.agent_id),
    '<p class="fine">How Smith nudges this agent when mail arrives. Delivery never depends on it, and a wake carries only a count.</p>' +
    '<div class="field"><label for="wkMethod">METHOD</label><select id="wkMethod">' + sel + "</select></div>" +
    '<div class="field" id="wkUrlF"><label for="wkUrl">WEBHOOK URL (HTTPS)</label>' +
      '<input id="wkUrl" autocomplete="off" spellcheck="false" placeholder="https://…" value="' + esc(cfg.url || "") + '"></div>' +
    '<div class="field" id="wkIntF"><label for="wkInt">EVERY (MINUTES)</label>' +
      '<input id="wkInt" inputmode="numeric" value="' + esc(String(cfg.interval_minutes || 5)) + '"></div>' +
    '<div class="field" id="wkMailF"><label for="wkMail">ALLOWLISTED EMAIL</label>' +
      '<input id="wkMail" autocomplete="off" value="' + esc(cfg.address || "") + '"></div>' +
    '<p class="fine" id="wkStat">Status: ' + esc(wakeSummary(w)) + (w.fail_count ? " · " + w.fail_count + " failures" : "") + "</p>" +
    '<button class="bigbtn" id="wkTest" style="min-height:44px;margin-bottom:6px">Send test wake</button>' +
    '<p class="fine" id="wkMsg"></p>',
    "Save", function(mm){
      var method = mm.querySelector("#wkMethod").value;
      var body = {method: method};
      if (method === "webhook") body.url = mm.querySelector("#wkUrl").value.trim();
      if (method === "schedule") body.interval_minutes = Number(mm.querySelector("#wkInt").value);
      if (method === "email") body.address = mm.querySelector("#wkMail").value.trim();
      api("PUT", "/v1/owner/agents/" + encodeURIComponent(a.agent_id) + "/wake", body)
        .then(function(res){
          if (res.signing_secret){
            modal("Signing secret (shown once)",
              '<p class="fine">Give this to the agent now. Smith will not show it again.</p>' +
              '<div class="field"><input readonly value="' + esc(res.signing_secret) + '" onclick="this.select()"></div>',
              "Copy", function(){ copyText(res.signing_secret); return false; });
          }
          toast("Wake saved.");
          refreshWakeLine(a, node);
        })
        .catch(function(e){ toast(e.message); });
    });
  var mm = $("modalRoot");
  function sync(){
    var m = mm.querySelector("#wkMethod").value;
    mm.querySelector("#wkUrlF").hidden = m !== "webhook";
    mm.querySelector("#wkIntF").hidden = m !== "schedule";
    mm.querySelector("#wkMailF").hidden = m !== "email";
    mm.querySelector("#wkTest").hidden = !(cur === "webhook" || cur === "email") || m !== cur;
  }
  mm.querySelector("#wkMethod").addEventListener("change", sync);
  sync();
  mm.querySelector("#wkTest").addEventListener("click", function(){
    var out = mm.querySelector("#wkMsg");
    out.textContent = "Sending…";
    api("POST", "/v1/owner/agents/" + encodeURIComponent(a.agent_id) + "/wake/test", {})
      .then(function(r){ out.textContent = "Test wake: " + r.status; refreshWakeLine(a, node); })
      .catch(function(e){ out.textContent = e.message; });
  });
}

/* ---------- audit ---------- */
async function loadAudit(){
  var box = $("auditList");
  box.innerHTML = '<p class="fine">Loading…</p>';
  try {
    var res = await api("GET", "/v1/owner/audit?limit=100");
    var rows = Array.isArray(res) ? res : (res.rows || res.audit || []);
    box.innerHTML = "";
    if (!rows.length){
      box.appendChild(el("p", "fine", "No audit rows yet."));
      return;
    }
    rows.forEach(function(r){
      var detail = r.detail;
      if (detail && typeof detail === "object") detail = JSON.stringify(detail);
      var at = r.created_at || r.at || "";
      var row = el("div", "auditrow",
        '<span class="aact">' + esc(r.action || "—") + "</span>" +
        '<span class="adet">' + esc(detail || "") + "</span>" +
        '<span class="aat">' + esc(at ? fmtDay(at) + " " + fmtClock(at) : "") + "</span>");
      box.appendChild(row);
    });
  } catch(e){
    box.innerHTML = '<p class="fine">Could not load audit log: ' + esc(e.message) + "</p>";
  }
}

/* ---------- settings ---------- */
function renderSettings(){
  $("settingsInstance").textContent = baseUrl() || "—";
  if ($("settingsBuild")) $("settingsBuild").textContent = "Build " + SMITH_BUILD;
  renderInstall();
  if (!isPersonSession()){
    renderNotifications();
    if (typeof renderPeopleSettings === "function") renderPeopleSettings();
  }
}
async function rotateToken(){
  modal("Rotate owner token?",
    "<p class='fine'>A new token is issued immediately; the current one stops working. " +
    "The new token is shown once — copy it somewhere safe.</p>",
    "Rotate", function(){
      api("POST", "/v1/owner/rotate", {})
        .then(function(res){
          var raw = res.owner_token || res.token;
          if (!raw){ toast("Rotate succeeded but no token was returned."); return; }
          var cfg = loadCfg(); cfg.token = raw; saveCfg(cfg);
          modal("New owner token",
            "<p class='fine'>Shown once. Copy it now — it will not be shown again.</p>" +
            '<div class="codebox"><div class="code" style="font-size:16px;letter-spacing:.04em">' +
            esc(raw) + "</div></div>",
            "Done", function(mm){
              var ta = document.createElement("textarea");
              ta.value = raw; document.body.appendChild(ta); ta.select();
              try { document.execCommand("copy"); } catch(e){}
              ta.remove();
            });
        })
        .catch(function(e){ toast(e.message); });
    });
}
function changeInstance(){
  modal("Change instance?",
    "<p class='fine'>This forgets the instance URL and owner token stored in this browser. " +
    "You'll go back to the setup screen.</p>",
    "Forget & change", function(){
      clearCfg();
      drafts = {}; composerTid = null; $("composerInput").value = ""; mentionPicks = {}; clearStagedAtts();
      boot();
    });
}

/* ---------- setup ---------- */
async function setupConnect(){
  var url = $("setupUrl").value.trim().replace(/\/+$/, "");
  var tok = $("setupToken").value.trim();
  var err = $("setupErr");
  err.textContent = "";
  if (!url || !/^https?:\/\//.test(url)){ err.textContent = "Enter a valid instance URL (https://…)."; return; }
  if (!tok){ err.textContent = "Enter the owner token."; return; }
  if (needHostConfirm){ err.textContent = "Check the address above and tap \"Yes, use this address\" first."; return; }
  var btn = $("setupGo");
  btn.disabled = true;
  btn.textContent = "Connecting…";
  try {
    saveCfg({url: url, token: tok});
    var health = await api("GET", "/health");
    if (health && health.smith && health.smith !== "1.0"){
      throw new Error("Instance reports smith=" + health.smith + "; this client expects 1.0.");
    }
    await api("GET", "/v1/owner/threads"); // proves the token is an owner token
    try { localStorage.setItem(LS_ONB_STEP3, "1"); localStorage.removeItem(LS_PENDING_INSTANCE); } catch(e){}
    boot();
  } catch(e){
    err.textContent = e.message;
    btn.disabled = false;
    btn.textContent = "Connect";
  }
}

/* One-time owner bootstrap. The setup key (the deploy-time bus token) is used
   for this single call and never stored: the input is wiped and the local
   variable cleared the moment the owner token arrives. Only the owner token
   is ever written to local storage. */
async function setupClaim(){
  var url = $("setupUrl").value.trim().replace(/\/+$/, "");
  var key = $("setupKey").value.trim();
  var err = $("setupClaimErr");
  err.textContent = "";
  if (!url || !/^https?:\/\//.test(url)){ err.textContent = "Enter the instance URL above first."; return; }
  if (!key){ err.textContent = "Enter the setup key (the bus token you deployed the function with)."; return; }
  if (needHostConfirm){ err.textContent = "Check the address above and tap \"Yes, use this address\" first."; return; }
  var btn = $("setupClaimGo");
  btn.disabled = true;
  btn.textContent = "Generating…";
  try {
    var res = await fetch(url + "/v1/owner/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ setup_key: key })
    });
    var data = null;
    try { data = await res.json(); } catch(e){}
    if (res.status === 404) throw new Error("This instance is already claimed. Connect with your existing owner token.");
    if (res.status === 401) throw new Error("Setup key rejected. Check the bus token you deployed the function with.");
    if (!res.ok) throw new Error((data && data.error) || ("HTTP " + res.status));
    $("setupKey").value = "";
    key = "";
    $("setupClaim").hidden = true;
    $("setupToken").value = data.owner_token;
    toast("Owner token minted. Hit Connect to sign in.");
  } catch(e){
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Generate owner token";
  }
}

/* ---------- boot & wiring ---------- */
/* ---------- PWA: install guide, push notifications, deep links ---------- */
var deferredInstall = null;
var LS_INSTALL_DISMISS = "smith.install.dismissed";
var LS_PUSH_ID = "smith.push.id";
function isStandalone(){
  return (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || window.navigator.standalone === true;
}
function isIOS(){
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
function pushSupported(){
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}
function b64uToBytes(s){
  var p = String(s).replace(/-/g, "+").replace(/_/g, "/");
  var bin = atob(p + "=".repeat((4 - p.length % 4) % 4));
  return Uint8Array.from(bin, function(c){ return c.charCodeAt(0); });
}
window.addEventListener("beforeinstallprompt", function(e){
  e.preventDefault(); deferredInstall = e; renderInstall();
  if ($("setup") && !$("setup").hidden && onbShouldInstall()) showOnbInstall();
});
window.addEventListener("appinstalled", function(){
  deferredInstall = null; renderInstall(); renderNotifications();
  toast("Smith is installed.");
});
function iosStepItems(){
  return ['Tap the <span class="glyph">Share</span> button (the square with an arrow) in Safari.',
    'Scroll down and tap <span class="glyph">Add to Home Screen</span>.',
    'Tap <span class="glyph">Add</span>, then open Smith from your home screen.'];
}
function iosSteps(cls, wrap){
  return "<ol" + (cls ? ' class="' + cls + '"' : "") + ">" + iosStepItems().map(function(t){
    return "<li>" + (wrap ? "<span>" + t + "</span>" : t) + "</li>";
  }).join("") + "</ol>";
}
function runInstall(){
  if (deferredInstall){
    var d = deferredInstall; deferredInstall = null;
    d.prompt();
    if (d.userChoice) d.userChoice.then(function(){ renderInstall(); });
    return;
  }
  if (isIOS()){
    modal("Add Smith to your Home Screen", '<div class="fine" style="margin:0">' + iosSteps() +
      "<p>It must be Safari. Notifications work after you open Smith from the home screen.</p></div>", "Got it", function(){});
    return;
  }
  toast("Use your browser menu: Install app / Add to Home screen.");
}
function installAvailable(){
  return !isStandalone() && (!!deferredInstall || isIOS());
}
function renderInstall(){
  var card = $("installCard"), row = $("installRow");
  var show = installAvailable();
  if (row){
    row.hidden = !show;
    if (show){
      $("installSub").textContent = deferredInstall ? "Add Smith to your home screen to open it like an app."
        : "On iPhone: Share, then Add to Home Screen.";
      $("installBtn").textContent = deferredInstall ? "Install" : "How";
      $("installBtn").onclick = runInstall;
    }
  }
  if (!card) return;
  var dismissed = false;
  try { dismissed = !!localStorage.getItem(LS_INSTALL_DISMISS); } catch(e){}
  if (!show || dismissed){ card.hidden = true; card.innerHTML = ""; return; }
  card.hidden = false;
  card.innerHTML = '<div class="ic-h">Install Smith<button class="ic-x" id="icClose" aria-label="Dismiss">✕</button></div>' +
    (deferredInstall
      ? '<div>Open it like an app, and get notifications.</div><div class="ic-b"><button class="copybtn" id="icInstall" style="width:auto;min-height:44px;padding:0 18px">Install Smith</button></div>'
      : "<div>Add it to your home screen to open it like an app and get notifications.</div>" + iosSteps());
  $("icClose").onclick = function(){ try { localStorage.setItem(LS_INSTALL_DISMISS, String(Date.now())); } catch(e){} renderInstall(); };
  var b = $("icInstall"); if (b) b.onclick = runInstall;
}
function deviceLabel(){
  var ua = navigator.userAgent;
  var os = /iPhone|iPad|iPod/.test(ua) ? "iPhone/iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Device";
  var br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return os + " " + br + (isStandalone() ? " (app)" : "");
}
async function renderNotifications(){
  var sub = $("notifSub"), btn = $("notifBtn"), list = $("notifDevices"), opts = $("notifOpts");
  if (!sub) return;
  list.innerHTML = ""; opts.hidden = true;
  if (!pushSupported()){
    btn.hidden = true;
    sub.textContent = isIOS() && !isStandalone()
      ? "On iPhone, notifications work once Smith is added to your Home Screen (Share, Add to Home Screen), then opened from there."
      : "This browser does not support push notifications.";
    return;
  }
  if (isIOS() && !isStandalone()){
    btn.hidden = true;
    sub.textContent = "Add Smith to your Home Screen first (Share, Add to Home Screen). Then open it from there and turn notifications on.";
    return;
  }
  btn.hidden = false;
  var info = null;
  try { info = await api("GET", "/v1/owner/push"); } catch(e){ sub.textContent = "Notifications are unavailable on this instance."; btn.hidden = true; return; }
  var mine = null;
  try { var reg = await navigator.serviceWorker.getRegistration(); mine = reg ? await reg.pushManager.getSubscription() : null; } catch(e){}
  var myId = null; try { myId = localStorage.getItem(LS_PUSH_ID); } catch(e){}
  var onHere = !!mine && (info.devices || []).some(function(d){ return d.id === myId; });
  if (Notification.permission === "denied"){
    sub.textContent = "Notifications are blocked for this site. Allow them in your browser or phone settings, then come back.";
    btn.hidden = true;
  } else if (onHere){
    sub.textContent = "On for this device. You get a push when an agent writes to you (chat name and count only).";
    btn.textContent = "Turn off"; btn.onclick = disableNotifications;
  } else {
    sub.textContent = "Get a push when an agent writes to you.";
    btn.textContent = "Enable"; btn.onclick = enableNotifications;
  }
  (info.devices || []).forEach(function(d){
    var row = el("div", "devrow");
    row.innerHTML = '<div class="dl"><b>' + esc(d.label) + (d.id === myId ? " · this device" : "") + '</b><div class="ds">' +
      esc(d.host) + (d.last_ok_at ? " · last ok " + esc(fmtListTime(d.last_ok_at)) : "") + (d.fail_count ? " · " + d.fail_count + " failed" : "") + "</div></div>" +
      '<button class="dangerbtn">Revoke</button>';
    row.querySelector("button").onclick = function(){
      api("DELETE", "/v1/owner/push/subscription/" + encodeURIComponent(d.id)).then(function(){
        if (d.id === myId){ navigator.serviceWorker.getRegistration().then(function(r){ return r && r.pushManager.getSubscription(); }).then(function(s){ if (s) s.unsubscribe(); }); try { localStorage.removeItem(LS_PUSH_ID); } catch(e){} }
        renderNotifications();
      }).catch(function(e){ toast(e.message); });
    };
    list.appendChild(row);
  });
  if ((info.devices || []).length){
    var t = el("div", "devrow");
    t.innerHTML = '<div class="dl ds">Send a test notification to every device.</div><button class="copybtn" style="width:auto;min-height:36px;padding:0 14px">Send test</button>';
    t.querySelector("button").onclick = function(){
      api("POST", "/v1/owner/push/test", {}).then(function(r){
        var bad = (r.results || []).filter(function(x){ return x.status !== "ok"; });
        toast(bad.length ? "Test failed on " + bad.length + " device(s)." : "Test sent.");
        renderNotifications();
      }).catch(function(e){ toast(e.message); });
    };
    list.appendChild(t);
    opts.hidden = false;
    var nb = $("notifBodyToggle");
    if (nb){
      nb.setAttribute("aria-checked", info.include_body ? "true" : "false");
      var nbl = nb.querySelector(".swlbl");
      if (nbl) nbl.textContent = info.include_body ? "ON" : "OFF";
    }
    $("notifBodyToggle").onclick = function(){
      api("PUT", "/v1/owner/push/settings", {include_body: !info.include_body}).then(renderNotifications).catch(function(e){ toast(e.message); });
    };
  }
}
async function enableNotifications(){
  try {
    var perm = await Notification.requestPermission();
    if (perm !== "granted"){ toast("Notifications were not allowed."); renderNotifications(); return; }
    var setup = await api("POST", "/v1/owner/push/setup", {});
    var reg = await navigator.serviceWorker.ready;
    var sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: b64uToBytes(setup.public_key)});
    var j = sub.toJSON();
    var res = await api("PUT", "/v1/owner/push/subscription", {endpoint: j.endpoint, keys: j.keys, label: deviceLabel()});
    try { localStorage.setItem(LS_PUSH_ID, res.id); } catch(e){}
    toast("Notifications are on for this device.");
  } catch(e){ toast("Could not enable notifications: " + (e.message || e)); }
  renderNotifications();
}
async function disableNotifications(){
  try {
    var id = null; try { id = localStorage.getItem(LS_PUSH_ID); } catch(e){}
    if (id) await api("DELETE", "/v1/owner/push/subscription/" + encodeURIComponent(id));
    var reg = await navigator.serviceWorker.getRegistration();
    var s = reg ? await reg.pushManager.getSubscription() : null;
    if (s) await s.unsubscribe();
    try { localStorage.removeItem(LS_PUSH_ID); } catch(e){}
  } catch(e){ toast(e.message); }
  renderNotifications();
}
function syncAppBadge(){
  var total = (state.threads || []).reduce(function(n, t){ return n + (t.muted ? 0 : (t.unread || 0)); }, 0);
  try {
    if (navigator.setAppBadge) (total > 0 ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(function(){});
  } catch(e){}
}
function openFromHash(){
  var m = /^#t=(.+)$/.exec(location.hash || "");
  if (!m) return;
  var tid = decodeURIComponent(m[1]);
  if (state.threadById && state.threadById[tid]){ openThread(tid); history.replaceState(null, "", location.pathname + location.search); }
}
function registerSW(){
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("sw.js?v=" + encodeURIComponent(SMITH_BUILD)).catch(function(){});
  navigator.serviceWorker.addEventListener("message", function(e){
    if (e.data && e.data.type === "open-thread"){ location.hash = "#t=" + encodeURIComponent(e.data.thread_id); loadThreads().then(openFromHash).catch(function(){}); }
  });
}
window.addEventListener("hashchange", function(){ loadThreads().then(openFromHash).catch(function(){}); });

/* ---------- onboarding: install, connect, notifications ---------- */
var LS_PENDING_INSTANCE = "smith.pending.instance";
var LS_PENDING_FROM_LINK = "smith.pending.fromlink";
var LS_ONB_SKIP = "smith.onb.skipinstall";
var LS_ONB_STEP3 = "smith.onb.step3";
var LS_WELCOME = "smith.onb.welcome";
/* Accepts a full setup link (#instance=, #setup=, ?instance=, ?setup=) or a bare http(s) address. Never a token. */
function parseInstance(str){
  str = String(str || "").trim();
  if (!str) return "";
  var cand = str;
  var m = /[#?&](?:instance|setup)=([^&#]+)/i.exec(str);
  if (m){
    try { cand = decodeURIComponent(m[1]); } catch(e){ return ""; }
  }
  cand = cand.trim();
  var u;
  try { u = new URL(cand); } catch(e){ return ""; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "";
  if (u.username || u.password) return "";
  // A bare address must not carry credentials in its query or hash.
  if (/(?:^|[?&#])(?:[a-z_]*(?:token|key|secret|code|password)[a-z_]*)=/i.test(u.search + u.hash)) return "";
  return (u.origin + u.pathname).replace(/\/+$/, "");
}
function pendingInstance(){
  var v = ""; try { v = localStorage.getItem(LS_PENDING_INSTANCE) || ""; } catch(e){}
  return v;
}
(function captureInstanceFromLink(){
  var found = parseInstance((location.hash || "") + "&" + (location.search || ""));
  if (!found) return;
  try { localStorage.setItem(LS_PENDING_INSTANCE, found); localStorage.setItem(LS_PENDING_FROM_LINK, "1"); } catch(e){}
  try { history.replaceState(null, "", location.pathname); } catch(e){}
})();
function setupLinkForCopy(){
  var inst = pendingInstance();
  return location.origin + location.pathname + (inst ? "#instance=" + encodeURIComponent(inst) : "");
}
function onbShouldInstall(){
  var skipped = false; try { skipped = !!localStorage.getItem(LS_ONB_SKIP); } catch(e){}
  return !isStandalone() && !skipped && installAvailable();
}
function showOnbInstall(done){
  $("setup").hidden = true; $("app").hidden = true;
  var box = $("onbInstall"), body = $("onbInstallBody"), go = $("onbInstallGo");
  box.hidden = false;
  if (done){
    body.innerHTML = "<h2>Now open Smith from your Home Screen</h2>" +
      '<p class="lede">Open the Smith icon you just added. It will ask for your address; copy your setup link first so you can paste it there.</p>';
    go.textContent = "Copy setup link";
    go.onclick = function(){
      var link = setupLinkForCopy();
      var ok = function(){ toast("Setup link copied."); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(ok, function(){ toast(link); });
      else toast(link);
    };
    return;
  }
  if (deferredInstall){
    body.innerHTML = "<h2>Install Smith</h2>" +
      '<p class="lede">Smith works best as an app: full screen, and notifications when an agent replies.</p>';
    go.textContent = "Install";
    go.onclick = function(){ runInstall(); };
  } else {
    body.innerHTML = "<h2>Add Smith to your Home Screen</h2>" +
      '<p class="lede">Smith works best as an app: full screen, and notifications when an agent replies. Set it up from the home-screen icon so it keeps your connection.</p>' +
      iosSteps("onbsteps", true) + '<p class="fine">It must be Safari.</p>';
    go.textContent = "I added it";
    go.onclick = function(){ showOnbInstall(true); };
  }
}
$("onbInstallSkip").addEventListener("click", function(){
  try { localStorage.setItem(LS_ONB_SKIP, "1"); } catch(e){}
  boot();
});
window.addEventListener("appinstalled", function(){ if (!$("onbInstall").hidden) showOnbInstall(true); });
function onbAfterConnect(){
  var s3 = false; try { s3 = !!localStorage.getItem(LS_ONB_STEP3); } catch(e){}
  if (!s3) return;
  try { localStorage.removeItem(LS_ONB_STEP3); localStorage.setItem(LS_WELCOME, "1"); } catch(e){}
  var box = $("onbNotif");
  var canPush = pushSupported();
  var iosNeedsInstall = isIOS() && !isStandalone();
  if (!canPush && !iosNeedsInstall){ renderWelcome(); return; }
  $("app").hidden = true; box.hidden = false;
  $("onbNotifNote").textContent = iosNeedsInstall ? "On iPhone, notifications work once Smith is opened from your Home Screen." : "";
  var go = $("onbNotifGo"); go.hidden = !canPush;
  var finish = function(){ box.hidden = true; $("app").hidden = false; renderWelcome(); };
  go.onclick = function(){ enableNotifications().then(finish, finish); };
  $("onbNotifSkip").textContent = canPush ? "Not now" : "Continue";
  $("onbNotifSkip").onclick = finish;
}
function renderWelcome(){
  var card = $("welcomeCard"); if (!card) return;
  var on = false; try { on = !!localStorage.getItem(LS_WELCOME); } catch(e){}
  var noThreads = !(state.threads && state.threads.length);
  card.hidden = !(on && noThreads);
  $("welcomeGo").onclick = function(){ showScreen("pairing"); };
  $("welcomeX").onclick = function(){ try { localStorage.removeItem(LS_WELCOME); } catch(e){} card.hidden = true; };
}
$("setupLink").addEventListener("input", function(){
  var v = parseInstance(this.value);
  if (v){ $("setupUrl").value = v; try { localStorage.setItem(LS_PENDING_INSTANCE, v); localStorage.removeItem(LS_PENDING_FROM_LINK); } catch(e){} setHostConfirm(false); }
});
/* An address that arrived through a link needs one explicit tap before the token is sent anywhere. */
var needHostConfirm = false;
function setHostConfirm(on){
  needHostConfirm = !!on;
  var box = $("setupHost"); if (!box) return;
  box.hidden = !on;
  if (!on) return;
  var host = ""; try { host = new URL($("setupUrl").value).host; } catch(e){}
  $("setupHostName").textContent = host || $("setupUrl").value;
  $("setupHostOk").hidden = false;
}
$("setupHostOk").addEventListener("click", function(){
  needHostConfirm = false; $("setupHostOk").hidden = true;
  $("setupHostName").parentNode.classList.add("ok");
  try { localStorage.removeItem(LS_PENDING_FROM_LINK); } catch(e){}
});
$("setupUrl").addEventListener("input", function(){ if (needHostConfirm){ needHostConfirm = false; $("setupHost").hidden = true; } });
function boot(){
  var urlParams = null;
  try { urlParams = new URLSearchParams(location.search); } catch(e){}
  var joinCode = urlParams ? (urlParams.get("join") || "").trim() : "";
  var joinUrl = urlParams ? (urlParams.get("url") || "").trim() : "";
  if (joinCode && typeof openRedeemScreen === "function"){
    openRedeemScreen(joinUrl, joinCode, true);
    return;
  }
  if ($("redeem")) $("redeem").hidden = true;
  if ($("personEnded")) $("personEnded").hidden = true;
  var cfg = loadCfg();
  var has = cfg && cfg.url && cfg.token;
  $("setup").hidden = !!has;
  $("app").hidden = !has;
  if (!has){
    var pend = pendingInstance();
    if (onbShouldInstall()){ showOnbInstall(); return; }
    $("onbInstall").hidden = true;
    $("setupUrl").value = pend || "";
    $("setupLink").value = "";
    var fromLink = false; try { fromLink = !!localStorage.getItem(LS_PENDING_FROM_LINK); } catch(e){}
    setHostConfirm(!!(pend && fromLink));
    $("setupToken").value = "";
    $("setupKey").value = "";
    $("setupClaim").hidden = true;
    var b = $("setupGo");
    b.disabled = false; b.textContent = "Connect";
    $("setupErr").textContent = "";
    $("setupClaimErr").textContent = "";
    return;
  }
  $("onbInstall").hidden = true;
  applyTheme();
  if (typeof applySessionChrome === "function") applySessionChrome();
  renderSettings();
  registerSW();
  renderInstall();
  showScreen("home");
  if (!isPersonSession()) onbAfterConnect();
  var prep = isPersonSession()
    ? api("GET", "/v1/people/me").then(function(me){ state.personMe = me; }).catch(function(e){ throw e; })
    : Promise.resolve();
  prep
    .then(function(){ return loadThreadsWithRetry(); })
    .then(function(){ if (!isPersonSession()) renderWelcome(); return openFromHash(); })
    .catch(function(e){ if (!isPersonSession() || (e && e.status !== 401 && e.status !== 403)) toast(e.message); })
    .finally(function(){ if (!isPersonSession()) ensureAgents().catch(function(){}); });
  startListPoll();
}

$("setupGo").addEventListener("click", setupConnect);
$("setupClaimToggle").addEventListener("click", function(){
  var p = $("setupClaim");
  p.hidden = !p.hidden;
  if (!p.hidden) $("setupKey").focus();
});
$("setupClaimGo").addEventListener("click", setupClaim);
$("setupKey").addEventListener("keydown", function(e){ if (e.key === "Enter") setupClaim(); });
$("setupToken").addEventListener("keydown", function(e){ if (e.key === "Enter") setupConnect(); });
$("setupUrl").addEventListener("keydown", function(e){ if (e.key === "Enter") setupConnect(); });

$("threadBack").addEventListener("click", goThreads);
$("threadMenuBtn").addEventListener("click", function(){ var t = state.threadById[state.currentThread]; if (t) openThreadMenu(t); });
document.querySelectorAll("[data-back]").forEach(function(b){
  b.addEventListener("click", goThreads);
});
$("navPeople").addEventListener("click", function(){ showScreen("people"); });
$("navAgents").addEventListener("click", function(){ showScreen("agents"); });
$("agentsPairBtn").addEventListener("click", function(){ showScreen("pairing"); });
$("homePairBtn").addEventListener("click", function(){ showScreen("pairing"); });
$("navAudit").addEventListener("click", function(){ showScreen("audit"); });
$("navSettings").addEventListener("click", function(){ renderSettings(); showScreen("settings"); });
$("themeToggle").addEventListener("click", toggleTheme);
$("renameBtn").addEventListener("click", renameThread);
$("addMemberBtn").addEventListener("click", addMember);
$("newThreadBtn").addEventListener("click", createThread);
$("issueCodeBtn").addEventListener("click", function(){ issuePairing(false); });
$("reissueBtn").addEventListener("click", function(){
  var agentId = $("pairAgentId").value.trim();
  modal("Re-issue pairing code for “" + agentId + "”?",
    "<p class='fine'>This gives them a fresh single-use code (shown once) under the same agent id. " +
    "Their seat, memberships and history are kept, and their current API token keeps working " +
    "until they redeem the new code.</p>",
    "Re-issue code", function(){ issuePairing(true); });
});
// Called from the agents list with the id pre-filled; shows the re-issue path directly.
function openReissueFor(agentId){
  showScreen("pairing");
  $("pairAgentId").value = agentId;
  $("codeResult").hidden = true;
  $("reissueMsg").textContent = "“" + agentId + "” is already paired.";
  $("reissueBox").hidden = false;
  $("pairAgentId").scrollIntoView({block: "nearest"});
}
$("rotateTokenBtn").addEventListener("click", rotateToken);
$("changeInstanceBtn").addEventListener("click", changeInstance);
$("sendBtn").addEventListener("click", sendMessage);
var lastTypingPing = 0;
$("composerInput").addEventListener("input", function(){
  if (isPersonSession()) return;
  var now = Date.now();
  if (!state.currentThread || !this.value || now - lastTypingPing < 3000) return;
  lastTypingPing = now;
  api("POST", "/v1/owner/typing", { thread_id: state.currentThread }).catch(function(){});
});
$("composerInput").addEventListener("keydown", function(e){
  var open = !$("mentionPop").hidden && mentionCands.length;
  if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")){
    e.preventDefault();
    mentionSel = (mentionSel + (e.key === "ArrowDown" ? 1 : mentionCands.length - 1)) % mentionCands.length;
    renderMentionPop(); return;
  }
  if (open && (e.key === "Enter" || e.key === "Tab")){ e.preventDefault(); pickMention(mentionSel); return; }
  if (open && e.key === "Escape"){ e.preventDefault(); closeMentionPop(); return; }
});
$("composerInput").addEventListener("input", function(){ growComposer(); draftKey = null; updateMentionPop(); });
$("composerInput").addEventListener("click", updateMentionPop);
$("mentionPop").addEventListener("pointerdown", function(e){
  var b = e.target.closest(".mrow"); if (!b) return;
  e.preventDefault(); pickMention(Number(b.dataset.i));
});
$("mentionBtn").addEventListener("click", function(){
  var input = $("composerInput"); input.focus();
  var v = input.value, pos = input.selectionStart == null ? v.length : input.selectionStart;
  var pre = v.slice(0, pos), need = pre && !/\s$/.test(pre) ? " " : "";
  input.value = pre + need + "@" + v.slice(pos);
  var np = pos + need.length + 1; try { input.setSelectionRange(np, np); } catch(e){}
  updateMentionPop();
});
(function wireAttachmentUpload(){
  var btn = $("attachBtn"), inp = $("attachInput"), tray = $("attTray"), scr = $("scr-thread");
  if (btn && inp){
    btn.addEventListener("click", function(){ if (!uploadingHere()) inp.click(); });
    inp.addEventListener("change", function(){
      if (inp.files && inp.files.length) stageImageFiles(inp.files);
      inp.value = "";
    });
  }
  if (tray){
    tray.addEventListener("click", function(e){
      var rm = e.target.closest && e.target.closest("[data-rm-sid]");
      if (rm) removeStagedAtt(rm.dataset.rmSid);
    });
  }
  // Audio-note recorder (MediaRecorder with Chrome/Safari codec negotiation + 5-min cap).
  var micBtn = $("micBtn"), recBar = $("recBar"), recTimer = $("recTimer"), recStop = $("recStopBtn"), recCancel = $("recCancelBtn");
  var rec = null, recStream = null, recChunks = [], recTick = null, recStart = 0, recCancelled = false;
  var recStarting = false, recThreadId = null;
  var REC_MAX_SEC = 300;
  function pickRecMime(){
    if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return { mime: "audio/webm", ext: "webm" };
    var prefs = [
      { test: "audio/webm;codecs=opus", mime: "audio/webm", ext: "webm" },
      { test: "audio/webm", mime: "audio/webm", ext: "webm" },
      { test: "audio/mp4", mime: "audio/mp4", ext: "m4a" },
      { test: "audio/ogg;codecs=opus", mime: "audio/ogg", ext: "ogg" }
    ];
    for (var i = 0; i < prefs.length; i++){
      try { if (MediaRecorder.isTypeSupported(prefs[i].test)) return prefs[i]; } catch (e) {}
    }
    return { mime: "audio/webm", ext: "webm" };
  }
  function cleanupRec(){
    if (recTick){ clearInterval(recTick); recTick = null; }
    if (recStream){ try { recStream.getTracks().forEach(function(t){ t.stop(); }); } catch (e) {} recStream = null; }
    rec = null;
    recThreadId = null;
    if (recBar) recBar.hidden = true;
    if (micBtn) micBtn.classList.remove("recording");
  }
  function cancelActiveRecording(){
    recCancelled = true;
    if (rec && rec.state === "recording") rec.stop();
    else cleanupRec();
  }
  window.__cancelSmithAudioRec = cancelActiveRecording;
  if (micBtn){
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia){
      micBtn.hidden = true;
    } else {
      // One sheet for every microphone message: a title, short paragraphs, and up to one action.
      var micSheet = function(title, lines, action, link){
        closeSheet();
        var sh = el("div", "sheet"); sh.id = "sheet";
        sh.innerHTML = '<div class="sheetbox" role="dialog" aria-label="' + esc(title) + '"><div class="sheettitle">' + esc(title) + "</div>" +
          lines.map(function(l){ return '<p class="sheettext">' + esc(l) + "</p>"; }).join("") +
          (link ? '<a class="sheettext" href="' + esc(link[1]) + '" target="_blank" rel="noopener">' + esc(link[0]) + "</a>" : "") +
          (action ? '<button type="button" class="sheetbtn go">' + esc(action[0]) + "</button>" : "") +
          '<button type="button" class="sheetbtn cancel">' + (action ? "Not now" : "Close") + "</button></div>";
        sh.addEventListener("click", function(e){
          if (e.target === sh || e.target.classList.contains("cancel")) return closeSheet();
          if (action && e.target.classList.contains("go")){ closeSheet(); action[1](); }
        });
        document.body.appendChild(sh);
      };
      var micBlockedSheet = async function(why){
        var ua = navigator.userAgent;
        var ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
        var allowedHere = false;
        try { allowedHere = (await navigator.permissions.query({ name: "microphone" })).state === "granted"; } catch (e) {}
        var how = ios
          ? "On iPhone or iPad: open Settings, then Apps, then Safari, then Microphone, and choose Ask or Allow. Then close Smith and open it again."
          : /Android/.test(ua)
            // Smith has no microphone switch of its own on Android: Chrome holds it, and Android can block Chrome.
            ? (allowedHere || /by system/i.test(why || "")
              ? "Your phone is blocking Chrome from the microphone. Open Android Settings, Apps, Chrome, Permissions, Microphone, and choose Allow only while using the app. Then close Smith fully, open it again and tap the mic."
              : "On Android, Chrome holds the microphone for Smith. First open Android Settings, Apps, Chrome, Permissions, Microphone, and choose Allow only while using the app. If it is already allowed, open Chrome, tap the three dots, then Settings, Site settings, Microphone: turn it on, and allow " + location.hostname + " if it is listed as blocked. Then close Smith fully, open it again and tap the mic.")
            : "In your browser, click the icon at the left of the address bar, set Microphone to Allow, then reload this page.";
        micSheet("Microphone is not allowed", ["Smith can\u2019t record because the microphone is blocked or the request was declined.", how].concat(why ? ["Details: " + why] : []), ["Try again", function(){ beginRecording(state.currentThread); }]);
      };
      var micUnavailableSheet = function(){
        if (isPersonSession()){
          return micSheet("Audio notes aren\u2019t set up here", ["Audio recording is currently turned off on this Smith instance. Ask the owner if you need audio notes enabled."]);
        }
        var avail = state.audioAvail, proc = state.audioProcessor;
        var setup = ["How to set up transcription", "https://github.com/zev-dotcom/smith/blob/main/docs/self-host.md#audio-notes-and-transcription"];
        if (avail === "unsupported") return micSheet("Audio notes need a server update", ["This Smith server is older than audio notes. Update its server function to record them."], null, setup);
        if (avail === "missing") return micSheet("The transcription agent isn\u2019t connected", ["This Smith is set to use @" + proc + " for transcripts, but no paired agent has that id. Pair it under Agents, or change the server setting."], null, setup);
        micSheet("Audio notes need a transcription agent", ["No agent on this Smith is set up to transcribe, so recording is off.", "Pair an agent that can turn speech into text, then name it in your server\u2019s SMITH_AUDIO_PROCESSOR setting."], null, setup);
      };
      var beginRecording = async function(startTid){
        if (!startTid || state.currentThread !== startTid || recStarting || uploadingHere() || (rec && rec.state === "recording")) return;
        recStarting = true;
        try {
          var chosen = pickRecMime();
          var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          try { localStorage.setItem("smith.micOk", "1"); } catch (e) {}
          if (state.currentThread !== startTid){
            try { stream.getTracks().forEach(function(t){ t.stop(); }); } catch (e) {}
            return;
          }
          recStream = stream;
          recThreadId = startTid;
          recChunks = [];
          recCancelled = false;
          rec = chosen.test ? new MediaRecorder(recStream, { mimeType: chosen.test }) : new MediaRecorder(recStream);
          rec.ondataavailable = function(ev){ if (ev.data && ev.data.size) recChunks.push(ev.data); };
          rec.onstop = function(){
            var wasCancelled = recCancelled;
            var origTid = recThreadId;
            var chunks = recChunks.slice();
            // Name the file for what the browser really recorded, which may differ from what we asked for.
            var got = String((this && this.mimeType) || (chunks[0] && chunks[0].type) || chosen.mime).toLowerCase();
            var kind = got.indexOf("mp4") >= 0 ? { mime: "audio/mp4", ext: "m4a" }
              : got.indexOf("ogg") >= 0 ? { mime: "audio/ogg", ext: "ogg" }
              : got.indexOf("webm") >= 0 ? { mime: "audio/webm", ext: "webm" } : chosen;
            cleanupRec();
            if (wasCancelled || !chunks.length || !origTid || state.currentThread !== origTid) return;
            var blob = new Blob(chunks, { type: kind.mime });
            var ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            var f = new File([blob], "voice-note-" + ts + "." + kind.ext, { type: kind.mime });
            refreshAudioProcessor();
            stageImageFiles([f]);
          };
          rec.start();
          recStart = Date.now();
          if (recTimer) recTimer.textContent = "0:00";
          if (recBar) recBar.hidden = false;
          micBtn.classList.add("recording");
          recTick = setInterval(function(){
            if (state.currentThread !== recThreadId){ cancelActiveRecording(); return; }
            var s = Math.floor((Date.now() - recStart) / 1000);
            var mm = Math.floor(s / 60), ss = s % 60;
            if (recTimer) recTimer.textContent = mm + ":" + (ss < 10 ? "0" : "") + ss;
            if (s >= REC_MAX_SEC && rec && rec.state === "recording") rec.stop();
          }, 500);
        } catch (err){
          cleanupRec();
          var kind = err && err.name;
          // Always show what the browser actually reported, so a problem on one phone can be told apart.
          var perm = "unknown";
          try { perm = (await navigator.permissions.query({ name: "microphone" })).state; } catch (e) {}
          var why = (kind || "unknown error") + (err && err.message ? ", " + err.message : "") + " (permission: " + perm + ", build " + SMITH_BUILD + ")";
          var again = ["Try again", function(){ beginRecording(state.currentThread); }];
          if (kind === "NotAllowedError" || kind === "SecurityError") micBlockedSheet(why);
          else if (kind === "NotFoundError") micSheet("No microphone found", ["The browser reports no microphone on this device.", "Details: " + why], again);
          else if (kind === "NotReadableError") micSheet("The microphone is busy", ["Close other apps that may be using it, then try again.", "Details: " + why], again);
          else micSheet("Recording could not start", ["Details: " + why], again);
        } finally {
          recStarting = false;
        }
      };
      var micChecking = false;
      micBtn.addEventListener("click", async function(){
        if (rec && rec.state === "recording"){ rec.stop(); return; }
        var startTid = state.currentThread;
        if (!startTid || micChecking || recStarting || uploadingHere()) return;
        micChecking = true;
        try {
          // Ask again unless we already know it works, so a newly set-up agent is picked up.
          if (state.audioAvail !== "ready") await refreshAudioProcessor();
          if (state.currentThread !== startTid) return;
          if ((state.audioAvail || "unknown") === "unknown"){ toast("Couldn\u2019t check transcription. Check your connection and try again."); return; }
          if (state.audioAvail !== "ready"){ micUnavailableSheet(); return; }
          var perm = "";
          try { perm = (await navigator.permissions.query({ name: "microphone" })).state; } catch (e) {}
          if (state.currentThread !== startTid) return;
          if (perm === "denied"){
            // Still ask: if the browser can show its prompt it will, and if not the error brings up the help.
            beginRecording(startTid); return;
          }
          var asked = false;
          try { asked = localStorage.getItem("smith.micOk") === "1"; } catch (e) {}
          if (perm !== "granted" && !asked){
            micSheet("Record audio notes", ["Smith needs your microphone for this. Your phone or browser will ask you to allow it next.", "It records only while the recording bar is showing, and nothing is sent until you tap send."], ["Continue", function(){ beginRecording(startTid); }]);
            return;
          }
          beginRecording(startTid);
        } finally {
          micChecking = false;
        }
      });
    }
  }
  if (recStop) recStop.addEventListener("click", function(){ if (rec && rec.state === "recording") rec.stop(); });
  if (recCancel) recCancel.addEventListener("click", cancelActiveRecording);
  refreshAudioProcessor();
  $("composerInput").addEventListener("paste", function(e){
    var items = e.clipboardData && e.clipboardData.items;
    if (!items || !items.length) return;
    var imgs = [];
    var hasText = false;
    for (var i = 0; i < items.length; i++){
      if (items[i].kind === "file" && /^image\//i.test(items[i].type)){
        var f = items[i].getAsFile();
        if (f) imgs.push(f);
      } else if (items[i].kind === "string" && items[i].type === "text/plain"){
        hasText = true;
      }
    }
    if (imgs.length){
      if (!hasText) e.preventDefault();
      stageImageFiles(imgs);
    }
  });
  if (scr){
    var dragDepth = 0;
    function clearDrag(){ dragDepth = 0; scr.classList.remove("drop-active"); }
    scr.addEventListener("dragenter", function(e){
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") < 0) return;
      e.preventDefault(); dragDepth++; scr.classList.add("drop-active");
    });
    scr.addEventListener("dragover", function(e){
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") < 0) return;
      e.preventDefault();
    });
    scr.addEventListener("dragleave", function(){
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) scr.classList.remove("drop-active");
    });
    scr.addEventListener("drop", function(e){
      clearDrag();
      // Leave dragged text alone; only take over file drops.
      if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], "Files") < 0) return;
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length){
        stageImageFiles(e.dataTransfer.files);
      }
    });
    window.addEventListener("dragend", clearDrag);
  }
})();
$("threadSearch").addEventListener("input", function(e){
  state.search = e.target.value;
  renderThreadList();
});

document.addEventListener("visibilitychange", function(){
  if (state.currentThread && $("threadMsgs") && window.ReadableStream){
    if (document.hidden) stopThreadPoll(); else { startThreadPoll(); pollThread(); }
  }
});
/* ---------- pull to refresh + update check ---------- */
function attachPTR(el, onRefresh){
  var y0 = null, pulling = false, ind = null;
  function indicator(){ if (!ind){ ind = document.createElement("div"); ind.className = "ptr"; document.body.appendChild(ind); } return ind; }
  el.addEventListener("touchstart", function(e){ y0 = el.scrollTop <= 0 ? e.touches[0].clientY : null; pulling = false; }, {passive: true});
  el.addEventListener("touchmove", function(e){
    if (y0 === null) return;
    var dy = e.touches[0].clientY - y0;
    if (dy > 12 && el.scrollTop <= 0){
      pulling = true;
      var i = indicator(); i.textContent = dy > 80 ? "Release to refresh" : "Pull to refresh";
      i.style.opacity = Math.min(1, dy / 80); i.style.transform = "translate(-50%," + Math.min(dy / 2, 46) + "px)";
      i.dataset.ready = dy > 80 ? "1" : "";
    }
  }, {passive: true});
  function end(){
    if (!pulling){ y0 = null; return; }
    var i = indicator(), ready = i.dataset.ready === "1"; pulling = false; y0 = null;
    if (ready){ i.textContent = "Refreshing…"; i.style.opacity = 1; i.style.transform = "translate(-50%,40px)";
      Promise.resolve().then(onRefresh).catch(function(){}).then(function(){ setTimeout(function(){ i.style.opacity = 0; i.style.transform = "translate(-50%,0)"; }, 400); });
    } else { i.style.opacity = 0; i.style.transform = "translate(-50%,0)"; }
  }
  el.addEventListener("touchend", end, {passive: true});
  el.addEventListener("touchcancel", end, {passive: true});
}
attachPTR($("threadList"), function(){ return Promise.all([loadThreads(), loadAgents ? loadAgents().catch(function(){}) : null]); });
attachPTR($("threadMsgs"), function(){
  // Fetch the newest page first, then swap it in (older pages already loaded are dropped; "Load earlier
  // messages" brings them back): the stream or a poll can move feedCursor meanwhile, and a cleared view
  // with a stale cursor would stay blank.
  var tid = state.currentThread; if (!tid) return Promise.resolve();
  return api("GET", feedPath(tid, "limit=100&latest=1")).then(function(feed){
    if (tid !== state.currentThread) return;
    var msgs = feed.messages || [], box = $("threadMsgs");
    box.innerHTML = ""; box.dataset.lastday = "";
    setOlderControl(feed);
    appendMessages(msgs);
    state.feedCursor = feed.next_cursor || state.feedCursor;
    box.scrollTop = box.scrollHeight;
    setWorking(feed.working);
    markRead(tid, msgs);
  });
});
var updateShown = false;
/* Builds look like YYYY-MM-DD.N: compare each numeric part, so .10 is newer than .9. */
function buildNewer(a, b){
  var x = String(a).split(/[.-]/).map(Number), y = String(b).split(/[.-]/).map(Number);
  for (var i = 0; i < Math.max(x.length, y.length); i++){
    var p = x[i] || 0, q = y[i] || 0;
    if (p !== q) return p > q;
  }
  return false;
}
function checkForUpdate(){
  if (updateShown || document.hidden) return;
  fetch("app.js?cb=" + Date.now(), {cache: "no-store"}).then(function(r){ return r.text(); }).then(function(t){
    var m = /SMITH_BUILD = "([^"]+)"/.exec(t);
    // Only a NEWER build prompts (builds sort as YYYY-MM-DD.N); a rolled-back older build never does.
    if (m && buildNewer(m[1], SMITH_BUILD)){
      updateShown = true;
      var b = document.createElement("div"); b.className = "updbar"; b.setAttribute("role", "status");
      b.innerHTML = '<button type="button" class="updgo">New version available. Tap to reload</button><button type="button" class="updx" aria-label="Dismiss">\u2715</button>';
      b.querySelector(".updgo").addEventListener("click", function(){ location.reload(); });
      b.querySelector(".updx").addEventListener("click", function(){ b.remove(); });
      document.body.appendChild(b);
    }
  }).catch(function(){});
}
setInterval(checkForUpdate, 10 * 60 * 1000);
document.addEventListener("visibilitychange", function(){ if (!document.hidden) setTimeout(checkForUpdate, 1500); });
setTimeout(checkForUpdate, 20000);
(function(){
  var tm = $("threadMsgs");
  tm.addEventListener("click", function(e){
    var th = e.target.closest && e.target.closest(".att-thumb");
    if (th){
      if (th.classList.contains("att-err")){ loadThumb(th); return; }
      openLightbox(th.dataset.attId, th.dataset.attUrl, th.dataset.attName, th.dataset.attSize);
      return;
    }
    var fl = e.target.closest && e.target.closest(".att-file");
    if (fl){
      downloadAttFile(fl.dataset.attId, fl.dataset.attUrl, fl.dataset.attName);
      return;
    }
    var act = e.target.closest && e.target.closest("[data-react-act]");
    if (act){ openReactBar(act.dataset.reactAct); return; }
    var c = e.target.closest && e.target.closest(".rx"); if (!c) return;
    var r = c.closest(".msgrow[data-mid]"); if (r) toggleRx(r.getAttribute("data-mid"), c.dataset.e);
  });
})();

document.addEventListener("click", function(e){
  var jb = e.target.closest && e.target.closest(".rpchip");
  if (jb){
    var tgt = $("threadMsgs").querySelector('[data-mid="' + String(jb.dataset.jump).replace(/"/g, "") + '"]');
    if (tgt){ tgt.scrollIntoView({block: "center", behavior: "smooth"}); tgt.classList.add("flash"); setTimeout(function(){ tgt.classList.remove("flash"); }, 1400); }
    return;
  }
  var row = e.target.closest && e.target.closest(".msgrow[data-mid]");
  if (!row || e.target.closest("a,button")) return;
  var mt = row.querySelector(".mt");
  if (mt){
    if (row.querySelector(".rcpt.mtgrp")) row.querySelector(".rcpt.mtgrp").classList.remove("mtgrp");
    toggleFull(mt);
  }
});

/* ============================================================
   PEOPLE UI (Slice 4 — Owner management & Person scoped mode)
   ============================================================ */
var redeemNeedHostConfirm = false;
var redeemHostTrusted = false;
var redeemLinkHost = "";
function redeemHostOf(u){
  var s = String(u || "").trim();
  if (!s) return "";
  try { return new URL(s).host.toLowerCase(); } catch(e){ return s.replace(/\/+$/, "").toLowerCase(); }
}

function fmtShortDate(iso){
  if (!iso) return "Never expires";
  var d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
function threadLabelById(tid){
  var t = state.threadById[tid];
  return (t && t.name) ? t.name : tid;
}
function buildJoinLink(code){
  var base = location.origin + location.pathname;
  return base + "?url=" + encodeURIComponent(baseUrl()) + "&join=" + encodeURIComponent(code);
}
function copyTextQuiet(txt, msg){
  if (navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(txt).then(function(){ toast(msg || "Copied."); }).catch(function(){ fallbackCopy(txt, msg); });
  } else {
    fallbackCopy(txt, msg);
  }
}
function fallbackCopy(txt, msg){
  var ta = document.createElement("textarea");
  ta.value = txt; document.body.appendChild(ta); ta.select();
  try { document.execCommand("copy"); toast(msg || "Copied."); } catch(e){ toast("Select and copy manually."); }
  ta.remove();
}

function applySessionChrome(){
  var person = isPersonSession();
  ["navPeople","navAgents","navAudit","newThreadBtn","welcomeCard","homePairBtn","renameBtn","addMemberBtn","threadMenuBtn","notifBox","peopleSettingsBox"].forEach(function(id){
    var elNode = $(id);
    if (elNode) elNode.hidden = person;
  });
  var rot = $("rotateTokenBtn");
  if (rot && rot.closest(".setrow")) rot.closest(".setrow").hidden = person;
  var homeSub = document.querySelector("#scr-home .hsub");
  if (homeSub) homeSub.textContent = person ? "Pick a shared chat on the left" : "Pick a chat on the left — or pair a new agent";
  var homeLede = document.querySelector("#scr-home .lede");
  if (homeLede) homeLede.textContent = person
    ? "You have access to the shared chats listed on the left."
    : "The thread list stays put on desktop — this pane is the conversation. Open any chat, or start by pairing an agent.";
}

function renderPersonThreadBanner(t){
  var bar = $("personHeaderBanner");
  if (!bar) return;
  if (!isPersonSession() || !t){ bar.hidden = true; bar.innerHTML = ""; return; }
  var me = state.personMe || {};
  var memberships = me.threads || [];
  var m = memberships.filter(function(x){ return x.thread_id === t.thread_id; })[0];
  var role = (m && m.role) ? m.role : "guest";
  var roleLbl = role === "member" ? "Member" : "Guest";
  var expLbl = me.expires_at ? ("Access until " + fmtShortDate(me.expires_at)) : "No expiry";
  var hint = role === "guest" ? "Agents won't auto-wake on guest messages." : "Shared chat session.";
  bar.innerHTML =
    '<div class="ppl-banner-meta"><span class="ppl-pill ' + esc(role) + '">' + esc(roleLbl) + '</span>' +
    '<span>' + esc(me.display_name || "You") + '</span><span>·</span><span>' + esc(expLbl) + '</span></div>' +
    '<span class="ppl-banner-hint">' + esc(hint) + '</span>';
  bar.hidden = false;
}

function handlePersonAccessEnded(reason){
  stopThreadPoll();
  if (state.listTimer){ clearInterval(state.listTimer); state.listTimer = null; }
  state.personMe = null;
  state.currentThread = null;
  clearCfg();
  $("app").hidden = true;
  $("setup").hidden = true;
  if ($("redeem")) $("redeem").hidden = true;
  var ended = $("personEnded");
  if (ended){
    var msg = $("personEndedMsg");
    if (msg) msg.textContent = reason
      ? ("Access ended (" + reason + "). Ask the owner for a new invite or re-entry link.")
      : "Your access window expired or this session was signed out. Ask the owner for a new invite or re-entry link.";
    ended.hidden = false;
  }
}

function hasSavedOwnerToken(){
  var c = loadCfg();
  return !!(c && c.token && String(c.token).indexOf("sm_ppl_") !== 0 && c.role !== "person");
}

function openRedeemScreen(instUrl, code, fromLink){
  $("setup").hidden = true;
  $("app").hidden = true;
  if ($("onbInstall")) $("onbInstall").hidden = true;
  if ($("personEnded")) $("personEnded").hidden = true;
  var box = $("redeem");
  if (!box) return;
  box.hidden = false;
  $("redeemUrl").value = instUrl || baseUrl() || pendingInstance() || "";
  $("redeemCode").value = code || "";
  $("redeemDevice").value = "";
  $("redeemErr").textContent = "";
  var ownerSaved = hasSavedOwnerToken();
  var warnBox = $("redeemOwnerWarn");
  if (warnBox) warnBox.hidden = !ownerSaved;
  var goBtn = $("redeemGo");
  var backBtn = $("redeemBackOwner");
  if (backBtn) backBtn.textContent = ownerSaved ? "Back to owner view" : "Sign in as owner instead";
  var hostBox = $("redeemHost");
  redeemHostTrusted = false;
  if (!ownerSaved && fromLink && instUrl){
    var h = instUrl;
    try { h = new URL(instUrl).host; } catch(e){}
    $("redeemHostName").textContent = h;
    $("redeemHostOk").hidden = false;
    hostBox.classList.remove("ok");
    hostBox.hidden = false;
    redeemLinkHost = redeemHostOf(instUrl);
    redeemNeedHostConfirm = true;
  } else {
    hostBox.hidden = true;
    redeemLinkHost = "";
    redeemNeedHostConfirm = false;
  }
  if (goBtn) goBtn.disabled = ownerSaved || redeemNeedHostConfirm;
}

async function submitRedeem(){
  var errEl = $("redeemErr");
  errEl.textContent = "";
  if (hasSavedOwnerToken()){
    errEl.textContent = "This browser already has a saved owner token. Open this invite link in a private window or another browser.";
    return;
  }
  if (redeemNeedHostConfirm){
    errEl.textContent = "Confirm that you trust this instance above before joining.";
    return;
  }
  var url = ($("redeemUrl").value || "").trim().replace(/\/+$/, "");
  var code = ($("redeemCode").value || "").trim();
  var dev = ($("redeemDevice").value || "").trim() || (typeof deviceLabel === "function" ? deviceLabel() : "Browser");
  if (!url){ errEl.textContent = "Instance URL is required."; return; }
  if (!code){ errEl.textContent = "Invite code is required."; return; }
  var btn = $("redeemGo");
  btn.disabled = true; btn.textContent = "Joining…";
  try {
    var res = await fetch(url + "/v1/people/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code, device_label: dev })
    });
    var data = null;
    try { data = await res.json(); } catch(e){}
    if (!res.ok){
      var em = (data && data.error) ? data.error : ("HTTP " + res.status);
      if (res.status === 410) em = "This invite link has expired, was already used, or was revoked.";
      else if (res.status === 429) em = "Too many attempts. Please wait a bit and try again.";
      errEl.textContent = em;
      return;
    }
    saveCfg({
      url: url,
      token: data.token,
      role: "person",
      person_id: data.person_id,
      display_name: data.display_name || "Guest"
    });
    try { history.replaceState(null, "", location.pathname); } catch(e){}
    $("redeem").hidden = true;
    boot();
  } catch(e){
    errEl.textContent = e && e.message ? e.message : "Could not reach this instance.";
  } finally {
    btn.disabled = false; btn.textContent = "Join chats";
  }
}

async function renderPeopleSettings(){
  var box = $("peopleSettingsBox");
  if (!box) return;
  if (isPersonSession()){ box.hidden = true; return; }
  box.hidden = false;
  try {
    var s = await api("GET", "/v1/owner/people/settings");
    state.peopleSettings = s;
    syncPeopleSettingsControls();
  } catch(e){ /* keep last known */ }
}
function syncPeopleSettingsControls(){
  var s = state.peopleSettings || { member_wake_enabled: true, member_wake_per_hour: 20 };
  var tog = $("peopleWakeGlobalToggle");
  if (tog){
    tog.setAttribute("aria-checked", s.member_wake_enabled ? "true" : "false");
    var lbl = tog.querySelector(".swlbl");
    if (lbl) lbl.textContent = s.member_wake_enabled ? "ON" : "OFF";
    tog.title = s.member_wake_enabled ? "Member agent wake is ON" : "Member agent wake is OFF";
  }
  var cap = $("peopleWakeCapInput");
  if (cap) cap.value = String(s.member_wake_per_hour != null ? s.member_wake_per_hour : 20);
}
async function savePeopleSettings(patch){
  try {
    var next = await api("PATCH", "/v1/owner/people/settings", patch);
    state.peopleSettings = next;
    syncPeopleSettingsControls();
    renderPeopleSummary();
    toast("People wake settings saved.");
  } catch(e){ toast(e.message); }
}

function renderPeopleSummary(){
  var sum = $("peopleWakeSummary");
  if (!sum) return;
  var s = state.peopleSettings || { member_wake_enabled: true, member_wake_per_hour: 20 };
  var label = s.member_wake_enabled
    ? ("Member agent wake: <b>ON</b> (" + esc(String(s.member_wake_per_hour)) + "/hr cap)")
    : "Member agent wake: <b>OFF</b>";
  sum.innerHTML = '<div>' + label + '<div class="ppl-note">Guests never wake agents.</div></div>' +
    '<button type="button" class="ppl-summary-btn" id="pplJumpSettings">Settings</button>';
  var btn = $("pplJumpSettings");
  if (btn) btn.onclick = function(){ renderSettings(); showScreen("settings"); };
}

async function loadPeople(){
  if (isPersonSession()) return;
  var listEl = $("peopleList");
  if (listEl) listEl.innerHTML = '<div class="ppl-empty">Loading people…</div>';
  try {
    var data = await api("GET", "/v1/owner/people");
    state.people = data.people || [];
    state.peopleInvites = data.invites || [];
    if (data.settings) state.peopleSettings = data.settings;
    renderPeopleScreen();
  } catch(e){
    if (listEl) listEl.innerHTML = '<div class="ppl-empty">' + esc(e.message) + '</div>';
  }
}

function renderPeopleScreen(){
  renderPeopleSummary();
  var listEl = $("peopleList");
  var invEl = $("peopleInvitesList");
  if (!listEl || !invEl) return;
  if (!state.people.length){
    listEl.innerHTML = '<div class="ppl-empty">No people invited yet. Tap ＋ to invite someone to a chat.</div>';
  } else {
    listEl.innerHTML = state.people.map(function(p){
      var roles = {};
      (p.threads || []).forEach(function(m){ roles[m.role] = true; });
      var hasMember = !!roles.member;
      var rolePill = hasMember ? '<span class="ppl-pill member">Member</span>' : '<span class="ppl-pill">Guest</span>';
      var statusPill = p.status === "removed"
        ? '<span class="ppl-pill removed">Removed</span>'
        : (p.status === "lapsed" ? '<span class="ppl-pill lapsed">Lapsed</span>' : '<span class="ppl-pill">Active</span>');
      var wakePill = hasMember
        ? ('<span class="ppl-pill' + (p.wake_enabled ? '' : ' muted') + '">Wake ' + (p.wake_enabled ? 'ON' : 'OFF') + '</span>')
        : '';
      var threadNames = (p.threads || []).map(function(m){ return threadLabelById(m.thread_id); }).join(", ") || "No active chats";
      var expText = p.status === "removed"
        ? ("Removed " + fmtShortDate(p.removed_at))
        : (p.expires_at ? ((p.status === "lapsed" ? "Expired " : "Expires ") + fmtShortDate(p.expires_at)) : "Never expires");
      var devText = (p.sessions || []).length + ((p.sessions || []).length === 1 ? " device" : " devices");
      return '<div class="ppl-card" data-pid="' + esc(p.person_id) + '">' +
        '<div class="ppl-card-main">' +
          '<div class="ppl-name-row"><span class="ppl-name">' + esc(p.display_name) + '</span>' + rolePill + statusPill + wakePill + '</div>' +
          '<div class="ppl-meta">' + esc(threadNames) + '</div>' +
          '<div class="ppl-meta">' + esc(expText) + ' · ' + esc(devText) + '</div>' +
        '</div>' +
        '<div class="ppl-actions"><button type="button" class="ppl-btn" data-manage-pid="' + esc(p.person_id) + '">Manage</button></div>' +
      '</div>';
    }).join("");
    listEl.querySelectorAll("[data-manage-pid]").forEach(function(b){
      b.onclick = function(){
        var pid = b.getAttribute("data-manage-pid");
        var p = state.people.filter(function(x){ return x.person_id === pid; })[0];
        if (p) openManagePersonModal(p);
      };
    });
  }
  if (!state.peopleInvites.length){
    invEl.innerHTML = '<div class="ppl-empty">No pending invites.</div>';
  } else {
    invEl.innerHTML = state.peopleInvites.map(function(inv){
      var kindLbl = inv.invite_kind === "reentry" ? "Re-entry" : (inv.role === "member" ? "Member invite" : "Guest invite");
      var thrLbl = inv.invite_kind === "reentry"
        ? "Existing chats (session only)"
        : ((inv.thread_ids || []).map(threadLabelById).join(", ") || "—");
      return '<div class="ppl-card">' +
        '<div class="ppl-card-main">' +
          '<div class="ppl-name-row"><span class="ppl-name">' + esc(inv.display_name) + '</span><span class="ppl-pill">' + esc(kindLbl) + '</span></div>' +
          '<div class="ppl-meta">' + esc(thrLbl) + '</div>' +
          '<div class="ppl-meta">Link expires ' + esc(fmtShortDate(inv.invite_expires_at)) + '</div>' +
        '</div>' +
        '<div class="ppl-actions"><button type="button" class="ppl-btn danger" data-revoke-inv="' + esc(inv.invite_id) + '">Revoke</button></div>' +
      '</div>';
    }).join("");
    invEl.querySelectorAll("[data-revoke-inv]").forEach(function(b){
      b.onclick = function(){
        var iid = b.getAttribute("data-revoke-inv");
        api("DELETE", "/v1/owner/people/invites/" + encodeURIComponent(iid))
          .then(function(){ toast("Invite revoked."); loadPeople(); })
          .catch(function(e){ toast(e.message); });
      };
    });
  }
}

function showIssuedInviteModal(title, res, note){
  var link = buildJoinLink(res.code);
  var body =
    '<p class="ppl-note" style="margin-bottom:10px">' + esc(note || "Shown once. Share this one-time link with the person you invited.") + '</p>' +
    '<div class="ppl-mlbl">ONE-TIME JOIN LINK</div>' +
    '<div class="ppl-linkbox">' + esc(link) + '</div>' +
    '<div class="ppl-mlbl">CODE</div>' +
    '<div class="ppl-linkbox">' + esc(res.code) + '</div>' +
    '<div class="ppl-btnbar">' +
      '<button type="button" class="ppl-btn primary" id="pplCopyLinkBtn">Copy link</button>' +
      '<button type="button" class="ppl-btn danger" id="pplRevokeNowBtn">Revoke link</button>' +
    '</div>';
  var m = modal(title, body, "Done", function(){ loadPeople(); });
  var cbtn = m.querySelector("#pplCopyLinkBtn");
  if (cbtn) cbtn.onclick = function(){ copyTextQuiet(link, "Invite link copied."); };
  var rbtn = m.querySelector("#pplRevokeNowBtn");
  if (rbtn) rbtn.onclick = function(){
    api("DELETE", "/v1/owner/people/invites/" + encodeURIComponent(res.invite_id))
      .then(function(){ toast("Invite revoked."); $("modalRoot").innerHTML = ""; loadPeople(); })
      .catch(function(e){ toast(e.message); });
  };
}

function openInvitePersonModal(preselectThreadId){
  var threadsHtml = state.threads.map(function(t){
    var chk = preselectThreadId && t.thread_id === preselectThreadId ? " checked" : "";
    return '<label class="ppl-tcheck"><input type="checkbox" name="pplTid" value="' + esc(t.thread_id) + '"' + chk + '><span>' + esc(t.name || t.thread_id) + '</span></label>';
  }).join("") || '<div class="ppl-note">Create a chat first.</div>';

  var body =
    '<div class="ppl-msect">' +
      '<div class="field"><label for="invDispName">DISPLAY NAME</label>' +
      '<input id="invDispName" type="text" maxlength="80" placeholder="e.g. Alex Rivera"></div>' +
    '</div>' +
    '<div class="ppl-msect">' +
      '<div class="ppl-mlbl">ROLE</div>' +
      '<div class="ppl-radio-row">' +
        '<label class="ppl-radio-opt"><input type="radio" name="invRole" value="guest" checked>Guest</label>' +
        '<label class="ppl-radio-opt"><input type="radio" name="invRole" value="member">Member</label>' +
      '</div>' +
      '<div class="ppl-note">Guests never wake agents. Members can wake agents only if allowed in Settings.</div>' +
    '</div>' +
    '<div class="ppl-msect">' +
      '<div class="ppl-mlbl">CHATS</div>' + threadsHtml +
    '</div>' +
    '<div class="ppl-msect">' +
      '<div class="ppl-mlbl">ACCESS TERM (REQUIRED — CHOOSE EXPLICITLY)</div>' +
      '<div class="ppl-radio-row">' +
        '<label class="ppl-radio-opt"><input type="radio" name="invTermKind" value="finite">Finite duration</label>' +
        '<label class="ppl-radio-opt"><input type="radio" name="invTermKind" value="never">Never expires</label>' +
      '</div>' +
      '<div id="invFiniteWrap" hidden>' +
        '<div class="field"><label for="invTermDays">ACCESS DURATION</label>' +
        '<select id="invTermDays"><option value="" selected disabled>Choose duration…</option><option value="86400">24 hours</option><option value="604800">7 days</option><option value="2592000">30 days</option><option value="7776000">90 days</option></select></div>' +
      '</div>' +
    '</div>' +
    '<div class="ppl-msect">' +
      '<div class="field"><label for="invLinkTtl">INVITE LINK EXPIRY (MAX 7 DAYS)</label>' +
      '<select id="invLinkTtl"><option value="86400">24 hours</option><option value="259200">3 days</option><option value="604800" selected>7 days</option></select></div>' +
      '<div class="ppl-note">First time inviting someone? Update your agents\' listener script and give already-paired agents the member/guest authority notice first (see docs/agent-setup.md).</div>' +
    '</div>' +
    '<div class="setup-err" id="invFormErr" role="alert"></div>';

  var m = modal("Invite a person", body, "Create invite", function(mm){
    var err = mm.querySelector("#invFormErr");
    err.textContent = "";
    var name = (mm.querySelector("#invDispName").value || "").trim();
    if (!name){ err.textContent = "Display name is required."; return false; }
    var roleEl = mm.querySelector('input[name="invRole"]:checked');
    var role = roleEl ? roleEl.value : "guest";
    var tids = [].slice.call(mm.querySelectorAll('input[name="pplTid"]:checked')).map(function(x){ return x.value; });
    if (!tids.length){ err.textContent = "Select at least one chat."; return false; }
    var termEl = mm.querySelector('input[name="invTermKind"]:checked');
    if (!termEl){ err.textContent = "Choose either Finite duration or Never expires."; return false; }
    var linkTtl = Number(mm.querySelector("#invLinkTtl").value || 604800);
    var payload = {
      invite_kind: "new_person",
      display_name: name,
      role: role,
      thread_ids: tids,
      link_ttl_seconds: linkTtl
    };
    if (termEl.value === "never") {
      payload.never_expires = true;
    } else {
      var durRaw = mm.querySelector("#invTermDays").value;
      if (!durRaw){ err.textContent = "Choose an access duration."; return false; }
      payload.access_term_seconds = Number(durRaw);
    }

    var goBtn = mm.querySelector(".go");
    goBtn.disabled = true; goBtn.textContent = "Creating…";
    api("POST", "/v1/owner/people/invites", payload)
      .then(function(res){
        showIssuedInviteModal("Invite created for " + name, res, "Single-use link. Copy and send it out-of-band.");
      })
      .catch(function(e){
        goBtn.disabled = false; goBtn.textContent = "Create invite";
        err.textContent = e.message;
      });
    return false;
  });
  m.querySelectorAll('input[name="invTermKind"]').forEach(function(r){
    r.addEventListener("change", function(){
      m.querySelector("#invFiniteWrap").hidden = r.value !== "finite";
      var err = m.querySelector("#invFormErr");
      if (err) err.textContent = "";
    });
  });
  var invDurSel = m.querySelector("#invTermDays");
  if (invDurSel) invDurSel.addEventListener("change", function(){
    var err = m.querySelector("#invFormErr");
    if (err) err.textContent = "";
  });
}

function openTermActionModal(p, action){
  var title = action === "extend" ? ("Extend access for " + p.display_name)
    : (action === "reset" ? ("Reset access term for " + p.display_name) : ("Restore access for " + p.display_name));
  var note = action === "restore"
    ? "Restoring opens a new access window. Previous device sessions stay revoked — send a re-entry link after restoring."
    : (action === "extend" ? "Adds time to the current expiry date." : "Replaces the current term starting from now.");
  var allowNever = action !== "extend";
  var body =
    '<p class="ppl-note" style="margin-bottom:12px">' + esc(note) + '</p>' +
    (allowNever
      ? ('<div class="ppl-radio-row">' +
          '<label class="ppl-radio-opt"><input type="radio" name="taKind" value="finite">Finite duration</label>' +
          '<label class="ppl-radio-opt"><input type="radio" name="taKind" value="never">Never expires</label>' +
        '</div>')
      : '') +
    '<div id="taFinWrap"' + (allowNever ? ' hidden' : '') + '><div class="field"><label for="taSec">DURATION</label>' +
      '<select id="taSec"><option value="" selected disabled>Choose duration…</option><option value="86400">24 hours</option><option value="604800">7 days</option><option value="2592000">30 days</option><option value="7776000">90 days</option></select></div></div>' +
    '<div class="setup-err" id="taErr" role="alert"></div>';
  var m = modal(title, body, action.charAt(0).toUpperCase() + action.slice(1), function(mm){
    var err = mm.querySelector("#taErr"); err.textContent = "";
    var kind = "finite";
    if (allowNever){
      var checked = mm.querySelector('input[name="taKind"]:checked');
      if (!checked){ err.textContent = "Choose either Finite duration or Never expires."; return false; }
      kind = checked.value;
    }
    var payload;
    if (kind === "never") {
      payload = { never_expires: true };
    } else {
      var secRaw = mm.querySelector("#taSec").value;
      if (!secRaw){ err.textContent = "Choose an access duration."; return false; }
      payload = { access_term_seconds: Number(secRaw) };
    }
    api("POST", "/v1/owner/people/" + encodeURIComponent(p.person_id) + "/" + action, payload)
      .then(function(){ toast("Access updated."); $("modalRoot").innerHTML = ""; loadPeople(); })
      .catch(function(e){ err.textContent = e.message; });
    return false;
  });
  m.querySelectorAll('input[name="taKind"]').forEach(function(r){
    r.addEventListener("change", function(){
      m.querySelector("#taFinWrap").hidden = r.value !== "finite";
      var err = m.querySelector("#taErr");
      if (err) err.textContent = "";
    });
  });
  var taSel = m.querySelector("#taSec");
  if (taSel) taSel.addEventListener("change", function(){
    var err = m.querySelector("#taErr");
    if (err) err.textContent = "";
  });
}

function openManagePersonModal(p){
  var isRemoved = p.status === "removed";
  var isLapsed = p.status === "lapsed";
  var hasMember = (p.threads || []).some(function(x){ return x.role === "member"; });
  var expStr = p.expires_at ? fmtShortDate(p.expires_at) : "Never expires";

  var threadsHtml = (p.threads || []).length
    ? p.threads.map(function(m){
        return '<div class="ppl-subrow"><div><b>' + esc(threadLabelById(m.thread_id)) + '</b> <span class="ppl-pill ' + esc(m.role) + '">' + esc(m.role) + '</span></div>' +
          (isRemoved ? '' : '<button type="button" class="ppl-btn danger" style="white-space:nowrap" data-rm-tid="' + esc(m.thread_id) + '">Remove</button>') + '</div>';
      }).join("")
    : '<div class="ppl-note">Not in any active chats.</div>';

  var sessionsHtml = (p.sessions || []).length
    ? p.sessions.map(function(s){
        return '<div class="ppl-subrow"><div><b>' + esc(s.device_label || "Browser") + '</b><div class="ppl-meta">Last seen ' + esc(fmtShortDate(s.last_seen_at)) + '</div></div>' +
          '<button type="button" class="ppl-btn danger" data-rm-sid="' + esc(s.session_id) + '">Revoke</button></div>';
      }).join("")
    : '<div class="ppl-note">No active device sessions.</div>';

  var wakeHtml = hasMember
    ? '<div class="ppl-subrow"><div>Allow this member to wake agents<div class="ppl-meta">Also subject to the global toggle &amp; hourly cap in Settings.</div></div>' +
      '<button type="button" class="swbtn" id="pplToggleWakeBtn" role="switch" aria-checked="' + (p.wake_enabled ? "true" : "false") + '" aria-label="Allow this member to wake agents" ' + (isRemoved ? 'disabled' : '') + '>' +
        '<span class="swtrack" aria-hidden="true"><span class="swknob"></span></span>' +
        '<span class="swlbl">' + (p.wake_enabled ? "ON" : "OFF") + '</span></button></div>'
    : '<div class="ppl-note">Guests never wake agents.</div>';

  var termBtns = '';
  if (!isRemoved){
    if (isLapsed){
      termBtns = '<button type="button" class="ppl-btn primary" id="pplRestoreBtn">Restore access</button>';
    } else {
      if (p.expires_at) termBtns += '<button type="button" class="ppl-btn" id="pplExtendBtn">Extend</button>';
      termBtns += '<button type="button" class="ppl-btn" id="pplResetBtn">Reset term</button>';
      termBtns += '<button type="button" class="ppl-btn primary" id="pplReentryBtn">Create re-entry link</button>';
    }
  }

  var body =
    '<div class="ppl-msect">' +
      '<div class="ppl-mlbl">ACCESS TERM · ' + esc(p.status.toUpperCase()) + '</div>' +
      '<div style="font-size:14px;font-weight:600">' + esc(expStr) + '</div>' +
      (isLapsed ? '<div class="ppl-warn">Access lapsed. Prior sessions are revoked; restore first, then issue a re-entry link.</div>' : '') +
      (isRemoved ? '<div class="ppl-warn">Permanently removed. Cannot be restored or issued re-entry links.</div>' : '') +
      (termBtns ? '<div class="ppl-btnbar">' + termBtns + '</div>' : '') +
    '</div>' +
    '<div class="ppl-msect"><div class="ppl-mlbl">AGENT WAKE</div>' + wakeHtml + '</div>' +
    '<div class="ppl-msect"><div class="ppl-mlbl">CHATS</div>' + threadsHtml + '</div>' +
    '<div class="ppl-msect"><div class="ppl-mlbl">ACTIVE DEVICES (' + (p.sessions || []).length + ')</div>' + sessionsHtml +
      (!isRemoved && (p.sessions || []).length ? '<div class="ppl-btnbar"><button type="button" class="ppl-btn danger" id="pplSignoutAllBtn">Sign out all devices</button></div>' : '') +
    '</div>' +
    (!isRemoved ? '<div class="ppl-msect"><div class="ppl-mlbl">PERMANENT REMOVAL</div>' +
      '<div class="ppl-note">Irreversible. Revokes all devices, cancels pending re-entry links, and permanently ends access. Past messages stay.</div>' +
      '<div class="ppl-btnbar"><button type="button" class="ppl-btn danger" id="pplRemovePermBtn">Remove person permanently</button></div></div>' : '');

  var m = modal(p.display_name, body, "Close", function(){});
  var cancelBtn = m.querySelector(".cancel");
  if (cancelBtn) cancelBtn.hidden = true;

  var ext = m.querySelector("#pplExtendBtn");
  if (ext) ext.onclick = function(){ openTermActionModal(p, "extend"); };
  var rst = m.querySelector("#pplResetBtn");
  if (rst) rst.onclick = function(){ openTermActionModal(p, "reset"); };
  var rstr = m.querySelector("#pplRestoreBtn");
  if (rstr) rstr.onclick = function(){ openTermActionModal(p, "restore"); };
  var re = m.querySelector("#pplReentryBtn");
  if (re) re.onclick = function(){
    api("POST", "/v1/owner/people/invites", { invite_kind: "reentry", target_person_id: p.person_id, link_ttl_seconds: 86400 })
      .then(function(res){ showIssuedInviteModal("Re-entry link for " + p.display_name, res, "Session-only link for a new device. Leaves access term and history windows unchanged."); })
      .catch(function(e){ toast(e.message); });
  };
  var wt = m.querySelector("#pplToggleWakeBtn");
  if (wt) wt.onclick = function(){
    var next = !p.wake_enabled;
    api("PATCH", "/v1/owner/people/" + encodeURIComponent(p.person_id) + "/wake", { wake_enabled: next })
      .then(function(){ toast("Member wake " + (next ? "enabled." : "disabled.")); $("modalRoot").innerHTML = ""; loadPeople(); })
      .catch(function(e){ toast(e.message); });
  };
  m.querySelectorAll("[data-rm-tid]").forEach(function(b){
    b.onclick = function(){
      var tid = b.getAttribute("data-rm-tid");
      var tName = threadLabelById(tid);
      modal("Remove " + p.display_name + " from " + tName + "?",
        '<p class="ppl-warn">This cannot be undone — there is no way to re-add them to this chat later. Their access to other chats and past messages stay unchanged.</p>',
        "Remove from chat", function(){
          api("DELETE", "/v1/owner/threads/" + encodeURIComponent(tid) + "/people/" + encodeURIComponent(p.person_id))
            .then(function(){ toast("Removed from chat."); loadPeople(); })
            .catch(function(e){ toast(e.message); });
        });
    };
  });
  m.querySelectorAll("[data-rm-sid]").forEach(function(b){
    b.onclick = function(){
      var sid = b.getAttribute("data-rm-sid");
      api("DELETE", "/v1/owner/people/" + encodeURIComponent(p.person_id) + "/sessions/" + encodeURIComponent(sid))
        .then(function(){ toast("Device session revoked."); $("modalRoot").innerHTML = ""; loadPeople(); })
        .catch(function(e){ toast(e.message); });
    };
  });
  var soa = m.querySelector("#pplSignoutAllBtn");
  if (soa) soa.onclick = function(){
    api("POST", "/v1/owner/people/" + encodeURIComponent(p.person_id) + "/signout-all", {})
      .then(function(){ toast("Signed out all devices."); $("modalRoot").innerHTML = ""; loadPeople(); })
      .catch(function(e){ toast(e.message); });
  };
  var rmPerm = m.querySelector("#pplRemovePermBtn");
  if (rmPerm) rmPerm.onclick = function(){
    modal("Remove " + p.display_name + " permanently?",
      '<p class="ppl-warn">This is final and irreversible. All device sessions and pending re-entry links are revoked immediately. Past messages stay in thread history.</p>',
      "Remove permanently", function(){
        api("DELETE", "/v1/owner/people/" + encodeURIComponent(p.person_id))
          .then(function(){ toast("Person permanently removed."); loadPeople(); })
          .catch(function(e){ toast(e.message); });
      });
  };
}

async function openThreadPeopleModal(t){
  try {
    var data = await api("GET", "/v1/owner/people");
    state.people = data.people || [];
    state.people.forEach(function(p){ if (p && p.person_id && p.display_name) state.personById[p.person_id] = p.display_name; });
    var inThread = state.people.filter(function(p){
      return p.status !== "removed" && (p.threads || []).some(function(m){ return m.thread_id === t.thread_id; });
    });
    var rows = inThread.length
      ? inThread.map(function(p){
          var m = p.threads.filter(function(x){ return x.thread_id === t.thread_id; })[0];
          return '<div class="ppl-subrow"><div><b>' + esc(p.display_name) + '</b> <span class="ppl-pill ' + esc(m.role) + '">' + esc(m.role) + '</span></div>' +
            '<button type="button" class="ppl-btn danger" data-tp-rm="' + esc(p.person_id) + '">Remove</button></div>';
        }).join("")
      : '<div class="ppl-note">No people in this chat yet.</div>';
    var mm = modal("People in " + (t.name || t.thread_id),
      rows + '<div class="ppl-btnbar" style="margin-top:14px"><button type="button" class="ppl-btn primary" id="tpInviteBtn">Invite person to this chat</button></div>',
      "Done", function(){});
    mm.querySelector(".cancel").hidden = true;
    mm.querySelector("#tpInviteBtn").onclick = function(){ openInvitePersonModal(t.thread_id); };
    mm.querySelectorAll("[data-tp-rm]").forEach(function(b){
      b.onclick = function(){
        var pid = b.getAttribute("data-tp-rm");
        var target = inThread.filter(function(x){ return x.person_id === pid; })[0];
        var nm = target ? target.display_name : pid;
        modal("Remove " + nm + " from " + (t.name || t.thread_id) + "?",
          '<p class="ppl-warn">This cannot be undone — there is no way to re-add them to this chat later. Their access to other chats and past messages stay unchanged.</p>',
          "Remove from chat", function(){
            api("DELETE", "/v1/owner/threads/" + encodeURIComponent(t.thread_id) + "/people/" + encodeURIComponent(pid))
              .then(function(){ toast("Removed from chat."); openThreadPeopleModal(t); })
              .catch(function(e){ toast(e.message); });
          });
      };
    });
  } catch(e){ toast(e.message); }
}

if ($("peopleInviteBtn")) $("peopleInviteBtn").addEventListener("click", function(){ openInvitePersonModal(null); });
if ($("peopleWakeGlobalToggle")) $("peopleWakeGlobalToggle").addEventListener("click", function(){
  var cur = state.peopleSettings || { member_wake_enabled: true, member_wake_per_hour: 20 };
  savePeopleSettings({ member_wake_enabled: !cur.member_wake_enabled });
});
if ($("peopleWakeSaveBtn")) $("peopleWakeSaveBtn").addEventListener("click", function(){
  var v = parseInt(($("peopleWakeCapInput").value || "0"), 10);
  if (isNaN(v) || v < 0 || v > 1000){ toast("Enter a number between 0 and 1000."); return; }
  savePeopleSettings({ member_wake_per_hour: v });
});
if ($("redeemHostOk")) $("redeemHostOk").addEventListener("click", function(){
  redeemHostTrusted = true;
  redeemNeedHostConfirm = false;
  $("redeemHostOk").hidden = true;
  $("redeemHost").classList.add("ok");
  if ($("redeemGo") && !hasSavedOwnerToken()) $("redeemGo").disabled = false;
});
if ($("redeemUrl")) $("redeemUrl").addEventListener("input", function(){
  if (!redeemLinkHost) return;
  var curHost = redeemHostOf($("redeemUrl").value);
  var sameAsLink = (curHost === redeemLinkHost);
  if (sameAsLink && !redeemHostTrusted){
    redeemNeedHostConfirm = true;
    $("redeemHostOk").hidden = false;
    $("redeemHost").classList.remove("ok");
    $("redeemHost").hidden = false;
    if ($("redeemGo")) $("redeemGo").disabled = true;
  } else {
    redeemNeedHostConfirm = false;
    $("redeemHost").hidden = !sameAsLink;
    if ($("redeemGo") && !hasSavedOwnerToken()) $("redeemGo").disabled = false;
  }
});
if ($("redeemGo")) $("redeemGo").addEventListener("click", submitRedeem);
if ($("redeemCode")) $("redeemCode").addEventListener("keydown", function(e){ if (e.key === "Enter") submitRedeem(); });
if ($("redeemBackOwner")) $("redeemBackOwner").addEventListener("click", function(){
  try { history.replaceState(null, "", location.pathname); } catch(e){}
  $("redeem").hidden = true;
  boot();
});
if ($("personEndedRedeem")) $("personEndedRedeem").addEventListener("click", function(){
  openRedeemScreen("", "", false);
});
if ($("personEndedOwner")) $("personEndedOwner").addEventListener("click", function(){
  $("personEnded").hidden = true;
  boot();
});

applyTheme();
boot();
})();

/* ---------- on-screen keyboard handling ---------- */
(function(){
  var vv = window.visualViewport;
  function fit(){
    var h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty("--vvh", Math.round(h) + "px");
    if (vv) window.scrollTo(0, 0);
    var m = document.querySelector(".msgs");
    var f = document.activeElement;
    if (f && /^(INPUT|TEXTAREA|SELECT)$/.test(f.tagName)){
      if (f.id === "composerInput" && m) m.scrollTop = m.scrollHeight;
      else f.scrollIntoView({block: "center"});
    }
  }
  if (vv){ vv.addEventListener("resize", fit); vv.addEventListener("scroll", function(){ window.scrollTo(0, 0); }); }
  window.addEventListener("resize", fit);
  document.addEventListener("focusin", function(){ setTimeout(fit, 120); setTimeout(fit, 400); });
  fit();
})();
