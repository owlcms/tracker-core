/**
 * Jury review and verdict for video displays (OWLCMS 69 LowerThirdReview, ReviewLights and JuryVerdict).
 *
 * What a lower third or an attempt bar shows instead of the current athlete: the athlete under review with the review
 * status and the lights while a jury or challenge review is under way, then the jury decision for a few seconds. It is
 * derived from the state the hub keeps for the platform (decisionState, adjudicationDecision and the time it arrived)
 * and from the session athletes, so that a page opened late shows the same as one that saw every message.
 *
 * Lights are "empty", "voted" (hidden until all have voted), "white" or "red"; an empty list means no lights.
 */

import { resolveReviewLabelKey } from './decision-block-state.js';

/** same as the OWLCMS jury outcome card (Competition.juryOutcomeCardDuration) */
export const JURY_VERDICT_MILLIS = 5000;

export const JURY_REVIEW_LABEL_KEYS = [
	'PublicMsg.JuryDeliberation',
	'PublicMsg.AdjudicationPanelReview',
	'PublicMsg.JuryReview',
	'PublicMsg.JuryRefereeDiscussion',
	'PublicMsg.CHALLENGE',
	'PublicMsg.AdjudicationPanelVote',
	'PublicMsg.JuryVote',
	'JuryDialog.GoodLiftLabel',
	'JuryDialog.BadLiftLabel',
	'Scoreboard.NewRecord',
	'JuryNotification.Reversal',
	'JuryNotification.Confirmed',
	'JuryNotification.PanelReversal',
	'JuryNotification.PanelConfirmed',
	'Jury.StandsAsCalled',
	...Array.from({ length: 17 }, (_, i) => `Jury.incorrect.${i + 1}`),
	'Referees',
	'Jury',
	'AttemptBoard_lift_attempt_number',
	'AttemptBoard_lift.SNATCH',
	'AttemptBoard_lift.CLEANJERK',
	'Snatch_number',
	'C_and_J_number'
];

const REVIEW_BREAKS = new Set(['JURY', 'CHALLENGE']);
/** a verdict stays during the break that follows the last snatch or the last lift of the session */
const VERDICT_BREAKS = new Set(['FIRST_CJ', 'GROUP_DONE']);
const VERDICT_STATES = new Set(['DECISION_VISIBLE', 'CURRENT_ATHLETE_DISPLAYED']);
const PANEL_SIZE = 7;
const NONE = Object.freeze({ referees: [], jury: [] });

function upper(value) {
	return String(value ?? '').toUpperCase();
}

function voteCell(vote) {
	if (vote === true) return 'white';
	if (vote === false) return 'red';
	return 'empty';
}

function hasLights(cells) {
	return Array.isArray(cells) && cells.some((cell) => cell !== 'empty');
}

/** @returns {string[]} lights for a list of votes, none when nobody voted */
export function voteCells(votes) {
	const cells = Array.isArray(votes) ? votes.map(voteCell) : [];
	return hasLights(cells) ? cells : [];
}

/** one light for a single referee or a decision entered by the announcer, none without a decision */
function refereeLights(cells, singleRef = false) {
	if (!hasLights(cells)) return [];
	const single = singleRef || (cells.length === 3 && cells[0] === 'empty' && cells[2] === 'empty');
	return single ? [cells[1]] : [...cells];
}

function stateCells(cells) {
	return Array.isArray(cells) ? cells.map((cell) => (['white', 'red', 'voted'].includes(cell) ? cell : 'empty')) : [];
}

export function findSessionAthlete(athletes, athleteKey) {
	if (athleteKey === null || athleteKey === undefined || athleteKey === '') return null;
	const wanted = String(athleteKey);
	return (athletes || []).find((a) => a && !a.isSpacer && String(a.athleteKey ?? a.key) === wanted) || null;
}

/** the six attempts, snatches first */
export function attemptsOf(athlete) {
	const pick = (list, i) => (Array.isArray(list) ? list[i] : null) || null;
	return [0, 1, 2].map((i) => pick(athlete?.sattempts, i)).concat([0, 1, 2].map((i) => pick(athlete?.cattempts, i)));
}

/** @returns {number} the index (0 to 5) of the last lift with a result, -1 when none */
export function lastJudgedLift(athlete) {
	const attempts = attemptsOf(athlete);
	for (let index = attempts.length - 1; index >= 0; index--) {
		const status = attempts[index]?.liftStatus;
		if (status === 'good' || status === 'bad') return index;
	}
	return -1;
}

