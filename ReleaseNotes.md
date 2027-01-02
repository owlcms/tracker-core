Release Notes

## Version 2.4
- 2.4.1: Protocol documentation for the messages of OWLCMS 70. No code change from 2.4.0.
  - Documented `recordList`, the records that are attempted or broken, in the updates.
  - Documented the category code and the age group key of the medal ceremony.
- 2.4.0: Preferred names from OWLCMS 70 (`preferredFirstName`, `preferredLastName`) are kept with the athletes. The displays use them; `firstName`, `lastName` and the database `fullName` remain the registration names. The speaker notes are never passed to the plugins.
- 2.4.0: The GAMX tables are read from the folder given for the files received from OWLCMS (`localFilesDir`), where they are written. They were always read from `local`, so GAMX scores were missing with another folder. Without that setting, `local` is still used.
- 2.4.0: Fix: When the HTTP server is replaced in the same process, as the Vite development server does when it restarts, OWLCMS can connect again.

## Version 2.3
- 2.3.1: Fix: Live updates keep the raw athlete values in the database (for example `47.85`). They were replaced by the text OWLCMS formats for the scoreboards (`47,85`, `-`), which cannot be used in calculations. Values that exist only as display text are still added.
- 2.3.0: New `buildJuryReview` and `formatJuryReview` utilities give video displays the jury review under way (athlete, lift, original decisions, review votes, label), then the verdict and its reason.
- 2.3.0: The hub keeps the lift being decided, the last decision, the original jury votes and the value at which the athlete timer was stopped (`decisionLift`, `lastDecision`, `initialJury`, `stoppedClockMillis`), so displays can stay on a lift after OWLCMS has moved on to the next athlete.
- 2.3.0: The V2 parser keeps the votes recorded for each lift (`liftVotes`) and the referee decisions exported by OWLCMS 69.2.
- 2.3.0: Fix: A review started by the Jury Chair with the seven-person panel is labeled Adjudication Panel Review instead of Jury Deliberation.

## Version 2.2
- 2.2.2: The jury break started by summoning the referees is labeled as a referee discussion (`PublicMsg.JuryRefereeDiscussion`) on decision displays.
- 2.2.1: Files in a flags, pictures, logos or GAMX archive whose name points outside the target folder (for example `../`) are skipped with a warning instead of being written elsewhere on disk.
- 2.2.1: Updated `adm-zip` to 0.6.1 and `ws` to 8.23.2 to fix known vulnerabilities: a crafted ZIP archive could make the process allocate gigabytes of memory, and a WebSocket peer could exhaust the server's memory.
- 2.2.0: Rank labels follow the OWLCMS 69.1 participation statuses. Every disqualification, including the 20 kg rule (`DSQ_20KG`), shows DSQ. A stored `OOC_QUALIFICATION` (a problem known before the competition) shows NC in every column instead of DNQ. The statuses computed from the results are now `DNF_NO_TOTAL` (DNF) and `DNF_INSUFFICIENT_TOTAL` (DNQ, total columns only), and a status label replaces the rank as in OWLCMS.
- 2.2.0: Whether a total below the qualifying total removes the rank follows the championship's `qualifyingTotalRequiredForRanking` exported by OWLCMS 69.1 (the value in force), required when absent; the competition's IMWA flag is no longer looked at. `getEffectiveEligibilityStatus` and `formatRankDisplay` now take the database (`database`) instead of the competition.
- 2.2.0: `isMedalist` gives the complete medal rule for a category's championship: the medal policy (which lifts are awarded) and the separate qualifying-total requirement for total and category-score medals, which withholds the medal without changing the rank. `medalRanksForParticipation` gives the medal won by each lift.
- 2.2.0: The championship medal and team-point policy helpers (`resolveMedalPolicy`, `resolveTeamPointsPolicy`, `medalLiftsForChampionship`, `teamPointLiftsForChampionship`, `buildMedalLiftsResolver`, `getDefaultMedalChampionship`, `policyLifts`) moved from the tracker into tracker-core.
- 2.2.0: Result documents without interim ranks: `getUnfinishedCategories` lists the categories with an athlete still to finish, as OWLCMS does, and `formatRankDisplay` leaves their category ranks blank when given that list.

## Version 2.1
- 2.1.0: New rank display utilities (`formatRankDisplay`, `getEffectiveEligibilityStatus`, `resolveRankLabels`, `buildCategoryLookup`) show ranks the way OWLCMS does. An athlete who finishes below the category's qualifying total gets DNQ (or the localized equivalent), a finished bomb-out gets DNF, and a doping or disciplinary disqualification gets DSQ. Out-of-competition athletes keep the "extra/invited" label. Under IMWA rules the qualifying total does not remove the rank.
- 2.1.0: The V2 parser keeps the athlete's `eligibleForIndividualRanking` and `individualEligibilityStatus` and the category `qualifyingTotal`. Session athletes keep their numeric ranks (`rawTotalRank`, `rawSnatchRank`, ...) alongside the formatted values sent by OWLCMS.
- 2.1.0: New ISO date helpers (`parseIsoDate`, `isoYear`, `formatIsoDate`, `formatIsoTime`, `compareIsoDateTimes`). OWLCMS 68 and later send dates as ISO strings. The V2 parser converts the date arrays of OWLCMS 67 and earlier recordings to ISO, so plugins only receive ISO dates. A birth date given only as a year (`"2007"`) now yields its `yearOfBirth`.

