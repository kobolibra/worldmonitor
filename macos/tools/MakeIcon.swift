//
// Draws the app icon: a black plate with a white capital B, and a red dot in
// the corner - the same red, and the same meaning, as the LIVE indicator in
// the window. The plate follows the macOS icon grid: an 824 point shape on a
// 1024 canvas with a soft shadow beneath it, and a continuous-curvature
// outline rather than a rounded rectangle, which is what makes the corners of
// Apple's own icons read as one smooth curve instead of a straight edge with
// a quarter circle bolted on.
//
// Earlier revisions built that B out of rounded rectangles by hand. That was
// the wrong approach in principle, not just in execution — a letter is a
// letterform, and approximating one with primitives produces something that
// reads as a shape resembling a B rather than as the letter itself. The bowls
// come out too circular, the joins land in the wrong place, and the stem
// weight never quite agrees with the horizontals.
//
// Bloomberg's mark is set in a neo-grotesque of the Helvetica family, and
// Helvetica ships with every copy of macOS. So the letter is not drawn here at
// all: the system is asked for the outline of that exact glyph and the outline
// it returns is what gets filled. The result is the real letterform, at any
// size, with no approximation anywhere in the path.
//
// Usage: makeicon <output.iconset directory>
//
import Cocoa
import CoreText

let plateTop    = NSColor(srgbRed: 0x24 / 255.0, green: 0x24 / 255.0, blue: 0x28 / 255.0, alpha: 1)
let plateMid    = NSColor(srgbRed: 0x0D / 255.0, green: 0x0D / 255.0, blue: 0x0F / 255.0, alpha: 1)
let plateBottom = NSColor(srgbRed: 0x03 / 255.0, green: 0x03 / 255.0, blue: 0x04 / 255.0, alpha: 1)
let markTop     = NSColor.white
let markBottom  = NSColor(srgbRed: 0xDC / 255.0, green: 0xDC / 255.0, blue: 0xE0 / 255.0, alpha: 1)
let liveColor   = NSColor(srgbRed: 1, green: 0x45 / 255.0, blue: 0x3A / 255.0, alpha: 1)

/// A superellipse, |x|^n + |y|^n = 1. At n = 5 it is a close match for the
/// continuous corners of the system icon shape.
func squircle(in rect: CGRect, exponent n: CGFloat = 5, steps: Int = 360) -> CGPath {
	let path = CGMutablePath()
	let a = rect.width / 2, b = rect.height / 2
	for i in 0..<steps {
		let t = Double(i) / Double(steps) * 2 * Double.pi
		let c = cos(t), s = sin(t), e = 2 / Double(n)
		let x = rect.midX + a * CGFloat(Double(signOf: c, magnitudeOf: pow(abs(c), e)))
		let y = rect.midY + b * CGFloat(Double(signOf: s, magnitudeOf: pow(abs(s), e)))
		if i == 0 { path.move(to: CGPoint(x: x, y: y)) } else { path.addLine(to: CGPoint(x: x, y: y)) }
	}
	path.closeSubpath()
	return path
}

// Cap height as a fraction of the plate. The mark is optically centred on its
// cap height rather than on the font's line box, because a line box carries
// ascender and descender room that this glyph does not use — centring on it
// would sit the B visibly high.
let capFraction: CGFloat = 56.0 / 108.0

/// Helvetica first. The fallbacks are the same family, so the letterform
/// survives even on a system with an unusual font set.
func markFont() -> NSFont {
	for name in ["Helvetica-Bold", "HelveticaNeue-Bold", "Arial-BoldMT", "ArialMT"] {
		if let f = NSFont(name: name, size: 1000) { return f }
	}
	return NSFont.boldSystemFont(ofSize: 1000)
}

/// The outline of the letter, straight from the font.
func markPath() -> CGPath? {
	let font = markFont() as CTFont
	var chars: [UniChar] = Array("B".utf16)
	var glyphs = [CGGlyph](repeating: 0, count: chars.count)
	guard CTFontGetGlyphsForCharacters(font, &chars, &glyphs, chars.count) else { return nil }
	return CTFontCreatePathForGlyph(font, glyphs[0], nil)
}

let glyph = markPath()
if glyph == nil {
	FileHandle.standardError.write("MakeIcon: could not obtain a glyph outline\n".data(using: .utf8)!)
	exit(1)
}