function liftWeight(athlete, index) {
	const attempt = index >= 0 ? attemptsOf(athlete)[index] : null;
	return String(attempt?.stringValue ?? '').replace(/\D/g, '');
}

function liftIndexOf(liftTypeKey, attemptNumber) {
	const number = Number(attemptNumber);
	if (!Number.isInteger(number) || number < 1 || number > 3) return -1;
	return (upper(liftTypeKey) === 'SNATCH' ? 0 : 3) + number - 1;
}

function majority(referees) {
	if (!referees.length) return null;
	const white = referees.filter((cell) => cell === 'white').length;
	return referees.length === 1 ? white === 1 : white >= 2;
}

/**
 * The call that led to the review: the referees' decision and the jury votes recorded on the lift (liftVotes,
 * OWLCMS 69.1), or the referees' decision sent with the review when the lift has no record yet.
 */
function initialCall(athlete, liftIndex, originalReferees, showJury, initialJury) {
	const lift = athlete?.liftVotes?.[String(liftIndex + 1)] || null;
	const recorded = voteCells(lift?.initial?.referees);
	const recordedJury = voteCells(lift?.initial?.jury);
	// the votes are recorded in the database, which OWLCMS does not send after each lift
	const trackedJury = initialJury && String(initialJury.athleteKey) === String(athlete?.athleteKey ?? athlete?.key)
		? initialJury.jury
		: [];
	return {
		referees: refereeLights(recorded.length ? recorded : voteCells(originalReferees)),
		jury: showJury ? [...(recordedJury.length ? recordedJury : trackedJury)] : []
	};
}

/** a panel vote keeps its three lights while votes are missing; the original call can be a single light */
function shownReferees(ds, voting) {
	const cells = stateCells(ds.refs);
	if (voting) return ds.panelProcedure === true ? cells : [];
	return refereeLights(cells, ds.singleRef === true);
}

function reviewUnderWay(fopUpdate, athletes, showJury, breakType) {
	const ds = fopUpdate.decisionState || null;
	const athlete = findSessionAthlete(athletes, ds?.athleteKey);
	if (!athlete) return null;
	const liftIndex = lastJudgedLift(athlete);
	const voting = ds?.reviewVoteOpen === true || ds?.reviewVoteCalled === true;
	// with the jury votes hidden from the public, nothing of a review vote is shown
	const hidden = voting && !showJury;
	const shown = ds?.visible === true
		? {
			referees: hidden ? [] : shownReferees(ds, voting),
			jury: showJury ? stateCells(ds.jury) : []
		}
		: { referees: [], jury: [] };
	if (!voting && !hasLights(shown.jury)) shown.jury = [];

	const initial = initialCall(athlete, liftIndex, ds?.originalRefereeDecisions, showJury, fopUpdate.initialJury);
	if (!voting && !initial.jury.length) initial.jury = shown.jury;
	const revote = voting && !hidden
		? {
			// without the seven-person panel only the jurors vote again
			referees: ds.panelProcedure === true ? stateCells(ds.refs) : [],
			jury: showJury ? stateCells(ds.jury) : [],
			round: null,
			labelKey: ds.panelProcedure === true ? 'PublicMsg.AdjudicationPanelVote' : 'PublicMsg.JuryVote'
		}
		: null;

	return {
		kind: 'review',
		key: `review:${ds?.athleteKey}:${liftIndex}`,
		athleteKey: ds?.athleteKey ?? null,
		athlete,
		liftIndex,
		weight: liftWeight(athlete, liftIndex),
		statusKey: resolveReviewLabelKey(ds, breakType === 'CHALLENGE' ? 'CHALLENGE' : 'START_DELIBERATION'),
		verdict: null,
		referees: shown.referees,
		jury: shown.jury,
		initial,
		revote,
		outcome: majority(initial.referees),
		expiresAt: null
	};
}

/** the completed review vote recorded on the lift, or the panel vote sent with the decision */
function completedVote(lift, adjudication, showJury) {
	const review = lift?.review || null;
	if (review && Number(review.round) > 0) {
		return {
			referees: voteCells(review.referees),
			jury: showJury ? voteCells(review.jury) : [],
			round: Number(review.round),
			labelKey: Number(review.size) === PANEL_SIZE ? 'PublicMsg.AdjudicationPanelVote' : 'PublicMsg.JuryVote'
		};
	}
	const panelReferees = voteCells(adjudication.refereeVotes);
	if (adjudication.panelDecision === true && panelReferees.length) {
		return {
			referees: panelReferees,
			jury: showJury ? voteCells(adjudication.juryVotes) : [],
			round: null,
			labelKey: 'PublicMsg.AdjudicationPanelVote'
		};
	}
	return null;
}

