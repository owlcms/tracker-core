#!/usr/bin/env node

import assert from 'node:assert/strict';

import { CompetitionHub } from '../src/competition-hub.js';
import {
	JURY_VERDICT_MILLIS,
	buildJuryReview,
	findDecisionLift,
	formatJuryReview,
	isJuryComplete,
	lastJudgedLift
} from '../src/utils/jury-review.js';

console.log('✓ Testing jury review for video displays...\n');

const athlete = (extra = {}) => ({
	athleteKey: '7',
	fullName: 'DOE Jane',
	sattempts: [
		{ liftStatus: 'good', stringValue: '80' },
		{ liftStatus: 'bad', stringValue: '(83)' },
		{ liftStatus: 'request', stringValue: '84' }
	],
	cattempts: [],
	...extra
});

const reviewBreak = (ds, extra = {}) => ({
	fopState: 'BREAK',
	mode: 'INTERRUPTION',
	breakType: 'JURY',
	decisionState: {
		athleteKey: 7,
		visible: true,
		singleRef: false,
		refs: ['white', 'red', 'red'],
		jury: ['red', 'red', 'white', 'red'],
		review: 'deliberation',
		originalRefereeDecisions: [true, false, false],
		...ds
	},
	...extra
});

// last judged lift
assert.equal(lastJudgedLift(athlete()), 1);
assert.equal(lastJudgedLift({ sattempts: [], cattempts: [] }), -1);

// review before the vote: the initial call, with the jury when it is public
{
	const review = buildJuryReview({ fopUpdate: reviewBreak({}), athletes: [athlete()], showJury: true });
	assert.equal(review.kind, 'review');
	assert.equal(review.liftIndex, 1);
	assert.equal(review.weight, '83');
	assert.equal(review.statusKey, 'PublicMsg.JuryDeliberation');
	assert.deepEqual(review.referees, ['white', 'red', 'red']);
	assert.deepEqual(review.initial, { referees: ['white', 'red', 'red'], jury: ['red', 'red', 'white', 'red'] });
	assert.equal(review.revote, null);
	assert.equal(review.outcome, false);
	console.log('  ✓ review shows the initial call');
}

// recorded initial votes win over the review cells
{
	const recorded = athlete({ liftVotes: { 2: { initial: { referees: [true, false, false], jury: [false, false, true, false] } } } });
	const review = buildJuryReview({ fopUpdate: reviewBreak({ visible: false }), athletes: [recorded], showJury: true });
	assert.deepEqual(review.referees, []);
	assert.deepEqual(review.initial.jury, ['red', 'red', 'white', 'red']);
	console.log('  ✓ initial call from liftVotes');
}

// jury-only review vote: who has voted, no referees; hidden when the jury is not public
{
	const ds = { reviewVoteOpen: true, panelProcedure: false, refs: ['empty', 'empty', 'empty'], jury: ['voted', 'empty', 'voted', 'empty'] };
	const shown = buildJuryReview({ fopUpdate: reviewBreak(ds), athletes: [athlete()], showJury: true });
	assert.deepEqual(shown.revote, { referees: [], jury: ['voted', 'empty', 'voted', 'empty'], round: null, labelKey: 'PublicMsg.JuryVote' });
	assert.deepEqual(shown.referees, []);
	const hidden = buildJuryReview({ fopUpdate: reviewBreak(ds), athletes: [athlete()], showJury: false });
	assert.equal(hidden.revote, null);
	assert.deepEqual(hidden.jury, []);
	assert.deepEqual(hidden.initial.jury, []);
	console.log('  ✓ jury-only review vote');
}

// seven-person panel vote and the challenge label
{
	const ds = { reviewVoteOpen: true, reviewVoteCalled: true, panelProcedure: true, review: 'challenge', refs: ['red', 'red', 'red'], jury: ['red', 'red', 'red', 'red'] };
	const review = buildJuryReview({ fopUpdate: reviewBreak(ds, { breakType: 'CHALLENGE' }), athletes: [athlete()], showJury: true });
	assert.equal(review.statusKey, 'PublicMsg.AdjudicationPanelVote');
	assert.deepEqual(review.revote.referees, ['red', 'red', 'red']);
	assert.equal(review.revote.labelKey, 'PublicMsg.AdjudicationPanelVote');
	// only the middle referee has voted: still three lights
	const open = { ...ds, refs: ['empty', 'voted', 'empty'], jury: ['empty', 'empty', 'empty', 'empty'] };
	const partial = buildJuryReview({ fopUpdate: reviewBreak(open), athletes: [athlete()], showJury: true });
	assert.deepEqual(partial.revote.referees, ['empty', 'voted', 'empty']);
	assert.deepEqual(partial.referees, ['empty', 'voted', 'empty']);
	console.log('  ✓ panel review vote');
}

