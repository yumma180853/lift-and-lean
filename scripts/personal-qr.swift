// Render and display on this Mac. The pairing URL arrives over stdin only.
import AppKit
import CoreImage

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let filter = CIFilter(name: "CIQRCodeGenerator") else { exit(1) }
filter.setValue(input, forKey: "inputMessage")
filter.setValue("M", forKey: "inputCorrectionLevel")
guard let qr = filter.outputImage else { exit(1) }

// Add a four-module white quiet zone, then scale by an integer for sharp edges.
let bounds = qr.extent.insetBy(dx: -4, dy: -4)
let canvas = CIImage(color: .white).cropped(to: bounds)
let scale = max(1, floor(360 / bounds.width))
let image = qr.composited(over: canvas).transformed(by: CGAffineTransform(scaleX: scale, y: scale))
guard let cg = CIContext().createCGImage(image, from: image.extent) else { exit(1) }

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let alert = NSAlert()
alert.messageText = "Lift & Lean をiPhoneに接続"
alert.informativeText = "iPhoneのカメラで読み取り、「この端末を接続」をタップしてください。コードは発行から10分間有効です。"
alert.addButton(withTitle: "閉じる")
let size = NSSize(width: cg.width, height: cg.height)
let view = NSImageView(frame: NSRect(origin: .zero, size: size))
view.image = NSImage(cgImage: cg, size: size)
view.imageScaling = .scaleNone
alert.accessoryView = view
alert.window.level = .floating
app.activate(ignoringOtherApps: true)
let close = Timer(timeInterval: 600, repeats: false) { _ in NSApplication.shared.abortModal() }
RunLoop.main.add(close, forMode: .common)
alert.runModal()