function verdictShown(fopUpdate, athletes, showJury, now, verdictMillis, fopState, breakType) {
	const adjudication = fopUpdate.adjudicationDecision || null;
	if (!adjudication || adjudication.waitForAnnouncer === true || typeof adjudication.decision !== 'boolean') {
		return null;
	}
	// a clock start or a break other than the end of the snatches or of the session ends the verdict
	if (!VERDICT_STATES.has(fopState) && !(fopState === 'BREAK' && VERDICT_BREAKS.has(breakType))) return null;
	const receivedAt = Number(fopUpdate.adjudicationDecisionReceivedAt);
	if (!Number.isFinite(receivedAt) || receivedAt <= 0) return null;
	const expiresAt = receivedAt + verdictMillis;
	if (expiresAt <= now) return null;

	const athlete = findSessionAthlete(athletes, adjudication.athleteKey);
	if (!athlete) return null;
	let liftIndex = liftIndexOf(adjudication.liftTypeKey, adjudication.attemptNumber);
	if (liftIndex < 0) liftIndex = lastJudgedLift(athlete);
	const lift = athlete.liftVotes?.[String(liftIndex + 1)] || null;

	const initial = initialCall(athlete, liftIndex, adjudication.originalRefereeDecisions, showJury, fopUpdate.initialJury);
	const revote = completedVote(lift, adjudication, showJury);
	// the lights left on: none when the Jury Chair decided against the vote, else the vote, else the original call
	const againstVote = adjudication.againstVote === true;
	const shown = againstVote ? NONE : revote || initial;

	return {
		kind: 'verdict',
		key: `verdict:${receivedAt}`,
		athleteKey: adjudication.athleteKey ?? null,
		athlete,
		liftIndex,
		weight: liftWeight(athlete, liftIndex),
		statusKey: null,
		verdict: {
			good: adjudication.decision,
			reversal: typeof adjudication.reversal === 'boolean' ? adjudication.reversal : null,
			ruleCode: adjudication.ruleCode ?? null,
			newRecord: adjudication.newRecord === true,
			panel: adjudication.panelDecision === true || Number(lift?.review?.size) === PANEL_SIZE,
			againstVote
		},
		referees: [...shown.referees],
		jury: [...shown.jury],
		initial,
		revote,
		outcome: adjudication.decision,
		expiresAt
	};
}

/**
 * @param {Object} params
 * @param {Object} params.fopUpdate - the hub state of the platform
 * @param {Array} params.athletes - the session athletes (competitionHub.getSessionAthletes)
 * @param {boolean} [params.showJury] - false when the jury votes are hidden from the public: no jury lights, nothing
 *        of a review vote
 * @param {number} [params.now]
 * @returns {Object|null} the review or verdict to show instead of the current athlete, null for the current athlete.
 *          expiresAt is when a verdict goes away without any message (hub clock), null for a review.
 */
export function buildJuryReview({ fopUpdate, athletes, showJury = false, now = Date.now(), verdictMillis = JURY_VERDICT_MILLIS } = {}) {
	if (!fopUpdate) return null;
	const fopState = upper(fopUpdate.fopState);
	const breakType = upper(fopUpdate.breakType);
	const inBreak = fopState ? fopState === 'BREAK' : upper(fopUpdate.mode) === 'INTERRUPTION';
	if (inBreak && REVIEW_BREAKS.has(breakType)) {
		return reviewUnderWay(fopUpdate, athletes, showJury, breakType);
	}
	return verdictShown(fopUpdate, athletes, showJury, now, verdictMillis, fopState, breakType);
}

const ATTEMPTED_STATES = new Set(['DOWN_SIGNAL_VISIBLE', 'DECISION_VISIBLE']);

/** @returns {boolean} true while the down signal or a decision is shown */
export function isLiftAttempted(fopUpdate) {
	return ATTEMPTED_STATES.has(upper(fopUpdate?.fopState));
}

/**
 * Remember the lift being decided (decisionLift). OWLCMS sends the next athlete while the decision is still shown;
 * this is its liftsDoneAtLastStart and weightAtLastStart. Called by the hub for every message.
 */
