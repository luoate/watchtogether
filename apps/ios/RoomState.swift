import Foundation

struct ChatMessage: Identifiable, Equatable {
    var id = UUID().uuidString
    var author = "我"
    let text: String
}

struct RoomState {
    var items: [RoomMedia] = []
    var index = -1
    var playback: RoomPlayback?
    var chat: [ChatMessage] = []
    private(set) var versions: [String: IntentVersion] = [:]
    private(set) var generation = ""
    private(set) var counter = 0

    var current: RoomMedia? { items.indices.contains(index) ? items[index] : nil }
    var upcomingCount: Int { max(0, items.count - index - 1) }

    mutating func openCollection(_ input: [RoomMedia], at itemID: String, time: Double) -> Bool {
        let collection = validated(input, excluding: [], limit: input.count)
        guard let start = collection.firstIndex(where: { $0.id == itemID }) else { return false }
        items = collection
        select(start, paused: false, at: time)
        return true
    }

    mutating func updateCurrentMedia(_ item: RoomMedia) {
        guard current?.id == item.id else { return }
        items[index] = item
    }

    mutating func discardOldestPlayed(_ count: Int) {
        let removable = min(count, max(0, index))
        items.removeFirst(removable)
        index -= removable
    }

    mutating func stamp(_ event: RoomEvent, actor: String) -> RoomEvent {
        let fields = fields(event)
        guard !fields.isEmpty else { return event }
        counter += 1
        var event = event
        let version = IntentVersion(counter: counter, actor: actor)
        event.version = version
        event.generation = fields.contains("selection") ? version.generation : generation
        return event
    }

    private func fields(_ event: RoomEvent) -> [String] {
        let selection = ["queue", "selection", "playback"]
        switch event.type {
        case "playback": return ["playback"]
        case "queue:next", "queue:prev", "queue:jump", "queue:set": return selection
        case "queue:add": return current == nil || (event.selectItemId != nil && event.selectItemId != current?.id) ? selection : ["queue"]
        case "item": return current == nil || event.mode != "append" ? selection : ["queue"]
        case "queue:edit": return event.action == "remove" && event.itemId == current?.id ? selection : ["queue"]
        case "search:items" where event.requestId?.hasPrefix("browse-") == true: return []
        case "feed:items", "search:items": return current == nil || event.autoPlay == true ? selection : ["queue"]
        default: return []
        }
    }

