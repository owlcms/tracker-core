/**
 * WebSocket server for receiving OWLCMS events
 * Handles wrapped messages with {type, payload, version} structure
 * 
 * TRACKER-CORE IMPLEMENTATION
 * This module provides attach/inject and standalone modes per API_REFERENCE.md
 */

import fs from 'fs/promises';
import path from 'path';
import { WebSocketServer } from 'ws';
import { captureMessage, LEARNING_MODE } from './utils/learning-mode.js';
import { startRecording } from './utils/protocol-recording.js';
import { logger } from './utils/logger.js';
import { extractEmbeddedDatabase } from './protocol/embedded-database.js';
import { checkBinaryProtocol, handleBinaryMessage } from './websocket/binary-handler.js';
import { extractAndValidateVersion } from './protocol/protocol-config.js';

// Marker placed at the very end of a keyed binary frame by OWLCMS so we can detect
// the optional key trailer: [payload][key bytes][4-byte key length][magic marker].
// Must match KEY_TRAILER_MAGIC in WebSocketEventSender.java.
const BINARY_KEY_TRAILER_MAGIC = Buffer.from([0xA5, 0x4B, 0x45, 0x59]);

/**
 * Detect and strip the optional key trailer appended after a binary payload.
 * Returns the clean payload (with the trailer removed) and the extracted key,
 * or the original buffer and a null key when no trailer is present (legacy /
 * unauthenticated senders).
 *
 * @param {Buffer} buf raw binary frame data
 * @returns {{ payload: Buffer, key: string|null }}
 */
function parseBinaryKeyTrailer(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < BINARY_KEY_TRAILER_MAGIC.length + 4) {
		return { payload: buf, key: null };
	}
	const magicStart = buf.length - BINARY_KEY_TRAILER_MAGIC.length;
	if (!buf.subarray(magicStart).equals(BINARY_KEY_TRAILER_MAGIC)) {
		return { payload: buf, key: null };
	}
	const keyLenPos = magicStart - 4;
	if (keyLenPos < 0) {
		return { payload: buf, key: null };
	}
	const keyLen = buf.readUInt32BE(keyLenPos);
	const keyStart = keyLenPos - keyLen;
	if (keyStart < 0) {
		return { payload: buf, key: null };
	}
	const key = buf.subarray(keyStart, keyStart + keyLen).toString('utf8');
	const payload = buf.subarray(0, keyStart);
	return { payload, key };
}

function configuredUpdateKey() {
	const key = process.env.OWLCMS_UPDATEKEY;
	return key == null || key.trim() === '' ? null : key;
}

function toOwlcmsMissingName(resource) {
	switch (resource) {
		case 'translations_zip':
			return 'translations';
		case 'flags_zip':
			return 'flags';
		case 'logos_zip':
			return 'logos';
		case 'pictures_zip':
			return 'pictures';
		default:
			return resource;
	}
}

function toOwlcmsMissingList(missing) {
	if (!Array.isArray(missing)) return [];
	return [...new Set(missing.map(toOwlcmsMissingName))];
}

// Routine replies never ask OWLCMS to rebuild its cached resource archives.
// Without an explicit refresh:false, OWLCMS treats a missing "database" as a refresh request.
// The sender is told, but not disconnected: OWLCMS reconnects at once when the socket is closed.
function sendProtocolRefusal(ws, reason, received) {
	ws.send(JSON.stringify({
		status: 400,
		error: 'Protocol version check failed',
		reason,
		details: {
			received,
			info: 'Please ensure OWLCMS is configured with the correct tracker WebSocket URL and is up to date'
		}
	}));
}

function preconditionResponse({ message, reason, missing }) {
	return {
		status: 428,
		message,
		reason,
		refresh: false,
		missing: toOwlcmsMissingList(missing)
	};
}

let wss = null;
let activeConnection = null; // Track active WebSocket connection for sending messages
let hubInstance = null; // Injected hub instance from attach/inject mode

// Global guard to prevent attaching WebSocket to the same server twice
// Uses a WeakMap keyed by server instance so each server can only have one WebSocket attached
const attachedServers = new WeakMap();

/**
 * Close the active OWLCMS connection to force a full reconnect
 * OWLCMS will automatically reconnect and resend all data (database, flags, translations, etc.)
 * @returns {boolean} true if connection was closed, false if no active connection
 */
export function closeConnection() {
	if (!activeConnection) {
		logger.warn('[WebSocket] No active connection to close');
		return false;
	}
	
	logger.info('[WebSocket] 🔌 Closing OWLCMS connection to force full reconnect...');
	try {
		activeConnection.close(1000, 'Refresh requested');
		return true;
	} catch (err) {
		logger.error('[WebSocket] Error closing connection:', err.message);
		return false;
	}
}

