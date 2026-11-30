import AVFoundation
import CoreVideo
import Foundation

func monotonicSeconds() -> Double { ProcessInfo.processInfo.systemUptime }

func fail(_ message: String) -> Never {
	fputs("FAIL native HLS: \(message)\n", stderr)
	exit(1)
}

guard CommandLine.arguments.count == 3,
	  let url = URL(string: CommandLine.arguments[1]) else {
	fail("usage: native-hls-test <playlist URL> <profile>")
}
let profile = CommandLine.arguments[2]
let short = profile == "short"
let governor = PlaybackGovernor()
let item = NativeLivePlayback.makeItem(url: url, target: governor.tuning.targetOffset)
let player = NativeLivePlayback.makePlayer(item: item)
player.isMuted = true

let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [
	kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
])
item.add(output)
var frames = 0
var started = false
var paused = false
var lastProgress = monotonicSeconds()
var lastPosition = Double.nan
var seekInProgress = false
var rejoins = 0
var waitingSince: Double?
var totalWaiting = 0.0
var waits = 0
let startAt = monotonicSeconds()
player.play()

func pump() {
	RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
	if item.status == .failed { fail(item.error?.localizedDescription ?? "item failed") }
	let time = item.currentTime()
	if time.isNumeric, output.hasNewPixelBuffer(forItemTime: time),
	   output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) != nil {
		frames += 1
		if !started {
			started = true
			NativeLivePlayback.firstFrame(player: player, item: item, wantsPlayback: true)
		}
	}
	let sampleTime = monotonicSeconds()
	let status = player.timeControlStatus
	paused = NativeLivePlayback.viewerPaused(previous: paused, started: started, seeking: seekInProgress, status: status)
	let timeline = NativeLivePlayback.Timeline(item: item)
	if paused || (timeline.position.isFinite && lastPosition.isFinite && timeline.position - lastPosition >= 0.01) {
		lastProgress = sampleTime
	}
	lastPosition = timeline.position
	let waiting = started && !paused &&
		(status == .waitingToPlayAtSpecifiedRate || sampleTime - lastProgress >= 1.25)
	if waiting {
		if waitingSince == nil {
			waits += 1
			waitingSince = sampleTime
		}
	} else if let since = waitingSince {
		totalWaiting += sampleTime - since
		waitingSince = nil
	}
	let sample = PlaybackSample(bufferedAhead: timeline.buffer, behindLive: timeline.edge,
								liveWindow: timeline.window, started: started,
								viewerPaused: paused, playing: status == .playing && !seekInProgress,
								waiting: waiting && !seekInProgress, expired: timeline.expired,
								pinned: false, canDropPin: false)
	switch governor.decide(sample, now: sampleTime) {
	case .none, .dropPin:
		break
	case .endCatchUp:
		if player.rate > 1 { player.rate = 1 }
	case .catchUp(let rate):
		player.rate = Float(rate)
	case .rejoinLive:
		guard NativeLivePlayback.canSeekToLive(item) else { break }
		governor.recordRejoin()
		rejoins += 1
		seekInProgress = true
		player.seek(to: .positiveInfinity) { _ in
			DispatchQueue.main.async { seekInProgress = false }
		}
		player.play()
	}
}

func waitUntil(_ name: String, timeout: Double, _ condition: () -> Bool) {
	let deadline = monotonicSeconds() + timeout
	repeat {
		pump()
		if condition() { return }
	} while monotonicSeconds() < deadline
	let t = NativeLivePlayback.Timeline(item: item)
	fail("\(name), status=\(player.timeControlStatus.rawValue), frames=\(frames), time=\(t.position), buffer=\(t.buffer ?? -1), edge=\(t.edge ?? -1), item=\(item.status.rawValue)")
}

waitUntil("decoded first HLS frame", timeout: 18) { started }
let firstFrame = monotonicSeconds() - startAt
waitUntil("continuous startup playback and live timeline", timeout: 8) {
	player.timeControlStatus == .playing && frames >= 12 && item.duration.isIndefinite
}
let playbackTimeline = NativeLivePlayback.Timeline(item: item)
let programDelay = item.currentDate().map { Date().timeIntervalSince($0) }
print(String(format: "NATIVE %@ first-frame=%.2fs seekable-offset=%.2fs seekable-window=%.2fs program-delay=%.2fs",
			 profile, firstFrame, playbackTimeline.edge ?? -1, playbackTimeline.window ?? -1, programDelay ?? -1))

let pausedPosition = item.currentTime().seconds
player.pause()
let pauseDeadline = monotonicSeconds() + 1.1
while monotonicSeconds() < pauseDeadline { pump() }
guard paused, abs(item.currentTime().seconds - pausedPosition) < 0.25 else {
	fail("direct AVPlayer pause was lost")
}
let originalFrames = frames
player.play()
waitUntil("direct AVPlayer resume", timeout: 8) { !paused && frames >= originalFrames + 6 }

if short {
	let waitsBeforeOutage = waits
	totalWaiting = 0
	let available = NativeLivePlayback.Timeline(item: item).buffer ?? 9
	let outage = min(22.0, max(13.0, available + 5.0))
	var control = URLComponents(url: url.deletingLastPathComponent().appendingPathComponent("outage"),
								resolvingAgainstBaseURL: false)!
	control.queryItems = [URLQueryItem(name: "seconds", value: String(outage))]
	var responseCode: Int?
	var requestEnded = false
	let outageStart = monotonicSeconds()
	URLSession.shared.dataTask(with: control.url!) { _, response, _ in
		let code = (response as? HTTPURLResponse)?.statusCode
		DispatchQueue.main.async {
			responseCode = code
			requestEnded = true
		}
	}.resume()
	waitUntil("outage control request", timeout: 4) { requestEnded }
	guard responseCode == 200 else { fail("outage was not applied") }
	waitUntil("the player runs out of media", timeout: outage + 2) { waits > waitsBeforeOutage }
	guard !paused else { fail("a stall was mistaken for viewer pause") }
	let framesAtStall = frames
	waitUntil("decoded frames after the network returns", timeout: outage + 18) {
		monotonicSeconds() >= outageStart + outage && !paused && !seekInProgress &&
			player.timeControlStatus == .playing && frames > framesAtStall + 10
	}
	let recoveryTime = monotonicSeconds() - outageStart - outage
	guard rejoins <= 1 else { fail("repeated seeks during a single outage") }
	guard totalWaiting < 24 else { fail("recovery exceeded the app's no-progress watchdog") }
	print(String(format: "NATIVE short outage=%.2fs rebuffer=%.2fs return-to-frames=%.2fs rejoin-count=%d",
				 outage, totalWaiting, max(0, recoveryTime), rejoins))
}
player.pause()
print("PASS native HLS \(profile) decoded frames and honored transport intent")
