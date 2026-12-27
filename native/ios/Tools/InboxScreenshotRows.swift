import Foundation
import CoreImage
import Vision

// Read only the expected public fixture labels. The left edge distinguishes a flat row from a team member.
let args = CommandLine.arguments.dropFirst(2)
let flags = args.prefix { $0.hasPrefix("--") }
let settled = flags.contains("--settled")
let vertical = flags.contains("--vertical")
let queueActions = flags.contains("--queue-actions")
let queueStatus = flags.contains("--queue-status")
let inverted = flags.contains("--invert")
let words = Array(args.dropFirst(flags.count))
let url = URL(fileURLWithPath: CommandLine.arguments[1])
let screenshot = CIImage(contentsOf: url)!
let context = CIContext(options: [.workingColorSpace: NSNull()])

if flags.contains("--readable-frame") {
    // Skip the status and home indicators, which stay visible during a blank or fading launch frame.
    let bounds = screenshot.extent
    let body = bounds.insetBy(dx: bounds.width * 0.02, dy: bounds.height * 0.09).integral
    let scale = min(1, 640 / body.height)
    let width = Int(body.width * scale), height = Int(body.height * scale)
    let image = screenshot.cropped(to: body)
        .transformed(by: CGAffineTransform(translationX: -body.minX, y: -body.minY))
        .transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    context.render(image, toBitmap: &pixels, rowBytes: width * 4, bounds: CGRect(x: 0, y: 0, width: width, height: height),
        format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
    var levels = [Int](repeating: 0, count: 256)
    for offset in stride(from: 0, to: pixels.count, by: 4) {
        let luma = (Int(pixels[offset]) * 54 + Int(pixels[offset + 1]) * 183 + Int(pixels[offset + 2]) * 19) / 256
        levels[luma] += 1
    }
    // Ignore isolated pixels while retaining a short error or empty-state message in a mostly blank page.
    let minimumInk = max(24, width * height / 3_000)
    func level(_ indices: [Int]) -> Int {
        var count = 0
        for index in indices {
            count += levels[index]
            if count >= minimumInk { return index }
        }
        return 0
    }
    let contrast = level(Array(levels.indices.reversed())) - level(Array(levels.indices))
    FileHandle.standardOutput.write(try JSONEncoder().encode(contrast >= 120))
    exit(0)
}

let image: CIImage
if queueStatus {
    // Isolate the label between the alert icon and chevron on the 2x iPad canvas (760 pt dock).
    let right = (screenshot.extent.width + min(1520, screenshot.extent.width)) / 2 - 84
    let width = CGFloat(words.first?.count ?? 3) * 28 + 24
    let left = floor(right - width)
    let area = CGRect(x: left, y: 0, width: width, height: floor(screenshot.extent.height / 2))
    image = screenshot.cropped(to: area).transformed(by: CGAffineTransform(translationX: -left, y: 0))
} else if queueActions {
    // Omit the queue text and trailing menu icons that Vision can join to the action name.
    let wide = flags.contains("--tablet") || screenshot.extent.width / screenshot.extent.height > 0.6
    let left = floor(screenshot.extent.width * (wide ? 0.70 : 0.62))
    let right = floor(screenshot.extent.width * (wide ? 0.898 : 0.865))
    let column = CGRect(x: left, y: 0, width: right - left, height: screenshot.extent.height)
    image = screenshot.cropped(to: column).transformed(by: CGAffineTransform(translationX: -left, y: 0))
} else {
    image = screenshot
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
// A booting simulator may make the hardware text-recognition service unavailable on the build machine.
if flags.contains("--cpu"), #available(macOS 14.0, *) {
    let devices = try request.supportedComputeStageDevices
    for (stage, choices) in devices {
        for case let .cpu(processor) in choices {
            request.setComputeDevice(.cpu(processor), for: stage)
            break
        }
    }
}
let recognitionImage = inverted ? image.applyingFilter("CIColorInvert") : image
let reader = queueActions || queueStatus || inverted ? VNImageRequestHandler(ciImage: recognitionImage) : VNImageRequestHandler(url: url)
try reader.perform([request])
var positions = Dictionary(uniqueKeysWithValues: words.map { ($0, [Double]()) })
for observation in request.results ?? [] {
    guard let text = observation.topCandidates(1).first else { continue }
    for word in words {
        // Vision's zh-Hans+en-US recognizer inconsistently drops spaces between Latin and CJK words on 2x dark frames.
        let pattern = word.filter { !$0.isWhitespace }.map { NSRegularExpression.escapedPattern(for: String($0)) }.joined(separator: #"\s*"#)
        if let range = text.string.range(of: pattern, options: .regularExpression),
           let match = try text.boundingBox(for: range) {
            if settled {
                // During the launch fade OCR can read nearly transparent text. Wait for normal ink contrast for the shared shot.
                let region = VNImageRectForNormalizedRect(match.boundingBox, Int(image.extent.width), Int(image.extent.height))
                let extrema = image.applyingFilter("CIAreaMinMax", parameters: [kCIInputExtentKey: CIVector(cgRect: region)])
                var pixels = [UInt8](repeating: 0, count: 8)
                context.render(extrema, toBitmap: &pixels, rowBytes: 8, bounds: extrema.extent, format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
                if Int(pixels[4]) - Int(pixels[0]) < 140 { continue }
            }
            positions[word, default: []].append(vertical ? 1 - match.boundingBox.midY * image.extent.height / screenshot.extent.height : match.boundingBox.minX)
        }
    }
}
FileHandle.standardOutput.write(try JSONEncoder().encode(positions))
