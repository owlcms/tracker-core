#!/usr/bin/env node

import assert from 'node:assert/strict';

import { parseV2Database } from '../src/protocol/parser-v2.js';
import {
  compareIsoDateTimes,
  formatIsoDate,
  formatIsoTime,
  isoYear,
  parseIsoDate
} from '../src/utils/iso-date.js';

function parse(database) {
  return parseV2Database({ athletes: [], ...database });
}

// ISO values from OWLCMS pass through unchanged
const iso = parse({
  competition: { competitionDate: '2026-08-26', competitionEndDate: '2026-08-30' },
  athletes: [{ key: 1, firstName: 'John', lastName: 'Doe', fullBirthDate: '2007-01-01' }],
  sessions: [{ name: 'A', competitionTime: '2026-08-26T11:00:00' }],
  records: [{ recordDate: '2026-08-27' }]
});
assert.equal(iso.competition.date, '2026-08-26');
assert.equal(iso.competition.competitionDate, '2026-08-26');
assert.equal(iso.competition.competitionEndDate, '2026-08-30');
assert.equal(iso.athletes[0].fullBirthDate, '2007-01-01');
assert.equal(iso.athletes[0].yearOfBirth, '2007');
assert.equal(iso.sessions[0].competitionTime, '2026-08-26T11:00:00');
assert.equal(iso.records[0].recordDate, '2026-08-27');

// Arrays from older exports are converted to ISO once, at parse time
const legacy = parse({
  competition: { competitionDate: [2026, 8, 26], competitionEndDate: [2026, 8, 30] },
  athletes: [{ key: 1, firstName: 'John', lastName: 'Doe', fullBirthDate: [2007, 1, 1] }],
  sessions: [{ name: 'A', competitionTime: [2026, 8, 26, 11, 0], weighInTime: [2026, 8, 26, 9, 0] }],
  records: [{ recordDate: [2026, 8, 27] }]
});
assert.equal(legacy.competition.date, '2026-08-26');
assert.equal(legacy.competition.competitionDate, '2026-08-26');
assert.equal(legacy.competition.competitionEndDate, '2026-08-30');
assert.equal(legacy.athletes[0].fullBirthDate, '2007-01-01');
assert.equal(legacy.athletes[0].yearOfBirth, '2007');
assert.equal(legacy.sessions[0].competitionTime, '2026-08-26T11:00:00');
assert.equal(legacy.sessions[0].weighInTime, '2026-08-26T09:00:00');
assert.equal(legacy.records[0].recordDate, '2026-08-27');

// Year-only and missing birth dates
const partial = parse({
  competition: { competitionDate: '2026-08-26' },
  athletes: [
    { key: 1, firstName: 'A', lastName: 'B', fullBirthDate: '2007' },
    { key: 2, firstName: 'C', lastName: 'D', fullBirthDate: null }
  ]
});
assert.equal(partial.athletes[0].yearOfBirth, '2007');
assert.equal(partial.athletes[1].yearOfBirth, null);

// Per-lift votes are kept as sent
const liftVotes = { 1: { initial: { referees: [true, null, false] }, decision: { good: true, source: 'VOTE' } } };
const voted = parse({
  athletes: [
    { key: 1, firstName: 'A', lastName: 'B', liftVotes, snatch1Decisions: [true, null, false] },
    { key: 2, firstName: 'C', lastName: 'D' }
  ]
});
assert.deepEqual(voted.athletes[0].liftVotes, liftVotes);
assert.deepEqual(voted.athletes[0].snatch1Decisions, [true, null, false]);
assert.equal(voted.athletes[1].liftVotes, null);
assert.equal(voted.athletes[1].cleanJerk3Decisions, null);

// ISO helpers
assert.equal(isoYear('1995-03-15'), '1995');
assert.equal(isoYear('1995'), '1995');
assert.equal(isoYear('garbage'), null);
assert.equal(isoYear('19950'), null);
assert.equal(parseIsoDate('2007').toISOString(), '2007-01-01T00:00:00.000Z');
assert.equal(parseIsoDate('2026-08-26T11:00:00').toISOString(), '2026-08-26T00:00:00.000Z');
assert.equal(formatIsoDate('2026-08-26T11:00:00'), '2026-08-26');
assert.equal(formatIsoDate('2007'), '');
assert.equal(formatIsoTime('2026-08-26T11:00:00'), '11:00');
assert.equal(formatIsoTime('2026-08-26'), '');
assert.ok(compareIsoDateTimes('2026-08-26T11:00:00', '2026-08-27T09:00:00') < 0);
assert.equal(compareIsoDateTimes('2026-08-26T11:00:00', '2026-08-26 11:00'), 0);
assert.ok(compareIsoDateTimes(null, '2026-08-26T11:00:00') > 0);

console.log('V2 date normalization tests passed');
