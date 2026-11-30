import Foundation

enum PlaybackAction: Equatable {
	case none
	case catchUp(rate: Double)
	case endCatchUp
	case rejoinLive
	case dropPin
}

struct PlaybackSample {
	var bufferedAhead: Double?
	var behindLive: Double?
	var liveWindow: Double?
	var started: Bool
	var viewerPaused: Bool
	var playing: Bool
	var waiting: Bool
	var expired: Bool
	var pinned: Bool
	var canDropPin: Bool
}

struct PlaybackTuning {
	// Keep the measured startup offset. A short playlist can clamp it.
	var targetOffset = 18.0
	var catchUpRate = 1.06
	var catchUpTrigger = 3.0
	var catchUpRelease = 1.5
	var catchUpMinimumBuffer = 6.0
	var catchUpAbortBuffer = 3.0
	var catchUpMaxDuration = 30.0
	var catchUpCooldown = 30.0
	var expiredRejoinAfter = 1.0
	var pinnedDegradeAfter = 8.0
}

final class PlaybackGovernor {
	var tuning: PlaybackTuning
	private(set) var catchingUp = false

	private var waitingSince: Double?
	private var rejoinedDuringWait = false
	private var catchUpSince = 0.0
	private var catchUpBlockedUntil = -Double.greatestFiniteMagnitude

	init(tuning: PlaybackTuning = PlaybackTuning()) {
		self.tuning = tuning
	}

	func reset() {
		waitingSince = nil
		rejoinedDuringWait = false
		catchingUp = false
		catchUpBlockedUntil = -Double.greatestFiniteMagnitude
	}

	/// Record a seek only after the player accepted a valid live range.
	func recordRejoin() { rejoinedDuringWait = true }

	func effectiveTarget(window: Double?) -> Double {
		guard let window = window, window.isFinite, window > 0 else { return tuning.targetOffset }
		return min(tuning.targetOffset, window)
	}

	func decide(_ s: PlaybackSample, now: Double) -> PlaybackAction {
		if s.viewerPaused || !s.started {
			waitingSince = nil
			rejoinedDuringWait = false
			return endCatchUp(now: now)
		}

		if s.waiting {
			let waitingSince = self.waitingSince ?? now
			self.waitingSince = waitingSince
			let elapsed = now - waitingSince
			if s.expired, !rejoinedDuringWait, elapsed >= tuning.expiredRejoinAfter {
				_ = endCatchUp(now: now)
				return .rejoinLive
			}
			if s.pinned, s.canDropPin, elapsed >= tuning.pinnedDegradeAfter {
				_ = endCatchUp(now: now)
				return .dropPin
			}
			return endCatchUp(now: now)
		}

		guard s.playing else { return endCatchUp(now: now) }
		if waitingSince != nil {
			catchUpBlockedUntil = now + tuning.catchUpCooldown
			waitingSince = nil
			rejoinedDuringWait = false
		}
		guard let buffer = s.bufferedAhead, let edge = s.behindLive else {
			return endCatchUp(now: now)
		}

		let drift = edge - effectiveTarget(window: s.liveWindow)
		if catchingUp {
			if drift <= tuning.catchUpRelease || buffer < tuning.catchUpAbortBuffer ||
				now - catchUpSince >= tuning.catchUpMaxDuration {
				return endCatchUp(now: now)
			}
		} else if now >= catchUpBlockedUntil, drift > tuning.catchUpTrigger,
				  buffer >= tuning.catchUpMinimumBuffer {
			catchingUp = true
			catchUpSince = now
			return .catchUp(rate: tuning.catchUpRate)
		}
		return .none
	}

	private func endCatchUp(now: Double) -> PlaybackAction {
		guard catchingUp else { return .none }
		catchingUp = false
		catchUpBlockedUntil = now + tuning.catchUpCooldown
		return .endCatchUp
	}
}
