import assert from 'node:assert/strict';
import {
	formatRankDisplay,
	getEffectiveEligibilityStatus,
	getUnfinishedCategories,
	isMedalist,
	medalRanksForParticipation,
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

// without an exported championship setting, the qualifying total is required
assert.equal(getEffectiveEligibilityStatus(belowQt, categoryWithQt, null), 'DNF_INSUFFICIENT_TOTAL');
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: belowQt, category: categoryWithQt, labels: frenchLabels }),
	'NQ'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'bestLifter', athlete: belowQt, category: categoryWithQt, labels: frenchLabels }),
	'NQ'
);
assert.equal(
	formatRankDisplay({ rank: 3, rankingType: 'snatch', athlete: belowQt, category: categoryWithQt, labels: frenchLabels }),
	'3'
);
assert.equal(
	formatRankDisplay({ rank: 3, rankingType: 'snatch', athlete: belowQt, category: categoryWithQt, labels: frenchLabels, preserveNumericPositive: true }),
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
assert.equal(getEffectiveEligibilityStatus(snatchedOut, categoryWithQt, null), 'DNF_NO_TOTAL');
assert.equal(
	formatRankDisplay({ rank: 0, rankingType: 'total', athlete: snatchedOut, category: categoryWithQt, labels: frenchLabels }),
	'DNF'
);
assert.equal(
	formatRankDisplay({ rank: 0, rankingType: 'bestLifter', athlete: snatchedOut, category: categoryWithQt, labels: frenchLabels }),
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
	formatRankDisplay({ rank: 0, rankingType: 'total', athlete: inProgress, category: categoryWithQt, labels: frenchLabels, inProgress: '-' }),
	'-'
);

// Explicit DSQ vs OOC_INVITED
const dsqAthlete = { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'DSQ_DOPING' };
const invitedAthlete = { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'OOC_INVITED' };
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'snatch', athlete: dsqAthlete, category: categoryWithQt, labels: frenchLabels }),
	'DSQ'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: invitedAthlete, category: categoryWithQt, labels: frenchLabels }),
	'inv.'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: invitedAthlete, category: categoryWithQt, labels: { extra: 'HC' } }),
	'Guest'
);
// Legacy boolean without status is an invited guest
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: { sessionName: 'A', eligibleForIndividualRanking: false }, category: categoryWithQt, labels: frenchLabels }),
	'inv.'
);
assert.equal(
	formatRankDisplay({ rank: -1, rankingType: 'total', athlete: { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'OOC_ADMINISTRATIVE' }, category: categoryWithQt, labels: frenchLabels }),
	'HC'
);
for (const status of ['OOC_DID_NOT_MAKE_WEIGHT', 'OOC_OUT_OF_AGE_RANGE', 'OOC_OTHER']) {
	assert.equal(
		formatRankDisplay({ rank: -1, rankingType: 'snatch', athlete: { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: status }, category: categoryWithQt, labels: frenchLabels }),
		'HC'
	);
}

// Disqualification for the 20 kg rule is a DSQ like the others
const dsq20kg = { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'DSQ_20KG' };
for (const rankingType of ['snatch', 'total', 'bestLifter']) {
	assert.equal(
		formatRankDisplay({ rank: -1, rankingType, athlete: dsq20kg, category: categoryWithQt, labels: frenchLabels }),
		'DSQ'
	);
}

// A stored OOC_QUALIFICATION is known before the competition: out of competition in every column, not DNQ
const qualificationProblem = { sessionName: 'A', eligibleForIndividualRanking: false, individualEligibilityStatus: 'OOC_QUALIFICATION' };
for (const rankingType of ['snatch', 'total']) {
	assert.equal(
		formatRankDisplay({ rank: -1, rankingType, athlete: qualificationProblem, category: categoryWithQt, labels: frenchLabels }),
		'HC'
	);
}