    mutating func receive(_ event: RoomEvent, envelope: RoomEnvelope, author: String) {
        let at = envelope.serverTime ?? 0
        let fields = fields(event)
        if event.type == "playback", let expected = event.generation, !expected.isEmpty, expected != generation { return }
        if let version = event.version, version.counter > 0, version.actor.count <= 160 {
            counter = max(counter, version.counter)
            if fields.contains(where: { field in versions[field].map { version <= $0 } ?? false }) { return }
            fields.forEach { versions[$0] = version }
            if fields.contains("selection"), let next = event.generation { generation = next }
        }

        switch event.type {
        case "chat":
            let message = String((event.text ?? "").unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }.prefix(500))
            if !message.isEmpty {
                chat = Array(chat.suffix(199))
                chat.append(ChatMessage(id: "\(envelope.senderId):\(envelope.clientSeq)", author: author, text: message))
            }
        case "playback":
            guard let itemId = event.itemId, current?.id == itemId, let paused = event.paused,
                  let position = event.positionMs, position.isFinite, position >= 0,
                  let rate = event.rate, (0.5...2).contains(rate) else { return }
            let anchor = event.anchorServerMs ?? at
            guard anchor.isFinite else { return }
            playback = RoomPlayback(itemId: itemId, paused: paused, positionMs: position,
                                    anchorServerMs: anchor, rate: rate, generation: generation, updatedBy: envelope.senderId)
        case "queue:next", "queue:prev", "queue:jump":
            if event.type != "queue:jump", let from = event.fromItemId, from != current?.id { return }
            guard let target = event.toItemId.flatMap({ id in items.firstIndex { $0.id == id } }) ?? event.index,
                  items.indices.contains(target), target != index else { return }
            if event.moveToFront == true { items.insert(items.remove(at: target), at: 0) }
            select(event.moveToFront == true ? 0 : target, paused: event.paused ?? true, at: at)
        case "queue:set":
            let incoming = validated(event.items ?? [], excluding: [])
            guard !incoming.isEmpty else { return }
            items = incoming
            select(items.firstIndex { $0.id == event.selectItemId } ?? 0, paused: true, at: at)
        case "queue:add", "feed:items", "search:items":
            if event.type == "search:items", event.requestId?.hasPrefix("browse-") == true { return }
            let oldId = current?.id
            let incoming = validated(event.items ?? [], excluding: Set(items.map(\.id)))
            guard !incoming.isEmpty else { return }
            let point = event.afterItemId.flatMap { id in items.firstIndex { $0.id == id }.map { $0 + 1 } } ?? items.endIndex
            items.insert(contentsOf: incoming, at: point)
            if let target = event.selectItemId.flatMap({ id in items.firstIndex { $0.id == id } }), items[target].id != oldId {
                select(target, paused: true, at: at)
            } else if let oldId, let old = items.firstIndex(where: { $0.id == oldId }) {
                index = old
            } else { select(0, paused: event.autoPlay != true, at: at) }
        case "item":
            guard let item = event.item, !validated([item], excluding: []).isEmpty else { return }
            if let found = items.firstIndex(where: { $0.id == item.id }) {
                if event.mode == "replace" { items[found] = item }
            } else if items.count < 100 { items.append(item) }
            if (event.mode != "append" || current == nil), let target = items.firstIndex(where: { $0.id == item.id }) {
                select(target, paused: true, at: at)
            }
        case "queue:edit":
            edit(event, at: at)
        default: break
        }
    }

    private mutating func edit(_ event: RoomEvent, at: Double) {
        guard current != nil else { return }
        switch event.action {
        case "clear-pending": items = Array(items.prefix(index + 1))
        case "clear-played": items = Array(items.dropFirst(index)); index = 0
        case "remove":
            guard let target = items.firstIndex(where: { $0.id == event.itemId }) else { return }
            items.remove(at: target)
            if target == index { select(min(index, items.count - 1), paused: playback?.paused ?? true, at: at) }
            else if target < index { index -= 1 }
        default: break
        }
    }

    private mutating func select(_ target: Int, paused: Bool, at: Double) {
        index = target
        playback = current.map { RoomPlayback(itemId: $0.id, paused: paused, positionMs: 0,
                                             anchorServerMs: at, generation: generation) }
    }

    private func validated(_ input: [RoomMedia], excluding ids: Set<String>, limit: Int = 100) -> [RoomMedia] {
        var seen = ids
        return Array(input.prefix(limit).filter {
            $0.id.count <= 120 && ($0.url != nil || $0.original != nil) && seen.insert($0.id).inserted
        }.prefix(max(0, limit - ids.count)))
    }

    var recovery: RoomRecovery {
        RoomRecovery(items: items, index: index, playback: playback, versions: versions, generation: generation)
    }

    mutating func restore(_ candidate: RoomRecovery) {
        let fields = ["queue", "selection", "playback"]
        guard fields.allSatisfy({ field in
            guard let incoming = candidate.versions[field], incoming.counter > 0, incoming.actor.count <= 160 else { return false }
            return versions[field].map { incoming >= $0 } ?? true
        }), fields.contains(where: { candidate.versions[$0] != versions[$0] }),
              validated(candidate.items, excluding: []).count == candidate.items.count else { return }
        if candidate.items.isEmpty {
            guard candidate.index == -1, candidate.playback == nil else { return }
        } else {
            guard candidate.items.indices.contains(candidate.index), let anchor = candidate.playback,
                  anchor.itemId == candidate.items[candidate.index].id,
                  !candidate.generation.isEmpty, anchor.generation == candidate.generation,
                  anchor.positionMs.isFinite, anchor.positionMs >= 0, anchor.anchorServerMs.isFinite,
                  (0.5...2).contains(anchor.rate) else { return }
        }
        items = candidate.items
        index = candidate.index
        playback = candidate.playback
        versions = candidate.versions
        generation = candidate.generation
        counter = max(counter, versions.values.map(\.counter).max() ?? 0)
    }
}