function sendPreconditionRequest({ missing, message, reason, logLabel, refresh = false }) {
	if (!activeConnection || activeConnection.readyState !== 1) {
		logger.warn(`[WebSocket] Cannot request ${logLabel} - no active OWLCMS connection`);
		return false;
	}

	if (!Array.isArray(missing) || missing.length === 0) {
		return false;
	}

	logger.info(`[WebSocket] ${message}: ${missing.join(', ')}`);
	// refresh=true asks OWLCMS to refresh the cached resources before responding.
	activeConnection.send(JSON.stringify({
		status: 428,
		message,
		reason,
		refresh: Boolean(refresh),
		missing: toOwlcmsMissingList(missing)
	}));
	return true;
}

/**
 * Request a fresh competition database from OWLCMS on the active WebSocket.
 *
 * Intended for document generators and other consumers that need a full,
 * current database snapshot before rendering.
 *
 * @returns {boolean} true if the request was sent, false if no active connection exists
 */
export function requestDatabaseRefresh() {
	return sendPreconditionRequest({
		missing: ['database'],
		message: 'Precondition Required: Fresh database requested',
		reason: 'database_refresh',
		logLabel: 'database refresh',
		refresh: true
	});
}

/**
 * Request resources from OWLCMS
 * Called by plugins when they need resources that aren't loaded yet
 * @param {string[]} resources - Array of resource types to request (e.g., ['flags_zip', 'logos_zip'])
 */
export function requestResources(resources, options = {}) {
	if (!resources || resources.length === 0) {
		return false;
	}

	return sendPreconditionRequest({
		missing: resources,
		message: options.message || 'Precondition Required: Plugin needs resources',
		reason: options.reason || 'plugin_preconditions',
		logLabel: options.logLabel || 'resources',
		refresh: options.refresh === true
	});
}

/**
 * Remove local asset directories so reconnects cannot reuse stale files.
 * This runs on every new WebSocket connection.
 */
async function purgeLocalAssetDirs(hub) {
	try {
		const baseDir = hub?.getLocalFilesDir?.() || path.join(process.cwd(), 'local');
		const targets = ['flags', 'logos', 'pictures', 'gamx', 'mappings'];
		for (const dir of targets) {
			const fullPath = path.join(baseDir, dir);
			try {
				await fs.rm(fullPath, { recursive: true, force: true });
				logger.info(`[WebSocket] Purged local asset dir: ${fullPath}`);
			} catch (err) {
				logger.warn(`[WebSocket] Failed to purge ${fullPath}: ${err.message}`);
			}
		}
	} catch (outerErr) {
		logger.warn(`[WebSocket] Failed to purge asset directories: ${outerErr.message}`);
	}
}

/**
 * Attach WebSocket handler to existing HTTP server (RECOMMENDED for production)
 * @param {object} options - Configuration options
 * @param {object} options.server - HTTP server instance to attach to
 * @param {string} [options.path='/ws'] - WebSocket endpoint path
 * @param {object} options.hub - CompetitionHub instance to use
 * @param {string} [options.localFilesDir] - Directory for OWLCMS ZIP resources
 * @param {string} [options.localUrlPrefix='/local'] - URL prefix for local assets
 * @param {function} [options.onConnect] - Callback when client connects
 * @param {function} [options.onAuthenticatedConnection] - Callback after the first authenticated message
 * @param {function} [options.onServerInfo] - Callback when OWLCMS reports its HTTP server information
 * @param {function} [options.onDisconnect] - Callback when client disconnects
 * @param {function} [options.onMessage] - Callback when message received
 * @param {function} [options.onError] - Callback on error
 * @returns {object} Handler with close() method
 */
export function attachWebSocketToServer(options = {}) {
	const { 
		server, 
		path = '/ws', 
		hub, 
		localFilesDir, 
		localUrlPrefix = '/local',
		onConnect,
		onAuthenticatedConnection,
		onServerInfo,
		onDisconnect,
		onMessage,
		onError
	} = options;
	
	if (!server) {
		throw new Error('attachWebSocketToServer requires server option');
	}
	if (!hub) {
		throw new Error('attachWebSocketToServer requires hub option');
	}
	
	// Prevent double-attach to the same server instance
	// This can happen when both start-with-ws.js and hooks.server.js try to attach
	if (attachedServers.has(server)) {
		logger.debug('[WebSocket] Server already has WebSocket attached, skipping duplicate');
		return attachedServers.get(server);
	}
	
	// Store injected hub instance
	hubInstance = hub;
	
	// Configure hub with local assets settings
	if (localUrlPrefix) {
		hub.setLocalUrlPrefix({ prefix: localUrlPrefix });
	}
	if (localFilesDir) {
		hub.setLocalFilesDir({ localFilesDir });
	}
	
	logger.info(`[WebSocket] Attaching to server at path ${path}`);
	logger.info(`[WebSocket] Local files directory: ${localFilesDir || 'default (./local)'}`);
	logger.info(`[WebSocket] Local URL prefix: ${localUrlPrefix}`);
	
	const handler = initWebSocketServer(server, path, {
		onConnect,
		onAuthenticatedConnection,
		onServerInfo,
		onDisconnect,
		onMessage,
		onError
	});
	
	// Mark this server as having WebSocket attached
	attachedServers.set(server, handler);
	
	return handler;
}

