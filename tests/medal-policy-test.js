#!/usr/bin/env node

import assert from 'node:assert/strict';

import {
	buildMedalLiftsResolver,
	medalLiftsForChampionship,
	teamPointLiftsForChampionship
} from '../src/utils/medal-policy.js';

const ALL = { snatch: true, cleanJerk: true, total: true };
const TOTAL = { snatch: false, cleanJerk: false, total: true };
const LIFTS = { snatch: true, cleanJerk: true, total: false };

// the explicit medal policy of the championship wins over the legacy flag
assert.deepEqual(medalLiftsForChampionship({ medalPolicy: 'ALL_THREE', snatchCJTotalMedals: false }), ALL);
assert.deepEqual(medalLiftsForChampionship({ medalPolicy: 'TOTAL_ONLY', snatchCJTotalMedals: true }), TOTAL);
assert.deepEqual(medalLiftsForChampionship({ medalPolicy: 'LIFTS_ONLY', snatchCJTotalMedals: true }), LIFTS);

// legacy snatchCJTotalMedals flag
assert.deepEqual(medalLiftsForChampionship({ snatchCJTotalMedals: true }), ALL);
assert.deepEqual(medalLiftsForChampionship({ snatchCJTotalMedals: false }), TOTAL);

// fallback championship when the championship has no medal settings
assert.deepEqual(medalLiftsForChampionship({ name: 'Open', snatchCJTotalMedals: null }, { medalPolicy: 'LIFTS_ONLY' }), LIFTS);
assert.deepEqual(medalLiftsForChampionship(null, null), TOTAL);

// team point lifts follow OWLCMS TeamPointsPolicy.effective
assert.deepEqual(teamPointLiftsForChampionship({ medalPolicy: 'TOTAL_ONLY', teamPointsPolicy: 'ALL_THREE' }), TOTAL);
assert.deepEqual(teamPointLiftsForChampionship({ medalPolicy: 'ALL_THREE', teamPointsPolicy: 'TOTAL_ONLY' }), TOTAL);
assert.deepEqual(teamPointLiftsForChampionship({ medalPolicy: 'ALL_THREE' }), ALL);
assert.deepEqual(teamPointLiftsForChampionship({ medalPolicy: 'LIFTS_ONLY' }), LIFTS);

// per championship name, with the competition template for unknown names
const resolve = buildMedalLiftsResolver({
	competition: { snatchCJTotalMedals: false },
	championships: [
		{ name: 'Senior', medalPolicy: 'ALL_THREE' },
		{ name: 'Masters', medalPolicy: 'TOTAL_ONLY' },
		{ name: 'Template', competitionTemplate: true, medalPolicy: 'LIFTS_ONLY' }
	]
});
assert.deepEqual(resolve('Senior'), ALL);
assert.deepEqual(resolve('Masters'), TOTAL);
assert.deepEqual(resolve('Open'), LIFTS);

// the competition flag for unknown names when there is no template
assert.deepEqual(buildMedalLiftsResolver({ competition: { snatchCJTotalMedals: true }, championships: [] })('Open'), ALL);

console.log('✅ medal-policy-test passed');
