/* Bloomberg Live playback policy. Durations and media positions are seconds. */
(function(root){
  "use strict";

  function liveTiming(details){
    if(!details || !details.live || !Number.isFinite(details.targetduration) ||
       details.targetduration <= 0 || !Number.isFinite(details.totalduration) ||
       details.totalduration <= 0) return null;
    var count = details.fragments ? details.fragments.length : 0;
    var segment = count ? Math.min(details.targetduration, details.totalduration / count) : details.targetduration;
    // Bloomberg uses both ~2s and ~10s segments. TARGETDURATION can be 15s on
    // the latter feeds, so using three declared segments would add ~27s there.
    var windowLimit = Math.max(details.targetduration, details.totalduration - 1);
    var target = Math.min(windowLimit, Math.max(9, Math.min(18, segment * 2), details.holdBack || 0));
    return {target:target, max:target + Math.max(12, segment * 2), segment:segment, window:details.totalduration};
  }

  function catchUpRate(sample){
    if(!sample.playing || !Number.isFinite(sample.edge) || !Number.isFinite(sample.target)) return 1;
    var drift = sample.edge - sample.target;
    var running = sample.rate > 1;
    var cushion = Math.max(running ? 3 : 5, sample.segment * (running ? 0.75 : 1.25));
    if(sample.buffer < cushion || drift <= (running ? 1.25 : 3)) return 1;
    return drift >= 6 ? 1.08 : 1.04;
  }

  // Only use a program timestamp from the fragment actually covering the playhead.
  function programDelay(fragment, position, now){
    if(!fragment || !Number.isFinite(fragment.programDateTime) ||
       !Number.isFinite(fragment.start) || !Number.isFinite(fragment.duration)) return NaN;
    var elapsed = position - fragment.start;
    if(elapsed < -0.25 || elapsed > fragment.duration + 0.25) return NaN;
    var delay = (now - fragment.programDateTime) / 1000 - elapsed;
    return delay >= 0 && delay <= 300 ? delay : NaN;
  }

  root.BbgPlayback = {liveTiming:liveTiming, catchUpRate:catchUpRate, programDelay:programDelay};
})(typeof module === "object" ? module.exports : window);