export function trackDecisionLift(mergedState, existingState, messageType) {
	delete mergedState.decisionLift;
	if (!isLiftAttempted(mergedState)) return;
	if (isLiftAttempted(existingState)) {
		if (existingState.decisionLift) mergedState.decisionLift = existingState.decisionLift;
		return;
	}
	// an update can already be about the next athlete, and after a break the athlete is the one under review
	if (messageType === 'update' || upper(existingState?.fopState) === 'BREAK' || !existingState?.currentAthleteKey) return;
	mergedState.decisionLift = {
		athleteKey: existingState.currentAthleteKey,
		liftIndex: liftIndexOf(existingState.liftTypeKey, existingState.attemptNumber),
		weight: String(existingState.weight ?? '')
	};
}

/**
 * Remember the last decision (lastDecision) until the next clock start. OWLCMS clears the referee lights after a few
 * seconds, but people following the broadcast are still waiting for the jury: the jury votes that arrive later are
 * added to it. A review, another break, or a new session ends it; the end of the snatches or of the session does not.
 * Called by the hub for every message, after trackDecisionLift.
 */
export function trackLastDecision(mergedState, normalizedParams, existingState, messageType) {
	const ds = mergedState.decisionState;
	const inBreak = upper(mergedState.fopState) === 'BREAK' && !VERDICT_BREAKS.has(upper(mergedState.breakType));
	const started = messageType === 'timer' && normalizedParams?.athleteTimerEventType === 'StartTime';
	const newSession = existingState && mergedState.sessionName !== existingState.sessionName;
	const reviewed = ds?.review && ds.review !== 'none';
	const previous = existingState?.lastDecision;
	delete mergedState.lastDecision;
	if (!ds || inBreak || started || newSession || reviewed) return;

	const lift = mergedState.decisionLift;
	if (lift?.liftIndex >= 0 && ds.visible === true && ds.down !== true && hasLights(ds.refs)) {
		mergedState.lastDecision = {
			...lift,
			referees: refereeLights(stateCells(ds.refs), ds.singleRef === true),
			jury: stateCells(ds.jury)
		};
	} else if (previous && (!lift || (lift.athleteKey === previous.athleteKey && lift.liftIndex === previous.liftIndex))) {
		// OWLCMS clears the lights before it leaves DECISION_VISIBLE: only another lift ends the previous decision.
		// The jury lights are emptied with the referee lights; the next vote sends them all again
		mergedState.lastDecision = hasLights(ds.jury) ? { ...previous, jury: stateCells(ds.jury) } : previous;
	}
}

/**
 * Remember the jury votes on the lift (initialJury): the cells of decisionState are reused for the review vote. They
 * are kept until the next clock start or down signal, and no longer change once a review vote was opened.
 * Called by the hub for every message.
 */
export function trackInitialJury(mergedState, normalizedParams, existingState, messageType) {
	const ds = mergedState.decisionState;
	const previous = existingState?.initialJury;
	delete mergedState.initialJury;
	const started = messageType === 'timer' && normalizedParams?.athleteTimerEventType === 'StartTime';
	const newSession = existingState && mergedState.sessionName !== existingState.sessionName;
	if (!ds || started || newSession || ds.down === true) return;

	const kept = previous && String(previous.athleteKey) === String(ds.athleteKey) ? previous : null;
	if (ds.reviewVoteOpen === true || ds.reviewVoteCalled === true) {
		mergedState.initialJury = { athleteKey: ds.athleteKey, jury: kept?.jury || [], closed: true };
	} else if (!kept?.closed && hasLights(ds.jury) && isJuryComplete(ds.jury)) {
		mergedState.initialJury = { athleteKey: ds.athleteKey, jury: stateCells(ds.jury), closed: false };
	} else if (previous) {
		mergedState.initialJury = previous;
	}
}

/**
 * Remember the value at which the clock was stopped for the last lift (stoppedClockMillis), until the next clock start:
 * OWLCMS sets the clock of the next athlete while the decision or the review of the lift is still shown.
 * Called by the hub for every message, once the timer fields are final.
 */
export function trackStoppedClock(mergedState, normalizedParams, existingState, messageType) {
	const event = messageType === 'timer' ? normalizedParams?.athleteTimerEventType : null;
	const newSession = existingState && mergedState.sessionName !== existingState.sessionName;
	const previous = existingState?.stoppedClockMillis;
	delete mergedState.stoppedClockMillis;
	if (event === 'StartTime' || newSession) return;
	// a stop sent when no clock was running is about the next athlete
	const stopped = event === 'StopTime'
		&& (existingState?.athleteTimerEventType === 'StartTime' || upper(mergedState.fopState) === 'TIME_STOPPED');
	const millis = stopped ? Number.parseInt(mergedState.athleteMillisRemaining, 10) : previous;
	if (Number.isFinite(millis)) mergedState.stoppedClockMillis = millis;
}

