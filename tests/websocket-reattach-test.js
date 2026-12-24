/**
 * Vite restarts its development server in the same process, with a new HTTP server.
 * OWLCMS must be able to connect again.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { CompetitionHub } from '../src/competition-hub.js';
import { attachWebSocketToServer } from '../src/websocket/index.js';

const localFilesDir = mkdtempSync(join(tmpdir(), 'tracker-core-'));
const hub = new CompetitionHub();
let connections = 0;

async function startServer() {
	const server = createServer();
	const handler = attachWebSocketToServer({ server, hub, localFilesDir, onConnect: () => { connections += 1; } });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return { server, handler };
}

async function connect(server) {
	const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`, { handshakeTimeout: 2000 });
	await once(client, 'open');
	return client;
}

const first = await startServer();
const firstClient = await connect(first.server);
firstClient.terminate();
await once(firstClient, 'close');
first.server.close();

const second = await startServer();
await new Promise((resolve) => setTimeout(resolve, 100)); // the server sees that the first connection is closed
const secondClient = await connect(second.server);
assert.equal(connections, 2);

secondClient.terminate();
second.handler.close();
second.server.close();
rmSync(localFilesDir, { recursive: true, force: true });
console.log('✅ websocket reattach test passed');
process.exit(0);
