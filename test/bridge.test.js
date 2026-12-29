import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {AvrBridge} from '../lib/bridge.js';
import {parsePinned, slugify} from '../lib/devices.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};

/**
 * A connection with a receiver behind it, as far as the bridge can see one: a line is written
 * (or not: `down`), and the receiver says what it has. It reports a state in the words of the
 * command that sets it, answers every query, and in standby takes volume, input and sound mode
 * lines without a word and without doing anything. `silent` is one that says nothing at all,
 * `deaf` one that reports its changes but answers no query.
 */
class FakeConnection extends EventEmitter {
    constructor(device, queries, calls) {
        super();
        this.device = device;
        this.queries = queries;
        this.calls = calls;
        this.state = {PW: 'ON', ZM: 'ON', MV: '35', MU: 'OFF', SI: 'CD', SV: 'OFF', MS: 'STEREO', Z2MU: 'OFF'};
        this.zone2 = {power: 'OFF', input: 'NET', volume: '50'};
        this.standby = false;
        this.silent = false;
        this.deaf = false;
        this.down = false;
    }
    connect() {
        this.calls.push(`${this.device.key}: connect ${this.device.host}:${this.device.port}`);
    }
    async send(line) {
        if (this.down) {
            throw new Error(`${this.device.name} is not connected`);
        }
        this.calls.push(`${this.device.key}: > ${line}`);
        // the write is confirmed first; what the receiver says to the line comes after that
        await new Promise((r) => setImmediate(r));
        setImmediate(() => {
            for (const answer of this.silent ? [] : this.receiver(line)) {
                this.emit('line', answer);
            }
        });
    }
    receiver(line) {
        const state = this.state;
        const zone2 = this.zone2;
        if (line === 'Z2?') {
            // as an AVR-X2500H answers it: power, input and volume
            return this.deaf ? [] : [`Z2${zone2.power}`, `Z2${zone2.input}`, `Z2${zone2.volume}`];
        }
        const q = /^(PW|ZM|MV|MU|SI|SV|MS|Z2MU)\?$/.exec(line);
        if (q) {
            return this.deaf ? [] : [`${q[1]}${state[q[1]]}`];
        }
        const z = /^Z2(ON|OFF|UP|DOWN|\d\d|[A-Z]+)$/.exec(line);
        if (z && !line.startsWith('Z2MU')) {
            if (z[1] === 'ON' || z[1] === 'OFF') {
                zone2.power = z[1];
                return [`Z2${z[1]}`];
            }
            if (zone2.power === 'OFF') {
                return [];
            }
            if (z[1] === 'UP' || z[1] === 'DOWN') {
                zone2.volume = String(Number(zone2.volume) + (z[1] === 'UP' ? 1 : -1));
                return [`Z2${zone2.volume}`];
            }
            zone2[/^\d\d$/.test(z[1]) ? 'volume' : 'input'] = z[1];
            return [`Z2${z[1]}`];
        }
        const c = /^(PW|ZM|MV|MU|SI|SV|MS|Z2MU)(.+)$/.exec(line);
        if (!c) {
            return [];
        }
        const [, item, value] = c;
        if (this.standby && item !== 'PW') {
            return [];
        }
        if (item === 'MV' && (value === 'UP' || value === 'DOWN')) {
            state.MV = String(Number(state.MV) + (value === 'UP' ? 1 : -1));
        } else if (item === 'MS' && value === 'MOVIE') {
            state.MS = 'DOLBY SURROUND'; // it picks the movie mode that fits the signal
        } else if (item === 'SI' && value === 'LASERDISC') {
            return []; // a source this model does not have
        } else {
            state[item] = value;
        }
        if (item === 'PW') {
            this.standby = value === 'STANDBY';
        }
        return [`${item}${state[item]}`];
    }
    stop() {
        this.calls.push(`${this.device.key}: stop`);
    }
}

async function until(what, check) {
    for (let i = 0; i < 500; i++) {
        if (check()) {
            return;
        }
        await new Promise((r) => setTimeout(r, 2));
    }
    assert.fail(`never happened: ${what}`);
}

function fakeAdapter() {
    const status = new Map();
    return {
        log,
        status,
        connected: null,
        pubStatus(item, value) {
            status.set(item, value);
        },
        setDeviceConnected(v) {
            this.connected = v;
        },
    };
}

