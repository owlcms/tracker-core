/**
 * Utility Modules
 * 
 * Exports shared utility functions for:
 * - Flag/logo URL resolution
 * - Cache key generation
 * - Timer and decision state extraction
 * - Attempt bar visibility
 * - Records extraction
 */

// Asset resolver utilities (flags, logos, pictures)
export { getFlagUrl, getFlagHtml, getLogoUrl, getLogoHtml, getFlagPath, getPictureUrl, getPictureHtml, getHeaderLogoUrl } from './asset-resolver.js';

// Backward compatibility alias
export { getFlagPath as resolveFlagPath } from './asset-resolver.js';

// Cache utilities
export { buildCacheKey } from './cache-utils.js';

// Timer and decision helpers
export { extractTimers, computeDisplayMode, extractDecisionState, extractTimerAndDecisionState, extractDecisionDisplayDefaults } from './timer-decision-helpers.js';

// Scoreboard decision block state machine (OWLCMS 69 code parity, outcome-only)
export {
	DEFAULT_DECISION_BLOCK_HOLD_MS,
	DECISION_BLOCK_LABEL_KEYS,
	createDecisionBlockState,
	updateDecisionBlockState,
	expireDecisionBlockIfNeeded,
	snapshotDecisionBlock,
	resolveReviewLabelKey,
	formatDecisionBlockVerdict,
	buildDecisionBlockLabels,
	refLightsFromBooleans,
	refLightsFromDecisionPayload
} from './decision-block-state.js';

// Jury review and verdict for video displays (OWLCMS 69 LowerThirdReview)
export {
	JURY_VERDICT_MILLIS,
	JURY_REVIEW_LABEL_KEYS,
	buildJuryReview,
	buildJuryReviewLabels,
	formatJuryReview,
	formatJuryRule,
	formatLiftLabel,
	findSessionAthlete,
	isLiftAttempted,
	trackDecisionLift,
	trackLastDecision,
	trackInitialJury,
	trackStoppedClock,
	isJuryComplete,
	findDecisionLift,
	attemptsOf,
	lastJudgedLift,
	voteCells
} from './jury-review.js';

// Attempt bar visibility
export { computeAttemptBarVisibility, hasCurrentAthlete, logAttemptBarDebug } from './attempt-bar-visibility.js';

// Records extraction
export {
	extractRecordsFromUpdate,
	getCurrentCompetitionName,
	isCurrentCompetitionProvisionalRecord
} from './records-extractor.js';

// Records display and sorting
export { formatCategoryDisplay, sortRecordsList, sortRecordsByFederation } from './records-display.js';

// Message formatting
export { formatMessage } from './message-format.js';

// Country code lookup helpers
export { getCountryCodeMap, invalidateCountryCodeMapCache, lookupIocCode, lookupFlagCode, getCountryForIocCode, getCountryForIsoCode, getSubdivisionForCode } from './country-code-map.js';

// Parsing utilities
export { parseFormattedNumber } from './parsing-utils.js';

// Cache registry for coordinated cache invalidation
export { registerCache, unregisterCache, getCacheEpoch, bumpCacheEpoch, getRegisteredCacheCount } from './cache-registry.js';

// Presentation helpers (break messages, session info, attempt labels)
export { 
	isBreakMode, 
	buildSessionInfo, 
	buildAttemptLabel, 
	inferGroupName, 
	inferBreakMessage, 
	extractCurrentAttempt 
} from './presentation-helpers.js';

// Protocol recording (learning mode) and replay
export { readRecording, redactTextFrame, redactDatabase, binaryFrameType } from './protocol-recording.js';

// Rank display and eligibility resolution
export {
	DEFAULT_RANK_LABELS,
	resolveRankLabels,
	buildCategoryLookup,
	isAthleteDone,
	getEffectiveEligibilityStatus,
	isQualifyingTotalRequiredForRanking,
	isMedalist,
	medalRanksForParticipation,
	getStatusLabel,
	getUnfinishedCategories,
	isCategoryFinished,
	isRankFinishedWithZero,
	formatRankDisplay
} from './rank-display.js';

// Championship medal and team-point policies
export {
	ALL_THREE,
	TOTAL_ONLY,
	LIFTS_ONLY,
	getDefaultMedalChampionship,
	resolveMedalPolicy,
	resolveTeamPointsPolicy,
	policyLifts,
	medalLiftsForChampionship,
	teamPointLiftsForChampionship,
	buildMedalLiftsResolver
} from './medal-policy.js';

// ISO date helpers
export { isoYear, parseIsoDate, formatIsoDate, formatIsoTime, compareIsoDateTimes } from './iso-date.js';
