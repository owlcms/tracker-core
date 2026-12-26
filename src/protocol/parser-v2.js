/**
 * V2 Format Parser - Parses OWLCMS V2 database format
 * 
 * V2 Format Features:
 * - formatVersion: "2.0"
 * - Uses name/code references instead of numeric IDs
 * - Numeric values are numbers, not strings
 * - categoryCode in participations
 * - No @id fields from Jackson @JsonIdentityInfo
 */

import { logger } from '../utils/logger.js';
import { formatIsoDate, isoYear, legacyDateToIso } from '../utils/iso-date.js';

/**
 * Parse V2 format database from OWLCMS
 * @param {Object} params - V2 database payload
 * @returns {Object} Normalized competition state
 */
export function parseV2Database(params) {
  if (process.env.V2_PARSER_DEBUG === 'true') {
     logger.debug('[V2 Parser] Parsing V2 format database');
  }
  
  // Handle nested database structure: { databaseChecksum, database: { ... } }
  const db = params.database || params;
  const providedChecksum = params?.databaseChecksum || params?.checksum || db?.databaseChecksum || null;
  
  if (!db.athletes || !Array.isArray(db.athletes)) {
     logger.error('[V2 Parser] No athletes array found in V2 format');
    return null;
  }
  
  if (process.env.V2_PARSER_DEBUG === 'true') {
     logger.debug(`[V2 Parser] Processing ${db.athletes.length} athletes`);
     logger.debug(`[V2 Parser] Has ageGroups: ${!!db.ageGroups} count: ${db.ageGroups?.length || 0}`);
     logger.debug(`[V2 Parser] Has competition: ${!!db.competition}`);
     logger.debug(`[V2 Parser] Has platforms: ${!!db.platforms} count: ${db.platforms?.length || 0}`);
     logger.debug(`[V2 Parser] Has teams: ${!!db.teams} count: ${db.teams?.length || 0}`);
  }
  
  // Build team lookup map (V2 uses numeric team IDs)
  const teamMap = buildTeamMap(db.teams || []);
  
  // Build category code → categoryName map from ageGroups
  // Categories in ageGroups include categoryName (translated display name)
  const categoryMap = buildCategoryMap(db.ageGroups || []);
  if (process.env.V2_PARSER_DEBUG === 'true') {
     logger.debug(`[V2 Parser] Built category map with ${categoryMap.size} entries`);
  }
  
  // Parse athletes from V2 format
  const athletes = db.athletes.map(athlete => normalizeV2Athlete(athlete, teamMap, categoryMap));
  
  // Parse age groups and categories
  const categories = extractV2Categories(db.ageGroups || []);

  // Parse championships exported as symbolic entities keyed by name
  const championships = normalizeV2Championships(db.championships || []);
  const championshipMap = buildChampionshipMap(championships);
  
  // Parse platforms/FOPs
  const fops = extractV2FOPs(db.platforms || []);
  
  // OWLCMS 68+ (Jackson 3) sends ISO dates. OWLCMS 67 and earlier (Jackson 2) sent
  // [y, m, d, h, min] arrays; these are converted here so that recordings from those
  // versions still replay, and everything past this parser sees only ISO strings.

  // Parse sessions
  const sessions = (db.sessions || []).map(session => ({
    ...session,
    weighInTime: legacyDateToIso(session.weighInTime),
    competitionTime: legacyDateToIso(session.competitionTime)
  }));
  
  // Parse records (new in V2 - competition records)
  const records = (db.records || []).map(record => (
    Array.isArray(record.recordDate) ? { ...record, recordDate: legacyDateToIso(record.recordDate) } : record
  ));

  const competitionDate = legacyDateToIso(db.competition?.competitionDate);
  const competitionEndDate = legacyDateToIso(db.competition?.competitionEndDate);
  
  // Parse technical officials (new in V2 - referees, jury, etc.)
  const technicalOfficials = db.technicalOfficials || [];
  
  // Parse timetable entries (IWF team assignments by session and role)
  const technicalOfficialsTimetable = db.technicalOfficialsTimetable || [];
  
  // Build normalized result
  const result = {
    formatVersion: '2.0',
    exportDate: db.exportDate || null,
    athletes,
    championships,
    championshipMap,
    ageGroups: db.ageGroups || [],
    categories,
    fops,
    sessions,
    records,
    technicalOfficials,
    technicalOfficialsTimetable,
    platforms: db.platforms || [],
    teams: db.teams || [],
    competition: {
      name: db.competition?.competitionName || 'Competition',
      city: db.competition?.competitionCity || '',
      competitionCity: db.competition?.competitionCity || '',
      competitionSite: db.competition?.competitionSite || '',
      date: formatIsoDate(competitionDate) || new Date().toISOString().split('T')[0],
      localizedCompetitionDate: db.competition?.localizedCompetitionDate || '',
      organizer: db.competition?.competitionOrganizer || '',
      competitionOrganizer: db.competition?.competitionOrganizer || '',
      federation: db.competition?.federation || '',
      scoringSystem: db.competition?.scoringSystem || '',
      ...db.competition,
      competitionDate,
      competitionEndDate
    },
    config: db.config || {},
    initialized: true,
    lastUpdate: Date.now(),
    databaseChecksum: providedChecksum || db.databaseChecksum || null
  };
  
    logger.info(`[V2 Parser] ✅ Parsed ${athletes.length} athletes, ${categories.length} categories, ${championships.length} championships, ${fops.length} FOPs, ${records.length} records, ${technicalOfficials.length} officials, ${technicalOfficialsTimetable.length} timetable entries`);
  
  return result;
}