/** @returns {boolean} true when no jury vote is missing on a decision; always without a jury */
export function isJuryComplete(juryCells) {
	return !(juryCells || []).some((cell) => cell !== 'white' && cell !== 'red');
}

/** @returns {{athlete: Object, liftIndex: number, weight: string}|null} the lift whose decision is shown */
export function findDecisionLift(fopUpdate, athletes) {
	if (!isLiftAttempted(fopUpdate)) return null;
	const lift = fopUpdate.decisionLift;
	const athlete = findSessionAthlete(athletes, lift?.athleteKey);
	if (athlete && lift.liftIndex >= 0) return { athlete, liftIndex: lift.liftIndex, weight: lift.weight };
	// connected while the decision was shown, or after a jury decision: the last lift under review
	const reviewed = findSessionAthlete(athletes, fopUpdate.decisionState?.athleteKey);
	const liftIndex = lastJudgedLift(reviewed);
	return reviewed && liftIndex >= 0 ? { athlete: reviewed, liftIndex, weight: liftWeight(reviewed, liftIndex) } : null;
}

/** pick the translations needed by formatJuryReview */
export function buildJuryReviewLabels(translations) {
	const labels = {};
	for (const key of JURY_REVIEW_LABEL_KEYS) {
		if (translations?.[key]) labels[key] = translations[key];
	}
	return labels;
}

/** the reason for a jury decision: 0 when the referees' decision stands, 1 to 17 a technical rule */
export function formatJuryRule(ruleCode, labels = {}) {
	if (ruleCode === 0) return labels['Jury.StandsAsCalled'] || 'Jury.StandsAsCalled';
	const code = Number(ruleCode);
	if (ruleCode === null || ruleCode === undefined || !Number.isInteger(code) || code < 1) return '';
	const text = labels[`Jury.incorrect.${code}`];
	return text ? `${code} - ${text}` : String(code);
}

/** e.g. "Snatch #2", as on the OWLCMS attempt board */
export function formatLiftLabel(liftIndex, labels = {}) {
	if (!(liftIndex >= 0 && liftIndex <= 5)) return '';
	const number = (liftIndex % 3) + 1;
	const snatch = liftIndex < 3;
	const fill = (template, ...args) => String(template).replace(/\{(\d+)\}/g, (m, i) => args[i] ?? m);
	const template = labels.AttemptBoard_lift_attempt_number;
	const lift = labels[snatch ? 'AttemptBoard_lift.SNATCH' : 'AttemptBoard_lift.CLEANJERK'];
	if (template && lift) return fill(template, number, lift);
	const legacy = labels[snatch ? 'Snatch_number' : 'C_and_J_number'];
	return legacy ? fill(legacy, number) : `${snatch ? 'Snatch' : 'C&J'} #${number}`;
}

/** the texts of a review or verdict, translated with buildJuryReviewLabels() */
export function formatJuryReview(review, labels = {}) {
	if (!review) return null;
	const t = (key) => (key ? labels[key] || key : '');
	const verdict = review.verdict;
	let verdictText = '';
	let reversalText = '';
	if (verdict) {
		verdictText = t(!verdict.good ? 'JuryDialog.BadLiftLabel'
			: verdict.newRecord ? 'Scoreboard.NewRecord' : 'JuryDialog.GoodLiftLabel');
		if (verdict.reversal === true) {
			reversalText = t(verdict.panel ? 'JuryNotification.PanelReversal' : 'JuryNotification.Reversal');
		} else if (verdict.reversal === false) {
			reversalText = t(verdict.panel ? 'JuryNotification.PanelConfirmed' : 'JuryNotification.Confirmed');
		}
	}
	return {
		status: t(review.statusKey),
		verdict: verdictText,
		verdictClass: verdict ? (verdict.good ? 'good' : 'fail') : '',
		reversal: reversalText,
		rule: verdict ? formatJuryRule(verdict.ruleCode, labels) : '',
		attempt: formatLiftLabel(review.liftIndex, labels),
		revote: review.revote ? t(review.revote.labelKey) : '',
		referees: t('Referees'),
		jury: t('Jury')
	};
}