/**
 * Create standalone WebSocket server (for testing or simple deployments)
 * @param {object} options - Configuration options
 * @param {number} [options.port=8095] - Port to listen on
 * @param {string} [options.path='/ws'] - WebSocket endpoint path
 * @param {object} options.hub - CompetitionHub instance to use
 * @param {string} [options.localFilesDir] - Directory for OWLCMS ZIP resources
 * @param {string} [options.localUrlPrefix='/local'] - URL prefix for local assets
 * @param {function} [options.onConnect] - Callback when client connects
 * @param {function} [options.onAuthenticatedConnection] - Callback after the first authenticated message
 * @param {function} [options.onServerInfo] - Callback when OWLCMS reports its HTTP server information
 * @param {function} [options.onDisconnect] - Callback when client disconnects
 * @param {function} [options.onMessage] - Callback when message received
 * @param {function} [options.onError] - Callback on error
 * @returns {object} Server with close() method
 */
export async function createWebSocketServer(options = {}) {
	const { 
		port = 8095, 
		path = '/ws', 
		hub,
		localFilesDir,
		localUrlPrefix = '/local',
		onConnect,
		onAuthenticatedConnection,
		onServerInfo,
		onDisconnect,
		onMessage,
		onError
	} = options;
	
	if (!hub) {
		throw new Error('createWebSocketServer requires hub option');
	}
	
	// Store injected hub instance
	hubInstance = hub;
	
	// Configure hub with local assets settings
	if (localUrlPrefix) {
		hub.setLocalUrlPrefix({ prefix: localUrlPrefix });
	}
	if (localFilesDir) {
		hub.setLocalFilesDir({ localFilesDir });
	}
	
	logger.info(`[WebSocket] Creating standalone server on port ${port}${path}`);
	logger.info(`[WebSocket] Local files directory: ${localFilesDir || 'default (./local)'}`);
	logger.info(`[WebSocket] Local URL prefix: ${localUrlPrefix}`);
	
	// Create HTTP server wrapper for standalone mode
	const http = await import('http');
	const httpServer = http.createServer((req, res) => {
		res.writeHead(404);
		res.end('WebSocket endpoint only');
	});
	
	httpServer.listen(port, () => {
		logger.info(`[WebSocket] Standalone server listening on port ${port}`);
	});
	
	const handler = initWebSocketServer(httpServer, path, {
		onConnect,
		onAuthenticatedConnection,
		onServerInfo,
		onDisconnect,
		onMessage,
		onError
	});
	
	return {
		close: () => {
			handler.close();
			httpServer.close();
			logger.info('[WebSocket] Standalone server closed');
		}
	};
}

/**
 * Internal WebSocket server initialization
 * Used by both attach and standalone modes
 */