/**
 * Build team lookup map from teams array
 * @param {Array} teams - V2 teams array
 * @returns {Map} Map of team ID to team name
 */
function buildTeamMap(teams) {
  const map = new Map();
  for (const team of teams) {
    if (team.id && team.name) {
      map.set(team.id, team.name);
    }
  }
  return map;
}

/**
 * Build championship name -> championship object lookup map.
 * Championship name is the symbolic key referenced by ageGroup.championshipName.
 * @param {Array} championships - V2 championships array
 * @returns {Object} Plain object keyed by championship name
 */
function buildChampionshipMap(championships) {
  const map = {};
  for (const championship of championships) {
    if (championship?.name) {
      map[championship.name] = championship;
    }
  }
  return map;
}

/**
 * Normalize championship objects while preserving unknown future fields.
 * This makes championship storage explicit rather than relying on raw pass-through.
 * Ensures all expected fields are present (defaulting to null) and
 * preserves any unknown future fields via object spread.
 *
 * @param {Array} championships - V2 championships array (from ChampionshipDTO)
 * @returns {Array} Normalized championship objects
 */
function normalizeV2Championships(championships) {
  if (!Array.isArray(championships)) {
    return [];
  }
  return championships
    .map(normalizeV2Championship)
    .filter(Boolean);
}

function normalizeV2Championship(championship) {
  if (!championship || typeof championship !== 'object') {
    return null;
  }

  // V2 ChampionshipDTO fields (from owlcms ChampionshipDTO.java):
  //   name, type, scoringSystem, bestAthleteScoringSystem,
  //   bestSnatchScoringSystem, bestCJScoringSystem, snatchCJTotalMedals,
  //   teamPoints1st/2nd/3rd, mensBestN, womensBestN,
  //   mixedMensBestN, mixedWomensBestN, mixedBestN,
  //   explicitTeamSize, maxTeamSize, maxPerCategory,
  //   explicitMixedTeamMembers, genderedTeamsEnabled, mixedTeamEnabled,
  //   teamScoringSystem, mixedTeamScoringSystem
  //
  // Spread preserves any unknown future fields added by OWLCMS.
  return {
    ...championship,
    name: championship.name ?? null,
    type: championship.type ?? null,
    scoringSystem: championship.scoringSystem ?? null,
    bestAthleteScoringSystem: championship.bestAthleteScoringSystem ?? null,
    bestSnatchScoringSystem: championship.bestSnatchScoringSystem ?? null,
    bestCJScoringSystem: championship.bestCJScoringSystem ?? null,
    snatchCJTotalMedals: championship.snatchCJTotalMedals ?? null,
    teamPoints1st: championship.teamPoints1st ?? null,
    teamPoints2nd: championship.teamPoints2nd ?? null,
    teamPoints3rd: championship.teamPoints3rd ?? null,
    mensBestN: championship.mensBestN ?? null,
    womensBestN: championship.womensBestN ?? null,
    mixedMensBestN: championship.mixedMensBestN ?? null,
    mixedWomensBestN: championship.mixedWomensBestN ?? null,
    mixedBestN: championship.mixedBestN ?? null,
    explicitTeamSize: championship.explicitTeamSize ?? null,
    maxTeamSize: championship.maxTeamSize ?? null,
    maxPerCategory: championship.maxPerCategory ?? null,
    explicitMixedTeamMembers: championship.explicitMixedTeamMembers ?? null,
    genderedTeamsEnabled: championship.genderedTeamsEnabled ?? true,
    mixedTeamEnabled: championship.mixedTeamEnabled ?? false,
    teamScoringSystem: championship.teamScoringSystem ?? null,
    mixedTeamScoringSystem: championship.mixedTeamScoringSystem ?? null
  };
}

