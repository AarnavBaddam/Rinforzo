import SwiftUI
import UIKit

extension Color {
    static func themed(light: String, dark: String) -> Color {
        Color(uiColor: UIColor { traits in
            let hex = (traits.userInterfaceStyle == .dark ? dark : light).trimmingCharacters(in: CharacterSet(charactersIn: "#"))
            var value: UInt64 = 0
            Scanner(string: hex).scanHexInt64(&value)
            return UIColor(red: CGFloat((value >> 16) & 255) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
        })
    }
    static let ground = themed(light:"#f4f4f5",dark:"#08080a")
    static let bg = themed(light:"#ffffff",dark:"#101012")
    static let card = themed(light:"#ffffff",dark:"#17171a")
    static let fill = themed(light:"#f3f3f5",dark:"#1d1d21")
    static let line = themed(light:"#e6e6e9",dark:"#232327")
    static let ink = themed(light:"#17171a",dark:"#f1f1f3")
    static let soft = themed(light:"#55555e",dark:"#a7a7b0")
    static let faint = themed(light:"#6b6b74",dark:"#85858f")
    static let accent = themed(light:"#2340ee",dark:"#3350ff")
    static let claude = themed(light:"#b8860b",dark:"#e3b341")
    static let codex = themed(light:"#0d958a",dark:"#28b6a6")
    static let local = themed(light:"#7a3fb0",dark:"#9a66db")
    static let good = themed(light:"#0f7a55",dark:"#5ed3a4")
    static let bad = themed(light:"#c22f25",dark:"#ff8a80")
    static let warn = themed(light:"#8a5a00",dark:"#e8b655")
}
func agentColor(_ id:String?) -> Color {
    switch id { case "claude": .claude; case "codex": .codex; case "local": .local; default: .soft }
}
func agentName(_ id:String?) -> String {
    switch id { case "claude": "Claude"; case "codex": "Codex"; case "local": "Local model"; default: id ?? "Agent" }
}
func stateColor(_ state:String) -> Color {
    switch state { case "running": .accent; case "completed": .good; case "failed","timed_out": .bad; case "queued": .warn; default: .soft }
}
