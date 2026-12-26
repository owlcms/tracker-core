#!/usr/bin/env node

import assert from 'node:assert/strict';

import { CompetitionHub } from '../src/competition-hub.js';

// a live update carries the raw values of an athlete, and the text that OWLCMS formats for the scoreboards
const hub = new CompetitionHub();
hub.handleFullCompetitionData({
  formatVersion: '2.0',
  competition: { name: 'Test', competitionDate: '2026-08-26' },
  athletes: [{ key: 1, firstName: 'Ann', lastName: 'Doe', gender: 'F', bodyWeight: 47.85, startNumber: 1, lotNumber: 11, total: 0 }]
});
const stored = () => hub.getDatabaseState().athletes.find((athlete) => athlete.lastName === 'Doe');
assert.equal(stored().bodyWeight, 47.85);

hub.handleOwlcmsMessage({
  fopName: 'A',
  sessionAthletes: [{
    athlete: { key: 1, firstName: 'Ann', lastName: 'Doe', gender: 'F', bodyWeight: 47.9, startNumber: 1, lotNumber: 11, bestSnatch: 66, total: 0 },
    displayInfo: { bodyWeight: '47,90', startNumber: '1', lotNumber: '11', bestSnatch: '66', total: '-', category: 'SR F 49', snatchRank: '1' }
  }]
}, 'update');

// the raw values are updated and stay raw
assert.equal(stored().bodyWeight, 47.9);
assert.equal(stored().bestSnatch, 66);
assert.equal(stored().total, 0);
assert.equal(stored().startNumber, 1);
assert.equal(stored().lotNumber, 11);

// what only the display part has is added
assert.equal(stored().category, 'SR F 49');
assert.equal(stored().snatchRank, '1');
assert.equal(hub.getDatabaseState().athletes.length, 1);

// the update itself is unchanged, for the scoreboards
assert.equal(hub.fopUpdates.A.sessionAthletes[0].displayInfo.bodyWeight, '47,90');

// the displays use the preferred name, the database keeps the registration name, the speaker notes go nowhere
const sendNames = (names, fullName) => hub.handleOwlcmsMessage({
  fopName: 'A',
  sessionAthletes: [{
    athlete: { key: 1, firstName: 'Ann', lastName: 'Doe', gender: 'F', startNumber: 1, ...names },
    displayInfo: { fullName, classname: '' }
  }]
}, 'update');
const decisionName = (mergedState) => hub._resolveDecisionBlockAthlete('A', 1, '', mergedState).fullName;

sendNames({ preferredFirstName: 'Annie', preferredLastName: null, speakerNotes: 'rhymes with toe' }, 'DOE, Annie');
assert.equal(stored().fullName, 'Ann Doe');
assert.equal(stored().preferredFirstName, 'Annie');
assert.equal(hub.fopUpdates.A._sessionAthletesFlat[0].fullName, 'DOE, Annie');
assert.equal(decisionName(hub.fopUpdates.A), 'DOE, Annie');
assert.equal(decisionName({}), 'DOE, Annie', 'an athlete who is no longer in the session has the same name');
assert.equal('speakerNotes' in stored(), false);
assert.equal('speakerNotes' in hub.fopUpdates.A._sessionAthletesFlat[0], false);

// removing the preferred name goes back to the registration name
sendNames({ preferredFirstName: null, preferredLastName: null, speakerNotes: null }, 'DOE, Ann');
assert.equal(decisionName({}), 'DOE, Ann');

// same thing for a full database, before any session
const loaded = new CompetitionHub();
loaded.handleFullCompetitionData({
  formatVersion: '2.0',
  competition: { name: 'Test', competitionDate: '2026-08-26' },
  athletes: [{ key: 1, firstName: 'Ann', lastName: 'Doe', preferredLastName: 'Smith', speakerNotes: 'x', gender: 'F' }]
});
const [athlete] = loaded.getDatabaseState().athletes;
assert.equal(athlete.fullName, 'Ann Doe');
assert.equal(athlete.preferredLastName, 'Smith');
assert.equal('speakerNotes' in athlete, false);
assert.equal(loaded._resolveDecisionBlockAthlete('A', 1, '', {}).fullName, 'SMITH, Ann');

console.log('✅ session athlete merge test passed');
process.exit(0);
