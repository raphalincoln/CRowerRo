"""
Converte o DB Renewal do rAthena em data/world.json para a Torre de Controle.

Uso:
    py -I tools/build_world.py <pasta_do_rathena> [saida.json]

Lê:
    db/re/mob_db.yml                       monstros + drops (Rate 10000 = 100%)
    db/re/item_db_{equip,etc,usable}.yml   AegisName -> Id/Nome/Peso
    npc/re/mobs/**/*.txt                   spawns: "mapa,x,y[,xs,ys]\tmonster\tNome\tID,qtd,..."

Gera (compacto, sem duplicar monstros entre mapas):
    {
      "source":   { "repo", "commit", "date", "mode": "renewal" },
      "maps":     [ { "id", "monsterCount" } ],
      "spawns":   { mapId: [ { "id", "count", "boss" } ] },
      "monsters": { mobId: { id, name, level, hp, element, race, size, drops: [ { itemId, name, chance } ] } }
    }
"""
import json
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

import yaml

try:  # loader em C é ~10x mais rápido nesses arquivos de vários MB
    Loader = yaml.CSafeLoader
except AttributeError:
    Loader = yaml.SafeLoader

ELEMENT = {
    "Neutral": "Neutro", "Water": "Água", "Earth": "Terra", "Fire": "Fogo", "Wind": "Vento",
    "Poison": "Veneno", "Holy": "Sagrado", "Dark": "Sombrio", "Ghost": "Fantasma", "Undead": "Morto-vivo",
}
RACE = {
    "Formless": "Amorfo", "Undead": "Morto-vivo", "Brute": "Bruto", "Plant": "Planta", "Insect": "Inseto",
    "Fish": "Peixe", "Demon": "Demônio", "Demihuman": "Humanoide", "Angel": "Anjo", "Dragon": "Dragão",
}
SIZE = {"Small": "Pequeno", "Medium": "Médio", "Large": "Grande"}


def load_body(path: Path):
    with path.open(encoding="utf-8") as f:
        return (yaml.load(f, Loader=Loader) or {}).get("Body") or []


def load_items(src: Path):
    items = {}
    for name in ("item_db_equip.yml", "item_db_etc.yml", "item_db_usable.yml"):
        for it in load_body(src / "db" / "re" / name):
            items[it["AegisName"]] = {"id": it["Id"], "name": it.get("Name", it["AegisName"]), "weight": it.get("Weight", 0)}
    return items


def load_monsters(src: Path, items):
    mobs = {}
    missing = set()
    for m in load_body(src / "db" / "re" / "mob_db.yml"):
        # O mesmo item pode aparecer em mais de um slot de drop (sorteios independentes).
        # A UI tem um interruptor por item, então juntamos: P = 1 - Π(1 - p_i).
        by_item = {}
        for d in m.get("Drops") or []:
            it = items.get(d["Item"])
            if not it:
                missing.add(d["Item"])
                continue
            p = d["Rate"] / 10000
            if it["id"] in by_item:
                e = by_item[it["id"]]
                e["p"] = 1 - (1 - e["p"]) * (1 - p)
                e["rolls"] += 1
            else:
                by_item[it["id"]] = {"itemId": it["id"], "name": it["name"], "p": p, "rolls": 1}
        drops = []
        for e in by_item.values():
            drop = {"itemId": e["itemId"], "name": e["name"], "chance": round(e["p"] * 100, 2)}
            if e["rolls"] > 1:
                drop["rolls"] = e["rolls"]
            drops.append(drop)
        el = m.get("Element", "Neutral")
        mobs[m["Id"]] = {
            "id": m["Id"],
            "name": m.get("Name", m["AegisName"]),
            "level": m.get("Level", 1),
            "hp": m.get("Hp", 1),
            "element": f'{ELEMENT.get(el, el)} {m.get("ElementLevel", 1)}',
            "race": RACE.get(m.get("Race", "Formless"), m.get("Race", "")),
            "size": SIZE.get(m.get("Size", "Small"), m.get("Size", "")),
            "drops": drops,
        }
    return mobs, missing


def load_spawns(src: Path):
    """Agrega por mapa e monstro: soma das quantidades de todas as linhas de spawn."""
    spawns = defaultdict(lambda: defaultdict(lambda: {"count": 0, "boss": False}))
    for path in sorted((src / "npc" / "re" / "mobs").rglob("*.txt")):
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line or line.startswith("//"):
                continue
            parts = line.split("\t")
            if len(parts) < 4 or parts[1] not in ("monster", "boss_monster"):
                continue
            map_id = parts[0].split(",")[0]
            fields = parts[3].split(",")
            try:
                mob_id, amount = int(fields[0]), int(fields[1])
            except (ValueError, IndexError):
                continue
            if mob_id <= 0:  # IDs negativos = monstro aleatório; ignorados
                continue
            entry = spawns[map_id][mob_id]
            entry["count"] += amount
            entry["boss"] = entry["boss"] or parts[1] == "boss_monster"
    return spawns


def git_info(src: Path):
    try:
        out = subprocess.run(["git", "-C", str(src), "log", "-1", "--format=%h %cs"],
                             capture_output=True, text=True, check=True).stdout.split()
        return out[0], out[1]
    except Exception:
        return None, None


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    src = Path(sys.argv[1])
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("data/world.json")

    items = load_items(src)
    mobs, missing = load_monsters(src, items)
    spawns = load_spawns(src)

    world_spawns, used = {}, set()
    for map_id in sorted(spawns):
        rows = [{"id": mid, **v} for mid, v in spawns[map_id].items() if mid in mobs]
        if not rows:
            continue
        rows.sort(key=lambda r: (mobs[r["id"]]["level"], mobs[r["id"]]["name"]))
        world_spawns[map_id] = rows
        used.update(r["id"] for r in rows)

    commit, date = git_info(src)
    world = {
        "source": {"repo": "github.com/rathena/rathena", "commit": commit, "date": date, "mode": "renewal"},
        "maps": [{"id": m, "monsterCount": len(r)} for m, r in world_spawns.items()],
        "spawns": world_spawns,
        "monsters": {str(i): mobs[i] for i in sorted(used)},  # só monstros que nascem em algum mapa
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(world, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    print(f"itens: {len(items)} | monstros no DB: {len(mobs)} | usados: {len(used)} | mapas: {len(world_spawns)}")
    if missing:
        print(f"aviso: {len(missing)} itens de drop sem cadastro (ignorados), ex.: {sorted(missing)[:5]}")
    print(f"gerado {out} ({out.stat().st_size / 1024:.0f} KiB)")


if __name__ == "__main__":
    main()