func renderPNG(pixels: Int) -> Data? {
	guard let rep = NSBitmapImageRep(
		bitmapDataPlanes: nil,
		pixelsWide: pixels,
		pixelsHigh: pixels,
		bitsPerSample: 8,
		samplesPerPixel: 4,
		hasAlpha: true,
		isPlanar: false,
		colorSpaceName: .deviceRGB,
		bytesPerRow: 0,
		bitsPerPixel: 0
	) else { return nil }

	guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
	NSGraphicsContext.saveGraphicsState()
	NSGraphicsContext.current = nsCtx
	let ctx = nsCtx.cgContext

	ctx.setShouldAntialias(true)
	ctx.interpolationQuality = .high

	// The plate, on the 1024 grid so every variant is the same drawing at a
	// different resolution.
	let u = CGFloat(pixels) / 1024.0
	let inset = 100.0 * u
	let plateRect = CGRect(
		x: inset,
		y: inset,
		width: CGFloat(pixels) - inset * 2,
		height: CGFloat(pixels) - inset * 2
	)
	let plate = squircle(in: plateRect)
	let space = CGColorSpace(name: CGColorSpace.sRGB)!

	// Shadow first, cast by the plate itself.
	ctx.saveGState()
	ctx.setShadow(offset: CGSize(width: 0, height: -12 * u), blur: 28 * u,
				  color: NSColor(white: 0, alpha: 0.32).cgColor)
	ctx.addPath(plate)
	ctx.setFillColor(plateBottom.cgColor)
	ctx.fillPath()
	ctx.restoreGState()

	// A faint vertical falloff, lit from above.
	ctx.saveGState()
	ctx.addPath(plate)
	ctx.clip()
	if let fill = CGGradient(colorsSpace: space,
							 colors: [plateTop.cgColor, plateMid.cgColor, plateBottom.cgColor] as CFArray,
							 locations: [0, 0.55, 1]) {
		ctx.drawLinearGradient(fill, start: CGPoint(x: 0, y: plateRect.maxY),
							   end: CGPoint(x: 0, y: plateRect.minY), options: [])
	}
	ctx.restoreGState()

	// A hairline edge, so the plate holds its shape on a dark Dock.
	ctx.saveGState()
	ctx.addPath(plate)
	ctx.setStrokeColor(NSColor(white: 1, alpha: 0.08).cgColor)
	ctx.setLineWidth(max(1, 3 * u))
	ctx.strokePath()
	ctx.restoreGState()

	// The letter, scaled by its own ink bounds so it lands exactly on the
	// intended cap height no matter which fallback font supplied it, and set a
	// touch left of centre so that the letter and the dot balance as a pair.
	if let g = glyph {
		let box = g.boundingBoxOfPath
		if box.height > 0 && box.width > 0 {
			let target = plateRect.width * capFraction
			let k = target / box.height
			let drawnWidth = box.width * k
			let x = plateRect.midX - drawnWidth / 2 - box.minX * k - 22 * u
			let y = plateRect.midY - target / 2 - box.minY * k - 4 * u
			var t = CGAffineTransform(translationX: x, y: y).scaledBy(x: k, y: k)
			if let scaled = g.copy(using: &t) {
				ctx.saveGState()
				ctx.addPath(scaled)
				// Non-zero winding, which is what leaves the two counters open.
				ctx.clip()
				let ink = scaled.boundingBoxOfPath
				if let face = CGGradient(colorsSpace: space,
										 colors: [markTop.cgColor, markBottom.cgColor] as CFArray,
										 locations: [0, 1]) {
					ctx.drawLinearGradient(face, start: CGPoint(x: 0, y: ink.maxY),
										   end: CGPoint(x: 0, y: ink.minY), options: [])
				}
				ctx.restoreGState()
			}
		}
	}

	// The live dot, with a soft glow. Below 64 pixels a glow is only mud, and
	// the dot alone carries it.
	let dot = CGPoint(x: plateRect.minX + plateRect.width * 0.775, y: plateRect.minY + plateRect.height * 0.745)
	let r = 38 * u
	if pixels >= 64, let glow = CGGradient(colorsSpace: space,
											colors: [liveColor.withAlphaComponent(0.5).cgColor,
													 liveColor.withAlphaComponent(0).cgColor] as CFArray,
											locations: [0, 1]) {
		ctx.drawRadialGradient(glow, startCenter: dot, startRadius: r * 0.6,
							   endCenter: dot, endRadius: r * 2.4, options: [])
	}
	ctx.setFillColor(liveColor.cgColor)
	ctx.fillEllipse(in: CGRect(x: dot.x - r, y: dot.y - r, width: r * 2, height: r * 2))

	NSGraphicsContext.restoreGraphicsState()
	return rep.representation(using: .png, properties: [:])
}

let args = CommandLine.arguments
guard args.count > 1 else {
	FileHandle.standardError.write("usage: makeicon <output.iconset>\n".data(using: .utf8)!)
	exit(2)
}
let outDir = URL(fileURLWithPath: args[1], isDirectory: true)
try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

// The exact set iconutil expects.
let variants: [(String, Int)] = [
	("icon_16x16", 16),      ("icon_16x16@2x", 32),
	("icon_32x32", 32),      ("icon_32x32@2x", 64),
	("icon_128x128", 128),   ("icon_128x128@2x", 256),
	("icon_256x256", 256),   ("icon_256x256@2x", 512),
	("icon_512x512", 512),   ("icon_512x512@2x", 1024)
]

for (name, px) in variants {
	guard let data = renderPNG(pixels: px) else {
		FileHandle.standardError.write("MakeIcon: failed at \(name)\n".data(using: .utf8)!)
		exit(1)
	}
	let url = outDir.appendingPathComponent(name + ".png")
	do {
		try data.write(to: url)
	} catch {
		FileHandle.standardError.write("MakeIcon: cannot write \(url.path)\n".data(using: .utf8)!)
		exit(1)
	}
}

print("MakeIcon: wrote \(variants.count) variants to \(outDir.path) using \(markFont().fontName)")
