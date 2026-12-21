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
    engine = root / "Engine/MapEngine/Skill.js"
    bridge_text = bridge.read_text(encoding="utf-8")
    engine_text = engine.read_text(encoding="utf-8")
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
    engine.write_bytes((engine_text[:start] + skill + engine_text[end:]).replace("\n", "\r\n").encode("utf-8"))


if __name__ == "__main__":
    main()
