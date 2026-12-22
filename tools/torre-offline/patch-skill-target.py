"""Expose targeted shortcuts through the prepared Ragnarok Offline client bridge."""

import argparse
from pathlib import Path


BRIDGE_ACTION = """    if (name === 'shortcut:verify-emergency' || name === 'shortcut:emergency') {
        const index = value?.index;
        if (!Number.isInteger(index) || index < 0 || index > 8) return false;
        const shortcuts = component('ShortCut');
        const slot = shortcuts?.getList()?.[index];
        const butterflyWing = 602;
        const hasWing = component('Inventory')?.list?.some(item =>
            item?.ITID === butterflyWing && (item.count ?? 1) > 0);
        if (!slot || slot.isSkill || slot.ID !== butterflyWing || !hasWing) return false;
        if (name === 'shortcut:verify-emergency') return true;
        if (!inputState().canMove || !shortcuts.onShortCut) return false;
        shortcuts.onShortCut({ cmd: `EXECUTE${index}` });
        return true;
    }
    if (name === 'shortcut:local-teleport' || name === 'shortcut:verify-local-teleport') {
        const index = value?.index;
        if (!Number.isInteger(index) || index < 0 || index > 8) return false;
        const shortcuts = component('ShortCut');
        const slot = shortcuts?.getList()?.[index];
        if (!slot || !shortcuts.onShortCut) return false;
        // The Teleport skill opens a destination menu. Only open it when the
        // Tower is configured to confirm its random destination.
        if (slot.isSkill) {
            if (slot.ID !== 26 || value.confirm !== true) return false;
        } else if (![601, 12887].includes(slot.ID) || !component('Inventory')?.list?.some(item =>
            item?.ITID === slot.ID && (item.count ?? 1) > 0)) return false;
        if (name === 'shortcut:verify-local-teleport') return true;
        if (!inputState().canMove) return false;
        shortcuts.onShortCut({ cmd: `EXECUTE${index}` });
        return true;
    }
    if (name === 'shortcut:target') {
        const { index, target, gid } = value ?? {};
        if (!Number.isInteger(index) || index < 0 || index > 8) return false;
        const player = Session.Entity;
        const shortcuts = component('ShortCut');
        const slot = shortcuts?.getList()?.[index];
        if (!player || !slot || !inputState().canMove) return false;
        const skill = slot.isSkill ? shortcuts.getSkillById(slot.ID) : null;
        const flags = SkillTargetSelection.TYPE;
        if (target === 'none' && !slot.isSkill) {
            shortcuts.onShortCut({ cmd: `EXECUTE${index}` });
            return true;
        }
        if (!skill || !skill.level) return false;
        if (target === 'none' && (!(skill.type & flags.SELF) || (skill.type & flags.TARGET))) return false;
        let entity;
        if (target === 'none' || (target === 'self' && (skill.type & (flags.FRIEND | flags.SELF)))) {
            entity = player;
        } else if (target === 'enemy' && (skill.type & flags.ENEMY) && Number.isSafeInteger(gid)) {
            entity = EntityManager.get(gid);
            if (entity?.objecttype !== player.constructor.TYPE_MOB || entity.action === entity.ACTION.DIE
                || isFriendly(entity)) return false;
        }
        if (!entity) return false;
        const level = Math.min(skill.level, slot.count || skill.selectedLevel || skill.level);
        return SkillTargetSelection.onUseSkillToId(skill.SKID, level, entity.GID) === true;
    }
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    root = parser.parse_args().source / "src"
    bridge = root / "Plugins/Ragnarok/ExtensionBridge.mjs"
    runtime = root / "Plugins/Ragnarok/ExtensionRuntime.mjs"
    engine = root / "Engine/MapEngine/Skill.js"
    bridge_text = bridge.read_text(encoding="utf-8")
    engine_text = engine.read_text(encoding="utf-8")
    runtime_text = runtime.read_text(encoding="utf-8")
    anchor = "    if (name === 'shortcut:assign'"
    action_start = bridge_text.find("    if (name === 'shortcut:verify-emergency'")
    if action_start < 0:
        action_start = bridge_text.find("    if (name === 'shortcut:target') {")
    if action_start >= 0:
        action_end = bridge_text.index(anchor, action_start)
        bridge_text = bridge_text[:action_start] + BRIDGE_ACTION + bridge_text[action_end:]
    else:
        if bridge_text.count(anchor) != 1:
            parser.error("Bridge sem o ponto de extensão esperado.")
        bridge_text = bridge_text.replace(anchor, BRIDGE_ACTION + anchor)
    for before, after in [
        ("navigateTo(x, y, range) {", "navigateTo(x, y, range, avoid = []) {"),
        ("const next = nx + ny * width;\n                    if (parents[next]",
         "if (avoid.some(([ax, ay, rx, ry]) => {\n                        const from = Math.max(Math.abs(cx - ax) - rx, Math.abs(cy - ay) - ry);\n                        const to = Math.max(Math.abs(nx - ax) - rx, Math.abs(ny - ay) - ry);\n                        return to <= 0 && to <= from;\n                    })) continue;\n                    const next = nx + ny * width;\n                    if (parents[next]"),
    ]:
        if after not in bridge_text:
            if bridge_text.count(before) != 1:
                parser.error("Navegação do bridge incompatível.")
            bridge_text = bridge_text.replace(before, after)
    for before, after in [
        ("walkTo(x, y, range = 0) {", "walkTo(x, y, range = 0, avoid = []) {"),
        ("return bridge.navigateTo?.(x, y, range) === true;",
         "if (!Array.isArray(avoid) || !avoid.every(area => Array.isArray(area) && area.length === 4 && area.every(Number.isSafeInteger))) return false;\n                    return bridge.navigateTo?.(x, y, range, avoid) === true;"),
    ]:
        if after not in runtime_text:
            if runtime_text.count(before) != 1:
                parser.error("Navegação do runtime incompatível.")
            runtime_text = runtime_text.replace(before, after)
    start = engine_text.index("function onUseSkill(id, level, targetID)")
    end = engine_text.index("Guild.onUseSkill =", start)
    skill = engine_text[start:end]
    for before, after in [
        ("Network.sendPacket(pkt);\n\t\treturn;", "Network.sendPacket(pkt);\n\t\treturn true;"),
        ("Network.sendPacket(pkt);\n}", "Network.sendPacket(pkt);\n\treturn true;\n}"),
    ]:
        if skill.count(after) == 1:
            continue
        if skill.count(before) != 1:
            parser.error("Fluxo de execução de habilidade incompatível.")
        skill = skill.replace(before, after)
    bridge.write_bytes(bridge_text.replace("\n", "\r\n").encode("utf-8"))
    runtime.write_bytes(runtime_text.replace("\n", "\r\n").encode("utf-8"))
    engine.write_bytes((engine_text[:start] + skill + engine_text[end:]).replace("\n", "\r\n").encode("utf-8"))


if __name__ == "__main__":
    main()
