import Foundation

struct APIError: Decodable, Error, LocalizedError {
    let error: String
    var errorDescription: String? { error }
}
func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T { try JSONDecoder().decode(type, from: data) }

struct AgentInfo: Decodable, Identifiable { var id: String; var ok: Bool; var name: String; var model: String?; var detail: String
    enum CodingKeys: String, CodingKey { case id, ok, name, model, detail }
    init(from d: Decoder) throws { let c = try d.container(keyedBy: CodingKeys.self); id = (try? c.decode(String.self, forKey:.id)) ?? ""; ok = (try? c.decode(Bool.self, forKey:.ok)) ?? false; name = (try? c.decode(String.self, forKey:.name)) ?? id; model = try? c.decodeIfPresent(String.self, forKey:.model); detail = (try? c.decode(String.self, forKey:.detail)) ?? "" }
}
struct Project: Decodable, Identifiable { let path: String; let name: String; var id: String { path } }
struct Defaults: Decodable { let mode: String; let agent: String; let team: [String] }
struct Allow: Decodable { let full: Bool; let app: Bool }
struct ThreadSummary: Decodable, Identifiable {
 let id: String; let title: String; let project: String?; let state: String; let agent: String?; let model: String?; let updatedAt: Double?; let startedAt: Double?; let workers: Int; let asks: Int; let queued: Int; let preview: String?
}
struct Ask: Decodable, Identifiable {
 let id: String; let threadId: String; let runId: String?; let taskId: String?; let agent: String?; let kind: String; let title: String; let text: String; let reason: String?; let full: Bool; let mayAllow: Bool
}
struct State: Decodable {
 let version: String; let mac: String; let busy: Int; let agents: [String:AgentInfo]; let allow: Allow; let projects: [Project]; let defaults: Defaults; let threads: [ThreadSummary]; let asks: [Ask]
}
struct FeedItem: Decodable, Identifiable { let id: String; let at: Double?; let agent: String?; let worker: String?; let kind: String; let text: String }
struct Worker: Decodable, Identifiable { let id: String; let agent: String?; let model: String?; let title: String?; let role: String?; let state: String?; let startedAt: Double?; let endedAt: Double?; let lastStep: String?; let summary: String? }
struct PlanStep: Decodable { let text: String; let done: Bool }
struct Plan: Decodable { let summary: String?; let steps: [PlanStep] }
struct LimitInfo: Decodable { let agent: String?; let resetsAt: Double?; let resume: Bool }
struct Run: Decodable, Identifiable { let id: String; let prompt: String?; let state: String; let agent: String?; let model: String?; let createdAt: Double?; let startedAt: Double?; let endedAt: Double?; let answer: String?; let error: String?; let limit: LimitInfo?; let plan: Plan?; let workers: [Worker]; let feed: [FeedItem]; let saved: Bool; let auto: Bool }
struct QueueItem: Decodable, Identifiable { let id: String; let prompt: String; let sending: Bool }
struct ThreadDetail: Decodable { let id: String; let title: String?; let project: String?; let access: String?; let mode: String?; let agent: String?; let team: [String]?; let runs: [Run]; let asks: [Ask]; let queue: [QueueItem]; let paused: String?; let pausedBecause: String? }
struct PairingInfo: Decodable { let token: String; let device: Device; let mac: MacInfo }
struct Device: Decodable { let id: String; let name: String }
struct MacInfo: Decodable { let name: String; let version: String }
struct RunResult: Decodable { let threadId: String; let runId: String?; let queued: Bool }
struct SimpleResult: Decodable { let stopped: Bool?; let sending: Bool?; let deleted: Bool?; let resumed: Bool? }
struct AskResult: Decodable { let sent: Bool; let note: String? }
