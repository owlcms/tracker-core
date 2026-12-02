/**
 * Shared rank display and eligibility resolution helpers matching OWLCMS ScoreboardRankData.
 * Used by both standard scoreboards and the results book so translated labels
 * (Results.DSQ, Results.DNQ, Results.DNF, Results.Guest, Results.Extra) follow the
 * viewer's requested locale rather than the OWLCMS default database language.
 */

export const DEFAULT_RANK_LABELS = {
	dsq: 'DSQ',
	dnq: 'DNQ',
	dnf: 'DNF',
	guest: 'Guest',
	extra: 'NC'
};

function cleanTranslation(value, fallback) {
	if (typeof value !== 'string') {
		return fallback;
	}
	const trimmed = value.trim();
	if (!trimmed || trimmed.startsWith('!')) {
		return fallback;
	}
	return trimmed;
}

/**
 * Resolve rank status labels from a translation lookup function.
 * @param {(key: string) => string|null|undefined} translateFn
 * @returns {{ dsq: string, dnq: string, dnf: string, guest: string, extra: string }}
 */
export function resolveRankLabels(translateFn) {
	if (typeof translateFn !== 'function') {
		return { ...DEFAULT_RANK_LABELS };
	}
	const legacy = cleanTranslation(translateFn('Results.Extra/Invited'), null);
	return {
		dsq: cleanTranslation(translateFn('Results.DSQ'), DEFAULT_RANK_LABELS.dsq),
		dnq: cleanTranslation(translateFn('Results.DNQ'), DEFAULT_RANK_LABELS.dnq),
		dnf: cleanTranslation(translateFn('Results.DNF'), DEFAULT_RANK_LABELS.dnf),
		// OWLCMS 69.0 only has the combined Results.Extra/Invited key
		guest: cleanTranslation(translateFn('Results.Guest'), legacy ?? DEFAULT_RANK_LABELS.guest),
		extra: cleanTranslation(translateFn('Results.Extra'), legacy ?? DEFAULT_RANK_LABELS.extra)
	};
}

/**
 * Build a map from category code to category object (including qualifyingTotal).
 * @param {Array} ageGroups
 * @returns {Map<string, Object>}
 */
export function buildCategoryLookup(ageGroups = []) {
	const map = new Map();
	for (const ageGroup of ageGroups || []) {
		for (const category of ageGroup?.categories || []) {
			if (category?.code) {
				map.set(category.code, category);
			}
		}
	}
	return map;
}

function hasActualLiftValue(value) {
	return value !== null && value !== undefined && String(value).trim() !== '';
}

function hasNonZeroLiftValue(value) {
	if (!hasActualLiftValue(value)) {
		return false;
	}
	const num = Number(value);
	return Number.isFinite(num) && num !== 0;
}

function numericValue(value) {
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : 0;
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (!trimmed || trimmed === '-') {
			return 0;
		}
		const num = Number(trimmed);
		return Number.isFinite(num) ? num : 0;
	}
	return 0;
}

function getSnatchAttemptsDone(athlete) {
	if (!athlete) return 0;
	const lifts = [athlete.snatch1ActualLift, athlete.snatch2ActualLift, athlete.snatch3ActualLift];
	let count = 0;
	for (const lift of lifts) {
		if (hasActualLiftValue(lift)) {
			count++;
		} else {
			break;
		}
	}
	return count;
}

function hasAttemptedAnyLift(athlete) {
	if (!athlete) return false;
	const lifts = [
		athlete.snatch1ActualLift,
		athlete.snatch2ActualLift,
		athlete.snatch3ActualLift,
		athlete.cleanJerk1ActualLift,
		athlete.cleanJerk2ActualLift,
		athlete.cleanJerk3ActualLift
	];
	return lifts.some(hasNonZeroLiftValue);
}

/**
 * Whether the athlete has finished all attempts (matches OWLCMS Athlete.isDone(null)).
 */
export function isAthleteDone(athlete) {
	if (!athlete) return false;
	const session = athlete.sessionName ?? athlete.group;
	if (!session) {
		return true;
	}
	return hasActualLiftValue(athlete.cleanJerk3ActualLift);
}

export function isImwaCompetition(competition) {
	if (!competition) return false;
	return Boolean(competition.effectiveImwa ?? competition.imwa);
}