// verdict: shown for its duration, with the recorded vote, ended by another break
{
	const now = 1_000_000;
	const adjudication = {
		decision: false, reversal: false, ruleCode: 5, athleteKey: 7, liftTypeKey: 'Snatch', attemptNumber: 2,
		originalRefereeDecisions: [false, true, false], refereeVotes: [], juryVotes: [false, false, false, false],
		waitForAnnouncer: false, panelDecision: true, againstVote: false
	};
	const voted = athlete({
		liftVotes: {
			2: {
				initial: { referees: [false, true, false], jury: [false, false, true, false] },
				review: { type: 'challenge', size: 7, round: 2, referees: [false, false, false], jury: [false, false, false, false] }
			}
		}
	});
	const fopUpdate = {
		fopState: 'CURRENT_ATHLETE_DISPLAYED', adjudicationDecision: adjudication, adjudicationDecisionReceivedAt: now - 1000
	};
	const verdict = buildJuryReview({ fopUpdate, athletes: [voted], showJury: true, now });
	assert.equal(verdict.kind, 'verdict');
	assert.equal(verdict.expiresAt, now - 1000 + JURY_VERDICT_MILLIS);
	assert.deepEqual(verdict.initial.referees, ['red', 'white', 'red']);
	assert.equal(verdict.revote.round, 2);
	assert.deepEqual(verdict.referees, ['red', 'red', 'red']);

	const texts = formatJuryReview(verdict, {
		'JuryDialog.BadLiftLabel': 'No Lift', 'JuryNotification.PanelConfirmed': 'Panel Confirmation',
		'Jury.incorrect.5': 'Press-out', 'Snatch_number': 'Snatch #{0}'
	});
	assert.deepEqual([texts.verdict, texts.reversal, texts.rule, texts.attempt, texts.verdictClass],
		['No Lift', 'Panel Confirmation', '5 - Press-out', 'Snatch #2', 'fail']);

	assert.deepEqual(buildJuryReview({ fopUpdate: { ...fopUpdate, adjudicationDecision: { ...adjudication, againstVote: true } }, athletes: [voted], showJury: true, now }).referees, []);
	assert.equal(buildJuryReview({ fopUpdate, athletes: [voted], showJury: true, now: now + JURY_VERDICT_MILLIS }), null);
	assert.equal(buildJuryReview({ fopUpdate: { ...fopUpdate, fopState: 'BREAK', breakType: 'TECHNICAL' }, athletes: [voted], showJury: true, now }), null);
	assert.notEqual(buildJuryReview({ fopUpdate: { ...fopUpdate, fopState: 'BREAK', breakType: 'FIRST_CJ' }, athletes: [voted], showJury: true, now }), null);
	assert.equal(buildJuryReview({ fopUpdate: { ...fopUpdate, adjudicationDecision: { ...adjudication, waitForAnnouncer: true } }, athletes: [voted], now }), null);
	console.log('  ✓ verdict');
}

// the hub keeps the lifter while the decision is shown, although OWLCMS already sends the next athlete
{
	const hub = new CompetitionHub();
	hub.isReady = () => true;
	const send = (type, params) => hub.handleOwlcmsMessage({ fop: 'A', ...params }, type);
	const sessionAthletes = [athlete(), athlete({ athleteKey: '8', key: 8, fullName: 'NEXT Athlete' })].map((a) => ({ ...a, key: a.athleteKey }));
	const current = { sessionAthletes, startOrderKeys: ['7', '8'], mode: 'CURRENT_ATHLETE', liftTypeKey: 'Snatch' };
	send('update', { ...current, uiEvent: 'LiftingOrderUpdated', fopState: 'TIME_STOPPED', currentAthleteKey: '7', attemptNumber: '2', weight: '83' });
	send('decision', { decisionEventType: 'DOWN_SIGNAL', mode: 'CURRENT_ATHLETE', fopState: 'DOWN_SIGNAL_VISIBLE' });
	send('decision', { decisionEventType: 'FULL_DECISION', mode: 'CURRENT_ATHLETE', fopState: 'DECISION_VISIBLE', decisionsVisible: 'true' });
	send('update', { ...current, uiEvent: 'LiftingOrderUpdated', fopState: 'DECISION_VISIBLE', currentAthleteKey: '8', attemptNumber: '1', weight: '84' });
	const state = hub.getFopUpdate({ fopName: 'A' });
	assert.equal(String(state.currentAthleteKey), '8');
	const lift = findDecisionLift(state, hub.getSessionAthletes({ fopName: 'A' }));
	assert.deepEqual([lift.athlete.fullName, lift.liftIndex, lift.weight], ['DOE Jane', 1, '83']);
	send('decision', { decisionEventType: 'RESET', mode: 'CURRENT_ATHLETE', fopState: 'CURRENT_ATHLETE_DISPLAYED' });
	assert.equal(hub.getFopUpdate({ fopName: 'A' }).decisionLift, undefined);
	console.log('  ✓ lifter kept while the decision is shown');
}

