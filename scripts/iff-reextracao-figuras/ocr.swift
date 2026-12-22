// OCR local (Vision do macOS). Uso: swift ocr.swift img1.png [img2.png ...] -> JSON por linha em stdout.
import Foundation
import Vision
import AppKit
for path in CommandLine.arguments.dropFirst() {
  guard let img = NSImage(contentsOfFile: path), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { print("{\"file\":\"\(path)\",\"error\":\"load\"}"); continue }
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.recognitionLanguages = ["pt-BR"]
  req.usesLanguageCorrection = true
  try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
  var lines: [[String: Any]] = []
  for o in req.results ?? [] {
    guard let c = o.topCandidates(1).first else { continue }
    let b = o.boundingBox
    lines.append(["t": c.string, "x0": b.minX, "y0": 1 - b.maxY, "x1": b.maxX, "y1": 1 - b.minY, "c": c.confidence])
  }
  let data = try! JSONSerialization.data(withJSONObject: ["file": path, "w": cg.width, "h": cg.height, "lines": lines])
  print(String(data: data, encoding: .utf8)!)
}
