import Foundation
import Testing
@testable import CockpitCore

@Suite struct SpeedTableTests {
    let json = """
    {"days":14,"since":1763337600000,"until":1764547200000,
     "measures":[
      {"id":"heavySlotHours","label":"Heavy lane slot-hours","value":987,"unit":"h","target":700,"met":false},
      {"id":"heavyWaitP90Min","label":"Heavy wait, 90th percentile","value":7.5,"unit":"min","target":8,"met":true},
      {"id":"releaseTagRuns","label":"Release runs from a tag push","value":99,"unit":"runs","target":7,"met":false,"detail":"80 tags"}],
     "lanes":{"heavy":{"admits":8420,"slotHours":987,"waitHours":848,"waitP50Min":1.2,"waitP90Min":19.1,"heldOverMinute":4400,
       "byHost":{"forge":{"admits":2149,"slotHours":351,"waitHours":119},"ultra":{"admits":6271,"slotHours":636,"waitHours":729}},
       "byTrigger":{"not recorded":{"admits":8420,"slotHours":987,"waitHours":848}}},
      "light":{"admits":20898,"slotHours":161,"waitHours":5,"waitP50Min":0,"waitP90Min":0}},
     "jobHoursByTrigger":{"pull_request":1675,"push":421},
     "notes":["Lane figures: slot log deduplicated."],
     "lanePins":{"checkedAt":1764547200000,"windowDays":14,
       "heavyShort":[{"repo":"addisdev/fabrikam","job":"web","pattern":"fabrikam:web","n":40,"p50S":30,"p90S":36,"source":"pattern"}],
       "lightLong":[{"repo":"addisdev/tailspin","job":"e2e","pattern":"tailspin:e2e","n":22,"p50S":420,"p90S":600,"source":"pattern"}]}}
    """

    @Test func decodesTheDaemonAnswer() throws {
        let t = try SpeedTable.decode(Data(json.utf8))
        #expect(t.measures.count == 3)
        #expect(t.lanes["heavy"]?.byHost?["ultra"]?.slotHours == 636)
    }

    @Test func printsAMeasureLineWithItsTargetAndVerdict() throws {
        let text = try SpeedTable.decode(Data(json.utf8)).text()
        #expect(text.contains("CI speed, 2025-11-16"))
        #expect(text.contains("✗ Heavy lane slot-hours"))
        #expect(text.contains("✓ Heavy wait, 90th percentile"))
        #expect(text.contains("7.5 min"))
        #expect(text.contains("(80 tags)"))
        #expect(text.contains("heavy lane: 8420 admits, 987 slot-h run, 848 h waited"))
        #expect(text.contains("by host (slot-h/waited h): ultra 636/729, forge 351/119"))
        #expect(text.contains("job-hours by trigger: pull_request 1675, push 421"))
        #expect(text.contains("heavy, p90 under 90 s: add to FLEET_ADMIT_LIGHT_PATTERNS: fabrikam:web"))
        #expect(text.contains("light, median 7 min: remove tailspin:e2e from FLEET_ADMIT_LIGHT_PATTERNS"))
    }

    @Test func printsTheRunnerQueueByLabelsAndANoTargetMeasure() throws {
        let withQueue = """
        {"days":4,"since":1764633600000,"until":1764979200000,
         "measures":[{"id":"runnerQueueHours","label":"Hours queued before a runner took the job","value":849,"unit":"h","target":null,"met":null,"detail":"568 h run, p90 41 min"}],
         "lanes":{},
         "runnerQueue":{"jobs":7798,"queueHours":849,"runHours":568,"p90Min":41,
           "byLabels":[{"labels":"self-hosted,macOS,northwind","jobs":352,"queueHours":290.5,"runHours":70,"avgMin":49.5}]}}
        """
        let text = try SpeedTable.decode(Data(withQueue.utf8)).text()
        #expect(text.contains("  Hours queued before a runner took the job"))
        #expect(text.contains("849 h      – h  (568 h run, p90 41 min)"))
        #expect(text.contains("runner queue by labels asked for (h queued/h run, avg wait):"))
        #expect(text.contains("  self-hosted,macOS,northwind: 290.5/70, 49.5 min over 352 jobs"))
    }

    @Test func anOlderDaemonWithoutTheRunnerQueueStillDecodes() throws {
        #expect(try SpeedTable.decode(Data(json.utf8)).runnerQueue == nil)
    }
}
