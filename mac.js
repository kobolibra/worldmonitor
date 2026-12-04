/* Bloomberg Live for macOS - controls shared by the native and WebKit decoders.

   Owns the floating chrome described in mac.css: the control capsule, the
   signal panel, the on-screen display, keyboard additions, and the two things
   the shell needs to be told about the chrome - where the capsule is, so a
   native glass can sit under it, and whether the chrome is showing, so the
   window buttons can fade with it. */
(function(){
  "use strict";
  if(window.__bbgShell !== "mac") return;

  var ids = ["macPlay", "macMute", "macVolume", "macPiP", "macSignal", "macDetails",
    "macDecoder", "macProgram", "macEdgeTitle", "macEdge", "macBuffer", "macBitrate", "macRes", "macNet",
    "macSpark", "macSparkValue", "macFloatNote", "macReturn", "liveBtn", "liveTxt", "macSignalSlot",
    "sBtn", "qBtn", "qMode", "qRes", "fsBtn"];
  var el = {};
  ids.forEach(function(id){ el[id] = document.getElementById(id); });
  if(ids.some(function(id){ return !el[id]; })) return;

  var root = document.documentElement, body = document.body;
  var rail = document.querySelector(".rail"), bar = document.querySelector(".bar");
  var channel = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.bbgPlayer;
  function post(o){ try{ channel.postMessage(JSON.stringify(o)); }catch(e){} }

  document.querySelector(".brand h1").textContent = "Bloomberg";
  el.macSignalSlot.append(el.liveBtn, el.sBtn.closest(".qsel"), el.qBtn.closest(".qsel"));
  el.macPiP.parentElement.appendChild(el.fsBtn);
  var behindBy = document.createElement("span");
  behindBy.className = "behind-by";
  el.liveBtn.appendChild(behindBy);

  var state = {phase:"connecting", paused:false, muted:false, volume:1,
    behind:false, behindBy:NaN, native:false, pip:false, decoder:"—"};
  var actions = null;

  function label(button, text, key){
    button.setAttribute("aria-label", text);
    button.title = key ? text + "（" + key + "）" : text;
  }

  /* ---------- Playback state ---------- */
  var osdIntent = null, osdIntentAt = 0;
  function expectOsd(kind){ osdIntent = kind; osdIntentAt = Date.now(); }
  function intended(kind){
    var hit = osdIntent === kind && Date.now() - osdIntentAt < 800;
    if(hit) osdIntent = null;
    return hit;
  }

  function updatePlayback(change){
    var was = {muted:state.muted, volume:state.volume};
    Object.assign(state, change);
    var silent = state.muted || state.volume === 0;
    el.macPlay.classList.toggle("is-off", state.paused);
    el.macMute.classList.toggle("is-off", silent);
    label(el.macPlay, state.paused ? "播放" : "暂停", "空格");
    label(el.macMute, state.muted ? "取消静音" : "静音", "M");
    el.macPlay.disabled = state.phase === "error" ||
      (state.phase === "connecting" && !state.native);
    if(document.activeElement !== el.macVolume){
      el.macVolume.value = String(Math.round(state.volume * 100));
    }
    el.macVolume.style.setProperty("--level", el.macVolume.value + "%");
    el.macVolume.setAttribute("aria-valuetext", el.macVolume.value + "%");
    el.macVolume.classList.toggle("is-muted", state.muted);
    el.macPiP.disabled = !state.native;
    el.macPiP.setAttribute("aria-pressed", String(state.pip));
    label(el.macPiP, state.pip ? "退出画中画" : "画中画", "P");
    el.macFloatNote.hidden = !state.pip;
    el.macDecoder.textContent = state.decoder;

    var ready = state.phase === "playing";
    var text = ready ? (state.paused ? "已暂停" : state.behind ? "回到直播" : "LIVE")
      : state.phase === "error" ? "重连中" : state.phase === "buffering" ? "缓冲中" : "连接中";
    el.liveTxt.textContent = text;
    var showBehind = ready && state.behind && !state.paused && Number.isFinite(state.behindBy);
    behindBy.textContent = showBehind ? "−" + Math.round(state.behindBy) + "s" : "";
    el.liveBtn.classList.toggle("pending", !ready || state.paused);
    el.liveBtn.classList.toggle("behind", ready && state.behind && !state.paused);
    el.liveBtn.disabled = !ready || (!state.paused && !state.behind);
    el.liveBtn.title = state.paused ? "继续播放并回到直播（L）" : state.behind ? "回到直播（L）" : "正在直播";

    if(state.muted !== was.muted && intended("mute")){
      osd(state.muted ? "muted" : "sound", state.muted ? "已静音" : "声音已开启", state.muted ? null : state.volume);
    }
    reportChrome();
  }

  /* ---------- Signal panel ---------- */
  var history = [], HISTORY = 90, lastSignal = {};
  function seconds(value){ return Number.isFinite(value) ? value.toFixed(1) + " s" : "—"; }
  function rate(bps){
    return Number.isFinite(bps) && bps > 0
      ? (bps >= 1000000 ? (bps / 1000000).toFixed(1) + " Mbps" : Math.round(bps / 1000) + " kbps") : "—";
  }
  function updateSignal(signal){
    lastSignal = signal || {};
    if(lastSignal.reset) history = [];
    if(Number.isFinite(lastSignal.buffer)){
      history.push(lastSignal.buffer);
      if(history.length > HISTORY) history.shift();
    } else if(!Object.keys(lastSignal).length){
      history = [];
    }
    if(!el.macDetails.hidden) renderSignal();
  }
  function renderSignal(){
    var s = lastSignal;
    el.macProgram.textContent = seconds(s.delay);
    el.macEdgeTitle.textContent = s.edgeKind === "seekable" ? "距可跳转直播点" : "距直播边缘";
    el.macEdge.textContent = seconds(s.edge);
    el.macBuffer.textContent = seconds(s.buffer);
    el.macBuffer.classList.toggle("warn", Number.isFinite(s.buffer) && s.buffer < 4);
    el.macBitrate.textContent = rate(s.bitrate);
    el.macRes.textContent = s.h ? (s.w ? s.w + " × " + s.h : s.h + "p") : "—";
    el.macNet.textContent = rate(s.net);
    el.macSparkValue.textContent = seconds(s.buffer);
    drawSpark();
  }
  /* Buffer over the last minute and a half. The dashed line is the point
     below which the rail has always warned, so a dip towards it is visible
     before it becomes a stall. */
  function drawSpark(){
    var svg = el.macSpark.querySelector("svg");
    if(!svg) return;
    var W = 100, H = 46, top = 18, n = history.length;
    var max = Math.max(16, Math.max.apply(null, history.concat([0])) * 1.15);
    function y(v){ return H - 3 - Math.max(0, Math.min(v, max)) / max * (H - top - 3); }
    var floor = y(4).toFixed(2);
    var html = '<line class="spark-floor" x1="0" x2="' + W + '" y1="' + floor + '" y2="' + floor + '"/>';
    if(n > 1){
      var pts = history.map(function(v, i){
        return (i / (HISTORY - 1) * W + (HISTORY - n) / (HISTORY - 1) * W).toFixed(2) + "," + y(v).toFixed(2);
      });
      var first = pts[0].split(",")[0], last = pts[n - 1].split(",")[0];
      html += '<path class="spark-fill" d="M' + first + "," + H + " L" + pts.join(" L") + " L" + last + "," + H + ' Z"/>';
      html += '<polyline class="spark-line" points="' + pts.join(" ") + '"/>';
    }
    svg.innerHTML = html;
  }
  function showDetails(open){
    el.macDetails.hidden = !open;
    el.macSignal.setAttribute("aria-expanded", String(open));
    if(open) renderSignal();
    reportChrome();
  }
  el.macSignal.addEventListener("click", function(e){
    e.stopPropagation();
    showDetails(el.macDetails.hidden);
  });
  document.addEventListener("pointerdown", function(e){
    if(!el.macSignal.contains(e.target) && !el.macDetails.contains(e.target)) showDetails(false);
  });
  document.addEventListener("keydown", function(e){
    if(e.key === "Escape" && !el.macDetails.hidden){
      e.preventDefault();
      e.stopImmediatePropagation();
      showDetails(false);
      el.macSignal.focus();
    }
  });
  document.addEventListener("focusin", function(e){
    if(e.target !== el.macSignal && !el.macDetails.contains(e.target)) showDetails(false);
  });

  /* ---------- Quality button ---------- */
  function syncQuality(){
    el.qBtn.classList.toggle("is-auto", el.qMode.textContent === "自动" && el.qRes.textContent !== "—");
  }
  new MutationObserver(syncQuality).observe(el.qMode, {childList:true, characterData:true, subtree:true});
  new MutationObserver(syncQuality).observe(el.qRes, {childList:true, characterData:true, subtree:true});

  /* ---------- On-screen display ---------- */
  var ICONS = {
    sound:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h3l4-3v12l-4-3H4z" fill="currentColor" stroke="none"/><path d="M15 9a4.5 4.5 0 0 1 0 6m2.5-8a7.5 7.5 0 0 1 0 10"/></svg>',
    muted:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h3l4-3v12l-4-3H4z" fill="currentColor" stroke="none"/><path d="m15 10 4 4m0-4-4 4"/></svg>',
    source:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><path d="M8.5 15.5a5 5 0 0 1 0-7m7 0a5 5 0 0 1 0 7M5.6 18.4a9 9 0 0 1 0-12.8m12.8 0a9 9 0 0 1 0 12.8"/></svg>',
    live:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4.5" fill="#ff453a"/></svg>',
    pin:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3.5" y="6" width="17" height="13" rx="2"/><path d="M8 3h8"/></svg>'
  };
  var osdEl = document.createElement("div");
  osdEl.className = "mac-osd";
  osdEl.setAttribute("role", "status");
  osdEl.innerHTML = '<span class="osd-icon"></span><span class="osd-text"></span><span class="osd-meter" hidden><i></i></span>';
  document.body.appendChild(osdEl);
  var osdTimer = null;
  function osd(icon, text, level){
    osdEl.querySelector(".osd-icon").innerHTML = ICONS[icon] || "";
    osdEl.querySelector(".osd-text").textContent = text;
    var meter = osdEl.querySelector(".osd-meter");
    meter.hidden = !(typeof level === "number" && isFinite(level));
    if(!meter.hidden) meter.firstChild.style.width = Math.round(Math.max(0, Math.min(1, level)) * 100) + "%";
    osdEl.classList.add("on");
    clearTimeout(osdTimer);
    osdTimer = setTimeout(function(){ osdEl.classList.remove("on"); }, 1300);
  }

  /* ---------- Volume from the keyboard, the wheel and the menu bar ---------- */
  function nudgeVolume(delta){
    if(!actions) return;
    var v = Math.round(Math.max(0, Math.min(1, state.volume + delta)) * 100) / 100;
    if(state.muted && delta > 0) actions.mute(false);
    actions.volume(v, state.muted && delta <= 0);
    updatePlayback({volume:v, muted:state.muted && delta <= 0});
    osd(v === 0 || state.muted ? "muted" : "sound", "音量 " + Math.round(v * 100) + "%", v);
  }
  var wheelCarry = 0;
  el.macVolume.parentElement.addEventListener("wheel", function(e){
    e.preventDefault();
    wheelCarry += (Math.abs(e.deltaY) > Math.abs(e.deltaX) ? -e.deltaY : e.deltaX);
    if(Math.abs(wheelCarry) < 24) return;
    nudgeVolume(wheelCarry > 0 ? .05 : -.05);
    wheelCarry = 0;
  }, {passive:false});

  /* ---------- Sources ---------- */
  var sources = [], currentSource = null;
  function setSources(list, current){
    var changed = currentSource !== null && current !== currentSource;
    sources = list.map(function(s){ return {id:s.id, name:s.name, note:s.note || ""}; });
    currentSource = current;
    post({a:"sources", list:sources, current:current});
    if(changed){
      var s = sources.filter(function(x){ return x.id === current; })[0];
      if(s) osd("source", "信号源 · " + s.name);
    }
    /* The shortcut for each source, shown where the source is chosen. */
    [].slice.call(document.querySelectorAll("#sList .q-item")).forEach(function(item, i){
      if(i > 8 || item.querySelector(".q-key")) return;
      var key = document.createElement("span");
      key.className = "q-key";
      key.textContent = "⌘" + (i + 1);
      item.appendChild(key);
    });
  }

  /* ---------- Keyboard additions ----------
     Registered before app.js, which deliberately ignores the arrow keys on a
     Mac: they belong to a television's remote there. Here they are volume. */
  function menuOpen(){
    return [].slice.call(document.querySelectorAll(".q-pop")).some(function(p){ return !p.hidden; });
  }
  document.addEventListener("keydown", function(e){
    if(e.ctrlKey || e.altKey || e.repeat && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    var tag = (document.activeElement && document.activeElement.tagName) || "";
    if(tag === "INPUT" || tag === "TEXTAREA" || menuOpen()) return;
    var k = (e.key || "").toLowerCase();
    if(e.metaKey){
      /* The menu bar owns Command shortcuts. A digit is handled here too only
         because the menu is built from what the page reports and may not
         exist yet on the first launch. */
      if(/^[1-9]$/.test(k) && !window.__bbgMenuSources){ e.preventDefault(); command("source", parseInt(k, 10) - 1); }
      return;
    }
    if(k === "arrowup" || k === "arrowdown"){
      e.preventDefault();
      nudgeVolume(k === "arrowup" ? .05 : -.05);
    } else if(k === "m"){
      expectOsd("mute");
    } else if(k === "l"){
      if(state.behind || state.paused) osd("live", "回到直播");
    } else if(k === "i"){
      e.preventDefault();
      showDetails(el.macDetails.hidden);
    }
  }, true);

  /* ---------- Commands from the menu bar ---------- */
  function command(name, arg){
    if(!actions) return false;
    switch(name){
      case "play": actions.play(); return true;
      case "mute": expectOsd("mute"); actions.mute(!state.muted); return true;
      case "volumeUp": nudgeVolume(.1); return true;
      case "volumeDown": nudgeVolume(-.1); return true;
      case "live":
        if(state.behind || state.paused) osd("live", "回到直播");
        actions.live(); return true;
      case "details": wakeChrome(); showDetails(el.macDetails.hidden); return true;
      case "pip": actions.pip(); return true;
      case "fullscreen": actions.fullscreen(); return true;
      case "source":
        var s = typeof arg === "number" ? sources[arg] : sources.filter(function(x){ return x.id === arg; })[0];
        if(s) actions.source(s.id);
        return true;
      case "pinned": osd("pin", arg ? "窗口保持在最前" : "窗口不再保持在最前"); return true;
    }
    return false;
  }

  /* ---------- Chrome visibility, reported to the shell ----------
     The capsule's rectangle lets the shell put a real NSVisualEffectView under
     it while AVPlayer draws the picture, and the visibility lets it fade the
     window buttons together with the bars. Both are sent only on change. */
  var hovering = false, lastChrome = "", chromeQueued = false;
  function chromeVisible(){ return !body.classList.contains("idle"); }
  function reportChrome(){
    if(chromeQueued) return;
    chromeQueued = true;
    requestAnimationFrame(function(){
      chromeQueued = false;
      var visible = chromeVisible(), msg = {a:"chrome", visible:visible};
      if(root.classList.contains("native") && !state.pip){
        var r = rail.getBoundingClientRect();
        var radius = parseFloat(getComputedStyle(rail).borderTopLeftRadius) || 16;
        if(r.width > 0 && r.height > 0) msg.hud = {x:r.left, y:r.top, w:r.width, h:r.height, r:radius};
      }
      var key = JSON.stringify(msg);
      if(key === lastChrome) return;
      lastChrome = key;
      post(msg);
    });
  }
  new MutationObserver(reportChrome).observe(body, {attributes:true, attributeFilter:["class"]});
  new MutationObserver(reportChrome).observe(root, {attributes:true, attributeFilter:["class"]});
  if(window.ResizeObserver) new ResizeObserver(reportChrome).observe(rail);
  addEventListener("resize", reportChrome);

  /* Controls under the pointer stay up, and a pointer that leaves the window
     takes the chrome with it shortly after - nobody is looking at it then. */
  [rail, bar].forEach(function(node){
    node.addEventListener("pointerenter", function(){ hovering = true; });
    node.addEventListener("pointerleave", function(){ hovering = false; });
  });
  var leaveTimer = null;
  root.addEventListener("mouseleave", function(){
    hovering = false;
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(function(){
      if(window.__bbgIdle) window.__bbgIdle.sleep();
    }, 900);
  });
  root.addEventListener("mouseenter", function(){ clearTimeout(leaveTimer); });
  function wakeChrome(){ if(window.__bbgIdle) window.__bbgIdle.wake(); }

  window.__bbgMac = {command:command};
  window.__bbgMacChrome = {
    bind:function(a){
      actions = a;
      el.macPlay.addEventListener("click", actions.play);
      el.macMute.addEventListener("click", function(){ actions.mute(!state.muted); });
      el.macVolume.addEventListener("input", function(){
        var volume = Number(el.macVolume.value) / 100;
        el.macVolume.style.setProperty("--level", el.macVolume.value + "%");
        el.macVolume.setAttribute("aria-valuetext", el.macVolume.value + "%");
        actions.volume(volume, state.muted);
      });
      el.macPiP.addEventListener("click", actions.pip);
      el.macReturn.addEventListener("click", function(){
        actions.pip();
        el.macPiP.focus();
      });
    },
    updatePlayback:updatePlayback,
    updateSignal:updateSignal,
    setSources:setSources,
    osd:osd,
    isMuted:function(){ return state.muted; },
    canHideControls:function(){
      return !hovering && el.macDetails.hidden && state.phase === "playing" && !state.paused && !state.pip;
    }
  };
  updatePlayback({});
  root.classList.add("mac-chrome");
})();