// The exported championship value decides whether the qualifying total removes the total rank (OWLCMS exports the
// value in force, IMWA included); an unknown championship uses the competition template
const policyDatabase = (ranking, medals, medalPolicy = 'ALL_THREE') => ({
	competition: { imwa: true },
	ageGroups: [
		{ code: 'SR', championshipName: 'Senior', categories: [categoryWithQt] },
		{ code: 'MA', championshipName: 'Masters', categories: [{ code: 'MA_F77', categoryName: 'MA 77', qualifyingTotal: 185 }] }
	],
	championships: [
		{ name: 'Senior', medalPolicy, qualifyingTotalRequiredForRanking: ranking, qualifyingTotalRequiredForMedals: medals },
		{ name: 'COMPETITION_TEMPLATE', competitionTemplate: true, qualifyingTotalRequiredForRanking: false }
	]
});
assert.equal(getEffectiveEligibilityStatus(belowQt, categoryWithQt, policyDatabase(false)), 'ELIGIBLE');
assert.equal(getEffectiveEligibilityStatus(belowQt, categoryWithQt, policyDatabase(true)), 'DNF_INSUFFICIENT_TOTAL',
	'the competition imwa flag is not looked at');
assert.equal(getEffectiveEligibilityStatus(belowQt, categoryWithQt, policyDatabase(null)), 'DNF_INSUFFICIENT_TOTAL');
assert.equal(
	formatRankDisplay({ rank: 4, rankingType: 'total', athlete: belowQt, category: categoryWithQt, database: policyDatabase(false), labels: frenchLabels }),
	'4'
);
assert.equal(
	getEffectiveEligibilityStatus(belowQt, { code: 'MA_F77', qualifyingTotal: 185 }, policyDatabase(true)),
	'ELIGIBLE',
	'a championship missing from the export falls back to the competition template'
);

const medal = {
	rank: 1, rankingType: 'total', athlete: belowQt, category: categoryWithQt, database: policyDatabase(false)
};
assert.equal(isMedalist(medal), false, 'the medal requirement defaults to true even when the rank is retained');
assert.equal(isMedalist({ ...medal, database: policyDatabase(false, false) }), true);
assert.equal(isMedalist({ ...medal, rankingType: 'medal' }), false, 'score medals also require the qualifying total');
assert.equal(isMedalist({ ...medal, rankingType: 'snatch' }), true, 'the total does not affect lift medals');
assert.equal(isMedalist({ ...medal, athlete: { ...belowQt, total: 185 } }), true, 'meeting the threshold is enough');

// The championship medal policy decides which lifts win medals
const qualified = { ...medal, athlete: { ...belowQt, total: 185 } };
assert.equal(isMedalist({ ...qualified, rankingType: 'snatch', database: policyDatabase(false, true, 'TOTAL_ONLY') }), false);
assert.equal(isMedalist({ ...qualified, database: policyDatabase(false, true, 'LIFTS_ONLY') }), false);
assert.equal(isMedalist({ ...qualified, rankingType: 'medal', database: policyDatabase(false, true, 'LIFTS_ONLY') }), false,
	'the category score medal is the total medal');
assert.equal(isMedalist({ ...qualified, rankingType: 'bestLifter', database: policyDatabase(false, true, 'LIFTS_ONLY') }), true,
	'rankings outside the medal policy only need a podium rank');
assert.deepEqual(
	medalRanksForParticipation(belowQt, { snatchRank: 2, cleanJerkRank: 4, totalRank: 1 }, categoryWithQt, policyDatabase(false)),
	{ snatch: 2, cleanJerk: null, total: null },
	'the withheld total medal keeps the lift medals'
);

// Without a qualifying total (0, absent or blank), neither the ranking nor the medal requirement applies
for (const qualifyingTotal of [0, undefined, null, '', '-']) {
	const noQt = { code: 'SR_F77', qualifyingTotal };
	assert.equal(getEffectiveEligibilityStatus(belowQt, noQt, policyDatabase(true, true)), 'ELIGIBLE',
		`no ranking check when the qualifying total is ${JSON.stringify(qualifyingTotal)}`);
	assert.equal(isMedalist({ ...medal, category: noQt, database: policyDatabase(true, true) }), true,
		`no medal check when the qualifying total is ${JSON.stringify(qualifyingTotal)}`);
	assert.equal(isMedalist({ ...medal, rankingType: 'medal', category: noQt, database: policyDatabase(true, true) }), true);
}