function initWebSocketServer(httpServer, wsPath = '/ws', callbacks = {}) {
	if (wss) {
		// Vite restarts its development server in the same process: the new HTTP server must accept OWLCMS as well
		logger.info('[WebSocket] Server already initialized, listening on the new HTTP server');
		listenForUpgrades(httpServer, wsPath);
		return { close: closeWebSocketServer };
	}
	
	wss = new WebSocketServer({
		noServer: true,
		pingInterval: 10000, // send ping every 10s to detect ghost connections
		pingTimeout: 5000,   // terminate if pong not received within 5s
	});
	if (!configuredUpdateKey()) {
		logger.warn('[WebSocket] OWLCMS_UPDATEKEY is not configured; running without WebSocket authentication');
	}
	
	// Inject requestResources callback into hub so it can request resources without circular import
	if (hubInstance && typeof hubInstance.setRequestResourcesCallback === 'function') {
		hubInstance.setRequestResourcesCallback(requestResources);
	}
	
		// Track if this is the first connection since server start
		let firstConnectionHandled = false;

		wss.on('connection', (ws, request) => {
			logger.info('[WebSocket] Client connected');
			const remoteAddress = request?.socket?.remoteAddress || ws?._socket?.remoteAddress || 'unknown remote';
			// learning mode: record every frame of this connection, both directions, in arrival order
			const recording = startRecording();
			if (recording) {
				const send = ws.send.bind(ws);
				ws.send = (data, ...rest) => {
					recording.recordOut(data);
					return send(data, ...rest);
				};
				ws.on('close', () => recording.close());
			}
			// Start purge immediately; message handling will await completion before processing any frames
			const purgePromise = purgeLocalAssetDirs(hubInstance);
			if (callbacks.onConnect) {
				try { callbacks.onConnect(ws); } catch (e) { logger.error('[WebSocket] onConnect error:', e); }
			}
			activeConnection = ws; // Store active connection for sending resource requests
			flushAndResetOnce();
			hubInstance.requestStartupResources?.();

			const expectedUpdateKey = configuredUpdateKey();
			let hasReportedServerAddress = false;
			function reportAuthenticatedConnection() {
				if (hasReportedServerAddress) return;
				hasReportedServerAddress = true;
				if (callbacks.onAuthenticatedConnection) {
					try {
						callbacks.onAuthenticatedConnection({ remoteAddress });
					} catch (e) {
						logger.error('[WebSocket] onAuthenticatedConnection error:', e);
					}
				}
			}
			function reportServerInfo(payload) {
				hasReportedServerAddress = true;
				if (callbacks.onServerInfo) {
					try {
						callbacks.onServerInfo({
							remoteAddress,
							port: payload?.port,
							scheme: payload?.scheme
						});
					} catch (e) {
						logger.error('[WebSocket] onServerInfo error:', e);
					}
				}
			}
			if (expectedUpdateKey) {
				logger.warn(`[WebSocket] OWLCMS authentication required for ${remoteAddress}`);
			}

			function checkFrameUpdateKey({ frameType, keyLabel, incomingKey }) {
				if (!expectedUpdateKey) {
					return true;
				}
				return incomingKey != null && String(incomingKey) === String(expectedUpdateKey);
			}

			function keyEdges(key) {
				if (key == null) {
					return '(none)';
				}
				const s = String(key);
				if (s.length === 0) {
					return '(empty)';
				}
				if (s.length === 1) {
					return `${s[0]}\u2026 (len 1)`;
				}
				return `${s[0]}\u2026${s[s.length - 1]} (len ${s.length})`;
			}

			// Per-connection state: preload document logos once after the first real database load.
			let hasRequestedStartupLogos = false;
			let pendingDatabaseChecksum = null;

			function requestDocumentLogosOnce(source) {
				if (hasRequestedStartupLogos || hubInstance?.logosLoaded) {
					return;
				}

				const requested = hubInstance.requestResources(['logos_zip'], {
					message: 'Precondition Required: Startup document resources needed',
					reason: 'startup_document_resources',
					logLabel: 'startup document resources'
				});
				if (!requested) {
					logger.warn(`[WebSocket] Unable to request logos_zip after ${source} database load`);
					return;
				}

				hasRequestedStartupLogos = true;
				logger.info(`[WebSocket] Requested logos_zip after ${source} database load for document plugins`);
			}

				// Helper to reset hub state only on the first connection after server start.
				// This runs before startup resources are requested so resources that arrive
				// before the database frame are not cleared by a later first-database reset.
				function flushAndResetOnce() {
					if (!firstConnectionHandled) {
						try {
							// Reset the database and translations in the hub
							hubInstance.databaseState = null;
							hubInstance.lastDatabaseChecksum = null;
							hubInstance.translations = {};
							hubInstance.lastTranslationsChecksum = null;
							// Clear flags, logos, and pictures (they will be reloaded via 428)
							hubInstance.flagsLoaded = false;
							hubInstance.logosLoaded = false;
							if (hubInstance.picturesLoaded !== undefined) hubInstance.picturesLoaded = false;
							if (hubInstance.gamxLoaded !== undefined) hubInstance.gamxLoaded = false;
							// Optionally clear any other relevant state here
							logger.info('[WebSocket] First connection: hub state reset, flags/pictures cleared');
						} catch (err) {
							logger.error('[WebSocket] Error during first connection reset:', err.message);
						}
						firstConnectionHandled = true;
					}
				}

			// Use raw message event which provides both data and a flag for isBinary
			ws.on('message', async (data, isBinary) => {
				// recorded on arrival, before any await, so the recording keeps the arrival order
				recording?.recordIn(data, isBinary);
				// Ensure purge completes before handling any incoming frames
				if (purgePromise) {
					try {
						await purgePromise;
					} catch (purgeErr) {
						logger.warn(`[WebSocket] Purge failed: ${purgeErr.message}`);
					}
				}
			// Strictly follow OWLCMS spec:
			// - If isBinary is true, frame is binary with [4-byte length][type][payload]
			// - If isBinary is false, frame is JSON text

			// Binary frames may carry an optional key trailer after the payload. Extract it
			// up front so the key can authenticate the connection and the clean payload can
			// be forwarded to the binary handler.
			let binaryPayload = data;
			let binaryKey = null;
			if (isBinary) {
				const parsed = parseBinaryKeyTrailer(data);
				binaryPayload = parsed.payload;
				binaryKey = parsed.key;
			}

			// Check authentication for every binary frame before peeking at type or
			// processing any payload. Text frames are checked below immediately after
			// parsing the envelope, before capture/version validation/payload handlers.
			if (isBinary && !checkFrameUpdateKey({ frameType: 'binary', keyLabel: 'trailerKey', incomingKey: binaryKey })) {
				logger.warn(`[WebSocket] Binary frame ignored for ${remoteAddress} - missing/invalid updateKey trailer (received key ${keyEdges(binaryKey)})`);
				ws.send(JSON.stringify({ status: 401, message: 'Not authenticated. Binary frame requires a valid updateKey' }));
				ws.close(1008, 'Unauthorized: binary frame requires a valid updateKey');
				return;
			}
			
			if (isBinary) {
				// Binary frame: [4-byte versionLength][version][4-byte typeLength][type UTF-8][binary payload]
				try {
					// Refuse before anything is flushed or captured, so an old sender cannot wipe the loaded database
					const protocolRefusal = checkBinaryProtocol(binaryPayload, hubInstance);
					if (protocolRefusal) {
						sendProtocolRefusal(ws, protocolRefusal.reason, protocolRefusal.received);
						return;
					}
					reportAuthenticatedConnection();
					if (process.env.BINARY_DEBUG === 'true') {
						logger.debug('[WebSocket] Binary frame received, routing to binary handler');
					}
					// Detect if this is a database_zip or database binary and flush/reset only on first connection
					let typeString = null;
					try {
						if (binaryPayload.length >= 8) {
							const firstLength = binaryPayload.readUInt32BE(0);
							let offset = 4 + firstLength;
							if (binaryPayload.length >= offset + 4) {
								const typeLength = binaryPayload.readUInt32BE(offset);
								offset += 4;
								if (binaryPayload.length >= offset + typeLength) {
									typeString = binaryPayload.slice(offset, offset + typeLength).toString('utf8');
								}
							}
						}
						if (!typeString && binaryPayload.length >= 4) {
							const typeLength = binaryPayload.readUInt32BE(0);
							if (binaryPayload.length >= 4 + typeLength) {
								typeString = binaryPayload.slice(4, 4 + typeLength).toString('utf8');
							}
						}
					} catch (peekErr) {}
					if (typeString && (typeString === 'database_zip' || typeString === 'database')) {
						flushAndResetOnce();
					}
					const binaryMetadata = {};
					if (typeString && (typeString === 'database_zip' || typeString === 'database')) {
						binaryMetadata.databaseChecksum = pendingDatabaseChecksum;
						pendingDatabaseChecksum = null;
					}
					await handleBinaryMessage(binaryPayload, hubInstance, binaryMetadata);
					if (typeString && (typeString === 'database_zip' || typeString === 'database')) {
						requestDocumentLogosOnce('binary');
					}
					return;
				} catch (binaryError) {
					logger.error('[WebSocket] ERROR: Unable to process binary message:', binaryError.message);
					ws.send(JSON.stringify({ error: `Unable to process binary message: ${binaryError.message}` }));
					return;
				}
			}

			// Text frame: JSON with {"version":"2.0.0","type":"...","payload":{...}}
			try {
				const message = JSON.parse(data.toString());
				const messageType = message.type ? message.type.toUpperCase() : 'OTHER';
				logger.debug(`[WebSocket] Text frame received, message type: ${messageType}`);

				if (!message.type || !message.payload) {
					ws.send(JSON.stringify({ error: 'Invalid message format. Expected {version, type, payload}' }));
					return;
				}

				// If a shared secret is configured, enforce it on every text frame before
				// accepting, capturing, validating, or processing the payload.
				if (expectedUpdateKey) {
					const incomingKey = message.payload?.updateKey || message.payload?.update_key || message.payload?.updatekey;
					if (!checkFrameUpdateKey({ frameType: 'text', keyLabel: 'payloadKey', incomingKey })) {
						logger.warn(`[WebSocket] Text frame ignored for ${remoteAddress} - missing/invalid OWLCMS_UPDATEKEY`);
						ws.send(JSON.stringify({ status: 401, message: 'Access not authorized' }));
						ws.close(1008, 'Unauthorized: invalid updateKey');
						return;
					}
				}
				
				// Validate protocol version
				const versionCheck = extractAndValidateVersion(message);
				if (!versionCheck.valid) {
					logger.error(`[WebSocket] ❌ Version validation failed: ${versionCheck.error}`);
					try {
						hubInstance?.reportProtocolError?.({
							reason: versionCheck.error,
							received: versionCheck.version,
							minimum: versionCheck.minimum,
							source: 'text'
						});
					} catch (e) {
						// Non-fatal: UI surfacing only
					}
					sendProtocolRefusal(ws, versionCheck.error, versionCheck.version);
					return;
				}
				logger.debug(`[WebSocket] ✅ Protocol version validated: ${versionCheck.version}`);
				if (messageType !== 'SERVER_INFO') {
					reportAuthenticatedConnection();
				}
				try {
					hubInstance?.clearProtocolError?.();
				} catch (e) {
					// Non-fatal
				}
				
				// Capture message in learning mode using explicit WebSocket type
				if (LEARNING_MODE) {
					const explicitType = getCaptureLabel(messageType, message.payload);
					// Do not include a redundant 'WEBSOCKET' token in sample filenames
					captureMessage(message.payload || message, data.toString(), '', explicitType);
				}
				
				const hasBundledDatabase = Object.prototype.hasOwnProperty.call(message.payload, 'database');
				if (hasBundledDatabase) {
					await handleDatabaseEnvelope(message.payload);
				}

				// Route based on message type
				let result;
				switch (message.type) {
					case 'server_info':
						reportServerInfo(message.payload);
						result = { status: 200, message: 'Server info accepted' };
						break;
					case 'database':
						flushAndResetOnce();
						result = await handleDatabaseMessage(message.payload);
						break;
					case 'database_metadata':
						pendingDatabaseChecksum = message.payload.databaseChecksum || null;
						result = { status: 200, message: 'Database metadata accepted' };
						break;
					case 'update':
						result = await handleUpdateMessage(message.payload, hasBundledDatabase);
						break;
					case 'timer':
						result = await handleTimerMessage(message.payload, hasBundledDatabase);
						break;
					case 'decision':
						result = await handleDecisionMessage(message.payload, hasBundledDatabase);
						break;
					default:
						result = await handleGenericMessage(message.payload, hasBundledDatabase, message.type);
				}

					if (message.type === 'database' || hasBundledDatabase) {
						requestDocumentLogosOnce(hasBundledDatabase ? 'embedded' : 'text');
					}

				ws.send(JSON.stringify(result));
			} catch (error) {
				logger.error('[WebSocket] ERROR: Unable to parse JSON text frame:', error.message);
				ws.send(JSON.stringify({ error: `Unable to parse JSON: ${error.message}` }));
			}
		});

		ws.on('close', () => {
			logger.info('[WebSocket] Client disconnected');
			if (activeConnection === ws) {
				activeConnection = null;
			}
			if (callbacks.onDisconnect) {
				try { callbacks.onDisconnect(ws); } catch (e) { logger.error('[WebSocket] onDisconnect error:', e); }
			}
		});

		ws.on('error', (error) => {
			logger.error('[WebSocket] Connection error:', error.message);
			logger.error('[WebSocket] Error details:', error.stack);
			if (callbacks.onError) {
				try { callbacks.onError(error, ws); } catch (e) { logger.error('[WebSocket] onError callback error:', e); }
			}
		});

		// Detect disconnection (normal) vs crash (abnormal)
		ws.on('close', (code, reason) => {
			if (code >= 4000) {
				logger.error(`[WebSocket] Abnormal close: code=${code}, reason="${reason}"`);
			} else {
				logger.info(`[WebSocket] Client disconnected normally: code=${code}, reason="${reason}"`);
			}

			try {
				// When the OWLCMS connection closes, force the hub into a waiting state
				// so browsers show 'Waiting for Competition Data'. This avoids stale UI
				// when the authoritative source disconnects.
				logger.info('[WebSocket] OWLCMS connection closed - forcing hub refresh (entering waiting state)');
				hubInstance.refresh();
			} catch (err) {
				logger.error('[WebSocket] Error while refreshing hub state after WS close:', err?.message || err);
			}
		});
	});
	
	listenForUpgrades(httpServer, wsPath);

	logger.info(`[WebSocket] Server initialized on ${wsPath} endpoint`);
	
	return { close: closeWebSocketServer };
}