## Version 2.0
- 2.0.1: Protocol documentation for OWLCMS 69.1 score-based medals. No code change from 2.0.0; the minimum protocol version stays 69.0.0.
  - Documented the `showKgLeader` and `showKgDelta` display options.
  - Documented the `age`, `medalKgTop` and `medalKgUp` athlete fields in updates.
  - Documented the `categoryScoreKgTop` and `categoryScoreKgDelta` participation fields in the database (with the existing `categoryScoreRank` and `categoryScore`).
- 2.0.0: Track per-FOP scoreboard decision-block state (`decisionBlock`) to allow for display of jury decisions.
- 2.0.0-rc02: Align GAMX age table lookup for body mass edge cases and document `ruleCode: 0` ("Referee Decision Stands as Called") in `docs/WEBSOCKET_MESSAGE_SPEC.md`.
- 2.0.0-rc01: Break countdowns retain their deadline when update snapshots have an empty or omitted timer event, preventing an early 0:00 while time remains.
- 2.0.0-beta02: Accept the `server_info` message sent when OWLCMS connects and expose its HTTP scheme and port together with the authenticated connection's remote address. Older OWLCMS connections expose the address with the legacy port 8080 fallback.
- 2.0.0-beta02: Regression coverage confirms signed OWLCMS V2 exports parse identically to unsigned exports. The top-level `signature` is ignored, not verified or included in the normalized database.
- 2.0.0-beta01: **Requires OWLCMS 69.** The protocol version is 69.0.0 and the minimum accepted version is now 69.0.0.
- 2.0.0-beta01: Pages opened before the translations arrived kept showing untranslated keys (`!Group_number`, `!BreakType...`) after the translations loaded: the scoreboard API and plugin caches were not invalidated. Loading translations now invalidates them.
- 2.0.0-beta01: Running break countdowns keep a stable end time across ceremony and keepalive updates. Those updates carry live remaining time, so subtracting elapsed time from it again made countdowns reach zero early. Indefinite breaks no longer expose a countdown.
- 2.0.0-beta01: Aligned with the WebSocket protocol sent by OWLCMS 69, documented in `docs/WEBSOCKET_MESSAGE_SPEC.md`.
- 2.0.0-beta01: Database athletes had `yearOfBirth: "2"` because the birth year was read from the old `[year, month, day]` array format; OWLCMS sends ISO dates (`"2007-01-01"`). Both formats are now accepted.
- 2.0.0-beta01: Replies to OWLCMS messages that ask for missing data now send `refresh: false`. Without it, OWLCMS treated every missing-database reply as a refresh request and rebuilt all its translation, flag, logo, picture and GAMX archives.
- 2.0.0-beta01: New `competitionHub.refreshResources()` and `competitionHub.requestFullRefresh()` ask OWLCMS for fresh copies (`refresh: true`) and wait for them, without closing the connection. Used by the tracker before producing documents and for a full refresh.
- 2.0.0-beta01: After OWLCMS reconnected, athlete pictures were missing until the tracker was restarted: the pictures directory was purged but pictures were still marked as loaded, so they were never requested again.
- 2.0.0-beta01: `displaySettings.stylesDir` removed; OWLCMS no longer sends `stylesDir` over the WebSocket (OWLCMS uses several display themes, so a single name was meaningless). The unused `styles` local directory is no longer managed.
- 2.0.0-beta01: Translations for regional locales did not fall back to their base language: OWLCMS sends `fr_CA`, but only `fr-CA` was recognized. Both separators now work (`fr-CA` also finds `fr_CA`).
- 2.0.0-beta01: Decision messages from OWLCMS 69 carry `records` as an object, like update messages; the JSON string sent by older OWLCMS versions is still accepted.
- 2.0.0-beta01: Jury votes, review votes and jury decisions from OWLCMS 69: `decisionState` (referee and jury cells as the OWLCMS attempt board shows them, review state) in every decision and update message, and `adjudicationDecision` (decision, reversal, rule, judged attempt, original referee decision, review votes) on jury decisions. Available to plugins through `extractDecisionState()`, also during jury breaks; `extractDecisionDisplayDefaults()` gives the OWLCMS display switches as plugin option defaults.
- 2.0.0-beta01: New decision message types `JURY_UPDATE`, `PANEL_VOTE_CALLED`, `PANEL_VOTE`, `JURY_DISPLAY_RESET` are stored as `juryEventType` and never replace `decisionEventType`, so plugins keyed on the referee decision (Celebrations, OBS) are not affected.
- 2.0.0-beta01: Start latch: the database and the translations that OWLCMS sends when the connection opens are no longer requested again. Messages that arrive before they do are applied and answered with 202 instead of a request, so OWLCMS no longer sends the translations once per message received meanwhile (15 copies of a 1.4 MB archive were seen at startup). Messages arriving within 1 s of a database request are no longer dropped. Resources requested by plugins are not asked for again while a request is outstanding; unanswered requests are retried after 10 s, then with increasing delays.
- 2.0.0-beta01: Learning mode also records each OWLCMS connection, both directions in order, to `recordings/recording-<time>.jsonl` (binary frames summarized as type, size and SHA-256; update key and database secrets removed). `LEARNING_MODE_DIR` moves the samples and recordings.

