import assert from 'node:assert/strict';
import {
	formatRankDisplay,
	getEffectiveEligibilityStatus,
	resolveRankLabels
} from '../src/utils/rank-display.js';
import { parseV2Database } from '../src/protocol/parser-v2.js';

const frenchLabels = resolveRankLabels((key) => ({
	'Results.DSQ': 'DSQ',
	'Results.DNQ': 'NQ',
	'Results.DNF': 'DNF',
	'Results.Guest': 'inv.',
	'Results.Extra': 'HC',
	'Results.Extra/Invited': 'inv.'
}[key] ?? `!${key}`));

assert.deepEqual(frenchLabels, { dsq: 'DSQ', dnq: 'NQ', dnf: 'DNF', guest: 'inv.', extra: 'HC' });

// Missing keys fall back to defaults instead of '!Results.*'
assert.deepEqual(resolveRankLabels((key) => `!${key}`), {
	dsq: 'DSQ',
	dnq: 'DNQ',
	dnf: 'DNF',
	guest: 'Guest',
	extra: 'NC'
});

// OWLCMS 69.0 translations: Guest and Extra both fall back to Results.Extra/Invited
assert.deepEqual(resolveRankLabels((key) => ({ 'Results.Extra/Invited': 'inv.' }[key] ?? `!${key}`)), {
	dsq: 'DSQ',
	dnq: 'DNQ',
	dnf: 'DNF',
	guest: 'inv.',
	extra: 'inv.'
});

const categoryWithQt = { code: 'SR_F77', qualifyingTotal: 185 };

// Below QT after finishing (non-IMWA): total/medal/bestLifter show localized DNQ, snatch stays numeric
const belowQt = {
	sessionName: 'A',
	eligibleForIndividualRanking: true,
	individualEligibilityStatus: 'ELIGIBLE',
	snatch1ActualLift: 80,
	snatch2ActualLift: -80,
	snatch3ActualLift: -80,
	cleanJerk1ActualLift: 100,
	cleanJerk2ActualLift: -100,
	cleanJerk3ActualLift: -100,
	bestSnatch: 80,
	total: 180
};

assert.equal(getEffectiveEligibilityStatus(belowQt, categoryWithQt, { imwa: false }), 'OOC_QUALIFICATION');
assert.equal(getEffectiveEligibilityStatus(belowQt, categoryWithQt, { imwa: true }), 'ELIGIBLE');
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: belowQt, category: categoryWithQt, competition: { imwa: false }, labels: frenchLabels }),
	'NQ'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'bestLifter', athlete: belowQt, category: categoryWithQt, competition: { imwa: false }, labels: frenchLabels }),
	'NQ'
);
assert.equal(
	formatRankDisplay({ rank: 3, rankingType: 'snatch', athlete: belowQt, category: categoryWithQt, competition: { imwa: false }, labels: frenchLabels }),
	'3'
);
assert.equal(
	formatRankDisplay({ rank: 3, rankingType: 'snatch', athlete: belowQt, category: categoryWithQt, competition: { imwa: false }, labels: frenchLabels, preserveNumericPositive: true }),
	3
);

// Finished bomb-out (snatch out) shows DNF, while in-progress shows inProgress marker
const snatchedOut = {
	sessionName: 'A',
	eligibleForIndividualRanking: true,
	individualEligibilityStatus: 'ELIGIBLE',
	snatch1ActualLift: -74,
	snatch2ActualLift: -74,
	snatch3ActualLift: -74,
	cleanJerk1ActualLift: null,
	cleanJerk2ActualLift: null,
	cleanJerk3ActualLift: null,
	bestSnatch: 0,
	total: 0
};
assert.equal(
	formatRankDisplay({ rank: 0, rankingType: 'total', athlete: snatchedOut, category: categoryWithQt, competition: { imwa: false }, labels: frenchLabels }),
	'DNF'
);
assert.equal(
	formatRankDisplay({ rank: 0, rankingType: 'bestLifter', athlete: snatchedOut, category: categoryWithQt, competition: { imwa: false }, labels: frenchLabels }),
	'DNF'
);

const inProgress = {
	sessionName: 'A',
	eligibleForIndividualRanking: true,
	individualEligibilityStatus: 'ELIGIBLE',
	snatch1ActualLift: -74,
	snatch2ActualLift: null,
	snatch3ActualLift: null,
	cleanJerk3ActualLift: null,
	bestSnatch: 0,
	total: 0
};
assert.equal(
	formatRankDisplay({ rank: 0, rankingType: 'total', athlete: inProgress, category: categoryWithQt, competition: { imwa: false }, labels: frenchLabels, inProgress: '-' }),
	'-'
);

// Explicit DSQ vs OOC_INVITED
const dsqAthlete = { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'DSQ_DOPING' };
const invitedAthlete = { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'OOC_INVITED' };
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'snatch', athlete: dsqAthlete, category: categoryWithQt, competition: {}, labels: frenchLabels }),
	'DSQ'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: invitedAthlete, category: categoryWithQt, competition: {}, labels: frenchLabels }),
	'inv.'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: invitedAthlete, category: categoryWithQt, competition: {}, labels: { extra: 'HC' } }),
	'Guest'
);
// Legacy boolean without status is an invited guest
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: { sessionName: 'A', eligibleForIndividualRanking: false }, category: categoryWithQt, competition: {}, labels: frenchLabels }),
	'inv.'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'OOC_ADMINISTRATIVE' }, category: categoryWithQt, competition: {}, labels: frenchLabels }),
	'HC'
);
for (const status of ['OOC_DID_NOT_MAKE_WEIGHT', 'OOC_OUT_OF_AGE_RANGE', 'OOC_OTHER']) {
	assert.equal(
		formatRankDisplay({ rank: -1, rankingType: 'snatch', athlete: { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: status }, category: categoryWithQt, competition: {}, labels: frenchLabels }),
		'HC'
	);
}

// parseV2Database preserves eligibility status and category qualifyingTotal
const parsed = parseV2Database({
	competition: { competitionName: 'Test', imwa: false },
	ageGroups: [{ code: 'SR', championshipName: 'Senior', categories: [{ code: 'SR_F77', name: '77', gender: 'F', qualifyingTotal: 185 }] }],
	athletes: [{
		key: 1,
		firstName: 'Lara',
		lastName: 'Verges',
		categoryCode: 'SR_F77',
		sessionName: 'A',
		eligibleForIndividualRanking: false,
		individualEligibilityStatus: 'DSQ_DISCIPLINARY',
		participations: [{ categoryCode: 'SR_F77', totalRank: -1 }]
	}]
});
assert.equal(parsed.athletes[0].eligibleForIndividualRanking, false);
assert.equal(parsed.athletes[0].individualEligibilityStatus, 'DSQ_DISCIPLINARY');
assert.equal(parsed.categories[0].qualifyingTotal, 185);

console.log('✅ rank-display-test passed');