/**
 * Build category code → categoryName map from ageGroups
 * Categories inside ageGroups include categoryName (translated display name from OWLCMS)
 * 
 * The category code is computed the same way as in OWLCMS Category.getComputedCode():
 *   code = ageGroup.code + "_" + gender + maximumWeight
 * 
 * Example: SR_M110 = SR (ageGroup code) + _ + M (gender) + 110 (maximumWeight)
 * 
 * @param {Array} ageGroups - V2 age groups array
 * @returns {Map} Map of category code to categoryName
 */
function buildCategoryMap(ageGroups) {
  const map = new Map();
  for (const ageGroup of ageGroups) {
    const ageGroupCode = ageGroup.code || '';
    if (ageGroup.categories && Array.isArray(ageGroup.categories)) {
      for (const category of ageGroup.categories) {
        // Compute the code the same way OWLCMS does:
        // code = ageGroupCode + "_" + gender + weightLimit
        const gender = category.gender || '';
        const maxWeight = category.maximumWeight;
        // Format weight: >130 becomes "999", otherwise integer
        const weightStr = maxWeight > 130 ? '999' : String(Math.round(maxWeight));
        
        // Build the code: either "ageGroupCode_GenderWeight" or just "GenderWeight" if no ageGroup
        const computedCode = ageGroupCode 
          ? `${ageGroupCode}_${gender}${weightStr}`
          : `${gender}${weightStr}`;
        
        // categoryName is the translated display name (e.g., "M89 Senior", "K 36")
        if (category.categoryName) {
          map.set(computedCode, category.categoryName);
        }
      }
    }
  }
  return map;
}

/**
 * Normalize V2 athlete to internal format
 * Preserves raw V2 data and adds derived fields clearly marked
 * 
 * @param {Object} athlete - V2 athlete object (raw from OWLCMS)
 * @param {Map} teamMap - Map of team ID to team name
 * @param {Map} categoryMap - Map of category code to categoryName (translated display name)
 * @returns {Object} Normalized athlete with raw + derived data
 */
