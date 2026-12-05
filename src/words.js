'use strict';

const FOOD = require('../data/food');
const ANIMALS = require('../data/animals');
const OBJECTS = require('../data/objects');

function build(rows, category, prefix) {
  return rows.map((row, index) => {
    const [enCivilian, enUndercover, bnCivilian, bnUndercover, difficulty] = row;
    return {
      pairId: `${prefix}-${String(index + 1).padStart(4, '0')}`,
      category,
      difficulty: ['easy', 'medium', 'hard'].includes(difficulty) ? difficulty : 'medium',
      en: { civilian: enCivilian, undercover: enUndercover },
      bn: { civilian: bnCivilian, undercover: bnUndercover },
      active: true,
      reviewed: true
    };
  });
}

const WORD_PAIRS = [
  ...build(FOOD, 'Food', 'FOOD'),
  ...build(ANIMALS, 'Animals', 'ANIMAL'),
  ...build(OBJECTS, 'Objects', 'OBJECT')
];

// Content sanity checks run once at boot. These protect the "no incomplete pair"
// acceptance rule even if the dataset is edited later.
(function validate() {
  const seen = new Set();
  for (const pair of WORD_PAIRS) {
    for (const locale of ['en', 'bn']) {
      const a = pair[locale].civilian.trim();
      const b = pair[locale].undercover.trim();
      if (!a || !b) throw new Error(`Incomplete word pair ${pair.pairId} (${locale})`);
      if (a.toLowerCase() === b.toLowerCase()) {
        throw new Error(`Identical ${locale} words in ${pair.pairId}: ${a}`);
      }
    }
    if (seen.has(pair.pairId)) throw new Error(`Duplicate pairId ${pair.pairId}`);
    seen.add(pair.pairId);
  }
})();

function pairsForCategory(category, locale) {
  return WORD_PAIRS.filter(
    (p) => p.active && p.category === category && p[locale] && p[locale].civilian
  );
}

function pairById(pairId) {
  return WORD_PAIRS.find((p) => p.pairId === pairId) || null;
}

function stats() {
  const byCategory = {};
  const byDifficulty = { easy: 0, medium: 0, hard: 0 };
  for (const p of WORD_PAIRS) {
    byCategory[p.category] = (byCategory[p.category] || 0) + 1;
    byDifficulty[p.difficulty] += 1;
  }
  return { total: WORD_PAIRS.length, byCategory, byDifficulty };
}

module.exports = { WORD_PAIRS, pairsForCategory, pairById, stats };