function closeWebSocketServer() {
	if (wss) {
		wss.close();
		wss = null;
		activeConnection = null;
		logger.info('[WebSocket] Server closed');
	}
}

/**
 * Accept the connection of OWLCMS on an HTTP server
 */
function listenForUpgrades(httpServer, wsPath) {
	httpServer.on('upgrade', (request, socket, head) => {
		const { pathname } = new URL(request.url, `http://${request.headers.host}`);
		
		const localPort = request.socket.localPort;
		logger.debug(`[WebSocket] Upgrade request received for: ${pathname} from ${request.socket.remoteAddress} on local port ${localPort}`);

		if (pathname !== wsPath) {
			logger.debug(`[WebSocket] Ignoring upgrade for ${pathname} (expected ${wsPath})`);
			return; // Allow other upgrade listeners (e.g., Vite HMR) to handle
		}

		if (activeConnection !== null && activeConnection.readyState === 1 /* OPEN */) {
			const remote = request.socket.remoteAddress;
			logger.warn(`[WebSocket] Rejecting second connection from ${remote} — active OWLCMS connection already exists`);
			socket.write('HTTP/1.1 409 Conflict\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nWebSocket already connected\r\n');
			socket.destroy();
			return;
		}

		logger.debug(`[WebSocket] Handling upgrade for ${wsPath}`);
		wss.handleUpgrade(request, socket, head, (ws) => {
			wss.emit('connection', ws, request);
		});
	});
}

