/**
 * DADOS DE EXEMPLO (fictícios) para o simulador.
 * No servidor real, estes dados vêm do DB do emulador (ex.: rAthena
 * mob_db.yml + item_db + spawns em npc/.../mobs) via world.listMaps / world.mapMonsters.
 *
 * chance = % (0–100). No rAthena, Rate 10000 = 100%  →  chance = Rate / 100.
 */

export const SAMPLE_MAPS = [
  { id: 'campo_01', name: 'Campo Verdejante' },
  { id: 'floresta_02', name: 'Floresta Sombria' },
  { id: 'caverna_03', name: 'Caverna Úmida' },
];

const D = (itemId, name, chance) => ({ itemId, name, chance });

export const SAMPLE_MONSTERS = {
  campo_01: [
    { id: 9001, name: 'Gosma Rosa', level: 1, hp: 50, element: 'Água', race: 'Planta', size: 'Médio', count: 40,
      drops: [D(1, 'Gel', 70), D(2, 'Maçã', 10), D(3, 'Casca Pegajosa', 15), D(4, 'Poção Vermelha', 2), D(5, 'Carta da Gosma Rosa', 0.01)] },
    { id: 9002, name: 'Coelho Saltador', level: 3, hp: 82, element: 'Neutro', race: 'Bruto', size: 'Pequeno', count: 25,
      drops: [D(6, 'Pelo Macio', 55), D(7, 'Cenoura', 25), D(2, 'Maçã', 8), D(8, 'Carta do Coelho', 0.01)] },
    { id: 9003, name: 'Cogumelo Vermelho', level: 5, hp: 120, element: 'Terra', race: 'Planta', size: 'Pequeno', count: 18,
      drops: [D(9, 'Esporo', 60), D(10, 'Cogumelo Vermelho', 20), D(11, 'Erva Verde', 12)] },
  ],
  floresta_02: [
    { id: 9101, name: 'Lobo Cinzento', level: 18, hp: 920, element: 'Terra', race: 'Bruto', size: 'Médio', count: 22,
      drops: [D(12, 'Pele de Lobo', 45), D(13, 'Garra Afiada', 20), D(14, 'Carne', 30), D(15, 'Carta do Lobo', 0.01)] },
    { id: 9102, name: 'Árvore Anciã', level: 24, hp: 1650, element: 'Terra', race: 'Planta', size: 'Grande', count: 8,
      drops: [D(16, 'Galho Seco', 55), D(17, 'Seiva', 25), D(18, 'Folha Dourada', 3)] },
    { id: 9103, name: 'Gosma Verde', level: 6, hp: 140, element: 'Terra', race: 'Planta', size: 'Médio', count: 30,
      drops: [D(1, 'Gel', 65), D(11, 'Erva Verde', 25), D(19, 'Poção Verde', 2)] },
    { id: 9104, name: 'Coruja Noturna', level: 20, hp: 1100, element: 'Vento', race: 'Animal Voador', size: 'Pequeno', count: 10,
      drops: [D(20, 'Pena', 50), D(21, 'Olho Brilhante', 8)] },
  ],
  caverna_03: [
    { id: 9201, name: 'Morcego da Caverna', level: 12, hp: 380, element: 'Trevas', race: 'Animal Voador', size: 'Pequeno', count: 35,
      drops: [D(22, 'Asa de Morcego', 55), D(23, 'Dente Pequeno', 20)] },
    { id: 9202, name: 'Esqueleto Soldado', level: 30, hp: 2400, element: 'Morto-vivo', race: 'Morto-vivo', size: 'Médio', count: 15,
      drops: [D(24, 'Osso', 50), D(25, 'Espada Enferrujada', 5), D(26, 'Elmo Velho', 2), D(27, 'Carta do Esqueleto', 0.01)] },
    { id: 9203, name: 'Aranha das Rochas', level: 26, hp: 1900, element: 'Terra', race: 'Inseto', size: 'Médio', count: 12,
      drops: [D(28, 'Teia', 45), D(29, 'Veneno', 15), D(30, 'Minério Bruto', 6)] },
  ],
};
