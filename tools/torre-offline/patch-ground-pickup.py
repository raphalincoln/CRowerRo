"""Add targeted ground-item pickup to a prepared roBrowserLegacy source tree."""

import argparse
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    root = parser.parse_args().source / "src"
    changes = {
        "Renderer/ItemObject.js": (
            "entity.GID = gid;",
            """entity.GID = gid;
		entity.groundItemId = itemid;
		entity.groundItemSeenAt = performance.now();""",
        ),
        "Plugins/Ragnarok/ExtensionRuntime.mjs": (
            "            actions: Object.freeze({",
            """            groundItems: Object.freeze({
                supported: () => Boolean(bridge.groundItems && bridge.pickGroundItem),
                nearby: () => freeze(copy(bridge.groundItems?.() ?? [])),
                pick(gid) {
                    if (disposed || !Number.isSafeInteger(gid) || gid <= 0) return false;
                    return bridge.pickGroundItem?.(gid) === true;
                },
            }),
            navigation: Object.freeze({
                walkTo(x, y, range = 0) {
                    if (disposed || ![x, y, range].every(Number.isSafeInteger)) return false;
                    return bridge.navigateTo?.(x, y, range) === true;
                },
                talkAt(x, y) {
                    if (disposed || ![x, y].every(Number.isSafeInteger)) return false;
                    return bridge.talkAt?.(x, y) === true;
                },
            }),
            actions: Object.freeze({""",
        ),
        "Plugins/Ragnarok/ExtensionBridge.mjs": (
            "        action,",
            """        groundItems() {
            const player = Session.Entity;
            if (!player) return [];
            return EntityManager.getEntitiesSortedByDistance(player, player.constructor.TYPE_ITEM)
                .filter(item => Number.isSafeInteger(item.groundItemId))
                .map(item => ({
                    id: item.GID,
                    itemId: item.groundItemId,
                    position: Array.from(item.position).slice(0, 2),
                    seenAt: item.groundItemSeenAt,
                }));
        },
        navigateTo(x, y, range) {
            const player = Session.Entity;
            if (!player || !inputState().canMove || x < 0 || y < 0 || range < 0 || range > 4) return false;
            const [px, py] = player.position;
            if (Math.max(Math.abs(px - x), Math.abs(py - y)) <= range) return true;
            const { width, height, TYPE } = Altitude;
            const start = (px | 0) + (py | 0) * width;
            const parents = new Int32Array(width * height).fill(-1);
            const queue = new Int32Array(width * height);
            parents[start] = start;
            queue[0] = start;
            let end = -1;
            for (let head = 0, tail = 1; head < tail; head++) {
                const current = queue[head];
                const cx = current % width;
                const cy = Math.floor(current / width);
                if (Math.max(Math.abs(cx - x), Math.abs(cy - y)) <= range) {
                    end = current;
                    break;
                }
                for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
                    if (!(Altitude.getCellType(nx, ny) & TYPE.WALKABLE)) continue;
                    const next = nx + ny * width;
                    if (parents[next] !== -1) continue;
                    parents[next] = current;
                    queue[tail++] = next;
                }
            }
            if (end < 0) return false;
            const path = [];
            for (let cell = end; cell !== start; cell = parents[cell]) path.push(cell);
            const next = path[Math.max(0, path.length - 8)];
            if (next == null) return true;
            Runtime.movement.clear('route');
            Session.moveAction = null;
            const move = PACKETVER.value >= 20180307
                ? new PACKET.CZ.REQUEST_MOVE2() : new PACKET.CZ.REQUEST_MOVE();
            move.dest[0] = next % width;
            move.dest[1] = Math.floor(next / width);
            Network.sendPacket(move);
            return true;
        },
        talkAt(x, y) {
            const player = Session.Entity;
            if (!player || !inputState().canMove) return false;
            const matches = EntityManager.getEntitiesSortedByDistance(player, [
                player.constructor.TYPE_NPC, player.constructor.TYPE_NPC2,
            ]).filter(npc => Math.round(npc.position[0]) === x && Math.round(npc.position[1]) === y);
            if (matches.length !== 1) return false;
            const packet = new PACKET.CZ.CONTACTNPC();
            packet.NAID = matches[0].GID;
            packet.type = 1;
            Network.sendPacket(packet);
            return true;
        },
        pickGroundItem(gid) {
            const player = Session.Entity;
            const item = EntityManager.get(gid);
            if (!player || item?.objecttype !== player.constructor.TYPE_ITEM || !inputState().canMove) return false;
            const pick = PACKETVER.value >= 20180307
                ? new PACKET.CZ.ITEM_PICKUP2() : new PACKET.CZ.ITEM_PICKUP();
            pick.ITAID = gid;
            const [x, y] = item.position;
            if (Math.hypot(player.position[0] - x, player.position[1] - y) <= 2) {
                Network.sendPacket(pick);
                return true;
            }
            const path = [];
            const count = PathFinding.search(player.position[0] | 0, player.position[1] | 0, x | 0, y | 0, 1, path);
            if (count < 2) return false;
            Runtime.movement.clear('pickup');
            Session.moveAction = pick;
            const move = PACKETVER.value >= 20180307
                ? new PACKET.CZ.REQUEST_MOVE2() : new PACKET.CZ.REQUEST_MOVE();
            move.dest[0] = path[(count - 1) * 2];
            move.dest[1] = path[(count - 1) * 2 + 1];
            Network.sendPacket(move);
            return true;
        },
        action,""",
        ),
    }
    pending = []
    for rel, (before, after) in changes.items():
        path = root / rel
        source = path.read_text(encoding="utf-8")
        original = source
        if after not in source:
            if source.count(before) != 1:
                parser.error(f"Unsupported client source: {path}")
            source = source.replace(before, after, 1)
        if path.name == "ExtensionBridge.mjs":
            foreground_check = "Runtime.movement.snapshot().active && !document.hidden && !composing"
            background_check = "Runtime.movement.snapshot().active && !composing"
            if background_check not in source:
                if source.count(foreground_check) != 1:
                    parser.error(f"Unsupported movement guard: {path}")
                source = source.replace(foreground_check, background_check, 1)
        if source != original:
            pending.append((path, source))
    for path, source in pending:
        path.write_text(source, encoding="utf-8")


if __name__ == "__main__":
    main()