/**
 * Sanity check after database load
 * Verifies database structure and data integrity
 */
function verifySanityAfterDatabase() {
	try {
		const db = hubInstance.getDatabaseState();
		if (!db) {
			logger.warn('[Sanity] ⚠️  Database state is null');
			return false;
		}

		// Verify required fields
		if (!Array.isArray(db.athletes) || db.athletes.length === 0) {
			logger.warn('[Sanity] ⚠️  Database has no athletes');
			return false;
		}

		// Verify athlete IDs are unique
		const athleteIds = new Set();
		for (const athlete of db.athletes) {
			if (athlete.id && athleteIds.has(athlete.id)) {
				logger.warn(`[Sanity] ⚠️  Duplicate athlete ID: ${athlete.id}`);
				return false;
			}
			if (athlete.id) athleteIds.add(athlete.id);
		}

		// Log sanity results
		const groupCount = Array.isArray(db.ageGroups) ? db.ageGroups.length : 0;
		logger.info(`[Sanity] ✅ Database: ${db.athletes.length} athletes, ${groupCount} age groups, ${athleteIds.size} unique IDs`);
		return true;
	} catch (error) {
		logger.error(`[Sanity] ❌ Database verification failed:`, error.message);
		return false;
	}
}

/**
 * Handle database message - same payload as POST /database
 */
