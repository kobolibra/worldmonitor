/* Bloomberg Live - player, controls, clocks.
   Split out of index.html so the two can be edited independently. */
(function(){
  "use strict";

  /* Parallel Bloomberg feeds. The L-bar graphics package is baked into the
     encoded picture, not an overlay, and nothing in the manifest declares it,
     so it has to be a choice. ASIA leads because its origin is nearest.

     The television distribution of this channel is deliberately absent here.
     Its top rungs are HEVC and its edge sends no Access-Control-Allow-Origin,
     so hls.js can neither fetch nor decode it. native.js adds it back, but
     only when a shell with a hardware decoder is present. */
  var SOURCES = [
    {id:"asia",    name:"ASIA",   note:"\u4e9a\u6d32 \u00b7 \u56de\u6e90\u6700\u8fd1", url:"https://www.bloomberg.com/media-manifest/streams/asia.m3u8"},
    {id:"phoenix", name:"US ALT", note:"\u7f8e\u4e1c \u00b7 \u5e26\u884c\u60c5\u6761", url:"https://www.bloomberg.com/media-manifest/streams/phoenix-us.m3u8"},
    {id:"us",      name:"US",     note:"\u7f8e\u56fd \u00b7 \u6570\u5b57\u7248",   url:"https://www.bloomberg.com/media-manifest/streams/us.m3u8"},
    {id:"eu",      name:"EUROPE", note:"\u6b27\u6d32\u9891\u9053",       url:"https://www.bloomberg.com/media-manifest/streams/eu.m3u8"},
    {id:"aus",     name:"AU",     note:"\u6fb3\u6d32\u9891\u9053",       url:"https://www.bloomberg.com/media-manifest/streams/aus.m3u8"}
  ];

  /* Present only inside our own shells; null in a browser tab. */
  var NAT = null;
  try{ NAT = window.__bbgNative || null; }catch(e){}
  var MAC = window.__bbgMacChrome || null;
  if(NAT && NAT.extraSources) SOURCES = SOURCES.concat(NAT.extraSources);

  function sourceById(id){
    for(var si = 0; si < SOURCES.length; si++) if(SOURCES[si].id === id) return SOURCES[si];
    return SOURCES[0];
  }

  /* One time reset: the pinned era wrote an explicit 1080p into storage, which
     would be read back and re-applied as a hard lock on every load. */
  try{
    if(localStorage.getItem("bbg.pref") !== "2"){
      localStorage.removeItem("bbg.quality");
      localStorage.setItem("bbg.pref", "2");
    }
  }catch(e){}

  var currentSource = SOURCES[0];
  try{
    var savedSource = localStorage.getItem("bbg.source");
    if(savedSource) currentSource = sourceById(savedSource);
  }catch(e){}
  function streamUrl(){ return currentSource.url; }

  /* Auto by default, and auto means auto. An explicit pick is a real lock.
     Stored as a picture height, never a level index: indices belong to one
     manifest and would point at an unrelated rung on another feed. */
  var prefQuality = "auto";
  try{
    var savedQuality = localStorage.getItem("bbg.quality");
    if(savedQuality) prefQuality = savedQuality;
  }catch(e){}
  function savePref(v){
    prefQuality = v;
    try{ localStorage.setItem("bbg.quality", v); }catch(e){}
  }

  /* Sound on by default.

     The muted start was inherited from ordinary web practice, where autoplay
     with sound is refused until the page has seen a gesture, and the escape
     hatch was a click on the picture. On a television that escape hatch does
     not exist: a remote sends arrow keys, and until now the focus ring covered
     the rail only, so the one control that could restore sound was the one
     control a remote could never reach.

     It was also unnecessary in the two places it hurt most. The Android shell
     sets setMediaPlaybackRequiresUserGesture(false) and the macOS shell sets
     mediaTypesRequiringUserActionForPlayback to none, so both allow unmuted
     autoplay outright. Only a plain browser tab can still refuse, and that
     refusal is detectable at play time - so ask for sound first and degrade
     only if actually turned down. */
  var wantSound = true;
  try{
    if(localStorage.getItem("bbg.sound") === "0") wantSound = false;
  }catch(e){}
  /* True only when the browser, not the viewer, imposed the silence. */
  var forcedMute = false;
  function saveSound(on){
    wantSound = !!on;
    try{ localStorage.setItem("bbg.sound", on ? "1" : "0"); }catch(e){}
  }

  function $(id){ return document.getElementById(id); }

  var video    = $("video");
  var screenEl = $("screen");
  var stateEl  = $("state");
  var stateTxt = $("stateText");
  var stateSub = $("stateSub");
  var retryBtn = $("retryNow");
  var hintEl   = $("hint");
  var liveBtn  = $("liveBtn");
  var liveTxt  = $("liveTxt");
  var statRate = $("statRate");
  var statBuf  = $("statBuf");
  var statLat  = $("statLat");

  var sBtn = $("sBtn"), sName = $("sName"), sMenu = $("sMenu"), sList = $("sList");
  var qBtn = $("qBtn"), qMode = $("qMode"), qRes = $("qRes");
  var qMenu = $("qMenu"), qList = $("qList"), qFoot = $("qFoot"), qSrc = $("qSrc");

  /* Fullscreen is shared by the television rail and the Mac controls. */
  var fsBtn = $("fsBtn"), fsTxt = $("fsTxt");

  /* The layer that holds the header, the picture and the rail. This is what
     fullscreen expands. */
  var appEl = document.querySelector(".app");

  var hls = null;
  var retryTimer = null, countdownTimer = null;
  var retryCount = 0, netRecovery = 0, mediaRecovery = 0;
  var session = 0, videoEvents = null;
  var lastProgress = 0, lastPosition = NaN, healthySince = 0;
  var played = false, waiting = false, autoplayBlocked = false, systemFallback = false;
  var timing = null, baseTarget = null, programFragment = null;
  var measuredBps = 0;
  var fragSecs = 0;
  var heightIndex = {};

  /* The rung asked for, as a height: hls.js renumbers hls.levels when it drops
     a failing one, so a captured index would later mean something else. */
  var lockedHeight = null;
  var relockTries = 0, relockTimer = null;
  var RELOCK_DELAYS = [4000, 10000, 20000];

  var LOCK_OK    = "\u5df2\u9501\u5b9a\u8be5\u6863\u4f4d\uff0c\u4e0d\u4f1a\u518d\u81ea\u52a8\u53d8\u52a8\u3002\u5982\u679c\u5361\u987f\uff0c\u6539\u56de\u300c\u81ea\u52a8\u300d\u8ba9\u64ad\u653e\u5668\u81ea\u5df1\u6839\u636e\u5b9e\u9645\u5e26\u5bbd\u9009\u62e9\u3002";
  var LOCK_RETRY = "\u8be5\u6863\u4f4d\u521a\u624d\u52a0\u8f7d\u5931\u8d25\uff0c\u64ad\u653e\u5668\u4e34\u65f6\u9000\u5230\u4e86\u4f4e\u6863\u4fdd\u4f4f\u753b\u9762\u3002\u6b63\u5728\u5207\u56de\u2014\u2014\u5982\u679c\u53cd\u590d\u53d1\u751f\uff0c\u8bf4\u660e\u5f53\u524d\u7ebf\u8def\u5582\u4e0d\u52a8\u8fd9\u4e00\u6863\u3002";
  var LOCK_LOST  = "\u8be5\u6863\u4f4d\u5728\u5f53\u524d\u7ebf\u8def\u4e0a\u6301\u7eed\u52a0\u8f7d\u5931\u8d25\uff0c\u5df2\u505c\u6b62\u91cd\u8bd5\u3002\u6362\u4e00\u4e2a\u66f4\u8fd1\u7684\u4fe1\u53f7\u6e90\uff0c\u6216\u6539\u56de\u300c\u81ea\u52a8\u300d\u3002";

  function noop(){}
  function setTitle(p){ document.title = p ? (p + " \u00b7 Bloomberg Live") : "Bloomberg Live"; }
  function nativeOk(){ return !!video.canPlayType("application/vnd.apple.mpegurl"); }

  function showLoading(text, sub){
    if(MAC) MAC.updatePlayback({phase: /缓冲/.test(text) ? "buffering" : "connecting"});
    stateEl.hidden = false; stateEl.classList.remove("error");
    stateTxt.textContent = text; stateSub.textContent = sub || "";
    setTitle(retryCount ? "\u91cd\u8fde\u4e2d" : "");
  }
  function showError(sub){
    if(MAC) MAC.updatePlayback({phase:"error"});
    stateEl.hidden = false; stateEl.classList.add("error");
    stateSub.textContent = sub || ""; setTitle("\u91cd\u8fde\u4e2d");
  }
  function clearState(){
    if(MAC){
      MAC.updatePlayback({phase:"playing"});
      wake();
    }
    stateEl.hidden = true; stateEl.classList.remove("error");
    stateTxt.textContent = ""; stateSub.textContent = ""; setTitle("");
  }
  function showHint(){ hintEl.classList.remove("show"); void hintEl.offsetWidth; hintEl.classList.add("show"); }
  function stopWebPlayback(){
    if(videoEvents){ videoEvents(); videoEvents = null; }
    if(hls){
      var previous = hls;
      hls = null;
      previous.destroy();
    }
    video.pause();
    if(video.hasAttribute("src")){ video.removeAttribute("src"); video.load(); }
  }

  function backoffMs(n){
    var steps = [3000, 5000, 8000, 13000, 21000, 30000];
    return steps[Math.min(n - 1, steps.length - 1)];
  }
  function scheduleRetry(reason, sub){
    retryCount++;
    var wait = backoffMs(retryCount), due = Date.now() + wait;
    var label = reason || "\u76f4\u64ad\u8fde\u63a5\u4e2d\u65ad";
    showError(sub);
    clearInterval(countdownTimer);
    function tick(){
      var left = Math.max(0, Math.ceil((due - Date.now()) / 1000));
      stateTxt.textContent = label + " \u00b7 " + left + " \u79d2\u540e\u91cd\u8bd5\uff08\u7b2c " + retryCount + " \u6b21\uff09";
    }
    tick();
    countdownTimer = setInterval(tick, 250);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(playHls, wait);
  }
  retryBtn.addEventListener("click", function(){
    clearTimeout(retryTimer); clearInterval(countdownTimer); playHls();
  });

  /* ---------- Popovers ---------- */
  function closeMenu(btn, pop){ pop.hidden = true; btn.setAttribute("aria-expanded", "false"); }
  function closeAllMenus(){ closeMenu(qBtn, qMenu); closeMenu(sBtn, sMenu); }
  function openMenu(btn, pop, list){
    if(btn.disabled) return;
    closeAllMenus();
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    var sel = list.querySelector('.q-item[aria-selected="true"]') || list.querySelector(".q-item");
    if(sel) sel.focus();
  }
  function wireMenu(btn, pop, list){
    btn.addEventListener("click", function(e){
      e.stopPropagation();
      if(pop.hidden) openMenu(btn, pop, list); else closeMenu(btn, pop);
    });
    pop.addEventListener("click", function(e){ e.stopPropagation(); });
    pop.addEventListener("keydown", function(e){
      var items = [].slice.call(list.querySelectorAll(".q-item"));
      if(!items.length) return;
      var i = items.indexOf(document.activeElement), k = e.key;
      if(k === "ArrowDown" || k === "ArrowUp"){
        e.preventDefault();
        var n = (i < 0) ? 0 : (i + (k === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[n].focus();
      } else if(k === "Home"){ e.preventDefault(); items[0].focus(); }
      else if(k === "End"){ e.preventDefault(); items[items.length - 1].focus(); }
      else if(k === "Escape" || k === "Tab"){
        if(k === "Escape" || !MAC) e.preventDefault();
        closeMenu(btn, pop);
        btn.focus();
      }
    });
  }
  wireMenu(sBtn, sMenu, sList);
  wireMenu(qBtn, qMenu, qList);
  document.addEventListener("click", closeAllMenus);
  function closeQMenu(){ closeMenu(qBtn, qMenu); }

  /* ---------- Cinema mode, fullscreen, idle chrome, remote ----------
     These are two different things and conflating them was the original bug.
     Cinema mode floats the header and the rail over the picture and then fades
     them. Fullscreen makes the window itself fill the display. The button has
     to do both, in that order.

     Faults found here, in the order they were introduced:

     1. The request expanded the picture element alone. The header and the rail
        live outside it, so during fullscreen the source and quality menus were
        not merely hidden but absent.
     2. The request was wrapped in a try block. requestFullscreen reports a
        refusal by rejecting its promise, which no try block can see, so a
        refusal looked exactly like success.
     3. Inside a native shell the page is the wrong place to ask. A WKWebView
        cannot resize its own window, and the Android shell already occupies the
        whole display.
     4. The root element is not a valid thing to expand in practice. WebKit does
        not stretch <html> to the fullscreen surface: it keeps the old box and
        pins it to one corner, which is why the page ended up small in the lower
        left with black above and to the right. An ordinary element is stretched
        by the user agent, so the request now goes to the layer that holds the
        header, the picture and the rail.
     5. Hiding the chrome was blocked by focus. Clicking the button leaves it
        focused, and the idle timer deliberately refuses to hide a focused
        control, so on a desktop the two bars would never fade - the exact
        complaint that fullscreen "only hides the bars" was in fact fullscreen
        not hiding them at all. Entering now drops focus and fades at once.
     6. That refusal was then only lifted for a device recognised as a
        television. Recognition is a guess - the ?tv=1 flag depends on Android
        reporting a television UI mode, and the user agent list is a list of
        names - so on any set-top box that guesses wrong, the first press of a
        remote moved focus onto a rail button and the chrome was pinned open
        forever after. Nothing may depend on that guess: whatever the device,
        an idle period releases the focused control and hides the bars, and the
        focus is handed straight back when they return.
     7. The picture was not in the focus ring at all. Everything a remote could
        reach was a rail button or the LIVE badge, so the cursor could only ever
        be inside the chrome, and pressing anything to look at the programme was
        impossible: the viewer was permanently parked on the furniture. The
        stage is now a focusable row of its own, between the LIVE badge above
        and the rail below, so up and down walk badge - picture - rail. Landing
        on the picture is also the honest way to dismiss the bars, because the
        idle timer never had a reason to hold them open once focus is off them.

     A remote is also not a keyboard: fullscreen used to exist only as an F key
     binding, which on a television means not at all. */
  var body = document.body;
  var IDLE_MS = 4200;
  var ENTER_MS = 700;
  var idleTimer = null;

  /* The host app appends ?tv=1 when Android reports a television UI mode; the
     user agent test is only a fallback for a plain browser on a TV stick.
     Treat this as a hint for sizing, never as a precondition for a control
     working at all. */
  var isTv = /(^|[?&])tv=1(&|$)/.test(location.search) ||
    /Android TV|Google TV|GoogleTV|SMART-TV|SmartTV|BRAVIA|AFT[A-Z]|CrKey|Web0S|Tizen/i.test(navigator.userAgent || "");

  /* Android WebView announces itself with a wv token; a browser on Android does
     not carry it. Our Android shell is always immersive fullscreen already. */
  var inWebViewShell = /;\s*wv[);]/.test(navigator.userAgent || "") ||
    /\bwv\b/.test(navigator.userAgent || "");

  /* The control the idle timer took focus away from, so the next press of a
     remote resumes from where the viewer was rather than snapping back to the
     first button on the rail. */
  var parkedFocus = null;

  /* On a Mac the picture is always the whole window and the chrome always
     floats over it, so the floating layout is permanent there and fullscreen
     is tracked on its own. Everywhere else the two are the same thing. */
  var fullscreenOn = false;
  function inCinema(){ return !!MAC || body.classList.contains("cinema"); }
  function isCtrl(el){
    return !!(el && el.classList &&
      (el.classList.contains("q-btn") || el.classList.contains("live")));
  }
  function sleep(){
    if(!inCinema()) return;
    /* An open menu is an active conversation; never pull it out from under. */
    if(!qMenu.hidden || !sMenu.hidden || (MAC && !MAC.canHideControls())) return;
    // A keyboard-focused slider should stay reachable while it is adjusted.
    if(MAC && document.activeElement && document.activeElement.matches(".rail :focus-visible")) return;
    var a = document.activeElement;
    if(isCtrl(a)){
      /* With a remote, focus lives on a control permanently, so refusing to
         hide while something is focused would mean never hiding again after
         the first button press. Let it go instead, and remember it. */
      parkedFocus = a;
      try{ a.blur(); }catch(e){}
    }
    body.classList.add("idle");
  }
  function wake(){
    var wasHidden = body.classList.contains("idle");
    body.classList.remove("idle");
    if(wasHidden && parkedFocus){
      /* Only if nothing else has taken focus in the meantime. */
      var a = document.activeElement;
      if(!a || a === body || a === document.documentElement){
        try{ parkedFocus.focus(); }catch(e){}
      }
    }
    parkedFocus = null;
    clearTimeout(idleTimer);
    if(inCinema()) idleTimer = setTimeout(sleep, IDLE_MS);
  }

  /* The desktop shell exposes a channel for this, because a WKWebView cannot
     resize the window it lives in. Returning true means the shell has taken
     the request and the page must not also ask the browser. */
  function hostFs(){
    try{
      var h = window.webkit && window.webkit.messageHandlers &&
        window.webkit.messageHandlers.bbgFullscreen;
      if(h){ h.postMessage("toggle"); return true; }
    }catch(e){}
    return false;
  }
  function fsElement(){
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }
  function requestFs(){
    /* Never the root element: see fault 4 above. */
    var el = appEl || document.body;
    var fn = el.requestFullscreen || el.webkitRequestFullscreen;
    if(!fn) return;
    try{
      var p = fn.call(el);
      /* A refusal arrives as a rejected promise, never as a throw. Cinema mode
         stays on either way, so this only has to be swallowed deliberately
         rather than reported. */
      if(p && typeof p["catch"] === "function") p["catch"](noop);
    }catch(e){}
  }
  function exitFs(){
    try{
      var fn = document.exitFullscreen || document.webkitExitFullscreen;
      if(fsElement() && fn) fn.call(document);
    }catch(e){}
  }
  function setCinema(on){
    fullscreenOn = !!on;
    body.classList.toggle("cinema", !!on || !!MAC);
    if(MAC) document.documentElement.classList.toggle("mac-fs", !!on);
    fsTxt.textContent = on ? "\u9000\u51fa\u5168\u5c4f" : "\u5168\u5c4f";
    fsBtn.setAttribute("aria-label", fsTxt.textContent);
    fsBtn.title = fsTxt.textContent + "（F）";
    wake();
    /* Get out of the way immediately rather than after the usual idle delay,
       and move the cursor off the button that was just pressed and onto the
       programme, which is where a viewer entering fullscreen is looking. Any
       movement, tap or key brings both bars straight back. */
    if(on){
      parkedFocus = null;
      if(isCtrl(document.activeElement)) focusScreen();
      clearTimeout(idleTimer);
      idleTimer = setTimeout(sleep, ENTER_MS);
    }
  }
  function toggleFullscreen(){
    var on = !fullscreenOn;
    setCinema(on);
    if(hostFs()) return;
    if(inWebViewShell || isTv) return;
    if(on) requestFs(); else exitFs();
  }

  /* Leaving fullscreen by any route the page did not initiate - Escape, the
     green button, the View menu - has to put the bars back. */
  ["fullscreenchange", "webkitfullscreenchange"].forEach(function(evt){
    document.addEventListener(evt, function(){
      if(isTv) return;
      if(!fsElement()) setCinema(false);
    });
  });

  /* Called by the desktop shell when its window enters or leaves fullscreen,
     so the green button and the menu item agree with the rail button. */
  window.__bbgSetCinema = function(on){
    if(isTv) return;
    if(!!on === fullscreenOn) return;
    setCinema(!!on);
  };
  /* For the Mac controls: hide the chrome as soon as the pointer leaves the
     window, and bring it back for a command from the menu bar. */
  window.__bbgIdle = {wake:function(){ wake(); }, sleep:function(){ sleep(); }};
  if(MAC) setCinema(false);

  screenEl.addEventListener("dblclick", toggleFullscreen);
  fsBtn.addEventListener("click", function(e){
    e.stopPropagation();
    closeAllMenus();
    toggleFullscreen();
  });

  /* ---------- Spatial navigation ----------
     Three rows, top to bottom: the LIVE badge, the picture, the rail. Up and
     down move between rows, left and right walk the rail. A WebView will not
     reliably do any of this by itself, so the walk is explicit.

     The picture is a row because a viewer has to be able to point at the
     programme. Without it the cursor is trapped in the chrome: there is nowhere
     to go that is not a button, pressing OK always does something to the
     furniture, and the bars can never be dismissed deliberately - only waited
     out. The stage carries the focus rather than the <video> element, because a
     focused video hands the arrow keys to the system control overlay, which a
     remote cannot drive and which covers the picture while it is up. */
  var CTRLS = [sBtn, qBtn, fsBtn];
  function liveCtrls(){
    return CTRLS.filter(function(b){ return b && !b.disabled && b.offsetParent !== null; });
  }
  function moveFocus(step){
    var list = liveCtrls();
    if(!list.length) return;
    var i = list.indexOf(document.activeElement);
    if(i < 0){ list[step > 0 ? 0 : list.length - 1].focus(); return; }
    list[(i + step + list.length) % list.length].focus();
  }
  function focusRail(){
    var list = liveCtrls();
    if(list.length) list[0].focus();
  }
  function focusScreen(){ try{ screenEl.focus(); }catch(e){} }
  function onScreen(){ return document.activeElement === screenEl; }

  /* 0 badge, 1 picture, 2 rail; -1 means the focus is somewhere we do not
     manage, such as an open menu or nothing at all. */
  function rowOf(el){
    if(el === screenEl) return 1;
    if(el === liveBtn) return 0;
    if(CTRLS.indexOf(el) >= 0) return 2;
    return -1;
  }
  function goRow(n){
    if(n <= 0){ try{ liveBtn.focus(); }catch(e){} return; }
    if(n === 1){ focusScreen(); return; }
    focusRail();
  }
  /* The ends of the column are real ends: wrapping from the rail back up to the
     badge would make a single press jump the whole screen. */
  function moveRow(step){
    var r = rowOf(document.activeElement);
    if(r < 0){ focusScreen(); return; }
    var n = r + step;
    if(n < 0 || n > 2) return;
    goRow(n);
  }

  /* A div is not focusable until told otherwise. This is what puts the picture
     in the ring, on every device - a mouse and Tab reach it the same way. */
  screenEl.tabIndex = 0;
  screenEl.setAttribute("aria-label", "\u76f4\u64ad\u753b\u9762");

  ["mousemove", "mousedown", "touchstart", "wheel"].forEach(function(evt){
    document.addEventListener(evt, wake, {passive:true});
  });

  if(isTv){
    body.classList.add("tv");
    /* System video controls cannot be driven by a remote and swallow the D-pad
       while on screen. The rail replaces them, and the stage takes the focus
       instead of the video. */
    try{ video.removeAttribute("controls"); video.tabIndex = -1; }catch(e){}
    setCinema(true);
    /* Start on the programme, not on a button, so the bars can fade at once. */
    focusScreen();
  }

  /* ---------- Source selector ---------- */
  function buildSourceMenu(){
    var html = "";
    SOURCES.forEach(function(s){
      html += '<button class="q-item" type="button" role="option" aria-selected="' +
        (s.id === currentSource.id ? "true" : "false") + '" tabindex="-1" data-src="' + s.id + '">' +
        '<span class="q-bar" aria-hidden="true"></span>' +
        '<span class="q-lbl">' + s.name + '</span>' +
        '<span class="q-rate">' + s.note + '</span></button>';
    });
    sList.innerHTML = html;
    [].slice.call(sList.querySelectorAll(".q-item")).forEach(function(btn){
      btn.addEventListener("click", function(e){
        e.stopPropagation();
        closeMenu(sBtn, sMenu);
        sBtn.focus();
        selectSource(btn.getAttribute("data-src"));
      });
    });
    sName.textContent = currentSource.name;
  }
  function selectSource(id){
    var s = sourceById(id);
    if(s.id === currentSource.id) return;
    currentSource = s;
    try{ localStorage.setItem("bbg.source", s.id); }catch(e){}
    [].slice.call(sList.querySelectorAll(".q-item")).forEach(function(b){
      b.setAttribute("aria-selected", b.getAttribute("data-src") === s.id ? "true" : "false");
    });
    sName.textContent = s.name;
    if(MAC) MAC.setSources(SOURCES, s.id);
    /* A deliberate restart, not a failure: clear the backoff ladder, and drop
       the native src too or Safari keeps decoding the old feed underneath. */
    retryCount = 0;
    systemFallback = false;
    playHls();
  }
  buildSourceMenu();
  if(MAC) MAC.setSources(SOURCES, currentSource.id);

  /* ---------- Quality, built from real manifest levels ---------- */
  function levelLabel(l){ return l.height ? (l.height + "p") : (Math.round((l.bitrate || 0) / 1000) + "k"); }
  function levelBadge(l){ return l.height >= 1080 ? "FHD" : (l.height >= 720 ? "HD" : ""); }
  function rateLabel(bps){
    if(!bps) return "";
    return bps >= 1000000 ? (Math.round(bps / 100000) / 10 + " Mbps") : (Math.round(bps / 1000) + " kbps");
  }
  function itemHtml(level, label, badge, rate){
    return '<button class="q-item" type="button" role="option" aria-selected="false" tabindex="-1" data-level="' + level + '">' +
      '<span class="q-bar" aria-hidden="true"></span>' +
      '<span class="q-lbl">' + label + '</span>' +
      (badge ? '<span class="q-badge' + (badge === "FHD" ? " is-fhd" : "") + '">' + badge + '</span>' : '') +
      '<span class="q-rate">' + (rate || "") + '</span></button>';
  }
  function clearRelock(){
    clearTimeout(relockTimer);
    relockTimer = null;
    relockTries = 0;
    qBtn.classList.remove("fallen");
  }
  function resetQuality(){
    closeQMenu();
    qList.innerHTML = "";
    heightIndex = {};
    lockedHeight = null;
    clearRelock();
    qBtn.disabled = true;
    qMode.textContent = (prefQuality === "auto") ? "\u81ea\u52a8" : (prefQuality + "p");
    qRes.textContent = "\u2014";
    qSrc.textContent = "\u81ea\u9002\u5e94";
    qFoot.hidden = true;
  }
  /* skipApply is for when the ladder changed underneath us: redraw the list,
     but do not re-resolve the preference, or a rung the player has just given
     up on would be requested all over again. */
  function buildQualityMenu(skipApply){
    if(!hls || !hls.levels || !hls.levels.length){ resetQuality(); return; }
    var idxs = hls.levels.map(function(l, i){ return i; }).sort(function(a, b){
      var la = hls.levels[a], lb = hls.levels[b];
      return (lb.height || 0) - (la.height || 0) || (lb.bitrate || 0) - (la.bitrate || 0);
    });
    var seen = {}, html = itemHtml("auto", "\u81ea\u52a8", "", "");
    heightIndex = {};
    idxs.forEach(function(i){
      var l = hls.levels[i], h = l.height || 0;
      if(seen[h]) return;
      seen[h] = 1;
      heightIndex[h] = i;
      html += itemHtml(String(i), levelLabel(l), levelBadge(l), rateLabel(l.bitrate));
    });
    qList.innerHTML = html;
    qBtn.disabled = false;
    [].slice.call(qList.querySelectorAll(".q-item")).forEach(function(btn){
      btn.addEventListener("click", function(e){
        e.stopPropagation();
        var v = btn.getAttribute("data-level");
        clearRelock();
        if(v === "auto"){
          lockedHeight = null;
          applyLevel(-1, true);
          savePref("auto");
        } else {
          var idx = parseInt(v, 10), lv = hls.levels[idx];
          lockedHeight = (lv && lv.height) || null;
          applyLevel(idx, true);
          savePref(lv && lv.height ? String(lv.height) : "auto");
        }
        measuredBps = 0;
        setActiveQuality(v);
        closeQMenu();
        qBtn.focus();
      });
    });
    if(skipApply){
      var keep = (lockedHeight != null) ? indexForHeight(lockedHeight) : -1;
      setActiveQuality(keep >= 0 ? String(keep) : (lockedHeight != null ? "" : "auto"));
      enforceLock();
    } else {
      applyPreferredLevel();
    }
  }

  /* A pick is a lock; -1 hands control back to the ladder. soft=true switches
     at the next fragment boundary instead of discarding the buffer. */
  function applyLevel(idx, soft){
    if(!hls) return;
    try{
      if(soft) hls.nextLevel = idx;
      else hls.currentLevel = idx;
      if(idx >= 0) hls.startLevel = idx;
    }catch(e){}
  }
  function indexForHeight(h){
    if(!hls || !hls.levels) return -1;
    return heightIndex[h] == null ? -1 : heightIndex[h];
  }
  function activeHeight(){
    var l = (hls && hls.levels && hls.currentLevel >= 0) ? hls.levels[hls.currentLevel] : null;
    return l ? (l.height || 0) : 0;
  }

  /* hls.js keeps its own escape hatch from a manual lock: a level whose
     fragments keep failing is penalised and abandoned, which silently
     overrides a stated choice and lands on the bottom rung. So the choice is
     re-asserted, at most three times with widening gaps, and only ever back to
     the rung that was asked for. It never lowers anything by itself. */
  function enforceLock(){
    if(lockedHeight == null || !hls) return;
    var now = activeHeight();
    if(now === lockedHeight){
      clearRelock();
      qMode.textContent = lockedHeight + "p";
      qFoot.textContent = LOCK_OK;
      qFoot.hidden = false;
      return;
    }
    /* The label must never claim a rung we are not on. */
    qBtn.classList.add("fallen");
    qMode.textContent = lockedHeight + "p \u2192 " + (now ? (now + "p") : "\u2014");
    qFoot.hidden = false;
    if(indexForHeight(lockedHeight) < 0 || relockTries >= RELOCK_DELAYS.length){
      qFoot.textContent = LOCK_LOST;
      return;
    }
    qFoot.textContent = LOCK_RETRY;
    if(relockTimer !== null) return;
    relockTimer = setTimeout(function(){
      relockTimer = null;
      if(lockedHeight == null || !hls) return;
      var j = indexForHeight(lockedHeight);
      if(j >= 0) applyLevel(j, true);
    }, RELOCK_DELAYS[relockTries++]);
  }

  /* Resolve a remembered height against the ladder this feed offers: exact
     match, then the best rung at or below it, then auto. */
  function applyPreferredLevel(){
    clearRelock();
    if(prefQuality === "auto"){
      lockedHeight = null; setActiveQuality("auto"); return;
    }
    var want = parseInt(prefQuality, 10);
    var heights = Object.keys(heightIndex).map(Number).sort(function(a, b){ return b - a; });
    if(!heights.length || !isFinite(want)){
      lockedHeight = null; setActiveQuality("auto"); return;
    }
    var pick = -1, i;
    for(i = 0; i < heights.length; i++){ if(heights[i] === want){ pick = heights[i]; break; } }
    if(pick < 0){ for(i = 0; i < heights.length; i++){ if(heights[i] <= want){ pick = heights[i]; break; } } }
    if(pick < 0){ lockedHeight = null; setActiveQuality("auto"); return; }
    lockedHeight = pick;
    applyLevel(heightIndex[pick]);
    measuredBps = 0;
    setActiveQuality(String(heightIndex[pick]));
  }
  function setActiveQuality(v){
    [].slice.call(qList.querySelectorAll(".q-item")).forEach(function(b){
      b.setAttribute("aria-selected", b.getAttribute("data-level") === v ? "true" : "false");
    });
    if(v === "auto"){
      qBtn.classList.remove("fallen");
      qMode.textContent = "\u81ea\u52a8";
      qSrc.textContent = "\u81ea\u9002\u5e94";
      qFoot.hidden = true;
    } else {
      var l = hls && hls.levels[parseInt(v, 10)];
      qMode.textContent = l ? levelLabel(l) : ((lockedHeight != null) ? (lockedHeight + "p") : "\u81ea\u52a8");
      qSrc.textContent = "\u5df2\u9501\u5b9a";
      qFoot.textContent = LOCK_OK;
      qFoot.hidden = false;
    }
    updateActiveRate();
  }
  /* On the auto row, report the rung the ladder has actually settled on. */
  function updateActiveRate(){
    var lv = (hls && hls.levels && hls.currentLevel >= 0) ? hls.levels[hls.currentLevel] : null;
    if(MAC) qRes.textContent = lv && lv.height ? (lv.height + "p") : "\u2014";
    else qRes.textContent = lv ? ((lv.width || "?") + "\u00d7" + (lv.height || "?")) : "\u2014";
    var row = qList.querySelector('.q-item[aria-selected="true"]');
    if(!row || row.getAttribute("data-level") !== "auto") return;
    var cell = row.querySelector(".q-rate");
    if(cell) cell.textContent = lv ? ("\u5f53\u524d " + levelLabel(lv)) : "";
  }

  /* ---------- Live edge ---------- */
  function targetLatency(){
    var target = hls ? hls.targetLatency : Math.min(12, edgeWindow() || 12);
    return timing ? Math.min(target || timing.target, timing.window) : (target || 18);
  }
  function edgeWindow(){
    var seekable = video.seekable, i = seekable.length - 1;
    return i >= 0 ? seekable.end(i) - seekable.start(i) : 0;
  }
  function latency(){
    if(hls) return hls.latency > 0 ? hls.latency : NaN;
    var seekable = video.seekable;
    return seekable.length ? Math.max(0, seekable.end(seekable.length - 1) - video.currentTime) : NaN;
  }
  function bufferAhead(){
    var b = video.buffered, t = video.currentTime;
    for(var i = 0; i < b.length; i++){
      if(t >= b.start(i) - 0.05 && t <= b.end(i)) return Math.max(0, b.end(i) - t);
    }
    return 0;
  }
  function liveEdge(){
    if(hls) return hls.liveSyncPosition;
    var seekable = video.seekable, i = seekable.length - 1;
    return i >= 0 ? Math.max(seekable.start(i), seekable.end(i) - targetLatency()) : NaN;
  }
  function jumpToLive(){
    if(NAT && NAT.live()) return;
    var e = liveEdge();
    if(!Number.isFinite(e)) return;
    try{ video.currentTime = e; }catch(err){}
    video.play().catch(noop);
  }
  liveBtn.addEventListener("click", function(){ if(MAC || liveBtn.classList.contains("behind")) jumpToLive(); });

  /* ---------- Starting playback with sound ----------
     Ask for what the viewer actually wants, then deal with a refusal, rather
     than pre-emptively surrendering to a policy that does not apply here.
     A blocked autoplay is reported by rejecting the promise play() returns; it
     is never thrown, so a try block around it sees nothing. Only in that
     rejection do we mute, and only then is the tap-to-unmute hint shown. */
  function attemptPlay(token){
    video.muted = !wantSound;
    screenEl.classList.toggle("mutedState", video.muted);
    var request = video.play();
    if(!request) return;
    request.catch(function(error){
      if(token !== session || !error || error.name !== "NotAllowedError") return;
      if(!wantSound){ autoplayBlocked = true; return; }
      forcedMute = true;
      video.muted = true;
      screenEl.classList.add("mutedState");
      var mutedRequest = video.play();
      if(mutedRequest) mutedRequest.catch(function(error){
        if(token === session && error.name === "NotAllowedError") autoplayBlocked = true;
      });
      showHint();
    });
  }

  /* ---------- The handle handed to the native bridge ----------
     Everything native.js needs to drive the same interface, and nothing more.
     It is a handle rather than a set of globals so that the page keeps one
     owner of its own DOM: the bridge asks, this file still decides. */
  var NATIVE_API = {
    video: video, screen: screenEl,
    qBtn: qBtn, qMode: qMode, qRes: qRes, qList: qList, qFoot: qFoot, qSrc: qSrc,
    statRate: statRate, statBuf: statBuf, statLat: statLat,
    liveBtn: liveBtn, liveTxt: liveTxt,
    itemHtml: itemHtml, closeQMenu: closeQMenu,
    showLoading: showLoading, showError: showError,
    clearState: function(){
      clearTimeout(retryTimer); clearInterval(countdownTimer);
      retryCount = 0; clearState();
    },
    scheduleRetry: scheduleRetry,
    savePref: savePref,
    pref: function(){ return prefQuality; },
    wantSound: function(){ return wantSound; },
    volume: function(){ return video.volume; },
    rememberSound: saveSound,
    /* Used only when the native player gives up: start the same source again
       through hls.js rather than leaving a black screen behind. */
    restart: function(){ retryCount = 0; playHls(); }
  };

  /* ---------- Playback ---------- */
  function playHls(){
    clearTimeout(retryTimer); clearInterval(countdownTimer);
    var token = ++session;
    stopWebPlayback();
    if(window.Hls || systemFallback || (NAT && NAT.canStart(streamUrl()))) return startPlayback(token);
    showLoading("\u6b63\u5728\u52a0\u8f7d\u64ad\u653e\u7ec4\u4ef6\u2026");
    window.__hlsReady(function(ok){
      if(token !== session) return;
      if(!ok && !nativeOk()){
        scheduleRetry("\u64ad\u653e\u7ec4\u4ef6\u52a0\u8f7d\u5931\u8d25");
        return;
      }
      startPlayback(token);
    });
  }

  function failWebPlayback(token, trySystem){
    if(token !== session) return;
    ++session;
    stopWebPlayback();
    if(trySystem && !systemFallback && nativeOk()){
      systemFallback = true;
      playHls();
    } else {
      scheduleRetry("\u76f4\u64ad\u8fde\u63a5\u4e2d\u65ad");
    }
  }

  function startPlayback(token){
    video.style.display = "block";
    showLoading(retryCount === 0 ? "\u6b63\u5728\u8fde\u63a5 Bloomberg \u5b98\u65b9\u76f4\u64ad\u2026" : "\u6b63\u5728\u91cd\u65b0\u8fde\u63a5\u2026");
    resetQuality();
    measuredBps = 0; fragSecs = 0; timing = null; programFragment = null; baseTarget = null;
    lastProgress = performance.now(); healthySince = 0; lastPosition = NaN;
    played = false; waiting = false; autoplayBlocked = false;
    netRecovery = 0; mediaRecovery = 0;
    forcedMute = false;
    video.muted = !wantSound;
    video.playbackRate = 1;
    screenEl.classList.toggle("mutedState", video.muted);

    if(NAT && NAT.start(streamUrl(), NATIVE_API)) return;
    if(MAC){
      MAC.updatePlayback({native:false, pip:false, decoder:"WebKit", paused:false, behind:false, volume:video.volume, muted:video.muted});
      MAC.updateSignal({reset:true});
    }

    function onPlaying(){
      if(token !== session) return;
      autoplayBlocked = false;
      waiting = false;
      played = true;
      lastProgress = performance.now();
      clearState();
    }
    function onWaiting(){
      if(token !== session) return;
      if(MAC && played && !video.paused) MAC.updatePlayback({phase:"buffering"});
      waiting = true;
      healthySince = 0;
      if(video.playbackRate > 1) video.playbackRate = 1;
    }
    function onVideoError(){
      if(!hls) failWebPlayback(token, false);
    }
    video.addEventListener("playing", onPlaying);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("error", onVideoError);
    videoEvents = function(){
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("error", onVideoError);
    };

    var Hls = window.Hls;
    if(!systemFallback && Hls && Hls.isSupported()){
      var engine = new Hls({
        enableWorker: true,
        autoStartLoad: false,
        // Decode the first auto rendition immediately instead of spending a
        // complete segment on an ABR probe that never reaches the screen.
        startLevel: 0,
        testBandwidth: false,
        lowLatencyMode: false,
        liveSyncDuration: 18,
        liveMaxLatencyDuration: 36,
        liveSyncOnStallIncrease: 1,
        liveSyncMode: "buffered",
        maxBufferLength: 32,
        maxMaxBufferLength: 45,
        backBufferLength: 12,
        abrEwmaDefaultEstimate: 1500000,
        abrBandWidthFactor: 0.8,
        startFragPrefetch: true
      });
      hls = engine;
      function listen(event, callback){
        engine.on(event, function(_event, data){
          if(token === session && hls === engine) callback(data);
        });
      }
      listen(Hls.Events.LEVEL_UPDATED, function(data){
        timing = window.BbgPlayback.liveTiming(data.details);
        if(!timing) return;
        // Small rolling-window fluctuations must not reset hls.js's stall allowance.
        if(baseTarget === null || Math.abs(timing.target - baseTarget) >= 0.75){
          baseTarget = timing.target;
          engine.targetLatency = baseTarget;
          engine.config.liveMaxLatencyDuration = timing.max;
        }
      });
      listen(Hls.Events.MANIFEST_PARSED, function(){
        buildQualityMenu();
        engine.startLoad();
        attemptPlay(token);
      });
      listen(Hls.Events.LEVEL_SWITCHED, function(){
        measuredBps = 0;
        updateActiveRate();
        enforceLock();
      });
      listen(Hls.Events.LEVELS_UPDATED, function(){ buildQualityMenu(true); });
      listen(Hls.Events.FRAG_CHANGED, function(data){ programFragment = data.frag; });
      listen(Hls.Events.FRAG_BUFFERED, function(data){
        var frag = data.frag;
        if(!frag || frag.type !== "main" || frag.sn === "initSegment") return;
        var dur = data.part ? data.part.duration : frag.duration;
        var bytes = data.stats ? (data.stats.total || data.stats.loaded) : 0;
        if(dur > 0){
          fragSecs = frag.duration;
          if(bytes > 0){
            var bps = bytes * 8 / dur;
            measuredBps = measuredBps ? (measuredBps * 0.7 + bps * 0.3) : bps;
          }
        }
      });
      listen(Hls.Events.ERROR, function(data){
        if(!data.fatal) return;
        // startLoad cannot retry a master playlist that never loaded.
        if(played && data.type === Hls.ErrorTypes.NETWORK_ERROR && netRecovery++ < 1){
          engine.startLoad(-1);
        } else if(data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecovery++ < 1){
          engine.recoverMediaError();
        } else {
          failWebPlayback(token, true);
        }
      });
      engine.attachMedia(video);
      engine.loadSource(streamUrl());
    } else if(nativeOk()){
      qMode.textContent = "\u7cfb\u7edf\u89e3\u7801";
      video.src = streamUrl();
      attemptPlay(token);
    } else {
      videoEvents();
      videoEvents = null;
      showError("\u6b64\u6d4f\u89c8\u5668\u65e0\u6cd5\u64ad\u653e HLS");
      stateTxt.textContent = "\u65e0\u6cd5\u64ad\u653e\u6b64\u76f4\u64ad\u6d41";
    }
  }

  function monitorPlayback(now, edge, target, buffer){
    if(!videoEvents || document.hidden || autoplayBlocked) return;
    if(!video.seeking && !video.paused && Math.abs(video.currentTime - lastPosition) >= 0.05){
      lastProgress = now;
      if(played && !waiting){
        if(!healthySince) healthySince = now;
        if(now - healthySince >= 15000) retryCount = netRecovery = mediaRecovery = 0;
        if(baseTarget !== null && hls && hls.targetLatency > baseTarget && now - healthySince >= 60000){
          hls.targetLatency = baseTarget;
        }
      }
    } else if(video.paused || video.seeking){
      healthySince = 0;
      if(played && video.paused) lastProgress = now;
    }
    lastPosition = video.currentTime;
    if(now - lastProgress > (played ? 15000 : 32000)){
      failWebPlayback(session, true);
      return;
    }
    var rate = window.BbgPlayback.catchUpRate({
      playing:played && !waiting && !video.paused && !video.seeking,
      edge:edge, target:target, buffer:buffer, rate:video.playbackRate,
      segment:timing ? timing.segment : 2
    });
    if(video.playbackRate !== rate) video.playbackRate = rate;
  }

  /* ---------- Audio ---------- */
  try{
    var savedVol = parseFloat(localStorage.getItem("bbg.volume"));
    if(isFinite(savedVol)) video.volume = Math.min(1, Math.max(0, savedVol));
  }catch(e){}
  video.addEventListener("volumechange", function(){
    screenEl.classList.toggle("mutedState", video.muted);
    try{ if(!video.muted) localStorage.setItem("bbg.volume", String(video.volume)); }catch(e){}
  });
  function toggleMacPlayback(){
    if(NAT && NAT.togglePlay()) return;
    if(video.paused) video.play().catch(noop); else video.pause();
  }
  function setMacMuted(muted){
    saveSound(!muted);
    forcedMute = false;
    if(NAT && NAT.setMuted(muted)) return;
    video.muted = muted;
  }
  if(MAC){
    video.controls = false;
    function syncWebControls(){
      if(NAT && NAT.active()) return;
      MAC.updatePlayback({paused:video.paused, muted:video.muted, volume:video.volume});
    }
    ["volumechange", "play", "pause"].forEach(function(event){
      video.addEventListener(event, syncWebControls);
    });
    MAC.bind({
      play:toggleMacPlayback,
      mute:setMacMuted,
      volume:function(value, muted){
        try{ localStorage.setItem("bbg.volume", String(value)); }catch(e){}
        video.volume = value;
        if(NAT) NAT.setVolume(value);
        if(value > 0 && muted) setMacMuted(false);
      },
      pip:function(){ if(NAT) NAT.togglePiP(); },
      live:function(){
        if(NAT && NAT.active()){ NAT.live(); return; }
        if(video.paused) video.play().catch(noop);
        jumpToLive();
      },
      source:selectSource,
      fullscreen:toggleFullscreen
    });
    MAC.updatePlayback({volume:video.volume});
  }
  function unmute(){
    if(NAT && NAT.active()){
      forcedMute = false;
      saveSound(true);
      NAT.setMuted(false);
      hintEl.classList.remove("show");
      return;
    }
    if(video.style.display === "none") return;
    forcedMute = false;
    saveSound(true);
    if(!video.muted) return;
    video.muted = false;
    video.play().catch(noop);
    hintEl.classList.remove("show");
  }
  screenEl.addEventListener("click", function(e){
    if(e.target.closest("button")) return;
    /* A click on the picture is also a request to point at it. */
    focusScreen();
    unmute();
  });

  /* ---------- Keyboard and remote ----------
     A remote arrives here as arrow keys plus Enter, so the arrows have to do
     something useful at the document level: wake the chrome, then walk the
     three rows. Enter activates a focused button by itself; on the picture it
     is play and pause. */
  document.addEventListener("keydown", function(e){
    if(e.metaKey || e.ctrlKey || e.altKey) return;
    var k = (e.key || "").toLowerCase();
    var wasHidden = body.classList.contains("idle");
    var onNative = !!(NAT && NAT.active());
    wake();

    /* If the browser imposed silence, any key is the gesture that lifts it -
       including on a remote. A deliberate mute is left alone: forcedMute is
       only ever set by a refused play, never by the viewer pressing M. */
    if(forcedMute && video.muted && k !== "m") unmute();

    /* An open menu owns the keyboard; it has its own handler. */
    if(!qMenu.hidden || !sMenu.hidden){
      if(k === "escape") closeAllMenus();
      return;
    }

    /* The press that brings the chrome back does nothing else. Otherwise the
       same press would also walk the focus, which on a remote means the bars
       reappear already one row along from where the viewer left them. */
    if(wasHidden && (k === "arrowleft" || k === "arrowright" || k === "arrowup" || k === "arrowdown")){
      e.preventDefault();
      if(rowOf(document.activeElement) < 0) focusScreen();
      return;
    }

    var tag = (document.activeElement && document.activeElement.tagName) || "";
    var onButton = (tag === "BUTTON" || tag === "A" || tag === "INPUT");
    if(MAC && (tag === "INPUT" || k.indexOf("arrow") === 0)) return;

    if(k === "arrowleft" || k === "arrowright"){
      e.preventDefault();
      /* Sideways is only meaningful along the rail. From the picture or the
         badge it means: go to the row that has something to walk. */
      if(rowOf(document.activeElement) === 2) moveFocus(k === "arrowright" ? 1 : -1);
      else focusRail();
      return;
    }
    if(k === "arrowdown"){ e.preventDefault(); moveRow(1);  return; }
    if(k === "arrowup"){   e.preventDefault(); moveRow(-1); return; }
    if(k === "enter"){
      if(onScreen()){
        e.preventDefault();
        if(onNative){ NAT.togglePlay(); return; }
        if(video.muted) unmute();
        else if(video.paused) video.play().catch(noop);
        else video.pause();
        return;
      }
      if(onButton) return;
      e.preventDefault(); focusScreen(); return;
    }
    if(k === "escape"){
      /* On a Mac fullscreen belongs to the window, so leaving it is the
         window's job; the shell reports back and the page follows. */
      if(MAC){ if(fullscreenOn) toggleFullscreen(); return; }
      if(inCinema() && !isTv){ setCinema(false); exitFs(); }
      return;
    }
    if(k === " " || k === "spacebar" || k === "k" || k === "mediaplaypause" ||
       k === "mediaplay" || k === "mediapause"){
      if(onButton && k.indexOf("media") !== 0) return;
      e.preventDefault();
      if(onNative){ NAT.togglePlay(); return; }
      if(video.paused) video.play().catch(noop); else video.pause();
      return;
    }
    /* Remembered, so the choice survives a reload and a source change. */
    if(k === "m" || k === "audiovolumemute"){
      if(MAC){ setMacMuted(!MAC.isMuted()); return; }
      if(onNative){ NAT.toggleMute(); return; }
      if(video.muted) unmute();
      else { video.muted = true; forcedMute = false; saveSound(false); }
      return;
    }
    if(k === "f"){ toggleFullscreen(); return; }
    if(k === "l"){ jumpToLive(); return; }
    if(k === "s"){ e.preventDefault(); openMenu(sBtn, sMenu, sList); return; }
  });

  /* A control that takes focus by any other route - a click, Tab, a menu
     closing - also has to restart the countdown, or the chrome would be left
     showing until the next key or movement. */
  document.addEventListener("focusin", function(){ wake(); });

  /* ---------- Telemetry ----------
     A latency figure is meaningless without the target it is judged against,
     which is exactly how a sixty second target went unnoticed. The tooltip
     carries the target, the measured segment length and the playback rate.

     The rate tooltip carries the ladder's own bandwidth estimate beside the
     measured encoded rate, because those two numbers fail in different ways
     and the difference is not visible from the picture. A low estimate means
     the line, or a guess that never recovered; a healthy estimate under a low
     rung means the ladder is refusing to climb. Reading both is what ended a
     run of changes aimed at the wrong one.

     While a native player owns the picture the video element is hidden, so
     this loop stops and native.js fills the same rail from the shell's own
     figures. */
  setInterval(function(){
    if(video.style.display === "none") return;

    var lv = (hls && hls.levels && hls.currentLevel >= 0) ? hls.levels[hls.currentLevel] : null;
    var bps = measuredBps || (lv ? lv.bitrate : 0);
    statRate.textContent = bps
      ? ("\u7801\u7387 " + (bps >= 1000000 ? (Math.round(bps / 100000) / 10 + " Mbps")
                                          : (Math.round(bps / 1000).toLocaleString() + " kbps")))
      : "\u7801\u7387 \u2014";

    var est = (hls && typeof hls.bandwidthEstimate === "number" && hls.bandwidthEstimate > 0)
      ? hls.bandwidthEstimate : 0;
    var rateTip = "\u6839\u636e\u6700\u8fd1\u51e0\u4e2a\u5df2\u7f13\u51b2\u5206\u7247\u5b9e\u6d4b\u7684\u5e73\u5747\u7f16\u7801\u7801\u7387";
    if(est) rateTip += "\n\u5e26\u5bbd\u4f30\u8ba1 " + rateLabel(est);
    if(lv) rateTip += "\n\u5f53\u524d\u6863\u4f4d " + levelLabel(lv);
    if(hls && hls.levels && hls.levels.length) rateTip += "\n\u5171 " + hls.levels.length + " \u6863";
    statRate.title = rateTip;

    var buf = bufferAhead();
    statBuf.textContent = isFinite(buf) ? ("\u7f13\u51b2 " + buf.toFixed(1) + "s") : "\u7f13\u51b2 \u2014";
    statBuf.classList.toggle("thin", isFinite(buf) && buf < 4);

    var l = latency(), t = targetLatency();
    monitorPlayback(performance.now(), l, t, buf);
    var wall = window.BbgPlayback.programDelay(programFragment, video.currentTime, Date.now());
    var value = Number.isFinite(wall) ? wall : l;
    statLat.textContent = Number.isFinite(value) ? (Number.isFinite(wall) ? "节目延迟 " : "距直播边缘 ") + value.toFixed(1) + "s" : "延迟 —";
    statLat.classList.toggle("catching", video.playbackRate > 1.01);
    var tip = "距直播边缘 " + (Number.isFinite(l) ? l.toFixed(1) + "s" : "—") +
      "\n目标 " + t.toFixed(1) + "s";
    if(fragSecs) tip += "\n分片 " + fragSecs.toFixed(1) + "s";
    if(timing) tip += "\n直播窗口 " + timing.window.toFixed(1) + "s";
    tip += "\n倍速 " + video.playbackRate.toFixed(2) + "×";
    statLat.title = tip;
    var behind = Number.isFinite(l) && l > t + 8;
    liveBtn.classList.toggle("behind", behind);
    liveTxt.textContent = behind ? "回到直播" : "LIVE";
    if(MAC){
      MAC.updatePlayback({behind:behind, behindBy:l - t, paused:video.paused, decoder:hls ? "hls.js" : "WebKit"});
      MAC.updateSignal({bitrate:bps, buffer:buf, delay:wall, edge:l, net:est, target:t,
        w:lv ? lv.width : video.videoWidth, h:lv ? lv.height : video.videoHeight});
    }

    updateActiveRate();
  }, 1000);

  document.addEventListener("visibilitychange", function(){
    if(document.hidden || (NAT && NAT.active())) return;
    lastProgress = performance.now();
    lastPosition = video.currentTime;
    healthySince = 0;
    if(video.paused || video.seeking) return;
    var e = liveEdge();
    if(Number.isFinite(e) && e > video.currentTime + 1 &&
       latency() > targetLatency() + 10 && bufferAhead() < 2){
      video.currentTime = e;
    }
  });

  /* ---------- Clocks and market sessions ----------
     Minutes from local midnight in each market's own zone. Holiday calendars
     are not modelled, so a public holiday still reads as an open session. */
  var MARKETS = [
    {code:"NYSE",  zone:"America/New_York", zones:["America/New_York","America/Toronto","America/Detroit","America/Chicago","America/Denver","America/Phoenix","America/Los_Angeles"], pre:[240,570], open:[[570,960]], post:[960,1200]},
    {code:"LSE",   zone:"Europe/London", zones:["Europe/London","Europe/Dublin","Europe/Lisbon"], pre:[420,480], open:[[480,990]], post:[990,1035]},
    {code:"XETRA", zone:"Europe/Berlin", zones:["Europe/Berlin","Europe/Paris","Europe/Madrid","Europe/Rome","Europe/Amsterdam","Europe/Zurich","Europe/Brussels","Europe/Vienna","Europe/Stockholm","Europe/Oslo","Europe/Copenhagen","Europe/Warsaw","Europe/Prague"], pre:[480,540], open:[[540,1050]], post:[1050,1110]},
    {code:"SSE",   zone:"Asia/Shanghai", zones:["Asia/Shanghai","Asia/Chungking","Asia/Chongqing","Asia/Harbin","Asia/Urumqi"], pre:[555,570], open:[[570,690],[780,900]], post:[900,930]},
    {code:"HKEX",  zone:"Asia/Hong_Kong", zones:["Asia/Hong_Kong","Asia/Macau"], pre:[540,570], open:[[570,720],[780,960]], post:[960,975]},
    {code:"TWSE",  zone:"Asia/Taipei", zones:["Asia/Taipei"], pre:[510,540], open:[[540,810]], post:null},
    {code:"TSE",   zone:"Asia/Tokyo", zones:["Asia/Tokyo"], pre:[480,540], open:[[540,690],[750,930]], post:null},
    {code:"KRX",   zone:"Asia/Seoul", zones:["Asia/Seoul","Asia/Pyongyang"], pre:[480,540], open:[[540,930]], post:[930,1080]},
    {code:"SGX",   zone:"Asia/Singapore", zones:["Asia/Singapore","Asia/Kuala_Lumpur","Asia/Jakarta","Asia/Manila","Asia/Bangkok","Asia/Ho_Chi_Minh"], pre:[480,540], open:[[540,1020]], post:null},
    {code:"NSE",   zone:"Asia/Kolkata", zones:["Asia/Kolkata","Asia/Calcutta","Asia/Colombo","Asia/Karachi","Asia/Dhaka"], pre:[540,555], open:[[555,930]], post:null},
    {code:"DFM",   zone:"Asia/Dubai", zones:["Asia/Dubai","Asia/Riyadh","Asia/Qatar","Asia/Kuwait","Asia/Tehran","Asia/Jerusalem","Europe/Istanbul","Europe/Moscow"], pre:[570,600], open:[[600,870]], post:null},
    {code:"ASX",   zone:"Australia/Sydney", zones:["Australia/Sydney","Australia/Melbourne","Australia/Brisbane","Australia/Perth","Pacific/Auckland"], pre:[420,600], open:[[600,960]], post:[960,1020]}
  ];

  var partsFmts = {};
  function fmtFor(zone){
    if(!partsFmts[zone]){
      partsFmts[zone] = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone, hour12: false, weekday: "short",
        hour: "2-digit", minute: "2-digit", second: "2-digit"
      });
    }
    return partsFmts[zone];
  }
  function zoneNow(zone){
    try{
      var o = {};
      fmtFor(zone).formatToParts(new Date()).forEach(function(p){ o[p.type] = p.value; });
      var h = parseInt(o.hour, 10) % 24, m = parseInt(o.minute, 10);
      var hh = (h < 10 ? "0" + h : String(h));
      return {text: hh + ":" + o.minute + ":" + o.second, mins: h * 60 + m, day: o.weekday};
    }catch(e){
      return {text: "--:--:--", mins: -1, day: ""};
    }
  }
  function within(range, m){ return !!range && m >= range[0] && m < range[1]; }
  function marketFor(zone){
    for(var i = 0; i < MARKETS.length; i++){
      if(MARKETS[i].zones.indexOf(zone) >= 0) return MARKETS[i];
    }
    return null;
  }
  function sessionOf(zone){
    var mk = marketFor(zone);
    if(!mk) return {t:"\u2014", c:"off"};
    var n = zoneNow(mk.zone);
    if(n.mins < 0) return {t:"\u2014", c:"off"};
    if(n.day === "Sat" || n.day === "Sun") return {t:"\u5468\u672b\u4f11\u5e02", c:"off"};
    for(var i = 0; i < mk.open.length; i++){
      if(within(mk.open[i], n.mins)) return {t:"\u5f00\u76d8", c:"on"};
    }
    if(mk.open.length > 1 && n.mins >= mk.open[0][1] && n.mins < mk.open[1][0]){
      return {t:"\u5348\u95f4\u4f11\u5e02", c:"off"};
    }
    if(within(mk.pre, n.mins))  return {t:"\u76d8\u524d", c:"pre"};
    if(within(mk.post, n.mins)) return {t:"\u76d8\u540e", c:"pre"};
    return {t:"\u6536\u76d8", c:"off"};
  }

  var localZone = "UTC";
  try{ localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; }catch(e){}
  $("localTz").textContent = (localZone.split("/").pop() || "LOCAL").replace(/_/g, " ").toUpperCase();

  var COLUMNS = [
    {box:"clockLondon", time:"londonTime", ses:"londonSession", zone:"Europe/London"},
    {box:"clockNy",     time:"nyTime",     ses:"session",       zone:"America/New_York"},
    {box:"clockHk",     time:"hkTime",     ses:"hkSession",     zone:"Asia/Hong_Kong"},
    {box:"clockSeoul",  time:"seoulTime",  ses:"seoulSession",  zone:"Asia/Seoul"},
    {box:"clockLocal",  time:"localTime",  ses:"localSession",  zone:localZone}
  ];
  COLUMNS.forEach(function(c){
    c.boxEl = $(c.box); c.timeEl = $(c.time); c.sesEl = $(c.ses);
  });

  /* A local column that repeats a fixed one is noise. */
  (function(){
    var dup = false;
    for(var i = 0; i < 4; i++){ if(COLUMNS[i].zone === localZone) dup = true; }
    if(dup) COLUMNS[4].boxEl.hidden = true;
  })();

  /* Ordered by real UTC offset rather than markup order, so the row reads west
     to east. Decorate, sort, undecorate with an index tiebreaker, because sort
     stability is not guaranteed everywhere and two columns can share an
     offset exactly. */
  (function(){
    function offsetMinutes(zone){
      try{
        var p = new Intl.DateTimeFormat("en-US", {timeZone: zone, timeZoneName: "longOffset"})
          .formatToParts(new Date())
          .filter(function(x){ return x.type === "timeZoneName"; })[0];
        var m = p && /GMT([+-])(\d{1,2}):?(\d{2})?/.exec(p.value);
        if(m) return (m[1] === "-" ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3] || "0", 10));
      }catch(e){}
      return 0;
    }
    var decorated = COLUMNS.map(function(c, i){ return {c:c, i:i, off:offsetMinutes(c.zone)}; });
    decorated.sort(function(a, b){ return (a.off - b.off) || (a.i - b.i); });
    decorated.forEach(function(d, order){ d.c.boxEl.style.order = String(order); });
  })();

  function tickClocks(){
    COLUMNS.forEach(function(c){
      if(c.boxEl.hidden) return;
      /* Seconds ticking at the edge of a picture pull the eye for no gain. */
      var text = zoneNow(c.zone).text;
      c.timeEl.textContent = MAC ? text.slice(0, 5) : text;
      var s = sessionOf(c.zone);
      c.sesEl.textContent = s.t;
      c.sesEl.className = "session " + s.c;
      if(MAC) c.boxEl.title = s.t;
    });
  }
  tickClocks();
  setInterval(tickClocks, 1000);

  playHls();
})();