function makeBridge(config = {}, extra = {}) {
    const adapter = fakeAdapter();
    const calls = [];
    const connections = new Map();
    const lines = {info: [], warn: []};
    const bridge = new AvrBridge({
        adapter,
        config: {
            devices: parsePinned('living_room=10.0.0.1, kitchen=10.0.0.2:2323'),
            zones: 2,
            volumeMax: 98,
            rawSet: false,
            ...config,
        },
        createConnection: (device, queries) => {
            const c = new FakeConnection(device, queries, calls);
            connections.set(device.key, c);
            return c;
        },
        log: {...log, info: (line) => lines.info.push(line), warn: (line) => lines.warn.push(line)},
        answerMs: 40,
        ...extra,
    });
    return {bridge, adapter, calls, connections, lines};
}

describe('bridge', () => {
    test('pinned receivers connect and their lines become items', () => {
        const {bridge, adapter, calls, connections} = makeBridge();
        bridge.start();
        assert.deepEqual(calls, ['living_room: connect 10.0.0.1:23', 'kitchen: connect 10.0.0.2:2323']);
        assert.equal(adapter.status.get('living_room/online'), false);
        assert.equal(adapter.status.get('kitchen/address'), '10.0.0.2');
        assert.equal(adapter.connected, false);
        assert.deepEqual(connections.get('kitchen').queries, [
            'PW?',
            'ZM?',
            'MV?',
            'MU?',
            'SI?',
            'SV?',
            'MS?',
            'Z2?',
            'Z2MU?',
        ]);
        const lr = connections.get('living_room');
        lr.emit('online');
        assert.equal(adapter.status.get('living_room/online'), true);
        assert.equal(adapter.connected, true);
        lr.emit('line', 'PWON');
        lr.emit('line', 'MV385');
        lr.emit('line', 'PSBAS 50');
        lr.emit('line', 'Z2NET');
        assert.equal(adapter.status.get('living_room/power'), 'ON');
        assert.equal(adapter.status.get('living_room/volume'), 38.5);
        assert.equal(adapter.status.get('living_room/zone2/input'), 'NET');
        assert.equal(adapter.status.has('living_room/PSBAS'), false);
        lr.emit('offline');
        assert.equal(adapter.connected, false);
        assert.deepEqual(
            bridge.deviceList().map((d) => [d.key, d.name, d.online]),
            [
                ['living_room', 'living_room', false],
                ['kitchen', 'kitchen', false],
            ],
        );
    });

    test('commands become protocol lines on the right receiver', async () => {
        const {bridge, calls} = makeBridge();
        bridge.start();
        await bridge.handleSet(['kitchen', 'power'], 'on');
        await bridge.handleSet(['living_room', 'volume'], 40.5);
        await bridge.handleSet(['living_room', 'zone2', 'input'], 'net');
        // each command line, then the query that makes the receiver report the item
        assert.deepEqual(calls.slice(2), [
            'kitchen: > PWON',
            'kitchen: > PW?',
            'living_room: > MV405',
            'living_room: > MV?',
            'living_room: > Z2NET',
            'living_room: > Z2?',
        ]);
        await assert.rejects(bridge.handleSet(['garage', 'power'], 'on'), /unknown device/);
        await assert.rejects(bridge.handleSet(['kitchen', 'raw'], 'PWON'), /--raw-set/);
        bridge.stop();
        assert.ok(calls.includes('kitchen: stop'));
    });

    test('a command is done when the receiver reports what it asked, not when its line is sent', async () => {
        const {bridge, connections, lines} = makeBridge();
        bridge.start();
        const lr = connections.get('living_room');
        await bridge.handleSet(['living_room', 'volume'], 40);
        await bridge.handleSet(['living_room', 'input'], 'bd');
        await bridge.handleSet(['living_room', 'muted'], true);
        assert.deepEqual(lines.info.slice(-3), [
            'living_room: volume 40 → MV40; the receiver reports volume 40',
            'living_room: input "bd" → SIBD; the receiver reports input "BD"',
            'living_room: muted true → MUON; the receiver reports muted true',
        ]);
        // a volume step names no value, and a sound mode comes back as the mode the receiver picks:
        // its report of the item is what there is
        await bridge.handleSet(['living_room', 'volume'], 'up');
        await bridge.handleSet(['living_room', 'sound_mode'], 'movie');
        assert.deepEqual(lines.info.slice(-2), [
            'living_room: volume "up" → MVUP; the receiver reports volume 41',
            'living_room: sound_mode "movie" → MSMOVIE; the receiver reports sound_mode "DOLBY SURROUND"',
        ]);

        // in standby it takes the line and does nothing: it still reports the old volume and input
        await bridge.handleSet(['living_room', 'power'], 'off');
        const before = lines.info.length;
        await assert.rejects(
            bridge.handleSet(['living_room', 'volume'], 50),
            /^Error: living_room reports volume 41, not 50$/,
        );
        await assert.rejects(
            bridge.handleSet(['living_room', 'input'], 'tv'),
            /^Error: living_room reports input "BD", not "TV"$/,
        );
        // a sound mode and a volume step name no value to miss; it answers the query, from standby
        await assert.rejects(
            bridge.handleSet(['living_room', 'sound_mode'], 'stereo'),
            /^Error: living_room is in standby and reports sound_mode "DOLBY SURROUND"$/,
        );
        await assert.rejects(
            bridge.handleSet(['living_room', 'volume'], 'down'),
            /^Error: living_room is in standby and reports volume 41$/,
        );
        await assert.rejects(
            bridge.handleSet(['living_room', 'zone2', 'volume'], 'up'),
            /^Error: living_room zone2 is off and reports zone2\/volume 50$/,
        );
        assert.equal(lines.info.length, before, 'nothing is logged as done');
        // power on is taken there, and told by the receiver's own report: it answers no query while it starts
        lr.deaf = true;
        await bridge.handleSet(['living_room', 'power'], 'on');
        lr.deaf = false;

        // a source the model does not have: the line is ignored, the input stays
        await assert.rejects(
            bridge.handleSet(['living_room', 'input'], 'laserdisc'),
            /^Error: living_room reports input "BD", not "LASERDISC"$/,
        );
        // a receiver that says nothing
        lr.silent = true;
        await assert.rejects(
            bridge.handleSet(['living_room', 'volume'], 30),
            /^Error: no report of volume from living_room within 0\.04 s$/,
        );
        lr.silent = false;
        // the connection goes while the answer is awaited, or before the line is written
        const waiting = assert.rejects(
            bridge.handleSet(['living_room', 'sound_mode'], 'stereo'),
            /^Error: living_room: the connection went away before the receiver reported sound_mode$/,
        );
        lr.silent = true;
        await until('the bridge waits for the report', () => lr.listenerCount('offline') === 2);
        lr.emit('offline');
        await waiting;
        lr.down = true;
        await assert.rejects(bridge.handleSet(['living_room', 'volume'], 30), /^Error: living_room is not connected$/);
        assert.equal(lr.listenerCount('line'), 1, 'nothing is left waiting on the connection');
        assert.equal(lr.listenerCount('offline'), 1);
    });

    test('a raw line is done when it is written; a volume above the limit is sent as the limit, and said', async () => {
        const {bridge, calls, lines} = makeBridge({rawSet: true, volumeMax: 60});
        bridge.start();
        await bridge.handleSet(['living_room', 'raw'], 'PSBAS 55');
        assert.deepEqual(calls.slice(2), ['living_room: > PSBAS 55'], 'no query: nothing is known about the line');
        assert.match(lines.info.at(-1), /PSBAS 55 \(written; what the receiver makes of a raw line is not checked\)$/);
        await bridge.handleSet(['living_room', 'volume'], 80);
        assert.deepEqual(lines.warn, ['living_room: volume 80 is outside 0 to 60 (--volume-max): 60 is sent']);
        assert.equal(lines.info.at(-1), 'living_room: volume 80 → MV60; the receiver reports volume 60');
        await bridge.handleSet(['living_room', 'volume'], 55);
        assert.equal(lines.warn.length, 1);
    });

    test('stopping leaves no receiver online', () => {
        const {bridge, adapter, connections} = makeBridge();
        bridge.start();
        connections.get('living_room').emit('online');
        assert.equal(adapter.status.get('living_room/online'), true);
        bridge.stop();
        assert.equal(adapter.status.get('living_room/online'), false);
        assert.equal(adapter.status.get('kitchen/online'), false);
        assert.deepEqual(
            bridge.deviceList().map((d) => d.online),
            [false, false],
        );
    });

    test('slugs and the device list', () => {
        assert.equal(slugify('Denon AVR-X2500H'), 'denon_avr_x2500h');
        assert.deepEqual(parsePinned('a=1.2.3.4'), [{name: 'a', host: '1.2.3.4', port: 23}]);
        assert.throws(() => parsePinned('1.2.3.4'), /not <name>=<host>/);
        // the second would have no topics of its own to show that it is left out
        assert.throws(
            () => parsePinned('Living-Room=10.0.0.1,living_room=10.0.0.2'),
            /^Error: --devices: "Living-Room" and "living_room" would share the topic living_room$/,
        );
    });
});