async function handleDatabaseMessage(payload) {
        // Check if this is an empty database message (athletes array absent or empty)
        const hasAthletes = Array.isArray(payload.athletes) && payload.athletes.length > 0;

        if (!hasAthletes) {
                // Empty database - expecting binary to follow
				logger.info('[WebSocket] Empty database message received - expecting database_zip binary message');
				logger.info(`[WebSocket]   Competition: ${payload.competition?.name || 'unknown'}`);
				logger.info(`[WebSocket]   Waiting up to 5 seconds for database_zip binary frame...`);

                // Store metadata and set pending state
                const result = hubInstance.handleFullCompetitionData(payload);

                return {
                        status: 202,
                        message: 'Empty database stored - expecting database_zip binary message',
                        pending: true,
                        reason: 'awaiting_binary_database',
                        timeout: 5000
                };
        }

        // Full database (has athletes)
	const result = hubInstance.handleFullCompetitionData(payload);
	
	if (result.accepted) {
		logger.info('[WebSocket] ✅ Full competition data accepted and loaded');
		
		// Run sanity check after successful database load
		verifySanityAfterDatabase();
		
		// OWLCMS sends translations_zip and flags_zip at socket open via startup callback
		// Don't request them again after database is received - they will arrive independently
		return { status: 200, message: 'Full competition data loaded successfully' };
	} else {
		logger.error('[WebSocket] ❌ Failed to process full competition data');
		return { status: 500, message: result.reason || 'Unable to process full competition data' };
	}
}

/**
 * Handle update message - same payload as POST /update
 */