## Version 1.17
- 1.17.4: Accept the database cache token (`databaseChecksum`) in a new `database_metadata` WebSocket message sent by OWLCMS just before the `database_zip` binary frame. It is retained per connection and attached to the next database ZIP, so duplicate-checksum suppression and plugin cache keys keep working while the ZIP only contains the exported `competition.json`.
- 1.17.3: Athlete participations are reordered so `participations[0]` is always the registration category (session protocols were showing ranks from another participation)
- 1.17.3: V2 competition dates sent as ISO strings (`2026-08-26`) both ISO strings and date arrays are now accepted
- 1.17.3: `formatCategoryDisplay` normalizes open-ended categories to leading-plus notation for both `>110` and `110+` inputs (→ `+110`)
- 1.17.2: Accept a new jury decision field (juryReasonCode) to match OWLCMS 68 (if present)
- 1.17.1: Q-Points were not clamped to the lightest meaningful weight, and yielded 0 for extremely light athletes
- 1.17.0: Some data fields for team championship formats were missing.

## Version 1.16
- 1.16.5: Make detection of new records easier in the merged state
- 1.16.4: Correctly derive case-sensitive asset URLs.  Perform case-insensitive match but return the correct case.
- 1.16.3: setting "fresh: true" on sendPreconditionRequest() to request an updated zip
- 1.16.2: Break and athlete timers now carry an absolute `endTimeMillis` anchor so a reload mid-timer shows the true remaining time instead of the cache-frozen snapshot (notably for indefinite/before-introduction breaks)
- 1.16.1: Reject second connection
  - if misconfigured developer instance, it will get ignored
  - reduced websocket ping-pong delays to close connection within 15s if proxy drops OWLCMS but keeps tracker
- 1.16.0: Redid the resource request loop to handle retries
- 1.16.0: Fixes for timer message handling and deduplication

## Version 1.5
- 1.15.15: record attempt vs new
- 1.15.14: break timers
- 1.15.13: manage ceremonies states more completely to better feed scoreboardss
- 1.15.12: reduce spurious logs for scoreboard decision tracking
- 1.5.11: correctly track client id when a tab is closed to release SSE
- 1.5.10: live remaining time for a running athlete timer, derived from the start timestamp so a fresh load or reload mid-attempt shows the correct clock
- 1.5.9: systematic checking of the authentication token, esp. in binary frames
- 1.5.8: logging cleanup
- 1.5.7: processing of immediate decisions re: hiding the down signal
- 1.5.5: defensive check when recursing directories
- 1.5.4: additional state in the hub to track jury deliberations and challenges
- 1.5.3: retrieve IOC code-to-Country name forward and reverse maps used for flag name normalization
- 1.5.2: Request document logos again after a WebSocket database refresh
- 1.5.1: Added 2028 Sinclair coefficients and year-aware Sinclair/Masters scoring helpers
- 1.5.1: Allow using 2025 masters age factors
- 1.5.0: Process owlcms values for timer warning delays

## Version 1.4
- 1.4.1: Cleaned up Championship support
- 1.4.0: Added support for explicit Championship entities now present in JSON V2 exports
- 1.4.0: Added `requestDatabaseRefresh()` helper so document generators can request a fresh database snapshot from OWLCMS over the active WebSocket connection

## Version 1.3
1.3.3: Translation routines now report missing keys by returning !key (similar to owlcms)
1.3.2: forcefully clean-up all update fields that owlcms sent as null to prevent stale info
1.3.1: emit protocol_ok and protocol_mismatch events when the protocol version matchco or not.


## Version 1.2
1.2.0: fixed event emission for timer and decision events to enable SSE-only propagation by consumers
1.2.0: made the cache keys respect a canonical order and respect Unicode names for platforms and options.
1.2.0: support substitutions in translation patterns using the Java MessageFormat

## Version 1.1
1.1.0: Added shared record sorting utility functions
1.1.0: Now clear directories prior to extracting zip (flags, logos, pictures)
1.1.0: Wait for requested resources before allowing caller plugin to proceed

## Version 1.0
1.0.0: First Release
1.0.0: fixed processing for logos
1.0.0-rc02: additional exposed functions to reset connections to avoid having to restart server when a database reset is warranted
1.0.0-beta05: Automated scripts for releasing, adjusted to work with owlcms-tracker version locking.
