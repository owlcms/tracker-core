/**
 * Competition Hub - Server-side state cache and message broadcaster
 * 
 * Handles OWLCMS WebSocket messages and converts to browser-friendly format
 * 
 * Responsibilities:
 * - Cache competition state from OWLCMS WebSocket updates
 * - Return 428 when database is needed (WebSocket response)
 * - Convert OWLCMS data to JSON format for consumers
 * - Emit events for state changes so consumers can broadcast updates
 */

import { EventEmitter } from 'events';
import path from 'path';
import { logLearningModeStatus } from './utils/learning-mode.js';
import { parseV2Database } from './protocol/parser-v2.js';
import { isoYear } from './utils/iso-date.js';
import { logger } from './utils/logger.js';
import { extractTimers, computeDisplayMode, extractDecisionState } from './utils/timer-decision-helpers.js';
import {
  createDecisionBlockState,
  updateDecisionBlockState,
  snapshotDecisionBlock
} from './utils/decision-block-state.js';
import { trackDecisionLift, trackInitialJury, trackLastDecision, trackStoppedClock } from './utils/jury-review.js';

// Pending-resource retry tuning. The loop polls frequently (POLL) but each
// resource is only re-requested once its own backoff window has elapsed. Real
// (actually-sent) retries back off exponentially from BASE up to MAX_BACKOFF so
// large, legitimately-slow payloads are not re-requested while in transit.
const RESOURCE_RETRY_POLL_MS = 1000;
// first re-request of a resource OWLCMS has not delivered (large archives take a few seconds to build)
const RESOURCE_RETRY_BASE_MS = 10000;
const RESOURCE_RETRY_MAX_BACKOFF_MS = 30000;
const RESOURCE_MAX_RETRIES = 12;