function normalizeV2Athlete(athlete, teamMap, categoryMap) {
  // Derived: Team name resolved from numeric ID
  const teamName = athlete.team ? teamMap.get(athlete.team) : null;
  
  // Derived: Category name resolved from category code
  // Use categoryMap lookup, fallback to categoryCode if not found
  const categoryName = athlete.categoryCode ? (categoryMap.get(athlete.categoryCode) || athlete.categoryCode) : null;
  
  // Use precomputed key from OWLCMS (V2 format includes this)
  const athleteKey = athlete.key;
  const fullBirthDate = legacyDateToIso(athlete.fullBirthDate);
  
  return {
    // ===== RAW V2 DATA (from OWLCMS export) =====
    
    // Identity - raw V2 fields (numeric types)
    startNumber: athlete.startNumber,
    lotNumber: athlete.lotNumber,
    firstName: athlete.firstName,
    lastName: athlete.lastName,
    // Shown on the displays instead of the registration names, when present (OWLCMS 70 and later).
    // The speaker notes are left out on purpose: they are for the speaker, not for the public.
    preferredFirstName: athlete.preferredFirstName ?? null,
    preferredLastName: athlete.preferredLastName ?? null,
    
    // Category - raw V2 field (string code)
    categoryCode: athlete.categoryCode,
    
    // Physical - raw V2 fields (numeric types)
    gender: athlete.gender,
    bodyWeight: athlete.bodyWeight,
    presumedBodyWeight: athlete.presumedBodyWeight,
    yearOfBirth: isoYear(fullBirthDate),
    fullBirthDate,
    
    // Team - raw V2 field (numeric ID)
    team: athlete.team, // Keep original numeric ID
    
    // Session - raw V2 field
    sessionName: athlete.sessionName,
    
    // Administrative - raw V2 fields
    membership: athlete.membership,
    federationCodes: athlete.federationCodes,
    entryTotal: athlete.entryTotal,
    qualifyingTotal: athlete.qualifyingTotal,
    eligibleForIndividualRanking: athlete.eligibleForIndividualRanking,
    individualEligibilityStatus: athlete.individualEligibilityStatus ?? null,
    
    // Snatch attempts - raw V2 fields (numeric values, null for empty)
    snatch1Declaration: athlete.snatch1Declaration,
    snatch1Change1: athlete.snatch1Change1,
    snatch1Change2: athlete.snatch1Change2,
    snatch1ActualLift: athlete.snatch1ActualLift,
    snatch1AutomaticProgression: athlete.snatch1AutomaticProgression,
    snatch1LiftTime: athlete.snatch1LiftTime,
    snatch1Decisions: athlete.snatch1Decisions ?? null,
    
    snatch2Declaration: athlete.snatch2Declaration,
    snatch2Change1: athlete.snatch2Change1,
    snatch2Change2: athlete.snatch2Change2,
    snatch2ActualLift: athlete.snatch2ActualLift,
    snatch2AutomaticProgression: athlete.snatch2AutomaticProgression,
    snatch2LiftTime: athlete.snatch2LiftTime,
    snatch2Decisions: athlete.snatch2Decisions ?? null,
    
    snatch3Declaration: athlete.snatch3Declaration,
    snatch3Change1: athlete.snatch3Change1,
    snatch3Change2: athlete.snatch3Change2,
    snatch3ActualLift: athlete.snatch3ActualLift,
    snatch3AutomaticProgression: athlete.snatch3AutomaticProgression,
    snatch3LiftTime: athlete.snatch3LiftTime,
    snatch3Decisions: athlete.snatch3Decisions ?? null,
    
    // Clean & Jerk attempts - raw V2 fields (numeric values, null for empty)
    cleanJerk1Declaration: athlete.cleanJerk1Declaration,
    cleanJerk1Change1: athlete.cleanJerk1Change1,
    cleanJerk1Change2: athlete.cleanJerk1Change2,
    cleanJerk1ActualLift: athlete.cleanJerk1ActualLift,
    cleanJerk1AutomaticProgression: athlete.cleanJerk1AutomaticProgression,
    cleanJerk1LiftTime: athlete.cleanJerk1LiftTime,
    cleanJerk1Decisions: athlete.cleanJerk1Decisions ?? null,
    
    cleanJerk2Declaration: athlete.cleanJerk2Declaration,
    cleanJerk2Change1: athlete.cleanJerk2Change1,
    cleanJerk2Change2: athlete.cleanJerk2Change2,
    cleanJerk2ActualLift: athlete.cleanJerk2ActualLift,
    cleanJerk2AutomaticProgression: athlete.cleanJerk2AutomaticProgression,
    cleanJerk2LiftTime: athlete.cleanJerk2LiftTime,
    cleanJerk2Decisions: athlete.cleanJerk2Decisions ?? null,
    
    cleanJerk3Declaration: athlete.cleanJerk3Declaration,
    cleanJerk3Change1: athlete.cleanJerk3Change1,
    cleanJerk3Change2: athlete.cleanJerk3Change2,
    cleanJerk3ActualLift: athlete.cleanJerk3ActualLift,
    cleanJerk3AutomaticProgression: athlete.cleanJerk3AutomaticProgression,
    cleanJerk3LiftTime: athlete.cleanJerk3LiftTime,
    cleanJerk3Decisions: athlete.cleanJerk3Decisions ?? null,
    
    // Votes and jury decision per lift (OWLCMS 69.1 and later), keyed "1" to "6"
    liftVotes: athlete.liftVotes ?? null,
    
    // Results - raw V2 fields (numeric values computed by OWLCMS)
    bestSnatch: athlete.bestSnatch,
    bestCleanJerk: athlete.bestCleanJerk,
    total: athlete.total,
    
    // Scoring - raw V2 fields (numeric values computed by OWLCMS)
    sinclair: athlete.sinclair,
    sinclairFactor: athlete.sinclairFactor,
    smm: athlete.smm,
    smmFactor: athlete.smmFactor,
    robi: athlete.robi,
    robiPoints: athlete.robiPoints,
    ageAdjustedTotal: athlete.ageAdjustedTotal,
    customScore: athlete.customScore,
    
    // Rankings - raw V2 fields (numeric values computed by OWLCMS)
    snatchRank: athlete.snatchRank,
    cleanJerkRank: athlete.cleanJerkRank,
    totalRank: athlete.totalRank,
    sinclairRank: athlete.sinclairRank,
    customRank: athlete.customRank,
    combinedRank: athlete.combinedRank,
    
    // Participations, with the registration category first
    participations: orderParticipationsByRegistrationCategory(
      athlete.participations,
      athlete.categoryCode
    ),
    
    // ===== DERIVED DATA (computed by tracker for convenience) =====
    
    // Derived: Athlete key (from OWLCMS key field)
    id: athleteKey,
    key: athleteKey, // Alias for consistency - both 'id' and 'key' contain the same value
    
    // Derived: Full name from firstName + lastName (registration names, for the results)
    fullName: `${athlete.firstName || ''} ${athlete.lastName || ''}`.trim(),
    
    // Derived: Team name resolved from numeric ID
    teamName: teamName,
    
    // Derived: Category name resolved from categoryCode via ageGroups lookup
    categoryName: categoryName, // Translated display name (e.g., "M89 Senior")
    category: categoryName, // Alias for categoryName (display purposes)
    
    // Derived: Aliases
    group: athlete.sessionName, // Alias for sessionName
    name: `${athlete.firstName || ''} ${athlete.lastName || ''}`.trim() // Alias for fullName
  };
}

