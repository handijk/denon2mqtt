import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createAdapter} from 'mqtt-interfaces-core';

import {AvrConnection} from '../lib/avr.js';
import {AvrBridge} from '../lib/bridge.js';
import {parsePinned} from '../lib/devices.js';
import {reason, withResult} from '../lib/result.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};

/**
 * A receiver at the other end of a socket: it answers queries, reports a change in the words of
 * the command, and in standby takes a volume line without a word and without doing anything.
 */
class FakeReceiver extends EventEmitter {
    constructor(world) {
        super();
        this.world = world;
        world.sockets.push(this);
        setImmediate(() => this.emit(world.refuse ? 'error' : 'connect', world.refuse && new Error('ECONNREFUSED')));
    }
    setEncoding() {}
    write(text, cb) {
        const line = text.trim();
        const {state} = this.world;
        setImmediate(() => {
            if (this.destroyed) {
                return;
            }
            cb();
            const m = /^(PW|MV)(.+)$/.exec(line);
            if (!m) {
                return;
            }
            if (m[2] !== '?' && !(state.PW === 'STANDBY' && m[1] !== 'PW')) {
                state[m[1]] = m[2];
            } else if (m[2] !== '?') {
                return;
            }
            this.emit('data', `${m[1]}${state[m[1]]}\r`);
        });
    }
    destroy() {
        this.destroyed = true;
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

describe('command results', () => {
    test('one result per command: ok, or the reason in one line, and the failure still thrown', async () => {
        const sent = [];
        const handler = async (parts, value) => {
            if (value === 'bad') {
                throw new Error('kitchen is not connected\n    at somewhere');
            }
        };
        const onSet = withResult((parts, result) => sent.push([parts.join('/'), result]), handler, {now: () => 1234});
        await onSet(['kitchen', 'volume'], 40);
        await assert.rejects(onSet(['kitchen', 'volume'], 'bad'), /kitchen is not connected/);
        assert.deepEqual(sent, [
            ['kitchen/volume', {ok: true, ts: 1234}],
            ['kitchen/volume', {ok: false, error: 'kitchen is not connected', ts: 1234}],
        ]);
        // a handler that throws before it returns a promise, and a throw that is not an Error
        const sync = withResult(
            (parts, result) => sent.push([parts.join('/'), result]),
            () => {
                throw 'no';
            },
            {now: () => 5},
        );
        await assert.rejects(sync(['x'], 1));
        assert.deepEqual(sent.at(-1), ['x', {ok: false, error: 'no', ts: 5}]);
        assert.equal(reason(''), 'failed', 'a result never comes without a reason');
    });

    test('on the wire: set/<path> is answered on result/<path> when the receiver has reported', async () => {
        // the adapter, the bridge and the connections as index.js makes them; MQTT and the sockets are fakes
        const client = new EventEmitter();
        client.published = [];
        client.publish = (topic, payload, options) => client.published.push([topic, payload, options]);
        client.subscribe = () => {};
        const warnings = [];
        const worlds = {
            living_room: {sockets: [], state: {PW: 'ON', MV: '35'}},
            kitchen: {sockets: [], refuse: true},
        };
        let bridge = null;
        const adapter = createAdapter({
            pkg: {name: 'denon2mqtt', version: '0.0.0'},
            config: {name: 'denon', mqttUrl: 'mqtt://fake', jsonPayloads: true, haDiscovery: false, statsInterval: 0},
            log: {...log, warn: (...words) => warnings.push(words.join(' '))},
            deviceLabel: 'avr',
            onSet: withResult(
                (parts, result) => adapter.publish(adapter.topic('result', ...parts), result),
                (parts, value) => bridge.handleSet(parts, value),
            ),
            mqttConnect: () => client,
        });
        bridge = new AvrBridge({
            adapter,
            config: {devices: parsePinned('living_room=10.0.0.1,kitchen=10.0.0.2'), zones: 1, volumeMax: 98},
            createConnection: (device) =>
                new AvrConnection({
                    host: device.host,
                    label: device.name,
                    log,
                    queries: ['PW?', 'MV?'],
                    reconnectMs: 10,
                    pollMs: 0,
                    createSocket: () => new FakeReceiver(worlds[device.key]),
                }),
            answerMs: 250,
        });
        adapter.start();
        bridge.start();
        client.emit('connect');
        const results = () =>
            client.published
                .filter(([topic]) => topic.startsWith('denon/result/'))
                .map(([topic, payload, options]) => [topic, JSON.parse(payload), options]);
        const set = async (path, payload) => {
            const before = results().length;
            client.emit('message', `denon/set/${path}`, Buffer.from(payload));
            await until(`a result for ${path}`, () => results().length > before);
            assert.equal(results().length, before + 1, 'one result per command');
            const [topic, result] = results().at(-1);
            return [topic, result.ok, result.error];
        };
        const status = (item) =>
            JSON.parse(client.published.findLast(([topic]) => topic === `denon/status/${item}`)[1]).val;
        await until('the receiver has told its state', () => status('living_room/online') === true);
        assert.equal(status('kitchen/online'), false, 'a receiver that is not there is on the broker as offline');

        assert.deepEqual(await set('living_room/volume', '40'), ['denon/result/living_room/volume', true, undefined]);
        assert.equal(status('living_room/volume'), 40);
        assert.deepEqual(await set('living_room/power', 'off'), ['denon/result/living_room/power', true, undefined]);
        // in standby the line is written and nothing happens: before, this was logged as sent
        assert.deepEqual(await set('living_room/volume', '45'), [
            'denon/result/living_room/volume',
            false,
            'living_room reports volume 40, not 45',
        ]);
        assert.equal(status('living_room/volume'), 40);
        assert.deepEqual(await set('kitchen/power', 'on'), [
            'denon/result/kitchen/power',
            false,
            'kitchen is not connected',
        ]);
        assert.deepEqual(await set('garage/power', 'on'), [
            'denon/result/garage/power',
            false,
            'unknown device garage',
        ]);
        assert.deepEqual(await set('living_room/muted', 'maybe'), [
            'denon/result/living_room/muted',
            false,
            'muted must be on or off, not "maybe"',
        ]);
        // the connection goes with the line still waiting to be written
        const before = results().length;
        client.emit('message', 'denon/set/living_room/power', Buffer.from('on'));
        worlds.living_room.sockets.at(-1).emit('close');
        await until('the result of the dropped line', () => results().length > before);
        assert.deepEqual(results().at(-1).slice(0, 2), [
            'denon/result/living_room/power',
            {
                ok: false,
                error: 'living_room: the connection went away before PWON was written',
                ts: results().at(-1)[1].ts,
            },
        ]);

        for (const [, result, options] of results()) {
            assert.equal(typeof result.ts, 'number');
            assert.ok(!options.retain, 'a result is not a state');
        }
        assert.equal(warnings.filter((line) => line.includes('failed:')).length, 5, 'the log keeps its warn lines');

        bridge.stop();
        assert.equal(status('living_room/online'), false, 'no receiver is left online on the broker');
    });
});
