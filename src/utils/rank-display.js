/**
 * Shared rank display and eligibility resolution helpers matching OWLCMS ScoreboardRankData and
 * AthleteSorter.getEffectiveIndividualEligibilityStatus.
 * Used by both standard scoreboards and the results book so translated labels
 * (Results.DSQ, Results.DNQ, Results.DNF, Results.Guest, Results.Extra) follow the
 * viewer's requested locale rather than the OWLCMS default database language.
 *
 * Participation statuses (OWLCMS EligibleForIndividualRankingStatus):
 * - OOC_* and DSQ_* are stored on the athlete and exported as `individualEligibilityStatus`.
 * - DNF_NO_TOTAL and DNF_INSUFFICIENT_TOTAL are never stored; they are computed here from the results.
 */

import { getDefaultMedalChampionship, medalLiftsForChampionship } from './medal-policy.js';

export const DEFAULT_RANK_LABELS = {
	dsq: 'DSQ',
	dnq: 'DNQ',
	dnf: 'DNF',
	guest: 'Guest',
	extra: 'NC'
};

/** OWLCMS Athlete.NOT_LIFTING_START_NUMBER: did not weigh in when the session's start numbers were assigned */
const NOT_LIFTING_START_NUMBER = -1;
/** OWLCMS Championship.COMPETITION_TEMPLATE_NAME */
const COMPETITION_TEMPLATE_NAME = 'COMPETITION_TEMPLATE';
/** Rankings computed within a category, left blank while the category is unfinished (OWLCMS formatExcelRank) */
const CATEGORY_RANKINGS = new Set(['snatch', 'cleanJerk', 'total', 'medal', 'custom']);
/** Lift of the championship medal policy that each ranking awards; the category score is the total medal */
const MEDAL_LIFTS = { snatch: 'snatch', cleanJerk: 'cleanJerk', total: 'total', medal: 'total' };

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

/** OWLCMS Integer.valueOf on a lift: the integer value, or null when the value is not an integer */
function liftInteger(value) {
	if (typeof value === 'number') {
		return Number.isInteger(value) ? value : null;
	}
	if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) {
		return Number(value.trim());
	}
	return null;
}