/**
 * Compute effective eligibility status for (athlete, category), matching
 * OWLCMS AthleteSorter.getEffectiveIndividualEligibilityStatus.
 */
export function getEffectiveEligibilityStatus(athlete, category, competition) {
	if (!athlete) {
		return 'ELIGIBLE';
	}
	let baseStatus = athlete.individualEligibilityStatus;
	if (!baseStatus) {
		baseStatus = athlete.eligibleForIndividualRanking === false ? 'OOC_INVITED' : 'ELIGIBLE';
	}
	if (baseStatus !== 'ELIGIBLE' || isImwaCompetition(competition)) {
		return baseStatus;
	}
	const qualifyingTotal = numericValue(category?.qualifyingTotal);
	if (qualifyingTotal <= 0 || !isAthleteDone(athlete)) {
		return baseStatus;
	}
	const total = numericValue(athlete.rawTotal ?? athlete.total);
	if (total <= 0 || total < qualifyingTotal) {
		return 'OOC_QUALIFICATION';
	}
	return baseStatus;
}

/**
 * Whether a rank of 0 represents a completed bomb-out rather than an in-progress athlete.
 */
export function isRankFinishedWithZero(athlete, rankingType) {
	if (!athlete || !rankingType || !hasAttemptedAnyLift(athlete)) {
		return false;
	}
	const snatchDone = getSnatchAttemptsDone(athlete);
	const bestSnatch = numericValue(athlete.rawBestSnatch ?? athlete.bestSnatch);
	const snatchedOut = snatchDone >= 3 && bestSnatch <= 0;
	if (rankingType === 'snatch') {
		return snatchDone >= 3 || isAthleteDone(athlete);
	}
	if (rankingType === 'cleanJerk') {
		return isAthleteDone(athlete);
	}
	return isAthleteDone(athlete) || snatchedOut;
}

function parseNumericRank(rank) {
	if (typeof rank === 'number') {
		return Number.isFinite(rank) ? rank : NaN;
	}
	if (typeof rank === 'string') {
		const trimmed = rank.trim();
		if (/^-?\d+$/.test(trimmed)) {
			return Number(trimmed);
		}
	}
	return NaN;
}

/**
 * Format a rank value using translated status labels.
 *
 * @param {Object} params
 * @param {number|string|null|undefined} params.rank
 * @param {'snatch'|'cleanJerk'|'total'|'medal'|'bestLifter'} params.rankingType
 * @param {Object|null} params.athlete
 * @param {Object|null} params.category
 * @param {Object|null} params.competition
 * @param {{ dsq?: string, dnq?: string, dnf?: string, guest?: string, extra?: string }} [params.labels]
 * @param {string} [params.inProgress='-']
 * @param {boolean} [params.preserveNumericPositive=false]
 * @returns {number|string}
 */
export function formatRankDisplay({
	rank,
	rankingType,
	athlete,
	category,
	competition,
	labels,
	inProgress = '-',
	preserveNumericPositive = false
}) {
	const resolvedLabels = {
		dsq: labels?.dsq || DEFAULT_RANK_LABELS.dsq,
		dnq: labels?.dnq || DEFAULT_RANK_LABELS.dnq,
		dnf: labels?.dnf || DEFAULT_RANK_LABELS.dnf,
		guest: labels?.guest || DEFAULT_RANK_LABELS.guest,
		extra: labels?.extra || DEFAULT_RANK_LABELS.extra
	};

	if (rank === null || rank === undefined || rank === '') {
		return inProgress;
	}

	const numericRank = parseNumericRank(rank);
	if (!Number.isFinite(numericRank)) {
		return String(rank);
	}

	if (numericRank > 0) {
		return preserveNumericPositive ? numericRank : String(numericRank);
	}

	if (numericRank === 0) {
		return isRankFinishedWithZero(athlete, rankingType) ? resolvedLabels.dnf : inProgress;
	}

	const status = getEffectiveEligibilityStatus(athlete, category, competition);
	if (status === 'DSQ_DOPING' || status === 'DSQ_DISCIPLINARY') {
		return resolvedLabels.dsq;
	}
	if (status === 'OOC_QUALIFICATION' && rankingType !== 'snatch' && rankingType !== 'cleanJerk') {
		return resolvedLabels.dnq;
	}
	if (status === 'OOC_INVITED') {
		return resolvedLabels.guest;
	}
	return resolvedLabels.extra;
}