function orderParticipationsByRegistrationCategory(participations, registrationCategoryCode) {
  if (!Array.isArray(participations)) {
    return [];
  }
  if (participations.length < 2 || !registrationCategoryCode) {
    return participations;
  }

  const registrationIndex = participations.findIndex(
    participation => participation.categoryCode === registrationCategoryCode
  );
  if (registrationIndex <= 0) {
    return participations;
  }

  return [
    participations[registrationIndex],
    ...participations.slice(0, registrationIndex),
    ...participations.slice(registrationIndex + 1)
  ];
}

/**
 * Extract categories from V2 age groups
 * @param {Array} ageGroups - V2 age groups
 * @returns {Array} Flattened categories
 */
function extractV2Categories(ageGroups) {
  const categories = [];
  
  for (const ageGroup of ageGroups) {
    if (ageGroup.categories && Array.isArray(ageGroup.categories)) {
      for (const category of ageGroup.categories) {
        categories.push({
          id: category.id,
          code: category.code,
          name: category.name,
          gender: category.gender,
          minimumWeight: category.minimumWeight,
          maximumWeight: category.maximumWeight,
          qualifyingTotal: category.qualifyingTotal ?? 0,
          ageGroupCode: ageGroup.code,
          ageGroupName: ageGroup.championshipName || ageGroup.code
        });
      }
    }
  }
  
  return categories;
}

/**
 * Extract FOPs from V2 platforms
 * @param {Array} platforms - V2 platforms
 * @returns {Array} FOP names
 */
function extractV2FOPs(platforms) {
  if (!platforms || platforms.length === 0) {
    return ['A']; // Default FOP
  }
  
  return platforms.map(platform => platform.name || platform);
}