/** OWLCMS Athlete.zeroIfInvalid */
function zeroIfInvalid(value) {
	return liftInteger(value) ?? 0;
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

function isTrueSetting(value) {
	return value === true || value === 'true';
}

function snatchLifts(athlete) {
	return [athlete.snatch1ActualLift, athlete.snatch2ActualLift, athlete.snatch3ActualLift];
}

function cleanJerkLifts(athlete) {
	return [athlete.cleanJerk1ActualLift, athlete.cleanJerk2ActualLift, athlete.cleanJerk3ActualLift];
}

function getSnatchAttemptsDone(athlete) {
	if (!athlete) return 0;
	let count = 0;
	for (const lift of snatchLifts(athlete)) {
		if (hasActualLiftValue(lift)) {
			count++;
		} else {
			break;
		}
	}
	return count;
}

/** OWLCMS Athlete.getActuallyAttemptedLifts: lifts entered with a non-zero weight (good or failed) */
function getActuallyAttemptedLifts(athlete) {
	if (!athlete) return 0;
	return [...snatchLifts(athlete), ...cleanJerkLifts(athlete)].filter((lift) => zeroIfInvalid(lift) !== 0).length;
}

function bestLift(lifts) {
	return Math.max(0, ...lifts.map(zeroIfInvalid));
}

function hasRecordedValue(value) {
	return value !== null && value !== undefined && value !== '';
}

/** The value OWLCMS exported (raw value first), or the value computed from the lifts when none was sent */
function recordedOrComputed(raw, formatted, compute) {
	if (hasRecordedValue(raw)) return numericValue(raw);
	if (hasRecordedValue(formatted)) return numericValue(formatted);
	return compute();
}

/** OWLCMS Athlete.getTotal */
function getTotal(athlete) {
	return recordedOrComputed(athlete.rawTotal, athlete.total, () => {
		const snatch = bestLift(snatchLifts(athlete));
		const cleanJerk = bestLift(cleanJerkLifts(athlete));
		return snatch === 0 || cleanJerk === 0 ? 0 : snatch + cleanJerk;
	});
}

/** OWLCMS Athlete.getBestSnatch */
function getBestSnatch(athlete) {
	return recordedOrComputed(athlete.rawBestSnatch, athlete.bestSnatch, () => bestLift(snatchLifts(athlete)));
}

function isSnatchedOut(athlete) {
	return getSnatchAttemptsDone(athlete) >= 3 && getBestSnatch(athlete) <= 0;
}

function sessionNameOf(athlete) {
	return athlete?.sessionName ?? athlete?.group ?? null;
}

/** OWLCMS Athlete.isNotLifting: did not weigh in when the session's start numbers were assigned */
function isNotLifting(athlete) {
	const startNumber = athlete?.startNumber;
	if (startNumber === null || startNumber === undefined || Number(startNumber) !== NOT_LIFTING_START_NUMBER) {
		return false;
	}
	return numericValue(athlete.bodyWeight) < 0.01;
}

/**
 * Whether the athlete has finished all attempts (matches OWLCMS Athlete.isDone(null)).
 * Athletes without a session, and athletes who did not weigh in when start numbers were assigned, are done.
 */
export function isAthleteDone(athlete) {
	if (!athlete) return false;
	if (!sessionNameOf(athlete) || isNotLifting(athlete)) {
		return true;
	}
	return liftInteger(athlete.cleanJerk3ActualLift) !== null;
}

/** The stored status, or the legacy boolean when no status is stored (OWLCMS getEffectiveIndividualEligibilityStatus) */
function getBaseEligibilityStatus(athlete) {
	if (athlete?.individualEligibilityStatus) {
		return athlete.individualEligibilityStatus;
	}
	return athlete?.eligibleForIndividualRanking === false ? 'OOC_INVITED' : 'ELIGIBLE';
}

function isRestrictedParticipation(status) {
	return typeof status === 'string' && status.startsWith('OOC_');
}

function isDisqualification(status) {
	return typeof status === 'string' && status.startsWith('DSQ_');
}

function isInsufficientTotal(status) {
	return typeof status === 'string' && status.startsWith('DNF_');
}

/** OWLCMS Championship.of: the championship with that name, else the competition template, else none */
function findCategoryChampionship(category, database) {
	const championships = database?.championships;
	if (!Array.isArray(championships)) {
		return null;
	}
	const championshipName = category?.code
		? database.ageGroups?.find((ageGroup) => ageGroup?.categories?.some((entry) => entry?.code === category.code))
			?.championshipName
		: null;
	return championships.find((championship) => championshipName && championship?.name === championshipName)
		?? championships.find((championship) => championship?.competitionTemplate === true
			|| championship?.name === COMPETITION_TEMPLATE_NAME)
		?? null;
}

function qualifyingTotalRequired(category, database, policy) {
	const exported = findCategoryChampionship(category, database)?.[policy];
	return exported === null || exported === undefined || isTrueSetting(exported);
}

/**
 * Whether finishing below the category qualifying total removes the total rank: the championship's
 * `qualifyingTotalRequiredForRanking`, as exported by OWLCMS 69.1 (the value in force), required when absent.
 *
 * @param {Object|null} category
 * @param {Object|null} database - database state with `ageGroups` and `championships`
 */
export function isQualifyingTotalRequiredForRanking(category, database) {
	return qualifyingTotalRequired(category, database, 'qualifyingTotalRequiredForRanking');
}

function isBelowQualifyingTotal(total, category) {
	const qualifyingTotal = numericValue(category?.qualifyingTotal);
	return qualifyingTotal > 0 && total < qualifyingTotal;
}

/**
 * Whether a rank wins a medal, as in OWLCMS AthleteSorter.isMedalist, for the category's championship: a podium
 * rank, for a lift that the championship's medal policy awards. `total` and `medal` (category score) also apply the
 * championship's qualifying total requirement for medals; a withheld medal does not change the rank.
 */
export function isMedalist({ rank, rankingType, athlete, category, database }) {
	const numericRank = parseNumericRank(rank);
	if (!athlete || !Number.isInteger(numericRank) || numericRank < 1 || numericRank > 3) {
		return false;
	}
	const lift = MEDAL_LIFTS[rankingType];
	if (lift && !medalLiftsForChampionship(findCategoryChampionship(category, database),
		getDefaultMedalChampionship(database))[lift]) {
		return false;
	}
	return lift !== 'total'
		|| !isBelowQualifyingTotal(getTotal(athlete), category)
		|| !qualifyingTotalRequired(category, database, 'qualifyingTotalRequiredForMedals');
}

/**
 * The medal won by each lift of a participation (1, 2 or 3), null when no medal is awarded.
 * @returns {{ snatch: number|null, cleanJerk: number|null, total: number|null }}
 */
export function medalRanksForParticipation(athlete, participation, category, database) {
	const medalRank = (rankingType, rank) => (
		isMedalist({ rank, rankingType, athlete, category, database }) ? Number(rank) : null
	);
	return {
		snatch: medalRank('snatch', participation?.snatchRank ?? athlete?.snatchRank),
		cleanJerk: medalRank('cleanJerk', participation?.cleanJerkRank ?? athlete?.cleanJerkRank),
		total: medalRank('total', participation?.totalRank ?? athlete?.totalRank)
	};
}

/** OWLCMS AthleteSorter.hasNoTotal: the athlete can no longer produce a total */
function hasNoTotal(athlete) {
	if (getActuallyAttemptedLifts(athlete) <= 0) {
		return false;
	}
	return isSnatchedOut(athlete) || (isAthleteDone(athlete) && getTotal(athlete) <= 0);
}

/** OWLCMS AthleteSorter.hasInsufficientQualifyingTotal: finished with a positive total below the qualifying total */
function hasInsufficientQualifyingTotal(athlete, category) {
	if (!isAthleteDone(athlete)) {
		return false;
	}
	const total = getTotal(athlete);
	return total > 0 && isBelowQualifyingTotal(total, category);
}

/**
 * Compute the participation status for (athlete, category), matching
 * OWLCMS AthleteSorter.getEffectiveIndividualEligibilityStatus.
 *
 * @param {Object|null} athlete
 * @param {Object|null} category
 * @param {Object|null} database - database state, used to find the category's championship setting
 * @returns {string} ELIGIBLE, a stored OOC_* / DSQ_* status, DNF_NO_TOTAL or DNF_INSUFFICIENT_TOTAL
 */
export function getEffectiveEligibilityStatus(athlete, category, database) {
	if (!athlete) {
		return 'ELIGIBLE';
	}
	const baseStatus = getBaseEligibilityStatus(athlete);
	if (baseStatus !== 'ELIGIBLE') {
		return baseStatus;
	}
	if (hasNoTotal(athlete)) {
		return 'DNF_NO_TOTAL';
	}
	if (hasInsufficientQualifyingTotal(athlete, category)
		&& isQualifyingTotalRequiredForRanking(category, database)) {
		return 'DNF_INSUFFICIENT_TOTAL';
	}
	return baseStatus;
}

/**
 * The label OWLCMS shows instead of a rank for a participation status (EligibleForIndividualRankingStatus.getCode).
 * @returns {string} empty for ELIGIBLE
 */
export function getStatusLabel(status, labels = DEFAULT_RANK_LABELS) {
	if (status === 'OOC_INVITED') {
		return labels.guest;
	}
	if (isRestrictedParticipation(status)) {
		return labels.extra;
	}
	if (isDisqualification(status)) {
		return labels.dsq;
	}
	if (status === 'DNF_INSUFFICIENT_TOTAL') {
		return labels.dnq;
	}
	if (isInsufficientTotal(status)) {
		return labels.dnf;
	}
	return '';
}

/**
 * Categories in which an athlete is still to finish, matching OWLCMS AthleteRepository.allUnfinishedCategories.
 * A category is unfinished while an eligible athlete taking part in it (any participation), in a session, has no
 * integer final clean&jerk. Athletes who did not weigh in are ignored once their start number marks them as not
 * lifting, or once their session is done.
 *
 * The result is only as current as `database`: document producers should first ask OWLCMS for a fresh database.
 *
 * @param {Object|null} database - database state with `athletes`, `sessions` and `ageGroups`
 * @returns {Set<string>} display names (`categoryName`) of the unfinished categories; OWLCMS compares categories by
 *   display name
 */
export function getUnfinishedCategories(database) {
	const unfinished = new Set();
	if (!database) {
		return unfinished;
	}
	const categoriesByCode = buildCategoryLookup(database.ageGroups);
	const sessionsByName = new Map((database.sessions || []).map((session) => [session?.name, session]));
	for (const athlete of database.athletes || []) {
		if (getBaseEligibilityStatus(athlete) !== 'ELIGIBLE') {
			continue;
		}
		const sessionName = sessionNameOf(athlete);
		if (!sessionName || isNotLifting(athlete)) {
			continue;
		}
		const weighedIn = numericValue(athlete.bodyWeight) >= 0.1;
		if (isTrueSetting(sessionsByName.get(sessionName)?.done) && !weighedIn) {
			continue;
		}
		if (liftInteger(athlete.cleanJerk3ActualLift) !== null) {
			continue;
		}
		for (const participation of athlete.participations || []) {
			const categoryName = categoriesByCode.get(participation?.categoryCode)?.categoryName;
			if (categoryName) {
				unfinished.add(categoryName);
			}
		}
	}
	return unfinished;
}

/**
 * Whether all athletes of the category are done (OWLCMS Athlete.getCategoryFinished). No category counts as finished.
 * @param {Object|null} category
 * @param {Set<string>} unfinishedCategories - from {@link getUnfinishedCategories}
 */
export function isCategoryFinished(category, unfinishedCategories) {
	const categoryName = category?.categoryName;
	return !categoryName || !unfinishedCategories?.has(categoryName);
}

/**
 * Whether a rank of 0 represents a completed bomb-out rather than an in-progress athlete.
 */
export function isRankFinishedWithZero(athlete, rankingType) {
	if (!athlete || !rankingType || getActuallyAttemptedLifts(athlete) <= 0) {
		return false;
	}
	if (rankingType === 'snatch') {
		return getSnatchAttemptsDone(athlete) >= 3 || isAthleteDone(athlete);
	}
	if (rankingType === 'cleanJerk') {
		return isAthleteDone(athlete);
	}
	return isAthleteDone(athlete) || isSnatchedOut(athlete);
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
 * Format a rank value using translated status labels, matching OWLCMS ScoreboardRankData.formatRank. The
 * participation status comes first: out-of-competition and disqualified athletes show their label in every column,
 * and the two DNF statuses replace the total, score and best-lifter ranks.
 *
 * @param {Object} params
 * @param {number|string|null|undefined} params.rank
 * @param {'snatch'|'cleanJerk'|'total'|'medal'|'custom'|'bestLifter'} params.rankingType
 * @param {Object|null} params.athlete
 * @param {Object|null} params.category
 * @param {Object|null} params.database - database state, used to find the category's championship setting
 * @param {Set<string>|null} [params.unfinishedCategories] - result documents without interim ranks
 *   (OWLCMS formatExcelRank): category ranks stay blank, or show the out-of-competition label, until the category is
 *   finished. Pass {@link getUnfinishedCategories} only when OWLCMS's `noInterimScoresInResults` switch is on.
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
	database,
	unfinishedCategories = null,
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

	if (athlete) {
		const status = getEffectiveEligibilityStatus(athlete, category, database);
		if (unfinishedCategories && CATEGORY_RANKINGS.has(rankingType)
			&& !isCategoryFinished(category, unfinishedCategories)) {
			return isRestrictedParticipation(status) ? getStatusLabel(status, resolvedLabels) : '';
		}
		const totalRanking = rankingType !== 'snatch' && rankingType !== 'cleanJerk';
		if (isRestrictedParticipation(status) || isDisqualification(status)
			|| (isInsufficientTotal(status) && totalRanking)) {
			return getStatusLabel(status, resolvedLabels);
		}
	}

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

	return resolvedLabels.extra;
}
