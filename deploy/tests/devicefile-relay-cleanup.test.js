'use strict';
// A device file download (Files tab) is relayed as browser HTTP response <-> server <-> agent websocket, and both
// halves count in the server's "Relay Sessions". When the browser left mid-download, nothing closed the agent side:
// the agent socket stayed paused waiting for a res.write() callback that Node.js never calls once the browser's
// socket is destroyed, so the relay, its two counted sessions and the agent's TCP connection were held forever.
// The real meshdevicefile.js runs here against stand-in browser responses, agent websockets and server state.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const devicefile = require(path.join(__dirname, '../../meshdevicefile.js'));

const domain = { id: '' };
const user = { _id: 'user//admin', name: 'admin' };
const RELAY_ID = 'abcdefghijkl';

function makeServer() {
    const agentCommands = [];
    const server = {
        relaySessionCount: 0, relaySessionErrorCount: 0, wsrelays: {}, wsPeerRelays: {},
        meshes: { 'mesh//m': { consent: 0 } },
        wsagents: { 'node//n': { dbMeshKey: 'mesh//m', dbNodeKey: 'node//n', send: (msg) => agentCommands.push(JSON.parse(msg)) } },
        GetNodeRights: () => 0xFFFFFFFF,
        parent: {
            debug() { }, multiServer: null, loginCookieEncryptionKey: 'key', DispatchEvent() { },
            encodeCookie: () => 'rauth', decodeCookie: (c) => ((c === 'rauth') ? { ruserid: user._id } : null),
            GetRoutingServerIdNotSelf: () => null
        }
    };
    return { server, agentCommands };
}

// A browser HTTP response. write() keeps its callback without calling it, as Node.js does once the socket is gone.
function makeResponse() {
    const res = new EventEmitter();
    res.destroyed = false;
    res.writes = [];
    res.ended = 0;
    res.write = (data, callback) => { res.writes.push(callback); return true; };
    res.end = () => { res.ended++; };
    res.set = () => { };
    res.sendStatus = (status) => { res.status = status; };
    res.browserLeaves = () => { res.destroyed = true; res.emit('close'); };
    return res;
}

function makeAgentSocket() {
    const ws = new EventEmitter();
    ws.sent = [];
    ws.closed = 0;
    ws._socket = { paused: false, setKeepAlive() { }, pause() { this.paused = true; }, resume() { this.paused = false; } };
    ws.send = (data) => { ws.sent.push(data); };
    ws.close = () => { ws.closed++; };
    return ws;
}

function browserDownload(server, res) {
    const req = { query: { id: RELAY_ID, f: 'C:\\Users\\admin\\big.bin' }, clientIp: '198.51.100.1' };
    return devicefile.CreateMeshDeviceFile(server, null, res, req, domain, user, 'mesh//m', 'node//n');
}

function agentConnects(server, ws, rauth) {
    const req = { query: { id: RELAY_ID, rauth: (rauth === undefined) ? 'rauth' : rauth }, clientIp: '203.0.113.7' };
    return devicefile.CreateMeshDeviceFile(server, ws, null, req, domain);
}

test('the browser leaving mid-download closes the paused agent side and releases the relay', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { server, agentCommands } = makeServer();
    const res = makeResponse(), ws = makeAgentSocket();
    browserDownload(server, res);
    assert.equal(agentCommands.length, 1, 'the agent was asked to open the file tunnel');
    agentConnects(server, ws);
    assert.deepEqual(ws.sent.slice(0, 1), ['c'], 'the relay paired and started the transfer');
    assert.equal(server.relaySessionCount, 2);

    ws.emit('message', Buffer.from('file data'));
    assert.equal(ws._socket.paused, true, 'the agent socket waits for the browser write');

    res.browserLeaves();
    assert.equal(server.relaySessionCount, 0, 'both counted sessions are released');
    assert.deepEqual(Object.keys(server.wsrelays), [], 'the relay entry is removed');
    assert.equal(ws.closed, 1, 'the agent websocket is closed (ws destroys it after its close timeout)');

    ws.emit('close');
    assert.equal(server.relaySessionCount, 0, 'the agent socket closing later does not count again');
});

test('a completed download is cleaned up once, even though the response then emits close', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { server } = makeServer();
    const res = makeResponse(), ws = makeAgentSocket();
    browserDownload(server, res);
    agentConnects(server, ws);
    ws.emit('message', JSON.stringify({ op: 'ok', size: 9 }));
    ws.emit('message', Buffer.from('file data'));
    res.writes[0]();
    assert.equal(ws._socket.paused, false, 'a completed write resumes the agent socket');

    ws.emit('close');
    assert.equal(server.relaySessionCount, 0);
    assert.equal(res.ended, 1, 'the HTTP response is ended');
    assert.deepEqual(Object.keys(server.wsrelays), []);

    res.browserLeaves(); // Node.js emits close on every finished response.
    assert.equal(server.relaySessionCount, 0, 'no second decrement');
    assert.equal(res.ended, 1);
});

test('the browser leaving before the agent connects releases the waiting relay', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { server } = makeServer();
    const res = makeResponse();
    browserDownload(server, res);
    assert.equal(server.relaySessionCount, 1);
    res.browserLeaves();
    assert.equal(server.relaySessionCount, 0);
    assert.deepEqual(Object.keys(server.wsrelays), []);
    t.mock.timers.tick(30000);
    assert.equal(server.relaySessionCount, 0, 'the old wait timeout does nothing more');

    // The agent arrives late: it waits alone and the existing 30 second timeout closes it.
    const ws = makeAgentSocket();
    agentConnects(server, ws);
    assert.equal(server.relaySessionCount, 1);
    t.mock.timers.tick(30000);
    assert.equal(ws.closed, 1);
    assert.equal(server.relaySessionCount, 0);
    assert.deepEqual(Object.keys(server.wsrelays), []);
});

test('a browser that left before the handler ran is released at once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { server } = makeServer();
    const res = makeResponse();
    res.destroyed = true; // Its close event fired before the device rights lookup finished.
    browserDownload(server, res);
    assert.equal(server.relaySessionCount, 0);
    assert.deepEqual(Object.keys(server.wsrelays), []);
});

test('an offline agent answers 404 and releases the counted session', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { server } = makeServer();
    server.wsagents = {};
    const res = makeResponse();
    browserDownload(server, res);
    assert.equal(res.status, 404);
    res.browserLeaves(); // Node.js emits close after the 404 response is sent.
    assert.equal(server.relaySessionCount, 0);
    assert.deepEqual(Object.keys(server.wsrelays), []);
});

test('an unauthenticated agent-side connection is dropped without being counted', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { server } = makeServer();
    const ws = makeAgentSocket();
    agentConnects(server, ws, 'forged');
    assert.equal(ws.closed, 1);
    assert.equal(server.relaySessionCount, 0);
    assert.deepEqual(Object.keys(server.wsrelays), []);
});
