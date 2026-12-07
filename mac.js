/* Bloomberg Live for macOS - controls shared by the native and WebKit decoders.

   Owns the chrome described in mac.css: the line of controls over the bottom
   of the picture, the signal panel, the on-screen display, keyboard
   additions, and the bridge to the shell - which draws the source and quality
   menu natively when it can, and fades the window buttons with the chrome. */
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

  /* ---------- One line ----------
     The markup is shared with the browser and the television, whose rail is a
     single row of text. On a Mac the same controls are regrouped: what the
     picture is doing on the left, what is being watched and where on the
     right. See mac.css for why there is nothing else. */
  function div(cls){ var d = document.createElement("div"); d.className = cls; return d; }
  var row = div("mk-row"), start = div("mk-side mk-start"), end = div("mk-side mk-end");

  /* What is being watched, as one pop-up button: ASIA · 1080p. */
  var picker = document.createElement("button");
  picker.type = "button";
  picker.className = "mk-picker";
  picker.setAttribute("aria-haspopup", "menu");
  picker.setAttribute("aria-expanded", "false");
  picker.title = "信号源与画质（S）";
  picker.innerHTML = '<span class="mk-s"></span><span class="mk-dot">·</span><span class="mk-q"></span>' +
    '<svg viewBox="0 0 10 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 5.2 5 2.2l3 3M2 8.8l3 3 3-3"/></svg>';
  var pickerSource = picker.querySelector(".mk-s"), pickerQuality = picker.querySelector(".mk-q");

  [el.sBtn, el.qBtn].forEach(function(b){ b.closest(".qsel").classList.add("mk-pair"); });
  start.append(el.macPlay, el.macMute, el.macVolume, el.liveBtn);
  end.append(picker, el.sBtn.closest(".qsel"), el.qBtn.closest(".qsel"),
    el.macSignal.closest(".qsel"), el.macPiP, el.fsBtn);
  row.append(start, end);
  rail.append(row);

  var behindBy = document.createElement("span");
  behindBy.className = "behind-by";
  el.liveBtn.appendChild(behindBy);

  /* Glyphs in the platform's own vocabulary: diagonal arrows for full screen
     rather than four corners, a speaker whose waves follow the level, an
     information mark for the signal panel, the up-and-down chevron of a
     pop-up button, and the eight-spoke spinner. */
  function svg(node, viewBox, html, stroke){
    var g = node.querySelector("svg");
    if(viewBox) g.setAttribute("viewBox", viewBox);
    if(stroke) g.setAttribute("stroke-width", stroke);
    g.innerHTML = html;
  }
  svg(el.fsBtn, null,
    '<g class="fs-enter"><path d="M13.5 4.5h6v6"/><path d="M19.5 4.5 13 11"/><path d="M10.5 19.5h-6v-6"/><path d="M4.5 19.5 11 13"/></g>' +
    '<g class="fs-exit"><path d="M14 4.5V10h5.5"/><path d="M14 10l5.5-5.5"/><path d="M10 19.5V14H4.5"/><path d="M10 14l-5.5 5.5"/></g>', "1.7");
  svg(el.macMute, null,
    '<path d="M3.5 9.6c0-.6.4-1 1-1h2.7l3.9-3.3c.6-.5 1.5-.1 1.5.7v12c0 .8-.9 1.2-1.5.7l-3.9-3.3H4.5c-.6 0-1-.4-1-1z" fill="currentColor" stroke="none"/>' +
    '<g class="icon-on"><path class="wave-1" d="M15.3 9.2a4 4 0 0 1 0 5.6"/><path class="wave-2" d="M17.9 6.6a7.6 7.6 0 0 1 0 10.8"/></g>' +
    '<path class="icon-off" d="m15.5 10 4 4m0-4-4 4"/>');
  svg(el.macSignal, null,
    '<circle cx="12" cy="12" r="8.75"/><path d="M12 11v5.2"/><circle cx="12" cy="7.9" r="1.05" fill="currentColor" stroke="none"/>', "1.6");
  [el.sBtn, el.qBtn].forEach(function(b){
    var chev = b.querySelector(".q-chev");
    chev.setAttribute("viewBox", "0 0 10 14");
    chev.setAttribute("stroke-width", "1.6");
    chev.innerHTML = '<path d="M2 5.2 5 2.2l3 3M2 8.8l3 3 3-3"/>';
  });
  var spinner = document.querySelector(".state .spinner");
  if(spinner){
    var spokes = "";
    for(var i = 0; i < 8; i++){
      spokes += '<rect x="11" y="1.5" width="2" height="6" rx="1" transform="rotate(' + (i * 45) +
        ' 12 12)" fill="#fff" opacity="' + (1 - i * .11).toFixed(2) + '"/>';
    }
    spinner.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + spokes + '</svg>';
  }

  /* ---------- Menus ----------
     A current shell draws the source and quality menu itself: a real menu,
     with the system's vibrancy, type, keyboard handling and checkmarks. This
     page only describes it. Shell 3 takes both lists as one menu in two
     sections behind the single picker; shell 2 takes them one at a time
     behind two buttons; anything older gets the page's own menus, placed
     over the button that opened them. */
  var shellVersion = window.__bbgShellVersion || 0;
  function nativeMenus(){ return shellVersion >= 2; }
  var combined = shellVersion >= 3;
  root.classList.toggle("mk-combined", combined);

  function placeMenu(pop, button){
    if(pop.hidden) return;
    var r = rail.getBoundingClientRect(), line = row.getBoundingClientRect();
    if(pop === el.macDetails){
      // Its button is not on the picture; the panel stands over the right end.
      pop.style.left = "auto";
      pop.style.bottom = Math.round(r.bottom - line.top + 6) + "px";
      return;
    }
    var b = button.getBoundingClientRect();
    var left = Math.max(6, Math.min(b.right - r.left - pop.offsetWidth + 6, r.width - pop.offsetWidth - 6));
    pop.style.left = Math.round(left) + "px";
    pop.style.bottom = Math.round(r.bottom - b.top + 8) + "px";
  }
  [["sMenu", el.sBtn], ["qMenu", el.qBtn], ["macDetails", el.macSignal]].forEach(function(pair){
    var pop = document.getElementById(pair[0]);
    if(!pop) return;
    new MutationObserver(function(){ placeMenu(pop, pair[1]); })
      .observe(pop, {attributes:true, attributeFilter:["hidden"]});
  });

  /* The page's own lists are the single source of truth for both menus. */
  function menuItems(kind){
    if(kind === "quality" && el.qBtn.disabled) return [];
    return [].map.call(document.querySelectorAll(kind === "source" ? "#sList .q-item" : "#qList .q-item"),
      function(item, i){
        var name = item.querySelector(".q-lbl"), detail = item.querySelector(".q-rate");
        return {
          id: item.getAttribute(kind === "source" ? "data-src" : "data-level") || "",
          title: name ? name.textContent : "",
          detail: detail ? detail.textContent : "",
          checked: item.getAttribute("aria-selected") === "true",
          key: kind === "source" && i < 9 ? String(i + 1) : ""
        };
      });
  }
  var menuHold = false, menuButton = null;
  function postMenu(button, message){
    var b = button.getBoundingClientRect();
    menuHold = true;
    menuButton = button;
    button.setAttribute("aria-expanded", "true");
    message.a = "menu";
    message.x = b.left; message.y = b.top; message.w = b.width; message.h = b.height;
    // The button is at the right-hand end, so the menu grows leftwards from it.
    message.align = b.left + b.width / 2 > innerWidth / 2 ? "right" : "left";
    post(message);
  }
  function showNativeMenu(kind){
    var button = kind === "source" ? el.sBtn : el.qBtn;
    var items = menuItems(kind);
    if(button.disabled || !items.length) return;
    postMenu(button, {kind:kind, items:items});
  }
  function showPickerMenu(){
    var sections = [{kind:"source", title:"信号源", items:menuItems("source")},
      {kind:"quality", title:"画质", items:menuItems("quality")}].filter(function(x){ return x.items.length; });
    if(!sections.length) return;
    postMenu(picker, {sections:sections});
  }
  picker.addEventListener("click", function(e){
    e.stopPropagation();
    showPickerMenu();
  });
  document.addEventListener("click", function(e){
    if(!nativeMenus()) return;
    var button = e.target.closest && e.target.closest("#sBtn, #qBtn");
    if(!button) return;
    e.preventDefault();
    e.stopPropagation();
    showNativeMenu(button === el.sBtn ? "source" : "quality");
  }, true);

  /* The picker reads ASIA · 1080p: the feed, then the picture on screen. An
     automatic choice needs no word of its own - the menu says it - but a
     pinned rung that could not hold shows the arrow app.js gives it. */
  function syncPicker(){
    pickerSource.textContent = el.sBtn.querySelector("#sName").textContent;
    var q = "";
    if(!el.qBtn.disabled){
      q = el.qBtn.classList.contains("fallen") ? el.qMode.textContent : el.qRes.textContent;
      if(q === "—") q = "";
    }
    pickerQuality.textContent = q;
    picker.setAttribute("aria-label", "信号源 " + pickerSource.textContent + (q ? "，画质 " + q : ""));
  }
  [el.sBtn, el.qMode, el.qRes].forEach(function(node){
    new MutationObserver(syncPicker).observe(node, {childList:true, characterData:true, subtree:true});
  });
  new MutationObserver(syncPicker).observe(el.qBtn, {attributes:true, attributeFilter:["disabled", "class"]});
  syncPicker();

  function pick(arg){
    var at = String(arg || "").indexOf(":");
    if(at < 0) return;
    var kind = arg.slice(0, at), id = arg.slice(at + 1);
    var items = document.querySelectorAll(kind === "source" ? "#sList .q-item" : "#qList .q-item");
    [].some.call(items, function(item){
      if(item.getAttribute(kind === "source" ? "data-src" : "data-level") !== id) return false;
      item.click();
      return true;
    });
  }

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
    /* LIVE while the picture is the broadcast. Behind it, the badge becomes
       the way back, with the distance beside it - the only state in which
       there is anything to do here, so the only one in which it is a button. */
    var text = ready ? (state.behind ? "回到直播" : "LIVE")
      : state.phase === "error" ? "重连中" : state.phase === "buffering" ? "缓冲中" : "连接中";
    el.liveTxt.textContent = text;
    var showBehind = ready && state.behind && Number.isFinite(state.behindBy) && state.behindBy >= 1;
    behindBy.textContent = showBehind ? "−" + formatBehind(state.behindBy) : "";
    el.liveBtn.classList.toggle("pending", !ready);
    el.liveBtn.classList.toggle("paused", ready && state.paused && !state.behind);
    el.liveBtn.classList.toggle("behind", ready && state.behind);
    el.liveBtn.disabled = !ready || !state.behind;
    el.liveBtn.title = state.behind ? "落后直播 " + Math.round(state.behindBy || 0) + " 秒，点按回到直播（L）"
      : state.paused ? "继续播放（空格）" : ready ? "正在直播" : "";
    el.macMute.classList.toggle("vol-low", state.volume < .4);

    if(state.muted !== was.muted && intended("mute")){
      osd(state.muted ? "muted" : "sound", state.muted ? "已静音" : "声音已开启", state.muted ? null : state.volume);
    }
    reportChrome();
  }

  /* Minutes and seconds, as a clock reads: -0:34, -1:05. */
  function formatBehind(s){
    s = Math.round(s);
    return Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);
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
  function onWheel(e){
    e.preventDefault();
    wheelCarry += (Math.abs(e.deltaY) > Math.abs(e.deltaX) ? -e.deltaY : e.deltaX);
    if(Math.abs(wheelCarry) < 24) return;
    nudgeVolume(wheelCarry > 0 ? .05 : -.05);
    wheelCarry = 0;
  }
  [el.macMute, el.macVolume].forEach(function(n){ n.addEventListener("wheel", onWheel, {passive:false}); });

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
    if(k === "s" && nativeMenus()){
      e.preventDefault();
      e.stopPropagation();
      wakeChrome();
      if(combined) showPickerMenu(); else showNativeMenu("source");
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
      case "pick": pick(arg); return true;
      case "hold":
        menuHold = !!arg;
        if(!menuHold){
          [el.sBtn, el.qBtn, picker].forEach(function(b){ b.setAttribute("aria-expanded", "false"); });
          menuButton = null;
          wakeChrome();
        }
        return true;
      case "clocks": root.classList.toggle("mk-noclocks", !arg); return true;
    }
    return false;
  }

  /* ---------- Chrome visibility, reported to the shell ----------
     So the window buttons fade with the chrome. Sent only on change. */
  var hovering = false, lastChrome = "", chromeQueued = false;
  function chromeVisible(){ return !body.classList.contains("idle"); }
  function reportChrome(){
    if(chromeQueued) return;
    chromeQueued = true;
    requestAnimationFrame(function(){
      chromeQueued = false;
      var msg = {a:"chrome", visible:chromeVisible()};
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
      return !hovering && !menuHold && el.macDetails.hidden && state.phase === "playing" && !state.paused && !state.pip;
    }
  };
  updatePlayback({});
  root.classList.add("mac-chrome");
})();