// Unfinished categories, as OWLCMS allUnfinishedCategories (compared by display name)
const lifts = (cj3) => ({ snatch1ActualLift: 80, cleanJerk1ActualLift: 100, cleanJerk3ActualLift: cj3 });
const unfinishedDatabase = {
	ageGroups: [
		{ code: 'SR', categories: [
			{ code: 'SR_F77', categoryName: 'Senior 77' },
			{ code: 'SR_F87', categoryName: 'Senior 87' },
			{ code: 'SR_F55', categoryName: 'Senior 55' },
			{ code: 'SR_F59', categoryName: 'Senior 59' },
			{ code: 'SR_F64', categoryName: 'Senior 64' },
			{ code: 'SR_F71', categoryName: 'Senior 71' }
		] },
		{ code: 'JR', categories: [{ code: 'JR_F77', categoryName: 'Senior 77' }] }
	],
	sessions: [{ name: 'A', done: false }, { name: 'B', done: true }],
	athletes: [
		// finished
		{ sessionName: 'A', individualEligibilityStatus: 'ELIGIBLE', bodyWeight: 76, ...lifts(-105),
			participations: [{ categoryCode: 'SR_F87' }] },
		// still lifting in two participations
		{ sessionName: 'A', individualEligibilityStatus: 'ELIGIBLE', bodyWeight: 76, ...lifts(null),
			participations: [{ categoryCode: 'SR_F77' }, { categoryCode: 'SR_F71' }] },
		// guests do not keep a category open
		{ sessionName: 'A', individualEligibilityStatus: 'OOC_INVITED', bodyWeight: 54, ...lifts(null),
			participations: [{ categoryCode: 'SR_F55' }] },
		// no-show in a session that is done
		{ sessionName: 'B', individualEligibilityStatus: 'ELIGIBLE', bodyWeight: null,
			participations: [{ categoryCode: 'SR_F59' }] },
		// did not weigh in when the start numbers were assigned
		{ sessionName: 'A', startNumber: -1, individualEligibilityStatus: 'ELIGIBLE', bodyWeight: null,
			participations: [{ categoryCode: 'SR_F64' }] },
		// weighed in, session marked done, final clean&jerk not entered
		{ sessionName: 'B', individualEligibilityStatus: 'ELIGIBLE', bodyWeight: 70, ...lifts(''),
			participations: [{ categoryCode: 'SR_F71' }] },
		// no session: ignored
		{ individualEligibilityStatus: 'ELIGIBLE', bodyWeight: 86, participations: [{ categoryCode: 'SR_F87' }] }
	]
};
const unfinished = getUnfinishedCategories(unfinishedDatabase);
assert.deepEqual([...unfinished].sort(), ['Senior 71', 'Senior 77']);

const juniorCategory = { code: 'JR_F77', categoryName: 'Senior 77' };
const finishedCategory = { code: 'SR_F87', categoryName: 'Senior 87' };
const ranked = { sessionName: 'A', individualEligibilityStatus: 'ELIGIBLE', ...lifts(105) };
const noInterim = (rankingType, athlete, category) => formatRankDisplay({
	rank: 2, rankingType, athlete, category, unfinishedCategories: unfinished, labels: frenchLabels,
	inProgress: ''
});
assert.equal(noInterim('total', ranked, juniorCategory), '', 'same display name as an unfinished category');
assert.equal(noInterim('snatch', ranked, juniorCategory), '');
assert.equal(noInterim('bestLifter', ranked, juniorCategory), '2', 'best lifter ranks are not per category');
assert.equal(noInterim('total', ranked, finishedCategory), '2');
assert.equal(noInterim('total', invitedAthlete, juniorCategory), 'inv.', 'out of competition keeps its label');
assert.equal(noInterim('total', dsqAthlete, juniorCategory), '', 'a disqualification is hidden like a rank');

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