// the last decision stays until the next clock start, and gets the jury votes that arrive after OWLCMS cleared the lights
{
	const EMPTY = ['empty', 'empty', 'empty'];
	const JURY = ['empty', 'empty', 'empty'];
	let sequence = 0;
	const ds = (extra) => ({ sequence: ++sequence, athleteKey: 7, visible: false, down: false, singleRef: false, refs: EMPTY, jury: JURY, review: 'none', ...extra });
	const decided = () => {
		const hub = new CompetitionHub();
		hub.isReady = () => true;
		const send = (type, params) => hub.handleOwlcmsMessage({ fop: 'A', mode: 'CURRENT_ATHLETE', sessionName: 'F1', ...params }, type);
		const last = () => hub.getFopUpdate({ fopName: 'A' }).lastDecision;
		const sessionAthletes = ['7', '8'].map((key) => ({ ...athlete(), key, athleteKey: key }));
		const current = { sessionAthletes, startOrderKeys: ['7', '8'], liftTypeKey: 'Snatch', uiEvent: 'LiftingOrderUpdated' };
		send('update', { ...current, fopState: 'TIME_STOPPED', currentAthleteKey: '7', attemptNumber: '2', weight: '83', decisionState: ds() });
		send('decision', { decisionEventType: 'DOWN_SIGNAL', fopState: 'DOWN_SIGNAL_VISIBLE', decisionState: ds({ visible: true, down: true }) });
		assert.equal(last(), undefined);
		send('decision', { decisionEventType: 'FULL_DECISION', fopState: 'DECISION_VISIBLE', decisionsVisible: 'true', decisionState: ds({ visible: true, refs: ['white', 'red', 'white'], jury: ['voted', 'empty', 'empty'] }) });
		send('update', { ...current, fopState: 'DECISION_VISIBLE', currentAthleteKey: '8', attemptNumber: '1', weight: '84', decisionState: ds({ visible: true, refs: ['white', 'red', 'white'], jury: ['voted', 'empty', 'empty'] }) });
		// the reset is sent before the platform leaves DECISION_VISIBLE
		send('decision', { decisionEventType: 'RESET', fopState: 'DECISION_VISIBLE', decisionState: ds() });
		send('update', { ...current, fopState: 'CURRENT_ATHLETE_DISPLAYED', currentAthleteKey: '8', attemptNumber: '1', weight: '84', decisionState: ds() });
		return { send, last };
	};

	const { send, last } = decided();
	assert.deepEqual(last(), { athleteKey: '7', liftIndex: 1, weight: '83', referees: ['white', 'red', 'white'], jury: ['voted', 'empty', 'empty'] });
	assert.equal(isJuryComplete(last().jury), false);
	send('decision', { decisionEventType: 'JURY_UPDATE', fopState: 'CURRENT_ATHLETE_DISPLAYED', decisionState: ds({ jury: ['white', 'white', 'red'] }) });
	assert.deepEqual([last().jury, last().referees], [['white', 'white', 'red'], ['white', 'red', 'white']]);
	assert.equal(isJuryComplete(last().jury), true);
	assert.equal(isJuryComplete([]), true);
	send('timer', { athleteTimerEventType: 'StartTime', fopState: 'TIME_RUNNING', athleteMillisRemaining: '60000' });
	assert.equal(last(), undefined);

	const toBreak = (breakType, extra = {}) => {
		const run = decided();
		run.send('update', { uiEvent: 'BreakStarted', fopState: 'BREAK', breakType, mode: 'INTERRUPTION', decisionState: ds(extra) });
		return run.last();
	};
	assert.equal(toBreak('JURY', { review: 'deliberation' }), undefined);
	assert.equal(toBreak('TECHNICAL'), undefined);
	assert.equal(toBreak('FIRST_CJ').liftIndex, 1);
	console.log('  ✓ last decision kept for the jury votes');
}

console.log('\n✅ Jury review tests passed');
