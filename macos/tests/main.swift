import Foundation

func require(_ condition: @autoclosure () -> Bool, _ name: String) {
	guard condition() else {
		fputs("FAIL: \(name)\n", stderr)
		exit(1)
	}
	print("PASS: \(name)")
}

func sample(buffer: Double? = 10, edge: Double? = 18, window: Double? = nil,
			started: Bool = true, paused: Bool = false, playing: Bool = true,
			waiting: Bool = false, expired: Bool = false, pinned: Bool = false,
			canDropPin: Bool = true) -> PlaybackSample {
	PlaybackSample(bufferedAhead: buffer, behindLive: edge, liveWindow: window,
				   started: started, viewerPaused: paused, playing: playing, waiting: waiting,
				   expired: expired, pinned: pinned, canDropPin: canDropPin)
}

let tuning = PlaybackTuning()
let catchUp = PlaybackAction.catchUp(rate: tuning.catchUpRate)

do {
	let g = PlaybackGovernor()
	require(g.decide(sample(), now: 100) == .none, "a healthy live picture stays at normal speed")
	require(g.effectiveTarget(window: 10) == 10, "the target respects a short playlist")
	require(g.effectiveTarget(window: .nan) == tuning.targetOffset, "unknown window keeps the normal target")
	require(g.decide(sample(edge: 11, window: 10), now: 101) == .none, "short-window edge jitter is tolerated")
	require(g.decide(sample(edge: 15, window: 10), now: 102) == catchUp, "buffered drift can catch up on a short playlist")
	require(g.decide(sample(edge: 11, window: 10), now: 103) == .endCatchUp, "returning to target restores normal speed")
}

do {
	let g = PlaybackGovernor()
	require(g.decide(sample(buffer: 3, edge: 30), now: 110) == .none, "a thin buffer never starts catch-up")
	require(g.decide(sample(edge: 30), now: 111) == catchUp, "a healthy buffer can catch up")
	require(g.decide(sample(edge: 25), now: 112) == .none, "the elevated rate is not continually reapplied")
	require(g.decide(sample(buffer: nil, edge: 25), now: 113) == .endCatchUp, "losing buffer telemetry restores normal speed")
	require(g.decide(sample(edge: 30), now: 114) == .none, "catch-up cooldown prevents oscillation")
	require(g.decide(sample(edge: 30), now: 144) == catchUp, "sustained drift can catch up after the cooldown")
	require(g.decide(sample(edge: 29), now: 175) == .endCatchUp, "catch-up has a bounded duration")
}

do {
	let g = PlaybackGovernor()
	require(g.decide(sample(edge: 40), now: 200) == catchUp, "drift starts catch-up")
	require(g.decide(sample(buffer: 0, edge: 40, playing: false, waiting: true), now: 201) == .endCatchUp, "waiting suspends catch-up immediately")
	require(g.decide(sample(buffer: 0, edge: 40, playing: false, waiting: true), now: 208) == .none, "temporary loss with a valid playhead leaves AVPlayer in control")
	require(g.decide(sample(buffer: 10, edge: 40), now: 209) == .none, "recovered buffer gets a cooldown")
	require(g.decide(sample(buffer: 10, edge: 40, paused: true), now: 250) == .none, "viewer pause beats any recovery")
}

do {
	let g = PlaybackGovernor()
	let expired = sample(buffer: 0, edge: 32, playing: false, waiting: true, expired: true)
	require(g.decide(expired, now: 300) == .none, "a transient expired sample does not seek")
	require(g.decide(expired, now: 301) == .rejoinLive, "a confirmed expired position rejoins once")
	require(g.decide(expired, now: 302) == .rejoinLive, "a vanished seekable range does not consume the rejoin")
	g.recordRejoin()
	require(g.decide(expired, now: 308) == .none, "the same stall never loops on seeks")
	require(g.decide(sample(edge: 18), now: 310) == .none, "progress clears the stall episode")
	require(g.decide(expired, now: 340) == .none, "a later dropout gets its own grace period")
	require(g.decide(expired, now: 342) == .rejoinLive, "a later expired position can recover independently")
}

do {
	let g = PlaybackGovernor()
	let pinned = sample(buffer: 0, playing: false, waiting: true, pinned: true)
	require(g.decide(pinned, now: 400) == .none, "short stalls preserve the manually selected rendition")
	require(g.decide(pinned, now: 408) == .dropPin, "persistent stalls return a failing pin to adaptive playback")
	g.reset()
	let noMaster = sample(buffer: 0, playing: false, waiting: true, pinned: true, canDropPin: false)
	require(g.decide(noMaster, now: 500) == .none, "wait when no master is available")
	require(g.decide(noMaster, now: 515) == .none, "the governor cannot reopen an absent master")
	require(g.decide(sample(started: false, playing: false, waiting: true, expired: true), now: 550) == .none,
			"startup with no rendered frame cannot initiate a recovery seek")
}
