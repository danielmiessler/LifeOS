import Foundation

// ============================================================================
// The menu bar's Workflows submenu: what actually runs.
//
// Nothing runs outside Workflows v2, so the submenu lists the enabled, scheduled
// workflow definitions from Pulse's /api/workflows inventory, each with its last
// run. It used to list PULSE.toml [[job]] entries with Pulse's own cron state,
// which froze once those jobs moved to Workflows (public issue #2853,
// @jeroensangers). Kept free of AppKit so WorkflowJobs.test.ts beside it can compile
// it on its own.
// ============================================================================

let PULSE_WORKFLOWS_API = "http://localhost:31337/api/workflows"

struct WorkflowJob: Equatable {
    let name: String
    /// The inventory's human schedule, e.g. "09:00 · Daily".
    let schedule: String
    /// The last recorded run's status ("ok", "error", ...), or nil when no run is recorded.
    let lastStatus: String?
    var failing: Bool { lastStatus == "error" }

    /// One submenu line; a failing workflow gets a filled mark and says so.
    var line: String {
        let last: String
        if let s = lastStatus, s != "unknown" { last = failing ? "last run failed" : "last run \(s)" } else { last = "no run recorded" }
        return "\(failing ? "●" : "•")  \(name)  —  \(schedule)  ·  \(last)"
    }
}

/// The few /api/workflows fields the submenu reads; every other key is ignored, and every field is optional so one
/// odd record never hides the rest.
private struct WorkflowsInventory: Decodable {
    let records: [Record]
    struct Record: Decodable {
        let runtime: String?
        let name: String?
        let enabled: Bool?
        let paused: Bool?
        let trigger: Trigger?
        let evidence: Evidence?
    }
    struct Trigger: Decodable { let kind: String?; let display: String?; let expr: String? }
    struct Evidence: Decodable { let lastStatus: String? }
}

/// Enabled, unpaused, scheduled workflows from an /api/workflows body, failing ones first, then by name.
/// nil when the body is not that inventory, so the caller hides the submenu instead of showing a stale list.
func parseWorkflowJobs(from data: Data) -> [WorkflowJob]? {
    guard let inv = try? JSONDecoder().decode(WorkflowsInventory.self, from: data) else { return nil }
    return inv.records.compactMap { r -> WorkflowJob? in
        guard r.runtime == "workflow", r.enabled == true, r.paused != true, r.trigger?.kind == "schedule", let name = r.name else { return nil }
        return WorkflowJob(name: name, schedule: r.trigger?.display ?? r.trigger?.expr ?? "scheduled", lastStatus: r.evidence?.lastStatus)
    }.sorted { ($0.failing ? 0 : 1, $0.name) < ($1.failing ? 0 : 1, $1.name) }
}
