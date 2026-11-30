/* macOS controls shared by the native and WebKit decoders. */
(function(){
  "use strict";
  if(window.__bbgShell !== "mac") return;

  var ids = ["macPlay", "macMute", "macVolume", "macPiP", "macSignal", "macDetails",
    "macDecoder", "macProgram", "macEdgeTitle", "macEdge", "macBuffer", "macBitrate", "macFloatNote",
    "macReturn", "liveBtn", "liveTxt", "macSignalSlot", "sBtn", "qBtn", "fsBtn"];
  var el = {};
  ids.forEach(function(id){ el[id] = document.getElementById(id); });
  if(ids.some(function(id){ return !el[id]; })) return;

  document.querySelector(".brand h1").textContent = "Bloomberg Live";
  el.macSignalSlot.append(el.liveBtn, el.sBtn.closest(".qsel"), el.qBtn.closest(".qsel"));
  el.macPiP.parentElement.appendChild(el.fsBtn);

  var state = {phase:"connecting", paused:false, muted:false, volume:1,
    behind:false, native:false, pip:false, decoder:"—"};
  function label(button, text, key){
    button.setAttribute("aria-label", text);
    button.title = key ? text + "（" + key + "）" : text;
  }
  function updatePlayback(change){
    Object.assign(state, change);
    el.macPlay.classList.toggle("is-off", state.paused);
    el.macMute.classList.toggle("is-off", state.muted || state.volume === 0);
    label(el.macPlay, state.paused ? "播放" : "暂停", "空格");
    label(el.macMute, state.muted ? "取消静音" : "静音", "M");
    el.macPlay.disabled = state.phase === "error" ||
      (state.phase === "connecting" && !state.native);
    if(document.activeElement !== el.macVolume){
      el.macVolume.value = String(Math.round(state.volume * 100));
    }
    el.macVolume.style.setProperty("--level", el.macVolume.value + "%");
    el.macVolume.setAttribute("aria-valuetext", el.macVolume.value + "%");
    el.macPiP.disabled = !state.native;
    el.macPiP.setAttribute("aria-pressed", String(state.pip));
    label(el.macPiP, state.pip ? "关闭画中画" : "画中画", "P");
    el.macFloatNote.hidden = !state.pip;
    el.macDecoder.textContent = state.decoder;

    var ready = state.phase === "playing";
    var text = ready ? (state.paused ? "已暂停" : state.behind ? "回到直播" : "LIVE")
      : state.phase === "error" ? "重连中" : state.phase === "buffering" ? "缓冲中" : "连接中";
    el.liveTxt.textContent = text;
    el.liveBtn.classList.toggle("pending", !ready || state.paused);
    el.liveBtn.classList.toggle("behind", ready && state.behind && !state.paused);
    el.liveBtn.disabled = !ready || (!state.paused && !state.behind);
  }

  function seconds(value){ return Number.isFinite(value) ? value.toFixed(1) + " s" : "—"; }
  function updateSignal(signal){
    el.macProgram.textContent = seconds(signal.delay);
    el.macEdgeTitle.textContent = signal.edgeKind === "seekable" ? "距可跳转直播点" : "距直播边缘";
    el.macEdge.textContent = seconds(signal.edge);
    el.macBuffer.textContent = seconds(signal.buffer);
    var bitrate = signal.bitrate;
    el.macBitrate.textContent = Number.isFinite(bitrate) && bitrate > 0
      ? (bitrate >= 1000000 ? (bitrate / 1000000).toFixed(1) + " Mbps"
        : Math.round(bitrate / 1000) + " kbps") : "—";
  }

  function showDetails(open){
    el.macDetails.hidden = !open;
    el.macSignal.setAttribute("aria-expanded", String(open));
  }
  el.macSignal.addEventListener("click", function(){ showDetails(el.macDetails.hidden); });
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

  window.__bbgMacChrome = {
    bind:function(actions){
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
    isMuted:function(){ return state.muted; },
    canHideControls:function(){
      return el.macDetails.hidden && state.phase === "playing" && !state.paused && !state.pip;
    }
  };
  updatePlayback({});
  document.documentElement.classList.add("mac-chrome");
})();