async function handleUpdateMessage(payload, hasBundledDatabase = false) {
	const uiEvent = payload.uiEvent || '';

	const result = hubInstance.handleOwlcmsMessage(payload, 'update');
	const latched = startupLatchResponse('Update');
	if (latched) {
		return latched;
	}

	if (hasBundledDatabase) {
		logger.info(`[WebSocket] Update received (${uiEvent || 'update'}) with embedded database payload`);
	}

	return mapHubResultToResponse(result, 'update');
}

/**
 * Handle timer message - same payload as POST /timer
 */
async function handleTimerMessage(payload, hasBundledDatabase = false) {
	const result = hubInstance.handleOwlcmsMessage(payload, 'timer');
	const latched = startupLatchResponse('Timer');
	if (latched) {
		return latched;
	}

	return mapHubResultToResponse(result, 'timer');
}

/**
 * Handle decision message - same payload as POST /decision
 */
async function handleDecisionMessage(payload, hasBundledDatabase = false) {
	const result = hubInstance.handleOwlcmsMessage(payload, 'decision');
	const latched = startupLatchResponse('Decision');
	if (latched) {
		return latched;
	}

	return mapHubResultToResponse(result, 'decision');
}

async function handleDatabaseEnvelope(envelopePayload) {
	if (!envelopePayload) return;
	const envelopeClone = typeof envelopePayload === 'object' && envelopePayload !== null ? envelopePayload : { database: envelopePayload };
	const embeddedDatabase = extractEmbeddedDatabase(envelopeClone);

	if (embeddedDatabase.error) {
		throw new Error('Invalid database payload format');
	}

	if (!embeddedDatabase.hasDatabase) {
		return;
	}

	const result = hubInstance.handleFullCompetitionData(embeddedDatabase.payload);
	if (!result?.accepted) {
		throw new Error(result?.reason || 'Failed to process bundled database payload');
	}

	if (embeddedDatabase.checksum) {
		logger.info(`[WebSocket] Embedded database processed (checksum ${embeddedDatabase.checksum})`);
	}
}

function mapHubResultToResponse(result, messageType) {
	if (!result) {
		return { status: 500, message: `Unable to process ${messageType}` };
	}

	if (result.accepted) {
		return { status: 200, message: `${capitalize(messageType)} processed` };
	}

	if (result.retry) {
		return { status: 202, message: 'Database load in progress, please retry' };
	}

	if (result.needsData) {
		return startupLatchResponse(capitalize(messageType)) || { status: 200, message: `${capitalize(messageType)} processed` };
	}

	return { status: 500, message: result.reason || `Unable to process ${messageType}` };
}

/**
 * Answer while the start latch is closed (database or translations not yet received), null once it is open.
 * The missing resources are asked for once (428); while that request is outstanding the answer is 202, so OWLCMS
 * does not send them again. The message itself has been applied either way.
 */
function startupLatchResponse(label) {
	const latch = hubInstance.startupLatch();
	if (latch.ready) {
		return null;
	}
	if (latch.request.length > 0) {
		logger.warn(`[WebSocket] ${label} processed, requesting startup data: ${latch.request.join(', ')}`);
		return preconditionResponse({
			message: 'Precondition Required: Missing required data',
			reason: 'missing_preconditions',
			missing: latch.request
		});
	}
	logger.debug(`[WebSocket] ${label} processed, waiting for startup data: ${latch.waitingFor.join(', ')}`);
	return {
		status: 202,
		message: `${label} processed, waiting for startup data`,
		reason: 'waiting_for_startup_data',
		waitingFor: toOwlcmsMissingList(latch.waitingFor)
	};
}

/**
 * Handle translations message - contains all locales (language or language-country format)
 */
function capitalize(value) {
	return typeof value === 'string' && value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

async function handleGenericMessage(payload, hasBundledDatabase, type) {
	if (!hubInstance.getDatabaseState() && !hasBundledDatabase) {
		logger.warn(`[WebSocket] ${type} message received but no database - requesting database`);
		hubInstance.handleOwlcmsMessage(payload, type || 'generic');
		return startupLatchResponse(capitalize(type || 'message'))
			|| { status: 200, message: `${capitalize(type || 'message')} processed` };
	}

	const result = hubInstance.handleOwlcmsMessage(payload, type || 'generic');
	return mapHubResultToResponse(result, type || 'message');
}

function getCaptureLabel(messageType, payload = {}) {
	if (messageType !== 'UPDATE') return messageType;
	const uiEvent = typeof payload.uiEvent === 'string' ? payload.uiEvent.trim() : '';
	if (!uiEvent) return messageType;
	return `${messageType}-${sanitizeLabel(uiEvent)}`;
}

function sanitizeLabel(value) {
	return value
		.toUpperCase()
		.replace(/\s+/g, '_')
		.replace(/[^A-Z0-9_-]/g, '');
}