function parseOptionalMillis(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

function formatTimerMillis(value) {
  const millis = Math.max(0, parseOptionalMillis(value) ?? 0);
  const totalSeconds = Math.ceil(millis / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

// Decision message types for jury votes and review votes (OWLCMS 69): they never replace decisionEventType.
const JURY_EVENT_TYPES = new Set(['JURY_UPDATE', 'PANEL_VOTE_CALLED', 'PANEL_VOTE', 'JURY_DISPLAY_RESET']);

// Referee decision fields of the legacy decision payload.
const LEGACY_DECISION_FIELDS = ['decisionEventType', 'd1', 'd2', 'd3', 'decision', 'decisionsVisible', 'down'];

/**
 * Base language of a regional locale ('fr' for 'fr_CA' or 'fr-CA'), or null for a base locale.
 * OWLCMS sends Java locale strings with underscores; hyphens are accepted too.
 */
function localeBaseLanguage(locale) {
  const match = String(locale || '').match(/^([^-_]+)[-_]/);
  return match ? match[1] : null;
}

// Hub event emitted when each resource arrives, used to wait for refreshed copies.
const REFRESH_EVENTS = {
  database: 'database:received',
  translations_zip: 'translations_loaded',
  flags_zip: 'flags_loaded',
  logos_zip: 'logos_loaded',
  pictures_zip: 'pictures_loaded',
  gamx_zip: 'gamx_loaded'
};

const ATHLETE_TIMER_FIELDS = [
  'athleteTimerEventType',
  'athleteMillisRemaining',
  'athleteStartTimeMillis',
  'athleteInitialWarningMillis',
  'athleteFinalWarningMillis',
  'timeAllowed'
];

const EXPLICIT_ATHLETE_TIMER_EVENTS = new Set(['SetTime', 'StartTime', 'StopTime']);

function hasOwn(object, field) {
  return Object.prototype.hasOwnProperty.call(object || {}, field);
}

function isIncomingBreakState(params = {}) {
  const fopState = String(params?.fopState || '').toUpperCase();
  const mode = String(params?.mode || '').toUpperCase();
  const breakFlag = params?.break === true || params?.break === 'true';
  return fopState === 'BREAK' || mode.startsWith('LIFT_COUNTDOWN') || breakFlag;
}

function isCurrentAthleteUpdate(params = {}) {
  return params?.uiEvent === 'LiftingOrderUpdated' || hasOwn(params, 'currentAthleteKey');
}

function isDisplayedCurrentAthleteState(state = {}) {
  const fopState = String(state?.fopState || '').toUpperCase();
  const mode = String(state?.mode || '').toUpperCase();
  return !isIncomingBreakState(state)
    && mode === 'CURRENT_ATHLETE'
    && (fopState === 'CURRENT_ATHLETE_DISPLAYED' || fopState === 'TIME_RUNNING' || fopState === 'TIME_STOPPED');
}

function hasDecisionSignal(state = {}) {
  return Boolean(state?.decisionEventType)
    || state?.down === 'true'
    || state?.down === true
    || state?.decisionsVisible === 'true'
    || state?.decisionsVisible === true;
}

function preserveAthleteTimerUnlessExplicit(mergedState, normalizedParams, existingState, messageType) {
  if (messageType === 'timer' && EXPLICIT_ATHLETE_TIMER_EVENTS.has(normalizedParams?.athleteTimerEventType)) {
    return;
  }

  const hasIncomingAthleteTimerField = ATHLETE_TIMER_FIELDS.some((field) => hasOwn(normalizedParams, field));
  if (!hasIncomingAthleteTimerField) {
    return;
  }

  for (const field of ATHLETE_TIMER_FIELDS) {
    if (hasOwn(existingState, field)) {
      mergedState[field] = existingState[field];
    } else {
      delete mergedState[field];
    }
  }
}

function clearStaleDecisionForExplicitAthleteTimer(mergedState, normalizedParams, messageType) {
  if (messageType !== 'timer') {
    return;
  }

  const athleteEvent = normalizedParams?.athleteTimerEventType;
  if (athleteEvent !== 'StartTime') {
    return;
  }

  for (const field of [...LEGACY_DECISION_FIELDS, 'juryEventType', 'adjudicationDecision', 'adjudicationDecisionReceivedAt']) {
    if (!hasOwn(normalizedParams, field)) {
      delete mergedState[field];
    }
  }
}

/**
 * decisionState: keep the newest by sequence (a late, older state must not replace a newer one).
 * adjudicationDecision: remember when it arrived so plugins can time the jury card.
 */
function mergeDecisionStateAndAdjudication(mergedState, normalizedParams, existingState, now) {
  const incoming = normalizedParams?.decisionState;
  const existing = existingState?.decisionState;
  if (incoming && existing
      && Number.isFinite(Number(incoming.sequence)) && Number.isFinite(Number(existing.sequence))
      && Number(incoming.sequence) < Number(existing.sequence)) {
    mergedState.decisionState = existing;
  }
  if (normalizedParams?.adjudicationDecision) {
    mergedState.adjudicationDecisionReceivedAt = now;
  }
}

function clearStaleDecisionForCurrentAthleteUpdate(mergedState, normalizedParams, messageType) {
  if (messageType !== 'update') {
    return;
  }

  if (!isCurrentAthleteUpdate(normalizedParams) || isIncomingBreakState(normalizedParams)) {
    return;
  }

  for (const field of LEGACY_DECISION_FIELDS) {
    if (!hasOwn(normalizedParams, field)) {
      delete mergedState[field];
    }
  }
}

function updateAthleteTimerDisplayReadiness(mergedState, normalizedParams, existingState, messageType) {
  if (messageType === 'decision' && hasDecisionSignal(normalizedParams)) {
    mergedState.athleteTimerDisplayReady = false;
    return;
  }

  if (messageType === 'update') {
    if (isIncomingBreakState(normalizedParams)) {
      mergedState.athleteTimerDisplayReady = false;
      return;
    }
    if (isCurrentAthleteUpdate(normalizedParams)) {
      mergedState.athleteTimerDisplayReady = true;
    }
    return;
  }

  if (messageType !== 'timer') {
    return;
  }

  const athleteEvent = normalizedParams?.athleteTimerEventType;
  if (athleteEvent === 'StartTime') {
    mergedState.athleteTimerDisplayReady = true;
  } else if (athleteEvent === 'SetTime') {
    mergedState.athleteTimerDisplayReady = isDisplayedCurrentAthleteState(mergedState) && !hasDecisionSignal(mergedState);
  } else if (athleteEvent === 'StopTime') {
    mergedState.athleteTimerDisplayReady = !isIncomingBreakState(mergedState) && existingState?.athleteTimerDisplayReady !== false;
  }
}

function snapshotStoppedAthleteTimerIfNeeded(mergedState, normalizedParams, existingState, now, messageType) {
  if (messageType !== 'timer' || normalizedParams?.athleteTimerEventType !== 'StopTime') {
    return;
  }

  const athleteStartMillis = parseOptionalMillis(mergedState?.athleteStartTimeMillis)
    ?? parseOptionalMillis(existingState?.athleteStartTimeMillis);
  const mergedRemainingMillis = parseOptionalMillis(mergedState?.athleteMillisRemaining);
  if (athleteStartMillis === null || athleteStartMillis <= 0 || mergedRemainingMillis === null || mergedRemainingMillis <= 0) {
    return;
  }

  const hasReportedRemaining = Object.prototype.hasOwnProperty.call(normalizedParams, 'athleteMillisRemaining');
  const reportedRemainingMillis = parseOptionalMillis(normalizedParams?.athleteMillisRemaining);
  const existingRemainingMillis = parseOptionalMillis(existingState?.athleteMillisRemaining);
  const missingReportedRemaining = !hasReportedRemaining || reportedRemainingMillis === null;
  const looksLikePreservedStartSnapshot = existingRemainingMillis !== null
    && reportedRemainingMillis !== null
    && reportedRemainingMillis >= existingRemainingMillis;

  if (!missingReportedRemaining && !looksLikePreservedStartSnapshot) {
    return;
  }

  const elapsedRemainingMillis = Math.max(0, athleteStartMillis + mergedRemainingMillis - now);
  if (elapsedRemainingMillis < mergedRemainingMillis) {
    mergedState.athleteMillisRemaining = String(elapsedRemainingMillis);
  }
}

function clearNonRunningAthleteStartTime(mergedState, normalizedParams, messageType) {
  if (messageType !== 'timer') {
    return;
  }

  const athleteEvent = normalizedParams?.athleteTimerEventType;
  if (athleteEvent === 'SetTime' || athleteEvent === 'StopTime') {
    mergedState.athleteStartTimeMillis = null;
  }
}

function deriveLegacyAthleteWarningThresholds(duration) {
  if (duration === 120000) {
    return { athleteInitialWarningMillis: 90000, athleteFinalWarningMillis: 30000 };
  }
  if (duration === 60000) {
    return { athleteInitialWarningMillis: -1, athleteFinalWarningMillis: 30000 };
  }
  return { athleteInitialWarningMillis: null, athleteFinalWarningMillis: null };
}

function buildBroadcastDebounceKey(message) {
  const fopName = message.fop || 'global';

  if (message.type === 'timer') {
    const timer = message.timer || {};
    const breakTimer = message.breakTimer || {};
    const signature = [
      'timer',
      message.displayMode || '',
      timer.state || '',
      breakTimer.state || timer.breakState || '',
      timer.timeRemaining ?? '',
      breakTimer.timeRemaining ?? timer.breakRemaining ?? ''
    ].join(':');
    return { fopName, eventType: signature, debounceKey: `${fopName}-${signature}` };
  }

  if (message.type === 'decision') {
    const decision = message.decision || {};
    const signature = [
      'decision',
      message.displayMode || '',
      decision.type || '',
      decision.visible ? '1' : '0',
      decision.down ? '1' : '0',
      decision.ref1 || '',
      decision.ref2 || '',
      decision.ref3 || '',
      decision.juryDecision || '',
      decision.juryReversal || ''
    ].join(':');
    return { fopName, eventType: signature, debounceKey: `${fopName}-${signature}` };
  }

  const eventType = message.data?.uiEvent
    || message.data?.decisionEventType
    || message.data?.athleteTimerEventType
    || message.data?.breakTimerEventType
    || message.type
    || 'unknown';

  return { fopName, eventType, debounceKey: `${fopName}-${eventType}` };
}

function shouldDebounceBroadcast(message) {
  if (message.type === 'decision') {
    return false;
  }

  if (message.data?.decisionEventType) {
    return false;
  }

  return true;
}

function shouldLogCompetitionUpdate(params = {}) {
  return [
    'LiftingOrderUpdated',
    'StartLifting',
    'SwitchGroup',
    'GroupDone'
  ].includes(params.uiEvent);
}

function restoreBreakStartTimeIfNeeded(mergedState, existingState, now) {
  const reportedBreakStartMillis = parseOptionalMillis(mergedState?.breakStartTimeMillis ?? mergedState?.breakStartTime);
  const existingBreakStartMillis = parseOptionalMillis(existingState?.breakStartTimeMillis ?? existingState?.breakStartTime);
  const breakRemainingMillis = parseOptionalMillis(mergedState?.breakMillisRemaining);
  if (breakRemainingMillis === null || breakRemainingMillis <= 0) {
    return;
  }

  const breakEvent = String(mergedState?.breakTimerEventType || '').toLowerCase();
  const athleteEvent = String(mergedState?.athleteTimerEventType || '');
  const fopState = String(mergedState?.fopState || '').toUpperCase();
  const mode = String(mergedState?.mode || '').toUpperCase();
  const breakPaused = breakEvent.includes('pause') || breakEvent === 'breakpaused';
  const athleteTimerStarting = athleteEvent === 'StartTime';
  const isCeremony = mode === 'CEREMONY';
  const isSessionDone = mode === 'SESSION_DONE';
  const inBreakState = !breakPaused && !athleteTimerStarting && !isCeremony
    && (fopState === 'BREAK' || breakEvent.includes('start') || breakEvent === 'breakstarted' || isSessionDone);

  const explicitBreakStart = breakEvent.includes('start') || breakEvent === 'breakstarted';
  const continuingBreak = inBreakState && isIncomingBreakState(existingState);

  if (continuingBreak && !explicitBreakStart && existingBreakStartMillis !== null && existingBreakStartMillis > 0) {
    mergedState.breakStartTimeMillis = String(existingBreakStartMillis);
    return;
  }

  if (reportedBreakStartMillis !== null && reportedBreakStartMillis > 0) {
    return;
  }

  if (inBreakState) {
    mergedState.breakStartTimeMillis = String(now);
  }
}

function updateBreakEndTime(mergedState, normalizedParams, existingState, now, messageType) {
  const indefinite = mergedState.indefiniteBreak === true || mergedState.indefiniteBreak === 'true';
  const breakTimerEvent = mergedState.breakTimerEventType;
  if (!isIncomingBreakState(mergedState) || indefinite || (breakTimerEvent && breakTimerEvent !== 'BreakStarted')) {
    delete mergedState.breakEndTimeMillis;
    return;
  }

  const start = parseOptionalMillis(mergedState.breakStartTimeMillis);
  const remaining = parseOptionalMillis(mergedState.breakMillisRemaining);
  if (start === null || remaining === null) {
    return;
  }
  if (messageType === 'timer' && normalizedParams.breakTimerEventType === 'BreakStarted') {
    mergedState.breakEndTimeMillis = start + remaining;
  } else if (start === parseOptionalMillis(existingState.breakStartTimeMillis)
      && mergedState.breakType === existingState.breakType
      && existingState.breakEndTimeMillis != null) {
    mergedState.breakEndTimeMillis = existingState.breakEndTimeMillis;
  } else if (messageType === 'update' && hasOwn(normalizedParams, 'breakMillisRemaining')) {
    // Updates carry live remaining time, whereas the timer frame carries the
    // duration at start. A mid-break initial snapshot must be anchored at receipt.
    mergedState.breakEndTimeMillis = now + remaining;
  }
}

export class CompetitionHub extends EventEmitter {
  constructor() {
    super();
    
    // Full database state (raw athlete data from /database)
    this.databaseState = null;
    
    // Per-FOP latest UPDATE messages (precomputed presentation data)
    // Structure: { 'A': { startOrderAthletes, liftingOrderAthletes, sessionAthletes, ... }, 'B': {...}, ... }
    this.fopUpdates = {};

    // Per-FOP scoreboard decision-block state (20 s hold, deliberation, verdict)
    this.decisionBlocks = {};
    
    // Per-FOP session status tracking
    // Structure: { 'A': { isDone: true/false, sessionName: 'M1', lastActivity: timestamp }, ... }
    this.fopSessionStatus = {};
    
    // Legacy state property (deprecated, will migrate to fopUpdates)
    this.state = null;
    
    this.isLoadingDatabase = false; // Latch to prevent concurrent database loads
    this.lastDatabaseLoad = 0; // Timestamp of last successful database load
    this.databaseRequested = 0; // Timestamp when database was requested via 428 (to prevent duplicate 428s)
    this.subscribers = new Set();
    this.metrics = {
      activeClients: 0,
      messagesReceived: 0,
      messagesBroadcast: 0
    };

    this.lastDatabaseChecksum = null;
    this._hasConfirmedFops = false;
    this.flagsLoaded = false;
    this.logosLoaded = false;
    this.picturesLoaded = false;
    this.gamxLoaded = false;
    this.flagsReady = false;
    this.logosReady = false;
    this.picturesReady = false;
    this.gamxReady = false;
    // Always start with translationsReady = false so tracker requests fresh translations on startup
    this.translationsReady = false;
    this.databaseAthleteIndex = new Map();
    this.databaseTeamMap = new Map();

    // Local assets configuration (served by the integrating tracker)
    this._localUrlPrefix = '/local';
    this._localFilesDir = null;

    // Per-FOP version counters for cache invalidation
    this._fopVersions = {};

    // Protocol validation status (used to surface protocol mismatch to UIs)
    // Shape: { timestamp, received, minimum, reason, source }
    this._protocolError = null;
    
    // Injected callback for requesting resources from OWLCMS (set by websocket-server)
    this._requestResourcesCallback = null;

    // Pending resource retry tracker — resources requested via 428 but not yet
    // received. Retries automatically until fulfilled or max retries reached.
    this._pendingResources = new Map();
    this._resourceRetryTimer = null;
    
    // Debounce state for broadcasts - per FOP and event type
    this.lastBroadcastTime = {};  // Structure: { 'fopName-eventType': timestamp }
    this.broadcastDebounceMs = 100; // Minimum time between identical broadcasts
    
    // Translation map cache - per locale (initially "en", supporting up to 26 locales)
    // Structure: { 'en': { 'Start': 'Start', 'Total': 'Total', ... }, 'fr': {...}, ... }
    this.translations = {};
    this.lastTranslationsChecksum = null;  // Track checksum to avoid reprocessing identical translations
    
    // Log learning mode status on startup (logging moved to hooks.server.js)
    logLearningModeStatus();
    
    // Indicate system is ready
    logger.log('[Hub] Competition Hub initialized');
  }

  /**
   * Get the most recent protocol error, if any.
   * @returns {object|null}
   */
  getProtocolError() {
    return this._protocolError;
  }

  /**
   * Record a protocol error and emit a hub event for UIs.
   * @param {object} params
   * @param {string} params.reason
   * @param {string|null} [params.received]
   * @param {string|null} [params.minimum]
   * @param {string} [params.source] - 'text' | 'binary' | other
   */
  reportProtocolError({ reason, received = null, minimum = null, source = 'text' } = {}) {
    if (!reason || typeof reason !== 'string') {
      return;
    }

    this._protocolError = {
      timestamp: Date.now(),
      received,
      minimum,
      reason,
      source
    };

    // Global event (no FOP)
    this.emit('protocol_error', this._protocolError);
  }

  /**
   * Clear the protocol error latch once we receive a valid frame.
   */
  clearProtocolError() {
    if (!this._protocolError) {
      return;
    }

    this._protocolError = null;
    this.emit('protocol_ok', { timestamp: Date.now() });
  }

  /**
   * Configure base directory for local assets written from OWLCMS ZIP payloads
   * @param {object} params
   * @param {string} params.localFilesDir - Absolute or relative path to base local directory
   */
  setLocalFilesDir({ localFilesDir } = {}) {
    if (localFilesDir && typeof localFilesDir === 'string') {
      this._localFilesDir = path.resolve(localFilesDir);
    }
  }

  /**
   * Get configured local files directory (defaults to ./local)
   * @returns {string}
   */
  getLocalFilesDir() {
    return this._localFilesDir || path.join(process.cwd(), 'local');
  }

  /**
   * Configure URL prefix for serving local assets (default /local)
   * @param {object} params
   * @param {string} params.prefix - URL path prefix such as '/static/local'
   */
  setLocalUrlPrefix({ prefix } = {}) {
    if (prefix && typeof prefix === 'string') {
      this._localUrlPrefix = prefix;
    }
  }

  /**
   * Get configured URL prefix for local assets (defaults to /local)
   * @returns {string}
   */
  getLocalUrlPrefix() {
    return this._localUrlPrefix || '/local';
  }

  /**
   * Set callback for requesting resources from OWLCMS
   * Called by websocket-server during initialization to inject requestResources
   * @param {Function} callback - Function that sends resource request to OWLCMS
   */
  setRequestResourcesCallback(callback) {
    this._requestResourcesCallback = callback;
    if (callback && this._hasActivePendingResources()) this._ensureResourceRetryLoop();
  }

  /**
   * Request resources from OWLCMS and register them for retry until fulfilled.
   * This is the non-blocking path used by startup/preload callers; plugin
   * rendering uses requestPluginPreconditions() when it must wait for delivery.
   * @param {Array<string>} resources
   * @param {object} [options] - Optional transport metadata for logs/428 reason
   * @returns {boolean} true if the request was sent on the active connection
   */
  requestResources(resources = [], options = {}) {
    if (!Array.isArray(resources) || resources.length === 0) return false;
    this._trackPendingResources(resources, options);
    if (!this._requestResourcesCallback) {
      logger.error('[Hub] Cannot request resources - callback not set');
      return false;
    }
    // A resource already requested is not asked for again: the retry loop re-requests it if it does not arrive.
    const toSend = options.refresh === true ? resources : resources.filter(r => !this._isRequestInFlight(r));
    if (toSend.length === 0) return true;
    const sent = this._requestResourcesCallback(toSend, options);
    if (sent) this._markRequested(toSend);
    return sent;
  }

  /**
   * Queue the base resources needed for a usable tracker session.
   *
   * OWLCMS already sends database/translations/flags once at socket startup.
   * We queue base resources here so that automatic startup frames can fulfill
   * them without us immediately duplicating the startup send. If a resource
   * still has not arrived after the normal retry delay, the pending-resource
   * loop sends the 428-style request.
   *
   * Optional plugin resources remain lazy and are requested through
   * ensurePluginPreconditions() when a plugin declares them.
   * @returns {boolean} true if resources were queued, false if everything is ready
   */
  requestStartupResources() {
    const missing = this.getMissingPreconditions();
    if (missing.length === 0) return false;
    this._trackPendingResources(missing, {
      message: 'Precondition Required: Startup resources needed',
      reason: 'startup_preconditions',
      logLabel: 'startup resources'
    });
    // OWLCMS sends them on every new connection: count that as the request, so the start latch does not ask again
    this._markRequested(missing);
    return true;
  }

  /**
   * Start latch: the tracker cannot run until the database and the translations have arrived.
   *
   * Called when answering an OWLCMS message. The first answer asks for the missing startup resources (428); later
   * answers do not ask again while the request is outstanding (202 waiting), so OWLCMS sends each resource once. The
   * retry loop asks again if a resource does not arrive.
   *
   * @returns {{ready: boolean, request: string[], waitingFor: string[]}} request: resources to ask for in this answer
   */
  startupLatch() {
    const waitingFor = this.getMissingPreconditions();
    if (waitingFor.length === 0) {
      return { ready: true, request: [], waitingFor };
    }
    const request = waitingFor.filter(r => !this._isRequestInFlight(r));
    this._markRequested(request);
    return { ready: false, request, waitingFor };
  }

  /**
   * Wait for database to be ready (handles JSON, binary, or empty+binary sequences)
   * Returns immediately if database exists and is not loading
   * Otherwise waits for 'database:ready' event
   * @param {number} timeoutMs - Maximum time to wait (default 10000ms)
   * @returns {Promise<object>} The database state
   */
  async waitForDatabase(timeoutMs = 10000) {
    // Already ready?
    if (this.databaseState && !this.isLoadingDatabase) {
      return this.databaseState;
    }

    // Not ready - wait for signal
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.removeListener('database:ready', onReady);
        reject(new Error(`Database not ready after ${timeoutMs}ms`));
      }, timeoutMs);

      const onReady = () => {
        clearTimeout(timeout);
        resolve(this.databaseState);
      };

      this.once('database:ready', onReady);
    });
  }

  /**
   * Main handler for OWLCMS WebSocket messages
   * @param {Object} params - The message payload
   * @param {string} messageType - The WebSocket message type: 'update', 'timer', 'decision'
   */
  handleOwlcmsMessage(params, messageType = 'update') {
    this.metrics.messagesReceived++;
    
    try {
      // Check if database is currently being loaded
      if (this.isLoadingDatabase) {
        logger.log('[Hub] Database load in progress, deferring update');
        return { accepted: false, reason: 'database_loading', retry: true };
      }
      
      // Extract FOP name early so we can process the update even if we need database
      const fopName = params.fop || params.fopName || 'A';
      this._hasConfirmedFops = true;
      
      // Normalize payload (parse JSON strings, ensure arrays)
      const normalizedParams = this._sanitizeInboundPayload(params);

      // Jury and review-vote messages (OWLCMS 69) only carry jury information: their type goes in juryEventType and
      // their copy of the referee decision fields is dropped, so decisionEventType keeps the last referee decision
      // (FULL_DECISION etc.) for plugins such as Celebrations and OBS.
      const juryEventType = messageType === 'decision' && JURY_EVENT_TYPES.has(normalizedParams.decisionEventType)
        ? normalizedParams.decisionEventType
        : null;
      if (juryEventType) {
        for (const field of LEGACY_DECISION_FIELDS) {
          delete normalizedParams[field];
        }
        normalizedParams.juryEventType = juryEventType;
      }

      // Store/merge the update data regardless of database state
      // This ensures we have current athlete, timer, etc. even while waiting for database
      // Use the actual messageType to determine if this is timer/decision (not the field contents!)
      // UPDATE messages can have timer/decision fields like athleteTimerEventType="SetTime", decisionEventType="RESET"
      // but those should NOT prevent lastDataUpdate from being updated.
      const isTimerOrDecision = messageType === 'timer' || messageType === 'decision';
      const now = Date.now();
      const prevDataUpdate = this.fopUpdates[fopName]?.lastDataUpdate || now;
      const existingState = this.fopUpdates[fopName] || {};

      // Debug: Check currentAthleteKey in incoming update
      const oldKey = existingState.currentAthleteKey;
      const newKey = normalizedParams.currentAthleteKey;
      logger.debug(`[Hub] currentAthleteKey transition for FOP ${fopName}: ${oldKey} -> ${newKey} (exists in update: ${normalizedParams.hasOwnProperty('currentAthleteKey')})`);
      
      // Build merged state based on message type
      // For UPDATE messages: use new data as base, only preserve timer/decision state if not in this message
      // For TIMER/DECISION messages: preserve existing state, only update timer/decision fields
      let mergedState;
      
      if (isTimerOrDecision) {
        // Timer/decision: preserve existing state, only update timer/decision fields
        mergedState = {
          ...existingState,
          ...normalizedParams,
          lastUpdate: now,
          lastDataUpdate: prevDataUpdate,  // Don't update lastDataUpdate for timer/decision
          fop: fopName
        };
      } else {
        // UPDATE message: start fresh with new data
        // Only preserve timer fields if they're not in this update (timer state is sent separately)
        const timerFields = ['athleteTimerEventType', 'athleteMillisRemaining', 'athleteStartTimeMillis', 
                           'athleteInitialWarningMillis', 'athleteFinalWarningMillis',
                           'breakTimerEventType', 'breakMillisRemaining', 'breakStartTimeMillis', 'timeAllowed'];
        const decisionFields = [
          'decisionEventType',
          'd1',
          'd2',
          'd3',
          'decisionsVisible',
          'down',
          'juryEventType',
          'decisionState',
          'adjudicationDecision',
          'adjudicationDecisionReceivedAt'
        ];
        
        // Start with incoming data as the base (this ensures missing fields become undefined/null)
        mergedState = {
          ...normalizedParams,
          lastUpdate: now,
          lastDataUpdate: now,
          fop: fopName
        };
        
        // Preserve timer state if not in this update
        for (const field of timerFields) {
          if (!(field in normalizedParams) && (field in existingState)) {
            mergedState[field] = existingState[field];
          }
        }
        
        // Preserve decision state if not in this update  
        for (const field of decisionFields) {
          if (!(field in normalizedParams) && (field in existingState)) {
            mergedState[field] = existingState[field];
          }
        }
      }

      // Suppress redundant StopTime events. OWLCMS sends a defensive stop on
      // down signal even if the timekeeper already stopped the clock. The first
      // stop captures the authoritative remaining value; the redundant one carries
      // a fabricated athleteStartTimeMillis that would corrupt the snapshot math.
      // We only suppress when athleteMillisRemaining is identical — a SetTime reset
      // carries a different athleteTimerEventType, and a corrective StopTime carries
      // a different remaining value, so both pass through correctly.
      if (messageType === 'timer'
          && normalizedParams.athleteTimerEventType === 'StopTime'
          && existingState?.athleteTimerEventType === 'StopTime'
          && parseOptionalMillis(normalizedParams.athleteMillisRemaining) === parseOptionalMillis(existingState.athleteMillisRemaining)) {
        logger.debug(`[Hub] Ignoring redundant StopTime for FOP ${fopName} (already stopped)`);
        return { accepted: true, suppressed: 'duplicate_stop' };
      }

      mergeDecisionStateAndAdjudication(mergedState, normalizedParams, existingState, now);
      trackDecisionLift(mergedState, existingState, messageType);
      trackLastDecision(mergedState, normalizedParams, existingState, messageType);
      trackInitialJury(mergedState, normalizedParams, existingState, messageType);
      preserveAthleteTimerUnlessExplicit(mergedState, normalizedParams, existingState, messageType);
      clearStaleDecisionForExplicitAthleteTimer(mergedState, normalizedParams, messageType);
      clearStaleDecisionForCurrentAthleteUpdate(mergedState, normalizedParams, messageType);
      updateAthleteTimerDisplayReadiness(mergedState, normalizedParams, existingState, messageType);
      snapshotStoppedAthleteTimerIfNeeded(mergedState, normalizedParams, existingState, now, messageType);
      clearNonRunningAthleteStartTime(mergedState, normalizedParams, messageType);
      trackStoppedClock(mergedState, normalizedParams, existingState, messageType);
      restoreBreakStartTimeIfNeeded(mergedState, existingState, now);
      updateBreakEndTime(mergedState, normalizedParams, existingState, now, messageType);
      this._applyAthleteWarningFallbacks(mergedState);
      
      this.fopUpdates[fopName] = mergedState;

      // Cache invalidation signal for plugin helpers
      this._incrementFopVersion(fopName);

      // Rebuild derived state (session maps, ordered lists, etc.)
      this._rebuildDerivedState(fopName);

      // Use sessionAthletes payloads to keep database cache fresh
      this._mergeSessionAthletesIntoDatabase(fopName);

      // Update per-FOP scoreboard decision-block state (20 s hold, deliberation, verdict)
      const block = this._getOrCreateDecisionBlock(fopName);
      updateDecisionBlockState(block, {
        messageType,
        normalizedParams,
        mergedState,
        juryEventType,
        resolveAthlete: (athleteKey, fallbackName) =>
          this._resolveDecisionBlockAthlete(fopName, athleteKey, fallbackName, mergedState),
        now
      });
      const decisionBlock = snapshotDecisionBlock(block, now);
      mergedState.decisionBlock = decisionBlock;
      mergedState.currentAthleteAgeGroups = this._resolveAthleteAgeGroups(mergedState.currentAthleteKey, mergedState);
      
      // Update session status tracking
      this.updateSessionStatus(fopName, normalizedParams);
      
      // Also update legacy state for backward compatibility
      const competitionState = this.parseOwlcmsUpdate(normalizedParams);
      this.state = {
        ...this.state,
        ...competitionState,
        lastUpdate: Date.now()
      };
      
      // Emit distinct event types based on messageType (timer, decision, update)
      // Timer events send minimal payload but include computed displayMode for full context
      if (messageType === 'timer') {
        // Use shared helpers to extract timer state with full FOP context
        const { timer: athleteTimer, breakTimer } = extractTimers(mergedState);
        const decision = extractDecisionState(mergedState);
        const { displayMode } = computeDisplayMode(athleteTimer, breakTimer, decision);
        const timerEventType = normalizedParams.athleteTimerEventType
          || normalizedParams.breakTimerEventType
          || 'timer';
        
        const timerPayload = {
          state: athleteTimer.state,
          timeRemaining: athleteTimer.timeRemaining,
          startTime: parseInt(normalizedParams.athleteStartTimeMillis || 0),
          duration: athleteTimer.duration,
          initialWarningMillis: athleteTimer.initialWarningMillis,
          finalWarningMillis: athleteTimer.finalWarningMillis,
          visible: athleteTimer.visible,
          breakState: breakTimer.state,
          breakRemaining: breakTimer.timeRemaining,
          breakVisible: breakTimer.visible
        };
        // Event-level tracking trimmed to reduce log noise: only log when a timer
        // actually starts or stops. Set/tick events and the per-event debug line are silenced.
        if (timerEventType === 'StartTime') {
          logger.info(`[Hub] Timer started ${fopName}`);
        } else if (timerEventType === 'StopTime') {
          const serverLocalTime = normalizedParams.serverLocalTime ? `, serverLocalTime=${normalizedParams.serverLocalTime}` : '';
          logger.info(`[Hub] Timer Stopped ${fopName} at ${formatTimerMillis(timerPayload.timeRemaining)} (${timerPayload.timeRemaining}ms remaining${serverLocalTime})`);
        }
        // logger.info(`[Hub] Timer ${fopName}: ${timerEventType}`);
        // logger.debug(`[Hub] Emitting timer event for FOP ${fopName}: state=${athleteTimer.state}, displayMode=${displayMode}, remaining=${timerPayload.timeRemaining}ms`);
        this.broadcast({ type: 'timer', fop: fopName, data: mergedState, timer: timerPayload, breakTimer, displayMode, decisionBlock, timestamp: Date.now() });
        this.emit('timer', { fop: fopName, data: mergedState, timer: timerPayload, breakTimer, displayMode, decisionBlock, timestamp: Date.now() });
      }
      // Decision events send minimal payload but include computed displayMode for full context
      else if (messageType === 'decision') {
        // Use shared helpers to extract state with full FOP context
        const { timer: athleteTimer, breakTimer } = extractTimers(mergedState);
        const decision = extractDecisionState(mergedState);
        const { displayMode } = computeDisplayMode(athleteTimer, breakTimer, decision);
        const decisionEventType = normalizedParams.decisionEventType || 'decision';
        
        // Use extracted decision state (has ref1/ref2/ref3 mapped to 'good'/'bad'/null)
        // Jury and review-vote messages are announced with their own type (never as a repeated referee decision).
        const decisionPayload = {
          type: juryEventType || decision.type,
          ref1: decision.ref1,
          ref2: decision.ref2,
          ref3: decision.ref3,
          visible: decision.visible,
          down: decision.down,
          isSingleReferee: decision.isSingleReferee,
          athleteName: normalizedParams.fullName || null,
          attemptNumber: normalizedParams.attemptNumber || null,
          juryDecision: normalizedParams.juryDecision || null,
          juryReversal: normalizedParams.juryReversal || null,
          juryReasonCode: normalizedParams.juryReasonCode || null,
          waitForAnnouncer: normalizedParams.waitForAnnouncer || null,
          recordKind: normalizedParams.recordKind || null,
          recordMessage: normalizedParams.recordMessage || null,
          actualLift: normalizedParams.actualLift || null,
          athleteFull: normalizedParams.athleteFull || null,
          athleteAbbreviated: normalizedParams.athleteAbbreviated || null,
          decisionState: decision.decisionState,
          adjudicationDecision: normalizedParams.adjudicationDecision || null
        };
        // Log only the meaningful FULL_DECISION (not the down signal or initial phase).
        if (decisionEventType === 'FULL_DECISION') {
          logger.info(`[Hub] Decision ${fopName}: ${decisionPayload.type} ref1=${decisionPayload.ref1} ref2=${decisionPayload.ref2} ref3=${decisionPayload.ref3}`);
        }
        // logger.info(`[Hub] Decision ${fopName}: ${decisionEventType}`);
        this.broadcast({ type: 'decision', fop: fopName, data: mergedState, decision: decisionPayload, displayMode, decisionBlock, timestamp: Date.now() });
        this.emit('decision', { fop: fopName, data: mergedState, decision: decisionPayload, displayMode, decisionBlock, timestamp: Date.now() });
      }
      // Regular updates broadcast fop_update with full data
      else {
        // Event-level tracking trimmed to reduce log noise: per-update events are
        // silenced so the logs focus on scoreboard watcher counts.
        // if (shouldLogCompetitionUpdate(normalizedParams)) {
        //   logger.info(`[Hub] Update ${fopName}: ${normalizedParams.uiEvent}`);
        // }
        this.broadcast({
          type: 'fop_update',
          fop: fopName,
          data: mergedState,
          timestamp: Date.now()
        });
        this.emit('fop_update', {
          fop: fopName,
          data: mergedState,
          timestamp: Date.now()
        });
      }
      
      // Check if we have initialized database state
      if (!this.databaseState || !this.databaseState.athletes || this.databaseState.athletes.length === 0) {
        // Only request database at this point - translations/flags will arrive via OWLCMS startup callback
        logger.log(`[Hub] Database not yet received, requesting from OWLCMS (update was still processed)`);
        this.databaseRequested = Date.now();
        // Track here so the retry loop owns the database too, independent of the
        // transport layer later calling getMissingPreconditions().
        this._trackPendingResources(['database']);
        return { 
          accepted: false, 
          needsData: true, 
          reason: 'missing_database',
          missing: ['database']
        };
      }
      
      // Database is present - OWLCMS has already sent translations_zip and flags_zip via startup callback
      // Don't request them again unless explicitly missing from binary handler
      
      // DISABLED: SwitchGroup refresh - causes issues with category display
      // Request fresh database on SwitchGroup events (new group = new athletes)
      // if (params.uiEvent === 'SwitchGroup') {
      //   logger.log('[Hub] SwitchGroup event detected, requesting fresh database from OWLCMS (update was still processed)');
      //   this.databaseRequested = Date.now();
      //   return { accepted: false, needsData: true, reason: 'switch_group_refresh' };
      // }

      const eventType = normalizedParams.uiEvent 
        || normalizedParams.decisionEventType 
        || normalizedParams.athleteTimerEventType 
        || normalizedParams.breakTimerEventType 
        || 'unknown';
      logger.debug(`[Hub] Update processed: ${eventType} for FOP ${fopName}`);
      return { accepted: true };

    } catch (error) {
      logger.error('[Hub] Error processing OWLCMS update:', error);
      return { accepted: false, reason: 'processing_error', error: error.message };
    }
  }

  /**
   * Handler for full competition database from OWLCMS
   */
  handleFullCompetitionData(params) {
    this.metrics.messagesReceived++;
    
    const hadDatabase = this.databaseState && this.databaseState.athletes && this.databaseState.athletes.length > 0;
    
    try {
      const incomingChecksum = params?.databaseChecksum || params?.checksum || null;
      if (incomingChecksum && this.lastDatabaseChecksum && incomingChecksum === this.lastDatabaseChecksum) {
        logger.log(`[Hub] Database checksum ${incomingChecksum} matches current state, skipping reload`);
        this.databaseRequested = 0;
        this.lastDatabaseLoad = Date.now();
        this.emit('database:received', { cached: true });
        return { accepted: true, reason: 'duplicate_checksum', cached: true };
      }
      
      // Check if already loading to prevent concurrent loads
      if (this.isLoadingDatabase) {
        const timeSinceStart = Date.now() - this.isLoadingDatabase;
        logger.log(`[Hub] Database load already in progress (${Math.round(timeSinceStart / 1000)}s), rejecting duplicate`);
        return { accepted: false, reason: 'already_loading' };
      }
      
      if (!incomingChecksum) {
        const timeSinceLastLoad = Date.now() - this.lastDatabaseLoad;
        if (this.lastDatabaseLoad > 0 && timeSinceLastLoad < 2000) {
          logger.log(`[Hub] Database was loaded ${Math.round(timeSinceLastLoad)}ms ago (no checksum provided), accepting but skipping duplicate load`);
          this.emit('database:received', { cached: true });
          return { accepted: true, reason: 'duplicate_skipped', cached: true };
        }
      }

      // Set loading latch with timestamp
      this.isLoadingDatabase = Date.now();
      logger.log('[Hub] Processing full competition data');
      
      // Parse the full competition state
      const fullState = this.parseFullCompetitionData(params);
      
      // Validate that we got meaningful data
      if (!fullState || typeof fullState !== 'object') {
        logger.error('[Hub] Failed to parse competition data - result is not an object');
        return { accepted: false, reason: 'invalid_data_structure' };
      }
      
      // Check if we have at least competition info or athletes
      const hasCompetitionInfo = fullState.competition && typeof fullState.competition === 'object';
      const hasAthletes = Array.isArray(fullState.athletes) && fullState.athletes.length > 0;
      
      if (!hasCompetitionInfo && !hasAthletes) {
        logger.error('[Hub] Failed to parse competition data - no valid competition info or athletes found');
        logger.error('[Hub] Parsed result:', JSON.stringify(fullState).substring(0, 200));
        return { accepted: false, reason: 'no_valid_data_parsed' };
      }

      if (hasCompetitionInfo || hasAthletes) {
        this._hasConfirmedFops = true;
      }
      
      // Store in databaseState (raw competition data)
      this.databaseState = {
        ...fullState,
        lastUpdate: Date.now(),
        initialized: true,
        databaseChecksum: incomingChecksum || fullState?.databaseChecksum || null
      };

      // Rebuild database athlete index for fast lookup by key
      this._reindexDatabaseAthletes();

      // Cache invalidation: database updates can affect all scoreboards.
      // Bump all known FOP versions (or default 'A' if none yet).
      const knownFops = Object.keys(this.fopUpdates);
      if (knownFops.length > 0) {
        for (const fopName of knownFops) {
          this._incrementFopVersion(fopName);
        }
      } else {
        this._incrementFopVersion('A');
      }
      
      // Also update legacy state for backward compatibility
      this.state = this.databaseState;

      // Broadcast complete state to browsers
      this.broadcast({
        type: 'competition_initialized',
        payload: this.state,
        timestamp: Date.now()
      });
      
      // Also emit as EventEmitter for consumers using .on()
      this.emit('competition_initialized', {
        payload: this.state,
        timestamp: Date.now()
      });

      logger.log(`[Hub] Full competition data loaded: ${this.databaseState.competition?.name || 'unknown competition'}`);
      logger.log(`[Hub] Athletes loaded: ${this.databaseState.athletes?.length || 0}`);
      logger.log(`[Hub] TopN settings: mensTeamSize=${this.databaseState.competition?.mensTeamSize}, womensTeamSize=${this.databaseState.competition?.womensTeamSize}`);
      
      // Log when database is received for the first time vs updated
      if (!hadDatabase) {
        logger.log(`[Hub] ✅ DATABASE INITIALIZED - Competition: ${this.databaseState.competition?.name || 'unknown'}, ${this.databaseState.athletes?.length || 0} athletes`);
      } else {
        logger.log(`[Hub] ✅ DATABASE UPDATED - Competition: ${this.databaseState.competition?.name || 'unknown'}, ${this.databaseState.athletes?.length || 0} athletes`);
      }
      
      // Release loading latch and record successful load time
      this.isLoadingDatabase = false;
      this.lastDatabaseLoad = Date.now();
      this.databaseRequested = 0; // Reset request flag since database has arrived
      this.lastDatabaseChecksum = this.databaseState.databaseChecksum;
      this._fulfillResource('database');
      
      // ✅ Signal all waiters that database is ready (handles JSON, binary, and empty+binary paths)
      this.emit('database:ready');
      this.emit('database:received', { cached: false });
      
      // Check if hub is now fully ready (database + translations)
      if (this.isReady()) {
        logger.log('[Hub] ✅ HUB READY - Database and translations loaded');
        this.emit('hub:ready');
        
        
        // Also emit hub_ready_broadcast event for EventEmitter consumers
        this.emit('hub_ready_broadcast', {
          message: 'Hub ready - database and translations loaded',
          timestamp: Date.now()
        });
        // Broadcast to all connected browsers via SSE
        this.broadcast({
          type: 'hub_ready',
          message: 'Hub ready - database and translations loaded',
          timestamp: Date.now()
        });
      }

      this.isLoadingDatabase = false;
      
      return { accepted: true };

    } catch (error) {
      logger.error('[Hub] Error processing full competition data:', error);
      this.isLoadingDatabase = false;
      return { accepted: false, reason: 'processing_error', error: error.message };
    }
  }

  /**
   * Parse OWLCMS form parameters into browser-friendly format
   */
  parseOwlcmsUpdate(params) {
    const result = {};

    // Competition info
    if (params.competitionName) {
      result.competition = {
        name: params.competitionName,
        fop: params.fop,
        state: params.fopState,
        currentSession: params.sessionName || 'A'
      };
    }

    // Current athlete and attempt
    if (params.fullName) {
      result.currentAttempt = {
        athleteName: params.fullName,
        teamName: params.teamName,
        startNumber: params.startNumber ? parseInt(params.startNumber) : null,
        categoryName: params.categoryName,
        attempt: params.attempt,
        attemptNumber: params.attemptNumber ? parseInt(params.attemptNumber) : null,
        weight: params.weight ? parseInt(params.weight) : null,
        timeAllowed: params.timeAllowed ? parseInt(params.timeAllowed) : null
      };
    }

    // Timer state (from embedded timer info)
    const timerState = this.parseTimerState(params);
    if (timerState) {
      result.timer = timerState;
    }

    // Athletes data (nested objects from OWLCMS WebSocket)
    if (params.sessionAthletes && typeof params.sessionAthletes === 'object') {
      result.athletes = params.sessionAthletes;
    }

    if (params.liftingOrderAthletes && typeof params.liftingOrderAthletes === 'object') {
      result.liftingOrder = params.liftingOrderAthletes;
    }

    // Always set leaders field (either from params or empty array)
    result.leaders = (params.leaders && typeof params.leaders === 'object') ? params.leaders : [];

    // Break/ceremony state - pass through values as-is (missing fields become undefined)
    // The merge logic in handleUpdate() now handles stale data by starting fresh for UPDATE messages
    if (params.break === 'true') {
      result.isBreak = true;
      result.breakType = params.breakType;
      result.ceremonyType = params.ceremonyType;
    } else {
      result.isBreak = false;
      result.breakType = null;
      result.ceremonyType = null;
    }

    // Display settings
    result.displaySettings = {
      showLiftRanks: params.showLiftRanks === 'true',
      showTotalRank: params.showTotalRank === 'true',
      showSinclair: params.showSinclair === 'true',
      showSinclairRank: params.showSinclairRank === 'true',
      wideTeamNames: params.wideTeamNames === 'true',
      sinclairMeet: params.sinclairMeet === 'true',
      mode: params.mode
    };

    // Session info
    if (params.sessionName) {
      result.sessionInfo = {
        name: params.sessionName,
        description: params.sessionDescription,
        info: params.sessionInfo,
        liftsDone: params.liftsDone
      };
    }

    // Records info
    if (params.recordKind && params.recordKind !== 'none') {
      result.records = {
        kind: params.recordKind,
        message: params.recordMessage,
        records: params.records
      };
    }

    return result;
  }

  /**
   * Parse timer state from OWLCMS parameters
   */
  parseTimerState(params) {
    // OWLCMS includes timer info in the main update
    // Look for timer-related parameters
    if (params.timeAllowed && params.timeRemaining !== undefined) {
      const duration = parseInt(params.timeAllowed);
      const legacy = deriveLegacyAthleteWarningThresholds(duration);
      return {
        state: params.timeRemaining > 0 ? 'running' : 'stopped',
        timeAllowed: duration,
        timeRemaining: parseInt(params.timeRemaining || 0),
        initialWarningMillis: parseOptionalMillis(params.athleteInitialWarningMillis) ?? legacy.athleteInitialWarningMillis,
        finalWarningMillis: parseOptionalMillis(params.athleteFinalWarningMillis) ?? legacy.athleteFinalWarningMillis,
        indefinite: params.indefinite === 'true'
      };
    }
    
    // Default timer state
    return {
      state: 'stopped',
      timeAllowed: 60000,
      timeRemaining: 0,
      initialWarningMillis: -1,
      finalWarningMillis: 30000,
      indefinite: false
    };
  }

  _applyAthleteWarningFallbacks(state) {
    if (!state) {
      return;
    }

    const explicitInitial = parseOptionalMillis(state.athleteInitialWarningMillis);
    const explicitFinal = parseOptionalMillis(state.athleteFinalWarningMillis);

    let duration = parseOptionalMillis(state.timeAllowed);
    if (duration === null && (state.athleteTimerEventType === 'SetTime' || state.athleteTimerEventType === 'StartTime')) {
      duration = parseOptionalMillis(state.athleteMillisRemaining);
    }

    const legacy = deriveLegacyAthleteWarningThresholds(duration);

    state.athleteInitialWarningMillis = explicitInitial ?? legacy.athleteInitialWarningMillis;
    state.athleteFinalWarningMillis = explicitFinal ?? legacy.athleteFinalWarningMillis;
  }

  /**
   * Handle config upload from OWLCMS
   */
  handleConfig(configData) {
    logger.log('[Hub] Received config from OWLCMS');
    this.hasConfig = true;
    
    // Initial state setup
    if (!this.state) {
      this.state = {
        competition: { name: 'Loading...', fop: 'A', state: 'INACTIVE' },
        athletes: [],
        liftingOrder: [],
        currentAttempt: null,
        timer: { state: 'stopped', timeAllowed: 60000, timeRemaining: 0 },
        lastUpdate: Date.now()
      };
    }

    return { accepted: true };
  }

  /**
   * Subscribe to state changes (for SSE clients)
   */
  subscribe(callback) {
    this.subscribers.add(callback);
    this.metrics.activeClients++;

    // Send current state if available
    if (this.state) {
      callback({
        type: 'init',
        payload: this.state,
        timestamp: Date.now()
      });
    } else {
      callback({
        type: 'waiting',
        message: 'Waiting for competition data from OWLCMS...',
        timestamp: Date.now()
      });
    }

    // Return unsubscribe function
    return () => {
      this.subscribers.delete(callback);
      this.metrics.activeClients--;
    };
  }

  /**
   * Broadcast message to all subscribers (with selective debouncing per FOP and event type)
   */
  broadcast(message) {
    // Debounce only identical low-value bursts for the same FOP.
    // Decision messages are sparse and semantically important, so they always go through.
    const { fopName, eventType, debounceKey } = buildBroadcastDebounceKey(message);
    const now = Date.now();

    if (shouldDebounceBroadcast(message)) {
      const lastBroadcast = this.lastBroadcastTime[debounceKey] || 0;
      const timeSinceLastBroadcast = now - lastBroadcast;

      // Skip broadcast if same event type for same FOP occurred too recently
      if (timeSinceLastBroadcast < this.broadcastDebounceMs) {
        logger.debug(`[Hub] Debouncing ${eventType} for ${fopName} (${timeSinceLastBroadcast}ms since last)`);
        return;
      }

      this.lastBroadcastTime[debounceKey] = now;
    }

    this.metrics.messagesBroadcast++;
    
    for (const callback of this.subscribers) {
      try {
        callback(message);
      } catch (error) {
        logger.error('[Hub] Error broadcasting to subscriber:', error);
        this.subscribers.delete(callback);
        this.metrics.activeClients--;
      }
    }
  }

  /**
   * Get hub metrics
   */
  getMetrics() {
    return { ...this.metrics };
  }

  /**
   * Get current state (legacy - returns combined state)
   */
  getState() {
    return this.state;
  }
  
  /**
   * Check if hub is fully ready for basic operations
   * Returns true when database and translations are loaded
   * This is the minimum required state for scoreboards to function
   */
  isReady() {
    // Database is ready if we have a valid database structure (competition info or athletes array)
    // A competition with 0 athletes is still valid and ready
    const hasDatabase = !!(this.databaseState && (
      this.databaseState.competition || 
      Array.isArray(this.databaseState.athletes)
    ));
    const hasTranslations = this.translationsReady;
    return hasDatabase && hasTranslations;
  }

  /**
   * Get the full database state (raw athlete data)
   */
  getDatabaseState() {
    return this.databaseState;
  }

  /**
   * Get current local assets URL prefix (default: '/local').
   */
  getLocalUrlPrefix() {
    return this._localUrlPrefix;
  }

  /**
   * Configure the local assets URL prefix.
   */
  setLocalUrlPrefix({ prefix = '/local' } = {}) {
    this._localUrlPrefix = prefix;
  }

  /**
   * Optional directory where OWLCMS-delivered ZIP resources are written.
   */
  getLocalFilesDir() {
    return this._localFilesDir;
  }

  setLocalFilesDir({ localFilesDir = null } = {}) {
    this._localFilesDir = localFilesDir;
  }
  
  /**
   * Check which preconditions are missing
   * @returns {string[]} Array of missing precondition names: 'database', 'translations', 'flags', 'pictures'
   * 
   * Precondition Details:
   * - 'database': Full competition data (athletes, categories, FOPs) via type="database" message
   * - 'translations': All 26 locale translation maps (~1MB uncompressed, 400KB gzipped)
   *   * Format: type="translations" with payload { "en": {...}, "fr": {...}, ... }
   *   * OWLCMS can send as JSON text message OR as binary frame with ZIP payload
   *   * If using ZIP: Send as binary frame with [type_length:4] ["translations_zip"] [ZIP buffer]
   *   * ZIP should contain single file "translations.json" with all 26 locales
   * - 'flags_zip': Country/team flag images as binary ZIP frames (optional, per-plugin)
   * - 'logos_zip': Team/federation logos as binary ZIP frames (optional, per-plugin)
   * - 'pictures_zip': Athlete/team pictures as binary ZIP frames (optional, per-plugin)
   * 
   * Base preconditions (database, translations) are always checked.
   * Optional preconditions (flags, logos, pictures) are only requested when a plugin needs them.
   */
  getMissingPreconditions() {
    const missing = [];
    
    // Check database - ALWAYS required
    if (!this.databaseState || !this.databaseState.athletes || this.databaseState.athletes.length === 0) {
      missing.push('database');
    }
    
    // Check translations - ALWAYS required
    if (!this.translationsReady) {
      missing.push('translations_zip');
      logger.log(`[Hub] 🔄 Queueing translations_zip precondition`);
    }

    if (missing.length > 0) {
      this._trackPendingResources(missing);
    }
    
    // NOTE: flags_zip, logos_zip, pictures_zip are NOT checked here anymore
    // They are requested on-demand when a plugin that needs them is triggered
    // See: requestPluginPreconditions() and checkPluginPreconditions()
    
    return missing;
  }

  /**
   * Check if specific plugin preconditions are met
   * Called by plugin helpers to verify their required resources are loaded
   * @param {Array<string>} requires - Array of required resource types (e.g., ['flags_zip', 'logos_zip'])
   * @returns {Array<string>} Array of missing resource types
   */
  checkPluginPreconditions(requires = []) {
    const missing = [];
    
    for (const resource of requires) {
      switch (resource) {
        case 'flags_zip':
          if (!this.flagsLoaded) missing.push('flags_zip');
          break;
        case 'logos_zip':
          if (!this.logosLoaded) missing.push('logos_zip');
          break;
        case 'pictures_zip':
          if (!this.picturesLoaded) missing.push('pictures_zip');
          break;
        case 'gamx_zip':
          // Pulled once and cached: only re-requested after a flush resets gamxLoaded
          if (!this.gamxLoaded) missing.push('gamx_zip');
          break;
        // database and translations_zip are handled by getMissingPreconditions()
      }
    }
    
    return missing;
  }

  /**
   * Request missing plugin preconditions from OWLCMS and wait for them to load
   * Sends a JSON message over WebSocket to trigger resource download
   * Returns a Promise that resolves when all requested resources are loaded (or timeout)
   * @param {Array<string>} missing - Array of missing resource types to request
   * @param {number} timeoutMs - Timeout in milliseconds (default: 30000)
   * @returns {Promise<boolean>} true if all resources loaded, false on timeout
   */
  async requestPluginPreconditions(missing = [], timeoutMs = 30000) {
    if (missing.length === 0) return true;
    
    logger.log(`[Hub] 📦 Plugin requesting resources: ${missing.join(', ')}`);
    
    if (!this._requestResourcesCallback) {
      logger.error('[Hub] Cannot request resources - callback not set');
      return false;
    }
    
    // Map resource types to their corresponding loaded events
    // Event names use underscores (flags_loaded, logos_loaded, pictures_loaded)
    const resourceToEvent = {
      'flags_zip': 'flags_loaded',
      'logos_zip': 'logos_loaded',
      'pictures_zip': 'pictures_loaded',
      'gamx_zip': 'gamx_loaded'
    };
    
    // Track which events we're waiting for
    const pendingEvents = missing
      .map(r => resourceToEvent[r])
      .filter(e => e); // Only track known resource types
    
    if (pendingEvents.length === 0) {
      // No known resource events to wait for
      return this.requestResources(missing);
    }
    
    // Create promise that resolves when all resources are loaded
    // Use 'on' instead of 'once' because multiple concurrent callers may be waiting
    // for the same event. We clean up listeners after resolution or timeout.
    const remaining = new Set(pendingEvents);
    const listeners = new Map(); // eventName -> listener function
    let resolved = false;
    
    const cleanup = () => {
      for (const [eventName, listener] of listeners) {
        this.removeListener(eventName, listener);
      }
      listeners.clear();
    };
    
    const loadPromise = new Promise((resolve) => {
      const checkComplete = (eventName) => {
        if (resolved) return;
        remaining.delete(eventName);
        logger.debug(`[Hub] Resource loaded: ${eventName}, remaining: ${[...remaining].join(', ') || 'none'}`);
        if (remaining.size === 0) {
          resolved = true;
          cleanup();
          resolve(true);
        }
      };
      
      // Subscribe to each event
      pendingEvents.forEach(eventName => {
        const listener = () => checkComplete(eventName);
        listeners.set(eventName, listener);
        this.on(eventName, listener);
      });
      
      // Re-check after setting up listeners (race condition: resource may have loaded while we were setting up)
      const stillMissing = this.checkPluginPreconditions(missing);
      if (stillMissing.length === 0) {
        logger.info('[Hub] Resources loaded while setting up listeners - resolving immediately');
        resolved = true;
        cleanup();
        resolve(true);
        return;
      }
    });
    
    // Send the request
    this.requestResources(missing);
    
    // Race between load completion and timeout
    const timeoutPromise = new Promise((resolve) => {
      setTimeout(() => {
        if (!resolved) {
          logger.warn(`[Hub] Timeout waiting for resources after ${timeoutMs}ms`);
          resolved = true;
          cleanup();
        }
        resolve(false);
      }, timeoutMs);
    });
    
    return Promise.race([loadPromise, timeoutPromise]);
  }

  /**
   * Ensure plugin preconditions are met (blocking)
   * Checks if resources are loaded, requests them if missing, and waits for them to arrive.
   * Plugins can simply await this call and proceed - no need for manual event handling.
   * 
   * @param {Array<string>} requires - Array of required resource types (e.g., ['logos_zip', 'flags_zip'])
   * @param {number} timeoutMs - Timeout in milliseconds (default: 30000)
   * @returns {Promise<boolean>} true if all resources are available, false on timeout
   * 
   * @example
   * // In a plugin helper:
   * const ready = await competitionHub.ensurePluginPreconditions(['logos_zip']);
   * if (!ready) return { status: 'waiting', message: 'Resources timeout' };
   * // proceed with data processing - logos are guaranteed to be loaded
   */
  async ensurePluginPreconditions(requires = [], timeoutMs = 30000) {
    if (requires.length === 0) return true;
    
    // Check what's missing
    const missing = this.checkPluginPreconditions(requires);
    
    if (missing.length === 0) {
      // All resources already loaded
      return true;
    }
    
    // Request and wait for missing resources
    logger.info(`[Hub] Ensuring preconditions: ${requires.join(', ')} (missing: ${missing.join(', ')})`);
    return this.requestPluginPreconditions(missing, timeoutMs);
  }

  /**
   * Ask OWLCMS for fresh copies of resources and wait for them to arrive.
   *
   * Sends a single 428 with refresh:true, so OWLCMS rebuilds its cached archives
   * before answering; the database is always exported from current state.
   * Waits for the database and translations, which OWLCMS always sends. Archives
   * (flags, logos, pictures, GAMX) are waited for only when already loaded: OWLCMS
   * does not send empty archives, so waiting for one never received would always
   * time out. They are still requested.
   *
   * @param {Array<string>} resources - e.g. ['database', 'logos_zip', 'flags_zip']
   * @param {object} [options]
   * @param {number} [options.timeoutMs=10000] - Maximum time to wait
   * @returns {Promise<{sent: boolean, received: string[], timedOut: string[]}>}
   */
  async refreshResources(resources = ['database'], { timeoutMs = 10000 } = {}) {
    const requested = [...new Set(resources.filter(r => REFRESH_EVENTS[r]))];
    if (requested.length === 0) {
      return { sent: false, received: [], timedOut: [] };
    }

    const awaited = requested.filter(r => r === 'database' || r === 'translations_zip' || this._isResourceLoaded(r));
    const remaining = new Set(awaited);
    const received = [];
    const listeners = new Map();
    let finish;
    const done = new Promise(resolve => { finish = resolve; });

    for (const resource of awaited) {
      const listener = () => {
        if (!remaining.delete(resource)) return;
        received.push(resource);
        if (remaining.size === 0) finish();
      };
      listeners.set(resource, listener);
      this.on(REFRESH_EVENTS[resource], listener);
    }

    const startTime = Date.now();
    let sent = false;
    try {
      // Retry only while no OWLCMS connection is available; once sent, a single
      // refresh request is enough (each one makes OWLCMS rebuild its archives).
      while (!sent && Date.now() - startTime < timeoutMs) {
        sent = typeof this._requestResourcesCallback === 'function'
          && this._requestResourcesCallback(requested, {
            message: 'Precondition Required: Fresh resources requested',
            reason: 'resource_refresh',
            logLabel: 'resource refresh',
            refresh: true
          });
        if (!sent) {
          await new Promise(r => setTimeout(r, 500));
        }
      }

      if (sent && remaining.size > 0) {
        const waitMs = Math.max(0, timeoutMs - (Date.now() - startTime));
        let timer;
        await Promise.race([
          done,
          new Promise(resolve => { timer = setTimeout(resolve, waitMs); })
        ]);
        clearTimeout(timer);
      }
    } finally {
      for (const [resource, listener] of listeners) {
        this.removeListener(REFRESH_EVENTS[resource], listener);
      }
    }

    const timedOut = [...remaining];
    if (!sent) {
      logger.warn(`[Hub] Resource refresh not sent (no OWLCMS connection): ${requested.join(', ')}`);
    } else if (timedOut.length > 0) {
      logger.warn(`[Hub] Resource refresh timed out after ${timeoutMs}ms waiting for: ${timedOut.join(', ')}`);
    } else {
      logger.info(`[Hub] Resource refresh complete: ${requested.join(', ')}`);
    }
    return { sent, received, timedOut };
  }

  /**
   * Refresh everything the tracker currently holds: database, translations and flags,
   * plus logos, pictures and GAMX tables when they have been loaded.
   * Keeps the OWLCMS connection open (unlike closeConnection()).
   *
   * @param {object} [options]
   * @param {number} [options.timeoutMs=10000] - Maximum time to wait
   * @returns {Promise<{sent: boolean, received: string[], timedOut: string[]}>}
   */
  async requestFullRefresh({ timeoutMs = 10000 } = {}) {
    const resources = ['database', 'translations_zip', 'flags_zip'];
    if (this.logosLoaded) resources.push('logos_zip');
    if (this.picturesLoaded) resources.push('pictures_zip');
    if (this.gamxLoaded) resources.push('gamx_zip');
    return this.refreshResources(resources, { timeoutMs });
  }

  _isResourceLoaded(resource) {
    switch (resource) {
      case 'database':
        return Boolean(this.databaseState?.athletes?.length);
      case 'translations_zip':
        return Boolean(this.translationsReady);
      case 'flags_zip':
        return Boolean(this.flagsLoaded);
      case 'logos_zip':
        return Boolean(this.logosLoaded);
      case 'pictures_zip':
        return Boolean(this.picturesLoaded);
      case 'gamx_zip':
        return Boolean(this.gamxLoaded);
      default:
        return false;
    }
  }
  
  /**
   * Get the latest UPDATE message for a specific FOP
   * @param {Object} options - Options object
   * @param {string} options.fopName - Name of the FOP (e.g., 'A', 'B')
   * @returns {Object|null} Latest update data with precomputed liftingOrderAthletes, sessionAthletes, etc.
   */
  getFopUpdate({ fopName = 'A' } = {}) {
    // Pages draw from this state: until the database and the translations have both arrived, they would show
    // untranslated keys (!Group_number). Withhold it until the hub is ready; hub_ready then makes them fetch again.
    if (!this.isReady()) {
      return null;
    }
    const update = this.fopUpdates[fopName] || null;
    if (update && this.decisionBlocks[fopName]) {
      update.decisionBlock = snapshotDecisionBlock(this.decisionBlocks[fopName], Date.now());
    }
    return update;
  }

  _getOrCreateDecisionBlock(fopName) {
    if (!this.decisionBlocks[fopName]) {
      this.decisionBlocks[fopName] = createDecisionBlockState();
    }
    return this.decisionBlocks[fopName];
  }

  _resolveAthleteAgeGroups(athleteKey, mergedState = null) {
    const normalizedKey = this._normalizeAthleteKey(athleteKey);
    if (!normalizedKey) return '';
    const dbAthlete = this.databaseAthleteIndex?.get(normalizedKey) || null;
    const participations = dbAthlete?.participations;
    if (!Array.isArray(participations) || participations.length === 0) return '';

    const categories = this.databaseState?.categories;
    const codeToAgeGroup = new Map();
    if (Array.isArray(categories)) {
      for (const cat of categories) {
        if (cat?.code && cat?.ageGroupCode) {
          codeToAgeGroup.set(cat.code, cat.ageGroupCode);
        }
      }
    }

    const seen = new Set();
    const codes = [];
    for (const participation of participations) {
      const catCode = participation?.categoryCode;
      if (!catCode) continue;
      const agCode = codeToAgeGroup.get(catCode) || '';
      if (agCode && !seen.has(agCode)) {
        seen.add(agCode);
        codes.push(agCode);
      }
    }
    return codes.join(', ');
  }

  _resolveDecisionBlockAthlete(fopName, athleteKey, fallbackName, mergedState = {}) {
    const normalizedKey = this._normalizeAthleteKey(athleteKey);
    const sessionAthletes = Array.isArray(mergedState.startOrderAthletes) ? mergedState.startOrderAthletes : [];
    let matched = null;
    let displayName = '';
    if (normalizedKey) {
      matched = sessionAthletes.find((a) => a && !a.isSpacer && this._normalizeAthleteKey(a.key ?? a.athleteKey) === normalizedKey) || null;
      // OWLCMS sends the name to display with the session athletes; the database has the registration name
      displayName = matched?.fullName;
      if (!matched) {
        matched = this.databaseAthleteIndex?.get(normalizedKey) || null;
        displayName = this._composePreferredName(matched) || matched?.fullName;
      }
    }
    const currentKey = this._normalizeAthleteKey(mergedState.currentAthleteKey);
    const isCurrent = Boolean(normalizedKey && currentKey && normalizedKey === currentKey);
    const startNumber = matched?.startNumber ?? (isCurrent || !normalizedKey ? mergedState.startNumber : '') ?? '';
    const fullName = displayName || fallbackName || (isCurrent ? mergedState.fullName : '') || '';
    const ageGroups = this._resolveAthleteAgeGroups(normalizedKey, mergedState);
    if (!fullName && !startNumber && !normalizedKey) {
      return null;
    }
    return {
      key: athleteKey ?? null,
      startNumber: startNumber !== null && startNumber !== undefined ? String(startNumber) : '',
      fullName,
      ageGroups
    };
  }

  /**
   * Get ordered session entries (start order) with spacer markers (V2 only).
   */
  getStartOrderEntries({ fopName = 'A', includeSpacer = false, includeSpacers } = {}) {
    const update = this.getFopUpdate({ fopName });
    if (!update) return [];

    // Use the resolved startOrderAthletes array (flat athlete objects with classname)
    const entries = update.startOrderAthletes || [];
    if (!entries.length) return [];
    
    const include = includeSpacers ?? includeSpacer;

    if (include) {
      return entries;
    }
    // Filter out spacers
    return entries.filter(entry => entry && !entry.isSpacer);
  }

  /**
   * Convenience helper returning session athletes (no spacers) from the normalized start order.
   * @returns {Array<Object>} Array of athlete payloads enriched with classname/athleteKey
   */
  getSessionAthletes({ fopName = 'A', includeSpacer = false, includeSpacers } = {}) {
    // Just return non-spacer entries - they're already flat athlete objects
    const include = includeSpacers ?? includeSpacer;
    return this.getStartOrderEntries({ fopName, includeSpacer: include });
  }

  /**
   * Get ordered lifting queue entries with spacer markers (snatch vs clean & jerk split) using V2 data only.
   */
  getLiftingOrderEntries({ fopName = 'A', includeSpacer = false, includeSpacers } = {}) {
    const update = this.getFopUpdate({ fopName });
    if (!update) return [];

    // Use the resolved liftingOrderAthletes array (flat athlete objects with classname)
    const entries = update.liftingOrderAthletes || [];
    if (!entries.length) return [];
    
    const include = includeSpacers ?? includeSpacer;

    if (include) {
      return entries;
    }
    // Filter out spacers
    return entries.filter(entry => entry && !entry.isSpacer);
  }
  
  /**
   * Get all FOP updates
   * @returns {Object} Map of FOP name to latest update data
   */
  getAllFopUpdates() {
    return this.fopUpdates;
  }
  
  /**
   * Resolve team name from team ID using indexed teams from database
   * @param {number|string} teamId - Team ID
   * @returns {string|null} Team name or null if not found
   */
  getTeamNameById({ teamId } = {}) {
    return this._getTeamNameById(teamId);
  }

  /**
   * Get all timetable entries mapping sessions to official roles and teams.
   * @returns {Array} List of timetable entries with { sessionName, roleCategory, teamNumber }
   */
  getTimetable() {
    return this.databaseState?.technicalOfficialsTimetable || [];
  }

  /**
   * Get all technical officials (referees, jury, marshals, etc.) from the database payload.
   * @returns {Array} List of officials as provided by OWLCMS
   */
  getTechnicalOfficials() {
    return this.databaseState?.technicalOfficials || [];
  }

  /**
   * Get timetable entries for a specific session.
   * @param {string} sessionName - Name of the session/group
   * @returns {Array} Timetable entries for this session
   */
  getTimetableForSession({ sessionName } = {}) {
    if (!sessionName) {
      return [];
    }
    const allEntries = this.getTimetable();
    return allEntries.filter(entry => entry.sessionName === sessionName);
  }

  /**
   * Get team assignment for a specific session and role.
   * @param {string} sessionName - Name of the session/group
   * @param {string} roleCategory - Official role (REFEREE, JURY_MEMBER, etc.)
   * @returns {number|null} Team number assigned to this role in this session
   */
  getTeamForSessionRole({ sessionName, roleCategory } = {}) {
    if (!sessionName || !roleCategory) {
      return null;
    }
    const entries = this.getTimetableForSession({ sessionName });
    const entry = entries.find(e => e.roleCategory === roleCategory);
    return entry ? entry.teamNumber : null;
  }

  /**
   * Get all officials assigned to a specific team (across all sessions).
   * @param {number} teamNumber - Team number to look up
   * @returns {Array} List of { sessionName, roleCategory, teamNumber }
   */
  getTeamOfficials({ teamNumber } = {}) {
    if (teamNumber === null || teamNumber === undefined) {
      return [];
    }
    const allEntries = this.getTimetable();
    return allEntries.filter(entry => entry.teamNumber === teamNumber);
  }

  /**
   * Monotonic per-FOP version counter for plugin cache invalidation.
   */
  getFopStateVersion({ fopName = 'A' } = {}) {
    return this._fopVersions[fopName] || 0;
  }

  _incrementFopVersion(fopName) {
    this._fopVersions[fopName] = (this._fopVersions[fopName] || 0) + 1;
  }

  /**
   * Invalidate every cache keyed by FOP: the API response cache (getFopStateVersion) and the plugin caches
   * (buildCacheKey, which uses each FOP's lastDataUpdate). For changes that affect all pages without a FOP update.
   */
  _invalidateAllFopCaches() {
    const now = Date.now();
    const knownFops = Object.keys(this.fopUpdates);
    for (const fopName of knownFops.length > 0 ? knownFops : ['A']) {
      this._incrementFopVersion(fopName);
      const fopUpdate = this.fopUpdates[fopName];
      if (fopUpdate) {
        fopUpdate.lastDataUpdate = Math.max(now, (fopUpdate.lastDataUpdate || 0) + 1);
      }
    }
  }
  
  /**
   * Update session status tracking based on incoming message
   * Detects when a session is done (GroupDone event) and when it's reopened
   * 
   * A session returns to "in progress" (not done) when ANY of the following is received:
   * - Timer event (athleteTimerEventType)
   * - Decision event (decisionEventType)
   * - Any other update event (uiEvent that is not GroupDone)
   * 
   * @param {string} fopName - Name of the FOP
   * @param {Object} params - Message parameters
   */
  updateSessionStatus(fopName, params) {
    const uiEvent = params.uiEvent;
    const sessionName = params.sessionName || '';
    const breakType = params.breakType || '';
    
    // Initialize status if not exists
    if (!this.fopSessionStatus[fopName]) {
      this.fopSessionStatus[fopName] = {
        isDone: false,
        sessionName: '',
        lastActivity: Date.now()
      };
    }
    
    const status = this.fopSessionStatus[fopName];
    const wasSessionDone = status.isDone;
    
    // Check if session is done
    if (uiEvent === 'GroupDone' || breakType === 'GROUP_DONE') {
      status.isDone = true;
      status.sessionName = sessionName;
      status.lastActivity = Date.now();
      
      if (!wasSessionDone) {
        logger.log(`[Hub] 🏁 Session completed for FOP ${fopName} (session: ${sessionName || 'none'})`);
      }
    }
    // Check if session was reopened (any activity other than GroupDone while marked as done)
    else if (status.isDone && (uiEvent || params.athleteTimerEventType || params.decisionEventType)) {
      // Session is active again - could be timer, decision, or any other update
      const previousSessionName = status.sessionName;
      status.isDone = false;
      status.sessionName = sessionName;
      status.lastActivity = Date.now();
      
      logger.log(`[Hub] 🔄 Session reopened for FOP ${fopName} (was: ${previousSessionName}, now: ${sessionName || 'active'})`);
    }
    // Normal activity update
    else if (!status.isDone) {
      status.sessionName = sessionName;
      status.lastActivity = Date.now();
    }
  }
  
  /**
   * Get session status for a specific FOP
   * @param {Object} options - Options object
   * @param {string} options.fopName - Name of the FOP
   * @returns {Object} Session status { isDone, sessionName, lastActivity }
   */
  getSessionStatus({ fopName = 'A' } = {}) {
    return this.fopSessionStatus[fopName] || { 
      isDone: false, 
      sessionName: '', 
      lastActivity: 0 
    };
  }
  
  /**
   * Check if a session is done for a specific FOP
   * @param {Object} options - Options object
   * @param {string} options.fopName - Name of the FOP
   * @returns {boolean} True if session is complete
   */
  isSessionDone({ fopName = 'A' } = {}) {
    const status = this.fopSessionStatus[fopName];
    return status ? status.isDone : false;
  }
  
  /**
   * Get list of available FOP names (extracted from database or FOP updates)
   * @returns {Array<string>} Array of FOP names (e.g., ['Platform_A', 'Platform_B'])
   */
  getAvailableFOPs() {
    // Get FOPs from database state if available
    if (this.databaseState?.fops && Array.isArray(this.databaseState.fops)) {
      return this.databaseState.fops.map(fop => fop.name || fop);
    }
    
    // Fallback: get FOPs from received updates
    const fopsFromUpdates = Object.keys(this.fopUpdates);
    if (fopsFromUpdates.length > 0) {
      return fopsFromUpdates;
    }
    
    // Default: return single FOP 'A' if nothing else available
    return ['A'];
  }

  hasConfirmedFops() {
    return this._hasConfirmedFops;
  }

  /**
   * Get current athlete from FOP update
   * @param {string} fopName - Name of the FOP (default 'A')
   * @returns {Object|null} Current athlete with weight and attempt info, or null if not available
   */
  getCurrentAthlete({ fopName = 'A' } = {}) {
    const update = this.getFopUpdate({ fopName });
    if (!update) return null;

    if (!update.currentAthleteKey) {
      return null;
    }

    const athlete = this._resolveAthleteByKey(update, update.currentAthleteKey);
    if (!athlete) {
      return null;
    }

    return this._enrichAthleteData(athlete, update);
  }

  /**
   * Get next athlete from FOP update
   * @param {string} fopName - Name of the FOP (default 'A')
   * @returns {Object|null} Next athlete with weight and attempt info, or null if not available
   */
  getNextAthlete({ fopName = 'A' } = {}) {
    const update = this.getFopUpdate({ fopName });
    if (!update) return null;

    const nextKey = update.nextAthleteKey || this._findNeighborKeyInOrder(update, 1);
    if (!nextKey) {
      return null;
    }

    const athlete = this._resolveAthleteByKey(update, nextKey);
    if (!athlete) {
      return null;
    }

    return this._enrichAthleteData(athlete, update);
  }

  /**
   * Get previous athlete from FOP update
   * @param {string} fopName - Name of the FOP (default 'A')
   * @returns {Object|null} Previous athlete with weight and attempt info, or null if not available
   */
  getPreviousAthlete({ fopName = 'A' } = {}) {
    const update = this.getFopUpdate({ fopName });
    if (!update) return null;

    const prevKey = update.previousAthleteKey || this._findNeighborKeyInOrder(update, -1);
    if (!prevKey) {
      return null;
    }

    const athlete = this._resolveAthleteByKey(update, prevKey);
    if (!athlete) {
      return null;
    }

    return this._enrichAthleteData(athlete, update);
  }

  /**
   * Enrich athlete data with current weight and attempt information
   * @private
   * @param {Object} athlete - Raw athlete object
   * @param {Object} update - FOP update object for context
   * @returns {Object} Enriched athlete object with currentWeight, currentAttempt, currentLiftType
   */
  _enrichAthleteData(athlete, update) {
    if (!athlete) return null;

    // Handle V2 enriched format: { athlete: {...}, displayInfo: {...} }
    // Unwrap the athlete data and merge displayInfo at the top level
    let baseAthlete = athlete;
    let displayInfo = null;
    if (athlete.athlete && typeof athlete.athlete === 'object') {
      baseAthlete = athlete.athlete;
      displayInfo = athlete.displayInfo || null;
    } else {
      // Already flat or legacy format
      baseAthlete = { ...athlete };
    }

    // Start with athlete's existing data
    const enriched = { ...baseAthlete };

    // Merge displayInfo if present (contains precomputed fields like total, ranks, attempts)
    if (displayInfo && typeof displayInfo === 'object') {
      Object.assign(enriched, displayInfo);
    }

    // Determine current lift type and attempt number
    const attemptsDone = baseAthlete.attemptsDone || 0;
    const currentLiftType = attemptsDone < 3 ? 'snatch' : 'cleanJerk';
    const currentAttemptNum = (attemptsDone % 3) + 1; // 1, 2, or 3
    
    // Extract current weight based on lift type and attempt
    let currentWeight = null;
    
    if (currentLiftType === 'snatch') {
      const fieldPrefix = 'snatch' + currentAttemptNum;
      currentWeight = this._extractWeight(baseAthlete, fieldPrefix);
    } else {
      const fieldPrefix = 'cleanJerk' + currentAttemptNum;
      currentWeight = this._extractWeight(baseAthlete, fieldPrefix);
    }

    // Add computed fields
    enriched.currentWeight = currentWeight;
    enriched.currentAttempt = currentAttemptNum;
    enriched.currentLiftType = currentLiftType;
    enriched.attemptsDone = attemptsDone;

    return enriched;
  }

  /**
   * Extract weight for a specific attempt (V2 format)
   * Priority: change2 > change1 > declaration > automaticProgression
   * @private
   * @param {Object} athlete - Athlete object
   * @param {string} fieldPrefix - Field prefix (e.g., 'snatch1', 'cleanJerk2')
   * @returns {number|null} Weight in kg, or null if not found
   */
  _extractWeight(athlete, fieldPrefix) {
    // Check in order of priority
    const change2 = this._parseNumeric(athlete[fieldPrefix + 'Change2']);
    if (change2 !== null) {
      return change2;
    }

    const change1 = this._parseNumeric(athlete[fieldPrefix + 'Change1']);
    if (change1 !== null) {
      return change1;
    }

    const declaration = this._parseNumeric(athlete[fieldPrefix + 'Declaration']);
    if (declaration !== null) {
      return declaration;
    }

    const automatic = this._parseNumeric(athlete[fieldPrefix + 'AutomaticProgression']);
    if (automatic !== null) {
      return automatic;
    }

    return null;
  }

  _extractWeightForContext(athlete, attemptContext) {
    if (!attemptContext || !attemptContext.hasRemainingAttempt) {
      return null;
    }

    const prefix = attemptContext.currentLiftType === 'snatch' ? 'snatch' : 'cleanJerk';
    const attemptNumber = Math.min(Math.max(attemptContext.attemptNumber, 1), 3);
    return this._extractWeight(athlete, `${prefix}${attemptNumber}`);
  }

  _determineAttemptContext(athlete) {
    const snatchAttempts = this._countActualLifts([
      athlete.snatch1ActualLift,
      athlete.snatch2ActualLift,
      athlete.snatch3ActualLift
    ]);

    const cleanJerkAttempts = this._countActualLifts([
      athlete.cleanJerk1ActualLift,
      athlete.cleanJerk2ActualLift,
      athlete.cleanJerk3ActualLift
    ]);

    const totalAttemptsDone = snatchAttempts + cleanJerkAttempts;
    const hasRemainingAttempt = totalAttemptsDone < 6;
    const inSnatch = totalAttemptsDone < 3;
    let attemptNumber = inSnatch ? snatchAttempts + 1 : cleanJerkAttempts + 1;
    attemptNumber = Math.max(1, Math.min(attemptNumber, 3));

    return {
      snatchAttempts,
      cleanJerkAttempts,
      totalAttemptsDone,
      hasRemainingAttempt,
      currentLiftType: inSnatch ? 'snatch' : 'cleanJerk',
      attemptNumber
    };
  }

  _countActualLifts(values = []) {
    return values.reduce((count, value) => (value !== null && value !== undefined ? count + 1 : count), 0);
  }

  _parseNumeric(value) {
    if (value === null || value === undefined || value === '') {
      return null;
    }
    if (typeof value === 'number') {
      return Number.isNaN(value) ? null : value;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return null;
      const parsed = Number(trimmed);
      return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
  }

  _sanitizeInboundPayload(params) {
    if (!params || typeof params !== 'object') {
      return params;
    }

    const sanitized = { ...params };

    // Normalize decisionEventType to canonical UPPER_SNAKE form. OWLCMS special-cases
    // INITIAL_DECISION as the camelCase string 'initialDecision' over the HTTP forwarder
    // (all other events use the enum .toString()). Canonicalize it here so the rest of
    // the code only ever sees 'INITIAL_DECISION'.
    if (sanitized.decisionEventType === 'initialDecision') {
      sanitized.decisionEventType = 'INITIAL_DECISION';
    }

    // Only parse the V2-shaped JSON fields. Legacy names removed - V2 is canonical.
    const jsonFields = [
      'sessionAthletes',
      'startOrderKeys',
      'liftingOrderKeys',
      'startOrderAthletes',
      'liftingOrderAthletes',
      'leaders',
      'records',
      'decisionState',
      'adjudicationDecision'
    ];

    for (const field of jsonFields) {
      if (field in sanitized) {
        sanitized[field] = this._parseMaybeJson(sanitized[field]);
      }
    }

    // Provide canonical V2 sources for start/lifting orders when present.
    const startOrderSource = Array.isArray(sanitized.startOrderAthletes)
      ? sanitized.startOrderAthletes
      : (Array.isArray(sanitized.startOrderKeys) ? sanitized.startOrderKeys : null);

    const liftingOrderSource = Array.isArray(sanitized.liftingOrderAthletes)
      ? sanitized.liftingOrderAthletes
      : (Array.isArray(sanitized.liftingOrderKeys) ? sanitized.liftingOrderKeys : null);

    // Normalize startOrderKeys -> startOrderAthletes format: entries of { athleteKey } or { isSpacer: true }
    if (Array.isArray(sanitized.startOrderKeys)) {
      const normalized = [];
      for (const e of sanitized.startOrderKeys) {
        if (!e) continue;
        if (typeof e === 'string' || typeof e === 'number') {
          normalized.push({ athleteKey: e });
        } else if (e.isSpacer || e.type === 'spacer') {
          normalized.push({ isSpacer: true });
        } else if (e.athleteKey || e.key) {
          normalized.push({ athleteKey: e.athleteKey || e.key, classname: e.classname || e.className });
        } else {
          // unknown shape - push as-is
          normalized.push(e);
        }
      }
      // sanitized.startOrderAthletes = normalized; // DO NOT OVERWRITE if already present
      if (!sanitized.startOrderAthletes) {
        sanitized.startOrderAthletes = normalized;
      }
    }

    if (Array.isArray(sanitized.liftingOrderKeys)) {
      const normalized = [];
      for (const e of sanitized.liftingOrderKeys) {
        if (!e) continue;
        if (typeof e === 'string' || typeof e === 'number') {
          normalized.push({ athleteKey: e });
        } else if (e.isSpacer || e.type === 'spacer') {
          normalized.push({ isSpacer: true });
        } else if (e.athleteKey || e.key) {
          normalized.push({ athleteKey: e.athleteKey || e.key, classname: e.classname || e.className });
        } else {
          normalized.push(e);
        }
      }
      // sanitized.liftingOrderAthletes = normalized; // DO NOT OVERWRITE if already present
      if (!sanitized.liftingOrderAthletes) {
        sanitized.liftingOrderAthletes = normalized;
      }
    }

    if (liftingOrderSource) {
      sanitized.liftingOrderAthletes = liftingOrderSource;
      if (!sanitized.liftingOrderAthletesV2) {
        sanitized.liftingOrderAthletesV2 = liftingOrderSource;
      }
    }

    return sanitized;
  }

  _parseMaybeJson(value) {
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) {
        return value;
      }
      try {
        return JSON.parse(trimmed);
      } catch (error) {
        logger.warn('[Hub] Failed to parse JSON field from OWLCMS payload:', error.message);
        return value;
      }
    }

    return value;
  }

  _rebuildDerivedState(fopName) {
    const update = this.fopUpdates[fopName];
    if (!update) {
      return;
    }

    if (typeof update.leaders === 'string') {
      update.leaders = this._parseMaybeJson(update.leaders);
    }

    // Get currentAthleteKey to set classname on current athlete
    const currentAthleteKey = this._normalizeAthleteKey(update.currentAthleteKey);

    // Step 1: Flatten sessionAthletes - unwrap V2 { athlete, displayInfo } format
    // and compute fullName. Store as both a map (by key) and array.
    const { athletesByKey, athletesArray } = this._flattenSessionAthletes(update.sessionAthletes, currentAthleteKey);
    update._sessionAthletesByKey = athletesByKey;
    update._sessionAthletesFlat = athletesArray;

    // Step 2: Build order arrays - just keys and spacers that reference _sessionAthletesByKey
    // Use V2-only canonical fields (startOrderKeys, liftingOrderKeys)
    const startOrderKeys = update.startOrderKeys || update.startOrderAthletes || null;
    const liftingOrderKeys = update.liftingOrderKeys || update.liftingOrderAthletes || null;

    update._startOrder = this._buildOrderKeys(startOrderKeys);
    update._liftingOrder = this._buildOrderKeys(liftingOrderKeys);

    // Step 3: For backwards compatibility, store resolved arrays with full athlete data
    // Plugins can access fopUpdate.startOrderAthletes and get flat athlete objects
    update.startOrderAthletes = this._resolveOrderToAthletes(update._startOrder, athletesByKey);
    update.liftingOrderAthletes = this._resolveOrderToAthletes(update._liftingOrder, athletesByKey);
  }

  /**
   * Flatten sessionAthletes array - unwrap V2 { athlete, displayInfo } format
   * and compute fullName if missing.
   * @returns {{ athletesByKey: Object, athletesArray: Array }}
   */
  _flattenSessionAthletes(sessionAthletes, currentAthleteKey = null) {
    const athletesByKey = Object.create(null);
    const athletesArray = [];

    if (!Array.isArray(sessionAthletes) || sessionAthletes.length === 0) {
      return { athletesByKey, athletesArray };
    }

    for (const entry of sessionAthletes) {
      if (!entry) continue;

      // Unwrap V2 format: { athlete: {...}, displayInfo: {...} }
      // displayInfo contains all precomputed display values from OWLCMS:
      // - fullName, teamName, yearOfBirth, gender, startNumber, lotNumber
      // - category (with age group), bestSnatch, bestCleanJerk, total
      // - snatchRank, cleanJerkRank, totalRank, sinclair, sinclairRank
      // - classname ("current blink", "next", ""), group, subCategory
      // - flagURL, flagClass, teamLength, custom1, custom2, membership
      // - sattempts, cattempts (attempt arrays)
      let flat;
      let usedDisplayInfo = false;
      if (entry.athlete && typeof entry.athlete === 'object') {
        const rawAthlete = entry.athlete;
        const participations = Array.isArray(rawAthlete.participations) ? rawAthlete.participations : [];
        const mainParticipation = participations.find(p => rawAthlete.categoryCode && p?.categoryCode === rawAthlete.categoryCode) || participations[0] || null;
        flat = {
          ...rawAthlete,
          rawSnatchRank: mainParticipation?.snatchRank ?? rawAthlete.snatchRank ?? null,
          rawCleanJerkRank: mainParticipation?.cleanJerkRank ?? rawAthlete.cleanJerkRank ?? null,
          rawTotalRank: mainParticipation?.totalRank ?? rawAthlete.totalRank ?? null,
          rawMedalRank: mainParticipation?.categoryScoreRank ?? mainParticipation?.totalRank ?? rawAthlete.totalRank ?? null,
          rawBestAthleteRank: mainParticipation?.bestAthleteRank ?? rawAthlete.sinclairRank ?? null,
          rawTotal: rawAthlete.total,
          rawBestSnatch: rawAthlete.bestSnatch
        };
        if (entry.displayInfo && typeof entry.displayInfo === 'object') {
          // displayInfo values override athlete DTO values
          Object.assign(flat, entry.displayInfo);
          usedDisplayInfo = true;
          // logger.log('[Hub] Using displayInfo for athlete:', flat.fullName);
        }
      } else {
        // Already flat or legacy format
        flat = { ...entry };
      }
      // for the speaker only, never for the displays
      delete flat.speakerNotes;

      // Fallback: Compute fullName if OWLCMS didn't provide it
      if (!flat.fullName && (flat.firstName || flat.lastName)) {
        const lastName = (flat.lastName || '').toUpperCase();
        const firstName = flat.firstName || '';
        flat.fullName = lastName && firstName ? `${lastName}, ${firstName}` : lastName || firstName;
      }

      // Fallback: Compute teamName from team ID if OWLCMS didn't provide it
      if (!flat.teamName && flat.team) {
        flat.teamName = this._getTeamNameById(flat.team);
      }

      // Fallback: Compute category display name from categoryCode if OWLCMS didn't provide it
      if (!flat.category && flat.categoryCode) {
        flat.category = flat.categoryCode;
      }

      // Fallback: Compute yearOfBirth from fullBirthDate if OWLCMS didn't provide it
      if (!flat.yearOfBirth && flat.fullBirthDate) {
        const year = isoYear(flat.fullBirthDate);
        if (year) {
          flat.yearOfBirth = year;
        }
      }

      // Normalize sattempts and cattempts to standard format: { stringValue, liftStatus }
      // OWLCMS V2 sends { value, status }, legacy sends numbers (positive=good, negative=bad)
      // Always normalize so frontend can use liftStatus directly as CSS class
      if (Array.isArray(flat.sattempts)) {
        flat.sattempts = flat.sattempts.map(v => this._normalizeAttemptValue(v));
      }
      if (Array.isArray(flat.cattempts)) {
        flat.cattempts = flat.cattempts.map(v => this._normalizeAttemptValue(v));
      }

      // Fallback: Compute bestSnatch and bestCleanJerk if OWLCMS didn't provide them
      if ((flat.bestSnatch === undefined || flat.bestSnatch === '-') && Array.isArray(flat.sattempts)) {
        flat.bestSnatch = this._computeBestLift(flat.sattempts);
      }
      if ((flat.bestCleanJerk === undefined || flat.bestCleanJerk === '-') && Array.isArray(flat.cattempts)) {
        flat.bestCleanJerk = this._computeBestLift(flat.cattempts);
      }

      // Get the key
      const key = this._normalizeAthleteKey(flat.key ?? flat.id ?? flat.athleteKey);
      if (!key) continue;

      // Note: classname is now provided by OWLCMS displayInfo ("current blink", "next", "")
      // We only need to set it as fallback if not already present
      if (flat.classname === undefined && currentAthleteKey && key === currentAthleteKey) {
        flat.classname = 'current';
      }

      flat.athleteKey = key;
      athletesByKey[key] = flat;
      athletesArray.push(flat);
    }

    return { athletesByKey, athletesArray };
  }

  /**
   * Normalize an attempt value to standard format { stringValue, liftStatus }
   * 
   * OWLCMS V2 format sends objects: { value: 85, status: "good"|"bad"|"request"|"current"|"next"|null }
   * Legacy format sends numbers: positive = good lift, negative = failed, 0 or null = not attempted
   * 
   * Output liftStatus values (can be used directly as CSS classes):
   * - 'good' - successful lift (green)
   * - 'bad' - failed lift (red)
   * - 'current' - pending attempt for current athlete (should blink)
   * - 'next' - pending attempt for next athlete (highlighted)
   * - 'request' - pending attempt (not current or next athlete)
   * - 'empty' - no data
   */
  _normalizeAttemptValue(v) {
    if (v === null || v === undefined) {
      return { stringValue: '-', liftStatus: 'empty' };
    }
    
    // V2 format: object with 'value' key from OWLCMS (status may or may not be present)
    if (typeof v === 'object' && 'value' in v) {
      if (v.value === null || v.value === undefined) {
        return { stringValue: '-', liftStatus: 'empty' };
      }
      // Map null/missing status to 'request' (pending attempt, not yet lifted)
      const status = v.status || 'request';
      return { 
        stringValue: String(v.value), 
        liftStatus: status  // Directly use OWLCMS status: good, bad, request, current, next
      };
    }
    
    // Already normalized to our format (stringValue + liftStatus)
    if (typeof v === 'object' && v.stringValue !== undefined && v.liftStatus !== undefined) {
      return v;
    }
    
    // Legacy format: plain number
    if (typeof v === 'number') {
      if (v === 0) return { stringValue: '-', liftStatus: 'empty' };
      if (v > 0) return { stringValue: String(v), liftStatus: 'good' };
      // Negative = failed attempt
      return { stringValue: String(Math.abs(v)), liftStatus: 'bad' };
    }
    
    // String that might be a number
    const str = String(v).trim();
    if (str === '' || str === '-') return { stringValue: '-', liftStatus: 'empty' };
    const n = parseFloat(str.replace(/[()]/g, ''));
    if (!Number.isNaN(n)) {
      const isFail = str.includes('(') || n < 0;
      return { stringValue: String(Math.abs(n)), liftStatus: isFail ? 'bad' : 'good' };
    }
    return { stringValue: str, liftStatus: 'empty' };
  }

  /**
   * Compute best lift from normalized attempts array
   */
  _computeBestLift(attempts) {
    if (!Array.isArray(attempts)) return null;
    let best = null;
    for (const a of attempts) {
      if (a && a.liftStatus === 'good' && a.stringValue) {
        const val = parseFloat(a.stringValue);
        if (!Number.isNaN(val) && (best === null || val > best)) {
          best = val;
        }
      }
    }
    return best;
  }

  /**
   * Build order keys array - normalize entries to { athleteKey } or { isSpacer: true }
   * @returns {{ keys: Array, spacerIndices: Set }}
   */
  _buildOrderKeys(orderEntries) {
    if (!Array.isArray(orderEntries) || orderEntries.length === 0) {
      return { keys: [], spacerIndices: new Set() };
    }

    const keys = [];
    const spacerIndices = new Set();

    for (let i = 0; i < orderEntries.length; i++) {
      const entry = orderEntries[i];
      if (!entry) continue;

      if (entry.isSpacer || entry.type === 'spacer') {
        keys.push({ isSpacer: true });
        spacerIndices.add(keys.length - 1);
      } else if (typeof entry === 'string' || typeof entry === 'number') {
        keys.push({ athleteKey: this._normalizeAthleteKey(entry) });
      } else if (entry.athleteKey || entry.key || entry.athlete?.key) {
        keys.push({ athleteKey: this._normalizeAthleteKey(entry.athleteKey ?? entry.key ?? entry.athlete?.key) });
      } else {
        // Unknown format, skip
        continue;
      }
    }

    return { keys, spacerIndices };
  }

  /**
   * Resolve order keys to full athlete objects for backwards compatibility
   * @returns {Array} Array of { isSpacer: true } or flat athlete objects with classname
   */
  _resolveOrderToAthletes(order, athletesByKey) {
    if (!order?.keys?.length) {
      return [];
    }

    return order.keys.map(entry => {
      if (entry.isSpacer) {
        return { isSpacer: true };
      }
      const athlete = athletesByKey[entry.athleteKey];
      if (!athlete) {
        // Athlete not found in session, return minimal entry
        return { athleteKey: entry.athleteKey, isSpacer: false };
      }
      return athlete;
    });
  }

  _buildSessionAthleteMap(sessionAthletes) {
    if (!Array.isArray(sessionAthletes) || sessionAthletes.length === 0) {
      return {};
    }

    const map = Object.create(null);
    for (const athlete of sessionAthletes) {
      if (!athlete) continue;
      // Support both flat session-athlete records and V2 enriched objects:
      // - flat: { key: '123', ... }
      // - enriched: { athlete: { key: '123', ... }, displayInfo: { ... } }
      const rawKey = athlete.key ?? athlete.id ?? athlete.athlete?.key ?? athlete.athlete?.id ?? athlete.athleteKey;
      const key = this._normalizeAthleteKey(rawKey);
      if (key) {
        map[key] = athlete;
      }
    }
    return map;
  }

  _mergeSessionAthletesIntoDatabase(fopName) {
    const update = this.fopUpdates[fopName];
    const sessionAthletes = update?.sessionAthletes;
    if (!Array.isArray(sessionAthletes) || sessionAthletes.length === 0) {
      return;
    }

    this._ensureDatabaseContainers(update);

    let changed = false;

    for (const sessionAthlete of sessionAthletes) {
      if (!sessionAthlete || typeof sessionAthlete !== 'object') {
        continue;
      }

      // Handle V2 enriched format: { athlete: {...}, displayInfo: {...} }
      // The database keeps the raw values of athlete. displayInfo is text formatted by OWLCMS in its own language
      // ("47,85", "-"): it only adds the fields that athlete does not have.
      let athleteData = sessionAthlete;
      if (sessionAthlete.athlete && typeof sessionAthlete.athlete === 'object') {
        athleteData = { ...(sessionAthlete.displayInfo || {}), ...sessionAthlete.athlete };
        // for the speaker only, never for the displays
        delete athleteData.speakerNotes;
        if (athleteData.preferredFirstName || athleteData.preferredLastName) {
          // displayInfo has the preferred name; the database keeps the registration name, for the results
          athleteData.fullName = `${athleteData.firstName || ''} ${athleteData.lastName || ''}`.trim();
        }
      }

      const normalizedKey = this._normalizeAthleteKey(athleteData.key);
      if (!normalizedKey) {
        continue;
      }

      const existing = this.databaseAthleteIndex.get(normalizedKey);
      if (existing) {
        if (this._mergeAthleteRecords(existing, athleteData)) {
          this._indexDatabaseAthleteRecord(existing);
          changed = true;
        }
      } else {
        const copy = this._cloneAthleteRecord(athleteData);
        this.databaseState.athletes.push(copy);
        this._indexDatabaseAthleteRecord(copy);
        changed = true;
      }
    }

    if (changed) {
      this.databaseState.initialized = true;
      this.databaseState.lastUpdate = Date.now();
      if (this.state) {
        this.state.athletes = this.databaseState.athletes;
        this.state.lastUpdate = Date.now();
      }
    }

    // TEMPORARY DEBUG: Verify session athletes match database athletes by key
    this._verifySessionAthleteKeys(fopName);
  }

  /**
   * TEMPORARY DEBUG: Verify all session athletes can be found in database by key
   * This helps debug key matching issues between session and database athletes
   */
  _verifySessionAthleteKeys(fopName) {
    const update = this.fopUpdates[fopName];
    const sessionAthletes = update?.sessionAthletes;
    if (!Array.isArray(sessionAthletes) || sessionAthletes.length === 0) {
      return;
    }
    if (!this.databaseAthleteIndex || this.databaseAthleteIndex.size === 0) {
      logger.debug(`[Hub DEBUG] No database athletes indexed yet`);
      return;
    }

    let matched = 0;
    let unmatched = 0;
    const unmatchedKeys = [];

    for (const sessionAthlete of sessionAthletes) {
      // Extract key from session athlete (handle V2 nested format)
      let key;
      if (sessionAthlete?.athlete?.key) {
        key = this._normalizeAthleteKey(sessionAthlete.athlete.key);
      } else if (sessionAthlete?.key) {
        key = this._normalizeAthleteKey(sessionAthlete.key);
      }
      
      if (!key) continue;

      const dbAthlete = this.databaseAthleteIndex.get(key);
      if (dbAthlete) {
        matched++;
      } else {
        unmatched++;
        const name = sessionAthlete?.displayInfo?.fullName || sessionAthlete?.athlete?.lastName || 'Unknown';
        unmatchedKeys.push({ key, name });
      }
    }

    if (unmatched > 0) {
      logger.debug(`[Hub DEBUG] Session→Database key matching for FOP ${fopName}: ${matched} matched, ${unmatched} UNMATCHED`);
      logger.debug(`[Hub DEBUG] Unmatched athletes:`, unmatchedKeys.slice(0, 5).map(u => `${u.name} (key=${u.key})`).join(', '));
      logger.debug(`[Hub DEBUG] Database has ${this.databaseAthleteIndex.size} athletes indexed. Sample keys:`, 
        Array.from(this.databaseAthleteIndex.keys()).slice(0, 5));
    } else if (matched > 0) {
      logger.debug(`[Hub DEBUG] ✓ All ${matched} session athletes match database by key`);
    }
  }

  _ensureDatabaseContainers(update = null) {
    if (!this.databaseState || typeof this.databaseState !== 'object') {
      this.databaseState = {
        competition: update?.competition || {
          name: update?.competitionName || this.state?.competition?.name || 'Competition'
        },
        athletes: [],
        championships: [],
        championshipMap: {},
        teams: [],
        initialized: false,
        lastUpdate: Date.now()
      };

    }

    if (!Array.isArray(this.databaseState.athletes)) {
      this.databaseState.athletes = [];
    }

    if (!Array.isArray(this.databaseState.teams)) {
      this.databaseState.teams = [];
    }

    if (!Array.isArray(this.databaseState.championships)) {
      this.databaseState.championships = [];
    }

    if (!this.databaseState.championshipMap || typeof this.databaseState.championshipMap !== 'object') {
      this.databaseState.championshipMap = {};
    }

    if (!(this.databaseAthleteIndex instanceof Map)) {
      this.databaseAthleteIndex = new Map();
    }

    if (!(this.databaseTeamMap instanceof Map)) {
      this.databaseTeamMap = new Map();
    }
  }

  _mergeAthleteRecords(target, source) {
    if (!target || !source) {
      return false;
    }

    let changed = false;
    for (const [key, value] of Object.entries(source)) {
      if (target[key] !== value) {
        target[key] = value;
        changed = true;
      }
    }
    return changed;
  }

  _cloneAthleteRecord(record) {
    if (!record || typeof record !== 'object') {
      return record;
    }

    if (typeof structuredClone === 'function') {
      return structuredClone(record);
    }

    return JSON.parse(JSON.stringify(record));
  }

  _indexDatabaseAthleteRecord(athlete) {
    if (!athlete) {
      return;
    }

    const key = this._normalizeAthleteKey(athlete?.key);
    if (key) {
      this.databaseAthleteIndex.set(key, athlete);
    }
  }

  _normalizeAthleteKey(key) {
    if (key === null || key === undefined) {
      return null;
    }
    if (typeof key === 'number') {
      return key.toString();
    }
    if (typeof key === 'string') {
      const trimmed = key.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }

  _resolveAthleteByKey(update, key) {
    if (!update) {
      return null;
    }

    const normalizedKey = this._normalizeAthleteKey(key);
    if (!normalizedKey) {
      return null;
    }

    // Primary lookup: flattened session athletes map
    if (update._sessionAthletesByKey && update._sessionAthletesByKey[normalizedKey]) {
      return update._sessionAthletesByKey[normalizedKey];
    }

    // Fallback: search raw sessionAthletes array (before _rebuildDerivedState runs)
    if (Array.isArray(update.sessionAthletes)) {
      const found = update.sessionAthletes.find(ath => {
        const candidate = ath?.key ?? ath?.id ?? ath?.athlete?.key ?? ath?.athlete?.id ?? ath?.athleteKey;
        return this._normalizeAthleteKey(candidate) === normalizedKey;
      });
      if (found) {
        // Cache the found athlete for future lookups
        update._sessionAthletesByKey = update._sessionAthletesByKey || {};
        update._sessionAthletesByKey[normalizedKey] = found;
        return found;
      }
    }

    return null;
  }

  _findNeighborKeyInOrder(update, offset = 1) {
    // Use the resolved liftingOrderAthletes array (flat athlete objects)
    const entries = update?.liftingOrderAthletes;
    if (!Array.isArray(entries) || entries.length === 0 || !offset) {
      return null;
    }

    // Filter to only athlete entries (no spacers)
    const athleteEntries = entries.filter(entry => entry && !entry.isSpacer);
    
    const normalizedCurrent = this._normalizeAthleteKey(update.currentAthleteKey);
    if (!normalizedCurrent) {
      return null;
    }

    const currentIndex = athleteEntries.findIndex(entry => {
      const key = this._normalizeAthleteKey(entry?.athleteKey ?? entry?.key);
      return key && key === normalizedCurrent;
    });

    if (currentIndex === -1) {
      return null;
    }

    const neighbor = athleteEntries[currentIndex + offset];
    return neighbor?.athleteKey ?? neighbor?.key ?? null;
  }

  /**
   * The name to display for a database athlete that has a preferred name, empty if there is none.
   * A part that has no preferred value is taken from the registration.
   */
  _composePreferredName(athlete) {
    if (!athlete?.preferredFirstName && !athlete?.preferredLastName) {
      return '';
    }
    const last = (athlete.preferredLastName || athlete.lastName || '').toUpperCase();
    const first = athlete.preferredFirstName || athlete.firstName || '';
    return last && first ? `${last}, ${first}` : last || first;
  }

  _composeFullName(athlete, dbAthlete) {
    const last = athlete.lastName || dbAthlete?.lastName || '';
    const first = athlete.firstName || dbAthlete?.firstName || '';
    if (last && first) {
      return `${last}, ${first}`;
    }
    if (last) {
      return last;
    }
    if (first) {
      return first;
    }
    return athlete.fullName || dbAthlete?.fullName || '';
  }

  _resolveTeamName(athlete, dbAthlete) {
    if (athlete.teamName) {
      return athlete.teamName;
    }
    if (dbAthlete?.teamName) {
      return dbAthlete.teamName;
    }
    const teamId = athlete.team ?? dbAthlete?.team;
    if (teamId === null || teamId === undefined) {
      return null;
    }
    return this._getTeamNameById(teamId);
  }

  _getDatabaseAthleteByKey(key) {
    if (!this.databaseAthleteIndex || this.databaseAthleteIndex.size === 0) {
      return null;
    }
    const normalizedKey = this._normalizeAthleteKey(key);
    if (!normalizedKey) {
      return null;
    }
    return this.databaseAthleteIndex.get(normalizedKey) || null;
  }

  _getTeamNameById(teamId) {
    if (teamId === null || teamId === undefined) {
      return null;
    }
    if (!this.databaseTeamMap || this.databaseTeamMap.size === 0) {
      return null;
    }
    const normalizedId = typeof teamId === 'number' ? teamId.toString() : `${teamId}`;
    return this.databaseTeamMap.get(normalizedId) || null;
  }

  _reindexDatabaseAthletes() {
    this.databaseAthleteIndex = new Map();
    this.databaseTeamMap = new Map();

    const athletes = this.databaseState?.athletes;
    if (Array.isArray(athletes)) {
      for (const athlete of athletes) {
        this._indexDatabaseAthleteRecord(athlete);
      }
    }

    // Teams may be at databaseState.teams or databaseState.database.teams depending on message format
    const teams = this.databaseState?.teams || this.databaseState?.database?.teams;
    if (Array.isArray(teams)) {
      for (const team of teams) {
        if (!team) continue;
        if (team.id === null || team.id === undefined) continue;
        const id = team.id.toString();
        this.databaseTeamMap.set(id, team.name || team.fullName || team.code || null);
      }
    }
  }

  /**
   * Cache translation map for a specific locale
   * @param {string} locale - Language locale code (e.g., 'en', 'fr', 'es', 'fr-CA', 'es-AR')
   * @param {object} translationMap - Map of translation keys to display strings
   * 
   * Implements locale fallback merging (like Java's ResourceBundle):
   * - When caching 'fr-CA' with 10 keys, merges with 'fr' (1300 keys) if available
   * - Result: fr-CA has 1310 keys (10 regional + 1300 from base)
   * - Also handles reverse: if 'fr' cached after 'fr-CA', updates all 'fr-*' variants
   */
  /**
   * Decode HTML entities in translation strings
   * Converts: &amp; → &, &nbsp; → non-breaking space, &ndash; → –, etc.
   * @param {string} str - String with HTML entities
   * @returns {string} Decoded string with Unicode characters
   */
  decodeHTMLEntities(str) {
    if (typeof str !== 'string') return str;
    
    const entities = {
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&apos;': "'",
      '&#39;': "'",
      '&nbsp;': '\u00A0',  // Non-breaking space (U+00A0)
      '&ndash;': '–',
      '&mdash;': '—',
      '&hellip;': '…',
      '&copy;': '©',
      '&reg;': '®',
      '&trade;': '™'
    };
    
    let result = str;
    for (const [entity, char] of Object.entries(entities)) {
      result = result.replace(new RegExp(entity, 'g'), char);
    }
    
    return result;
  }

  setTranslations(locale = 'en', translationMap) {
    if (!translationMap || typeof translationMap !== 'object') {
      logger.warn(`[Hub] Invalid translation map for locale '${locale}'`);
      return;
    }
    
    const hadTranslations = Object.keys(this.translations).length > 0;
    const keyCount = Object.keys(translationMap).length;
    
    // Decode HTML entities in all translation values
    const decodedMap = {};
    for (const [key, value] of Object.entries(translationMap)) {
      decodedMap[key] = this.decodeHTMLEntities(value);
    }
    
    const isNew = !this.translations[locale];
    
    // 1. Extract base locale from regional variant (e.g., 'fr' from 'fr_CA'; OWLCMS uses '_', '-' also accepted)
    const localeStr = String(locale || 'en');
    const baseLocale = localeBaseLanguage(localeStr);
    
    // 2. If this is a regional variant, merge with base locale if available
    let mergedMap = decodedMap;
    let wasMerged = false;
    if (baseLocale && this.translations[baseLocale]) {
      const baseTranslations = this.translations[baseLocale];
      const baseKeyCount = Object.keys(baseTranslations).length;
      // Merge with base locale keys (regional keys override base)
      mergedMap = { ...baseTranslations, ...decodedMap };
      wasMerged = true;
      if (process.env.HUB_LOG_TRANSLATIONS === 'true') {
        logger.log(`[Hub] � Merging regional '${locale}' (${keyCount} keys) + base '${baseLocale}' (${baseKeyCount} keys) → ${Object.keys(mergedMap).length} total`);
      }
    }
    
    // Cache the (possibly merged) translation map
    this.translations[locale] = mergedMap;
    const finalKeyCount = Object.keys(mergedMap).length;
    
    if (isNew) {
      if (process.env.HUB_LOG_TRANSLATIONS === 'true') {
        logger.log(`[Hub] Cached locale '${locale}': ${finalKeyCount} keys`);
      }

      // Log when first translation is received
      if (!hadTranslations && locale === 'en') {
        if (process.env.HUB_LOG_TRANSLATIONS === 'true') {
          logger.log(`[Hub] ✅ TRANSLATIONS INITIALIZED - locale: ${locale}, ${finalKeyCount} keys`);
        }
      } else if (!hadTranslations) {
        if (process.env.HUB_LOG_TRANSLATIONS === 'true') {
          logger.log(`[Hub] ✅ TRANSLATIONS INITIALIZED - locale: ${locale}, ${finalKeyCount} keys`);
        }
      }
    } else if (!hadTranslations && Object.keys(this.translations).length > 0) {
      // Translations were just fully populated
      const totalLocales = Object.keys(this.translations).length;
      if (process.env.HUB_LOG_TRANSLATIONS === 'true') {
        logger.log(`[Hub] ✅ TRANSLATIONS UPDATED - ${totalLocales} locales available`);
      }
    }
    
    // 3. If this is a base locale, update all existing regional variants to include these keys
    if (!baseLocale) {
      // This is a base locale (e.g., 'fr'), so update all regional variants (e.g., 'fr_CA', 'fr_BE')
      const currentLocales = Object.keys(this.translations);
      const updatedRegionals = [];
      for (const existingLocale of currentLocales) {
        if (localeBaseLanguage(existingLocale) === locale) {
          // This is a regional variant of the locale just cached
          const regionalTranslations = this.translations[existingLocale];
          const updatedRegional = { ...decodedMap, ...regionalTranslations };
          this.translations[existingLocale] = updatedRegional;
        }
      }
    }

    // Note: translationsReady is set by markTranslationsComplete() after ALL locales are processed
  }

  /**
   * Mark translations as complete after all locales have been processed.
   * This is called by binary-handler.js after the entire translations.json is processed.
   * Only this method should trigger the HUB READY event for translations.
   * 
   * @param {number} localesCount - Number of locales that were processed
   */
  markTranslationsComplete(localesCount) {
    if (Object.keys(this.translations).length > 0) {
      this.translationsReady = true;
      this._fulfillResource('translations_zip');
      logger.log(`[Hub] ✅ Translations loaded: ${Object.keys(this.translations).length} locales`);

      // Pages and plugin caches built before the translations hold untranslated keys: invalidate them
      this._invalidateAllFopCaches();
      
      // Check if hub is now fully ready (database + translations)
      if (this.isReady()) {
        logger.log('[Hub] ✅ HUB READY - Database and translations loaded');
        this.emit('hub:ready');
        
        
        // Also emit hub_ready_broadcast event for EventEmitter consumers
        this.emit('hub_ready_broadcast', {
          message: 'Hub ready - database and translations loaded',
          timestamp: Date.now()
        });
        // Broadcast to all connected browsers via SSE
        this.broadcast({
          type: 'hub_ready',
          message: 'Hub ready - database and translations loaded',
          timestamp: Date.now()
        });
      }
    }
  }

  /**
   * Set translations ready flag (alias for markTranslationsComplete for binary-handler compatibility)
   * @param {boolean} ready - Whether translations are ready
   */
  setTranslationsReady(ready) {
    if (ready) {
      this._fulfillResource('translations_zip');
      this.markTranslationsComplete(Object.keys(this.translations).length);
    } else {
      this.translationsReady = false;
    }
  }

  /**
   * Get last translations checksum (for binary-handler caching)
   * @returns {string|null}
   */
  getLastTranslationsChecksum() {
    return this.lastTranslationsChecksum;
  }

  /**
   * Set last translations checksum (for binary-handler caching)
   * @param {string} checksum - Translations checksum
   */
  setLastTranslationsChecksum(checksum) {
    this.lastTranslationsChecksum = checksum;
  }

  /**
   * Set flags ready state (for binary-handler compatibility)
   * @param {boolean} ready - Whether flags are ready
   */
  setFlagsReady(ready) {
    this.flagsReady = ready;
    this.flagsLoaded = ready;
    if (ready) {
      this._fulfillResource('flags_zip');
      logger.info('[Hub] ✅ Flags loaded and ready');
    }
  }

  /**
   * Set logos ready state (for binary-handler compatibility)
   * @param {boolean} ready - Whether logos are ready
   */
  setLogosReady(ready) {
    this.logosReady = ready;
    this.logosLoaded = ready;
    if (ready) {
      this._fulfillResource('logos_zip');
      logger.info('[Hub] ✅ Logos loaded and ready');
    }
  }

  /**
   * Set pictures ready state (for binary-handler compatibility)
   * @param {boolean} ready - Whether pictures are ready
   */
  setPicturesReady(ready) {
    this.picturesReady = ready;
    this.picturesLoaded = ready;
    if (ready) {
      this._fulfillResource('pictures_zip');
      logger.info('[Hub] ✅ Pictures loaded and ready');
    }
  }

  /**
   * Set gamx ready state (for binary-handler compatibility)
   * @param {boolean} ready - Whether the GAMX parameter tables are ready
   */
  setGamxReady(ready) {
    this.gamxReady = ready;
    this.gamxLoaded = ready;
    if (ready) {
      this._fulfillResource('gamx_zip');
      logger.info('[Hub] ✅ GAMX parameters loaded and ready');
    }
  }

  /**
   * Set database state (for binary-handler compatibility)
   * @param {object} database - Database state object
   */
  setDatabaseState(database) {
    this._fulfillResource('database');
    this.databaseState = {
      ...database,
      lastUpdate: Date.now(),
      initialized: true
    };
    this._reindexDatabaseAthletes();
  }

  /**
   * Get cached translations for a specific locale
   * OWLCMS sends locale keys with underscores ('fr_CA', 'es_419', 'zh_HANT');
   * hyphenated requests ('fr-CA') are also accepted.
   * Implements fallback chain:
   * 1. Exact match (e.g., 'fr_CA')
   * 2. Same locale with the other separator (e.g., 'fr_CA' for 'fr-CA')
   * 3. Base language (e.g., 'fr' from 'fr_CA')
   * 4. English fallback (e.g., 'en')
   * 
   * @param {string} locale - Language locale code (default 'en')
   * @returns {object|null} Translation map with fallback chain applied
   */
  getTranslations({ locale = 'en' } = {}) {
    const localeStr = String(locale || 'en');
    // 1. Try exact match
    if (this.translations[localeStr]) {
      return this.translations[localeStr];
    }

    // 2. Try the same locale with the other separator
    const alternate = localeStr.includes('-') ? localeStr.replace(/-/g, '_') : localeStr.replace(/_/g, '-');
    if (alternate !== localeStr && this.translations[alternate]) {
      return this.translations[alternate];
    }
    
    // 3. Try base language (e.g., 'pt' from 'pt_PT')
    const baseLanguage = localeBaseLanguage(localeStr);
    if (baseLanguage) {
      if (this.translations[baseLanguage]) {
        logger.log(`[Hub] Locale '${localeStr}' not found, falling back to base language '${baseLanguage}'`);
        return this.translations[baseLanguage];
      }
    }
    
    // 3. Fall back to English
    if (localeStr !== 'en' && this.translations['en']) {
      logger.log(`[Hub] Locale '${localeStr}' not found, falling back to English`);
      return this.translations['en'];
    }
    
    // No translations available - return empty object (expected until OWLCMS sends translations)
    // Don't warn for 'en' locale as it's normal for English to not be loaded yet
    if (locale !== 'en') {
      logger.warn(`[Hub] No translations available for locale '${locale}' (no fallback options)`);
    }
    return {};
  }

  /**
   * Translate a key using locale fallback chain
   * Returns '!Key' if translation is not found (makes missing translations visible)
   * 
   * Fallback order:
   * 1. Exact locale match (e.g., 'fr-CA')
   * 2. Base language (e.g., 'fr')
   * 3. English fallback
   * 4. '!Key' pattern for missing keys
   * 
   * @param {string} key - Translation key (e.g., 'Scoreboard.Start')
   * @param {string} locale - Language locale code (default 'en')
   * @returns {string} Translated string or '!Key' if not found
   */
  translate(key, locale = 'en') {
    if (!key) return '';
    
    const translationMap = this.getTranslations({ locale });
    
    // Return translation if found, otherwise '!Key' to make missing translations visible
    return translationMap[key] ?? `!${key}`;
  }

  /**
   * Get all available translation locales
   * @returns {Array<string>} Array of locale codes (e.g., ['en', 'fr', 'es'])
   */
  getAvailableLocales() {
    return Object.keys(this.translations).sort();
  }

  /**
   * Mark flags data as loaded so we don't keep requesting them
   */
  markFlagsLoaded() {
    if (!this.flagsLoaded) {
      this.flagsLoaded = true;
      this.flagsReady = true;
      this._fulfillResource('flags_zip');
      logger.log('[Hub] ✅ Flags ZIP processed and cached');
    }
  }

  /**
   * Mark logos data as loaded so we don't keep requesting them
   */
  markLogosLoaded() {
    if (!this.logosLoaded) {
      this.logosLoaded = true;
      this.logosReady = true;
      this._fulfillResource('logos_zip');
      logger.log('[Hub] ✅ Logos ZIP processed and cached');
    }
  }

  /**
   * Get category-to-ageGroup mapping for all active age groups
   * Returns a Map: categoryCode -> ageGroup object
   * This map is cached and only rebuilt when database changes
   * @returns {Map<string, object>} Map of category codes to their parent age group
   */
  getCategoryToAgeGroupMap() {
    // Check if we have a cached map and database hasn't changed
    const currentChecksum = this.databaseState?.databaseChecksum || this.databaseState?.lastUpdate || Date.now();
    if (this._catToAgeGroupMap && this._catToAgeGroupMapChecksum === currentChecksum) {
      return this._catToAgeGroupMap;
    }

    // Build fresh map
    logger.log('[Hub] Building category-to-ageGroup map from database');
    const map = new Map();
    const ageGroups = this.databaseState?.ageGroups || [];
    
    ageGroups.forEach(ag => {
      // Only include active age groups
      if (ag.active === false) return;
      
      (ag.categories || []).forEach(cat => {
        // Register all explicit category code fields
        const codes = [];
        if (cat.code) codes.push(String(cat.code));
        if (cat.categoryCode) codes.push(String(cat.categoryCode));
        if (cat.id !== undefined && cat.id !== null) codes.push(String(cat.id));
        
        codes.forEach(code => {
          if (code) {
            map.set(code, ag);
          }
        });
      });
    });

    // Cache and return
    this._catToAgeGroupMap = map;
    this._catToAgeGroupMapChecksum = currentChecksum;
    return map;
  }

  _trackPendingResources(resources, options = {}) {
    if (!Array.isArray(resources)) return;
    const now = Date.now();
    for (const resource of resources) {
      const existing = this._pendingResources.get(resource);
      if (!existing) {
        this._pendingResources.set(resource, { retryCount: 0, gaveUp: false, requestedAt: 0, nextRetryAt: now + RESOURCE_RETRY_BASE_MS, requestOptions: options });
      } else if (existing.gaveUp) {
        // Revive a previously abandoned resource: a caller has explicitly asked
        // for it again (e.g. reconnect re-derives missing preconditions, or a
        // plugin route is hit again), so give it a fresh set of retries.
        existing.gaveUp = false;
        existing.retryCount = 0;
        existing.requestedAt = 0;
        existing.nextRetryAt = now + RESOURCE_RETRY_BASE_MS;
        existing.requestOptions = options;
      } else if (Object.keys(options).length > 0) {
        existing.requestOptions = options;
      }
    }
    if (this._requestResourcesCallback && this._hasActivePendingResources()) this._ensureResourceRetryLoop();
  }

  /** true when the resource has been asked for and is still awaited (not abandoned) */
  _isRequestInFlight(resource) {
    const info = this._pendingResources.get(resource);
    return Boolean(info && !info.gaveUp && info.requestedAt > 0);
  }

  /** Record that a request for these resources left for OWLCMS: the retry loop waits before asking again. */
  _markRequested(resources) {
    const now = Date.now();
    for (const resource of resources) {
      const info = this._pendingResources.get(resource);
      if (!info) continue;
      info.requestedAt = now;
      info.nextRetryAt = now + Math.min(RESOURCE_RETRY_BASE_MS * 2 ** info.retryCount, RESOURCE_RETRY_MAX_BACKOFF_MS);
    }
  }

  _fulfillResource(resource) {
    this._pendingResources.delete(resource);
    if (!this._hasActivePendingResources()) this._stopResourceRetryLoop();
  }

  _hasActivePendingResources() {
    for (const info of this._pendingResources.values()) {
      if (!info.gaveUp) return true;
    }
    return false;
  }

  _ensureResourceRetryLoop() {
    if (this._resourceRetryTimer) return;
    this._resourceRetryTimer = setInterval(() => {
      const now = Date.now();
      const toRetry = [];
      for (const [resource, info] of this._pendingResources) {
        if (info.gaveUp) continue;
        if (now >= info.nextRetryAt) {
          toRetry.push(resource);
        }
      }

      if (toRetry.length > 0 && this._requestResourcesCallback) {
        logger.warn(`[Hub] Retrying unfulfilled resources: ${toRetry.join(', ')}`);
        const groupedRetries = new Map();
        for (const resource of toRetry) {
          const info = this._pendingResources.get(resource);
          const options = info?.requestOptions || {};
          const key = JSON.stringify(options);
          if (!groupedRetries.has(key)) groupedRetries.set(key, { resources: [], options });
          groupedRetries.get(key).resources.push(resource);
        }
        // Only count the attempt as a retry when the request actually left for
        // OWLCMS. While disconnected the callback is a no-op, so we must not
        // burn through the retry budget and abandon resources that were never
        // truly requested.
        for (const { resources, options } of groupedRetries.values()) {
          const sent = this._requestResourcesCallback(resources, options);
          if (!sent) continue;
          for (const resource of resources) {
            const info = this._pendingResources.get(resource);
            if (!info) continue;
            info.retryCount++;
            info.requestedAt = now;
            if (info.retryCount >= RESOURCE_MAX_RETRIES) {
              info.gaveUp = true;
              logger.error(`[Hub] Giving up on resource '${resource}' after ${info.retryCount} retries (will retry if requested again)`);
            } else {
              // Exponential backoff capped at MAX_BACKOFF so slow large payloads
              // are not re-requested while still in transit.
              const backoff = Math.min(
                RESOURCE_RETRY_BASE_MS * 2 ** info.retryCount,
                RESOURCE_RETRY_MAX_BACKOFF_MS
              );
              info.nextRetryAt = now + backoff;
            }
          }
        }
      }

      // Stop spinning once nothing is left actively retrying. Abandoned
      // (gaveUp) entries are kept so they can be revived by a later request.
      if (!this._hasActivePendingResources()) this._stopResourceRetryLoop();
    }, RESOURCE_RETRY_POLL_MS);
  }

  _stopResourceRetryLoop() {
    if (!this._resourceRetryTimer) return;
    clearInterval(this._resourceRetryTimer);
    this._resourceRetryTimer = null;
  }

  refresh() {
    logger.log('[Hub] Forcing refresh - clearing ALL state (database, session, translations, flags)');
    // If OWLCMS disconnected, any previously latched protocol mismatch is no longer actionable.
    // Clear it so consumers return to "waiting" mode until a new connection establishes.
    this._protocolError = null;
    this.state = null;
    this.databaseState = null;
    this.fopUpdates = {};
    this.decisionBlocks = {};
    this._pendingResources.clear();
    this._stopResourceRetryLoop();
    this.databaseAthleteIndex = new Map();
    this.databaseTeamMap = new Map();
    this.lastDatabaseChecksum = null;
    this.lastDatabaseLoad = 0;
    this.flagsLoaded = false;
    this.flagsReady = false;
    this.logosLoaded = false;
    this.logosReady = false;
    this.picturesLoaded = false;
    this.picturesReady = false;
    this.gamxLoaded = false;
    this.gamxReady = false;
    // Clear translations completely so a reconnect forces a fresh translations_zip
    this.translations = {};
    this.lastTranslationsChecksum = null;
    this.translationsReady = false;
    
    // Also emit as EventEmitter for consumers using .on()
    this.emit('waiting', {
      message: 'Waiting for competition data...',
      timestamp: Date.now()
    });
    this._hasConfirmedFops = false;
    this.broadcast({
      type: 'waiting',
      message: 'Waiting for competition data...',
      timestamp: Date.now()
    });
  }

  /**
   * Compute team rankings (hub-specific logic)
   */
  getTeamRankings() {
    if (!this.state?.athletes) return [];

    const teamScores = {};
    
    for (const athlete of this.state.athletes) {
      if (!athlete.team || !athlete.total) continue;
      
      if (!teamScores[athlete.team]) {
        teamScores[athlete.team] = {
          name: athlete.team,
          athletes: [],
          totalScore: 0
        };
      }
      
      teamScores[athlete.team].athletes.push(athlete);
    }

    // Calculate team scores (top 3 athletes per team)
    for (const team of Object.values(teamScores)) {
      const sorted = team.athletes
        .filter(a => a.total > 0)
        .sort((a, b) => b.total - a.total);
      
      const top3 = sorted.slice(0, 3);
      team.totalScore = top3.reduce((sum, a) => sum + a.total, 0);
      team.topAthletes = top3;
    }

    return Object.values(teamScores)
      .sort((a, b) => b.totalScore - a.totalScore);
  }

  /**
   * Parse full competition database from OWLCMS
   * This handles the complete competition state sent via /database endpoint
   * Automatically detects V1 (legacy) or V2 (new) format and routes to appropriate parser
   */
  parseFullCompetitionData(params) {
    logger.log('[Hub] Parsing full competition database');
    
    // Route to V2 parser (only format supported)
    let result;
    result = parseV2Database(params);
    
    if (!result) {
      logger.error('[Hub] Failed to parse competition data');
      return null;
    }
    
    return result;
  }


}

// Export singleton instance
// Use globalThis to persist across HMR (Vite hot reload)
// Translations and other state persist - OWLCMS pushes fresh data when needed
if (!globalThis.__competitionHub) {
  globalThis.__competitionHub = new CompetitionHub();
}

// Mark Vite as ready after first startup
globalThis.__viteReady = true;

export const competitionHub = globalThis.__competitionHub;
if (!competitionHub.hasConfirmedFops) {
  competitionHub.hasConfirmedFops = () => competitionHub._hasConfirmedFops;
}