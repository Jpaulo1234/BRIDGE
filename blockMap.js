/**
 * Block & dimension mapping synchronized with:
 *   - src/game/blocks.ts (BLOCK_NUM)
 *   - src/game/javaImport/javaBlockConverter.ts
 *   - src/game/nbtBlockMapper.ts
 *
 * Kept standalone (no .ts imports) so `bridge/` runs with plain Node.js.
 */

export const JAVA_BLOCK_ALIASES = Object.freeze({
  grass: 'grass_block',
  flowing_water: 'water',
  flowing_lava: 'lava',
  bubble_column: 'water',
  cave_air: 'air',
  void_air: 'air',
  red_mushroom: 'red_shrub',
  bamboo_sapling: 'bamboo',
  smooth_stone: 'stone',
});

/**
 * Core canonical Java block ID -> engine BLOCK_NUM.
 * Values mirror BLOCK_NUM in src/game/blocks.ts.
 */
export const JAVA_TO_ENGINE_BLOCK_NUM = Object.freeze({
  air: 0,
  stone: 1,
  grass_block: 2,
  dirt: 3,
  cobblestone: 4,
  oak_planks: 5,
  bedrock: 6,
  sand: 7,
  gravel: 8,
  water: 9,
  lava: 10,
  oak_log: 11,
  oak_leaves: 12,
  birch_log: 13,
  spruce_log: 15,
  coal_ore: 17,
  iron_ore: 18,
  gold_ore: 19,
  diamond_ore: 20,
  redstone_ore: 21,
  lapis_ore: 22,
  emerald_ore: 23,
  deepslate: 24,
  crafting_table: 25,
  furnace: 26,
  chest: 28,
  torch: 29,
  glass: 30,
  sandstone: 31,
  snow_block: 32,
  ice: 33,
  obsidian: 35,
  netherrack: 36,
  soul_sand: 37,
  glowstone: 38,
  nether_bricks: 39,
  ancient_debris: 41,
  end_stone: 43,
  tnt: 46,
  bookshelf: 47,
  bricks: 49,
  stone_bricks: 66,
  birch_planks: 69,
  spruce_planks: 70,
  basalt: 73,
  crying_obsidian: 75,
  copper_ore: 93,
  red_sand: 122,
  packed_ice: 133,
  blackstone: 151,
  chorus_plant: 153,
  purpur_block: 155,
  clay: 160,
  nether_gold_ore: 256,
  raw_copper_block: 257,
  raw_iron_block: 258,
  calcite: 451,
  cobbled_deepslate: 498,
  gilded_blackstone: 647,
  netherite_block: 821,
  quartz_block: 1018,
  snow: 1090,
  soul_soil: 1094,
});

export const ENGINE_BLOCK_NUM_TO_JAVA = Object.freeze(
  Object.fromEntries(
    Object.entries(JAVA_TO_ENGINE_BLOCK_NUM).map(([name, num]) => [num, `minecraft:${name}`])
  )
);

const VALID_BLOCK_NAME_RE = /^[a-z0-9_]{1,64}$/;

/**
 * Strips namespace prefix and blockstate properties, returning a clean
 * lowercase block id (e.g. "minecraft:calcite[foo=bar]" -> "calcite") or null.
 */
export function normalizeJavaBlockName(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  if (!s || s.length > 192) return null;
  const bracketIdx = s.indexOf('[');
  if (bracketIdx !== -1) s = s.slice(0, bracketIdx);
  if (s.startsWith('minecraft:')) s = s.slice('minecraft:'.length);
  if (!VALID_BLOCK_NAME_RE.test(s)) return null;
  return Object.prototype.hasOwnProperty.call(JAVA_BLOCK_ALIASES, s)
    ? JAVA_BLOCK_ALIASES[s]
    : s;
}

/**
 * Returns the engine BLOCK_NUM for a Java block name, or null if not in the core table.
 */
export function javaNameToBlockNum(raw) {
  const clean = normalizeJavaBlockName(raw);
  if (!clean) return null;
  return Object.prototype.hasOwnProperty.call(JAVA_TO_ENGINE_BLOCK_NUM, clean)
    ? JAVA_TO_ENGINE_BLOCK_NUM[clean]
    : null;
}

/**
 * Returns the canonical "minecraft:<name>" string for a known engine BLOCK_NUM, or null.
 */
export function blockNumToJavaName(num) {
  if (typeof num !== 'number' || !Number.isInteger(num) || num < 0) return null;
  return Object.prototype.hasOwnProperty.call(ENGINE_BLOCK_NUM_TO_JAVA, num)
    ? ENGINE_BLOCK_NUM_TO_JAVA[num]
    : null;
}

/**
 * Normalizes Paper/Java dimension identifiers into engine dimension IDs.
 */
export function normalizeDimension(raw) {
  if (typeof raw === 'number') {
    if (raw === -1) return 'nether';
    if (raw === 1) return 'end';
    return 'overworld';
  }
  if (typeof raw !== 'string') return 'overworld';
  const d = raw.toLowerCase();
  if (d.includes('nether')) return 'nether';
  if (d.includes('end')) return 'end';
  return 'overworld';
}
