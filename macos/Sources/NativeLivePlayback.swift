import AVFoundation

enum NativeLivePlayback {
	static func makeItem(url: URL, target: Double) -> AVPlayerItem {
		let item = AVPlayerItem(url: url)
		item.configuredTimeOffsetFromLive = CMTime(seconds: target, preferredTimescale: 600)
		item.automaticallyPreservesTimeOffsetFromLive = true
		item.audioTimePitchAlgorithm = .spectral
		return item
	}

	static func makePlayer(item: AVPlayerItem) -> AVPlayer {
		let player = AVPlayer(playerItem: item)
		player.automaticallyWaitsToMinimizeStalling = false
		return player
	}

	/// Keep the established fast first frame. After it renders, AVPlayer owns
	/// buffering and can wait for enough media without a manual pause/play loop.
	static func firstFrame(player: AVPlayer, item: AVPlayerItem, wantsPlayback: Bool) {
		player.automaticallyWaitsToMinimizeStalling = true
		// Keep the recovered buffer. Catch-up is limited by the governor.
		item.automaticallyPreservesTimeOffsetFromLive = false
		// AVPlayer can clear the requested rate when live buffering policy changes.
		if wantsPlayback { player.play() }
	}

	static func viewerPaused(previous: Bool, started: Bool, seeking: Bool,
							 status: AVPlayer.TimeControlStatus) -> Bool {
		return started && !seeking ? status == .paused : previous
	}

	private static func liveRange(_ item: AVPlayerItem) -> CMTimeRange? {
		item.seekableTimeRanges.map { $0.timeRangeValue }.last {
			$0.start.isNumeric && $0.end.isNumeric && $0.duration.seconds > 0
		}
	}

	static func canSeekToLive(_ item: AVPlayerItem) -> Bool {
		liveRange(item) != nil
	}

	struct Timeline {
		let position: Double
		let buffer: Double?
		/// Distance to the end of AVPlayer's seekable range. The published
		/// playlist and already downloaded media may extend further.
		let edge: Double?
		let window: Double?
		let expired: Bool

		init(item: AVPlayerItem) {
			let playhead = item.currentTime()
			position = playhead.seconds
			let loaded = item.loadedTimeRanges.map { $0.timeRangeValue }
			buffer = loaded.first { CMTimeRangeContainsTime($0, time: playhead) }
				.map { max(0, ($0.end - playhead).seconds) } ?? (loaded.isEmpty ? nil : 0)
			let range = NativeLivePlayback.liveRange(item)
			window = range.map { $0.duration.seconds }
			let distance = range.map { ($0.end - playhead).seconds }
			edge = distance.flatMap { $0.isFinite ? max(0, $0) : nil }
			if let range = range, position.isFinite, range.start.seconds.isFinite {
				expired = position + 0.5 < range.start.seconds && (buffer ?? 0) <= 0.5
			} else {
				expired = false
			}
		}
	}
}
