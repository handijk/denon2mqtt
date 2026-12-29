import {test, describe, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';

import {AvrConnection} from '../lib/avr.js';

const log = {info() {}, warn() {}, debug() {}, error() {}};

/**
 * As strict as net.Socket: a write is confirmed through its callback, later, with the error if
 * there is one; nothing is confirmed by `write` returning. `world.answers` makes it a receiver
 * that answers what it is asked (a real one answers every query).
 */
class FakeSocket extends EventEmitter {
    constructor(world) {
        super();
        this.world = world;
        this.written = [];
        world.sockets.push(this);
        if (world.refuse) {
            setImmediate(() => this.emit('error', new Error('ECONNREFUSED')));
        } else {
            setImmediate(() => this.emit('connect'));
        }
    }
    setEncoding() {}
    write(s, cb) {
        if (this.world.writeThrows) {
            throw new Error(this.world.writeThrows);
        }
        this.written.push(s);
        this.world.written.push(s);
        if (this.world.holdWrites) {
            return;
        }
        const failure = this.world.writeError;
        setImmediate(() => {
            cb?.(failure ? new Error(failure) : undefined);
            const answer = this.world.answers?.[s.trim()];
            if (answer && !this.destroyed && !failure) {
                this.emit('data', `${answer}\r`);
            }
        });
    }
    destroy() {
        this.destroyed = true;
    }
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** Wait for something instead of for a number of milliseconds: a loaded machine is slow, not wrong. */
async function until(what, check) {
    for (let i = 0; i < 500; i++) {
        if (check()) {
            return;
        }
        await tick(2);
    }
    assert.fail(`never happened: ${what}`);
}

function connection(world, extra = {}) {
    const events = [];
    const warnings = [];
    const c = new AvrConnection({
        host: '10.0.0.1',
        label: 'avr',
        log: {...log, warn: (line) => warnings.push(line)},
        queries: ['PW?', 'MV?'],
        reconnectMs: 10,
        pollMs: 0,
        createSocket: () => new FakeSocket(world),
        ...extra,
    });
    for (const ev of ['online', 'offline', 'line']) {
        c.on(ev, (p) => events.push([ev, p]));
    }
    return {c, events, warnings};
}

describe('receiver connection', () => {
    // The connection's own timers do not keep a process alive (unref): in the bridge the sockets
    // do that. Here nothing else does, and on Node 22 a test that waits for a command behind the
    // pause between two lines ends with "the event loop has already resolved".
    let alive;
    before(() => {
        alive = setInterval(() => {}, 1000);
    });
    after(() => clearInterval(alive));

    test('connects, asks for the state with a pause between the lines, splits what comes back', async () => {
        const world = {sockets: [], written: [], refuse: false};
        const {c, events} = connection(world);
        c.connect();
        await until('connected', () => c.connected);
        assert.deepEqual(events, [], 'not online before it has said something');
        assert.deepEqual(world.written, ['PW?\r'], 'one line at a time');
        await tick(70);
        assert.deepEqual(world.written, ['PW?\r', 'MV?\r']);
        world.sockets[0].emit('data', 'PWON\rMV3');
        assert.deepEqual(events[0], ['online', undefined]);
        world.sockets[0].emit('data', '85\rMVMAX 98\r\n');
        assert.deepEqual(
            events.filter((e) => e[0] === 'line').map((e) => e[1]),
            ['PWON', 'MV385', 'MVMAX 98'],
        );
        c.stop();
        assert.equal(world.sockets[0].destroyed, true);
    });

    test('a closed connection comes back, a refused one keeps trying quietly, a stopped one does not', async () => {
        const world = {sockets: [], written: [], refuse: false, answers: {'PW?': 'PWON', 'MV?': 'MV35'}};
        const {c, events} = connection(world);
        c.connect();
        await until('online', () => c.online);
        world.sockets[0].emit('close');
        assert.equal(c.connected, false);
        assert.equal(events.at(-1)[0], 'offline');
        await until('online again', () => c.online);
        assert.equal(world.sockets.length, 2);
        assert.equal(c.connected, true);
        c.stop();
        await tick(30);
        assert.equal(world.sockets.length, 2, 'no reconnect after stop');

        const refused = {sockets: [], written: [], refuse: true};
        const {c: c2, events: e2} = connection(refused);
        c2.connect();
        await tick(60);
        assert.ok(refused.sockets.length >= 3);
        assert.equal(e2.length, 0);
        c2.stop();
    });

    test('a command needs a connection; the poll asks again', async () => {
        const world = {sockets: [], written: [], refuse: false, answers: {'PW?': 'PWON', 'MV?': 'MV35'}};
        const {c, events} = connection(world, {pollMs: 40});
        await assert.rejects(c.send('PWON'), /avr is not connected/);
        c.connect();
        await until('a second round of queries', () => world.written.filter((w) => w === 'PW?\r').length >= 2);
        await c.send('MV40');
        assert.ok(world.written.includes('MV40\r'), 'the command is done when its line is written');
        assert.ok(!events.some((e) => e[0] === 'offline'), 'a receiver that answers stays');
        c.stop();
    });

    test('a receiver that stops answering is taken for gone, and said once', async () => {
        // it answers the first round, then nothing: the mains switch, not a closed connection
        const world = {sockets: [], written: [], refuse: false, answers: {'PW?': 'PWON', 'MV?': 'MV35'}};
        const {c, events, warnings} = connection(world, {pollMs: 30, reconnectMs: 5});
        c.connect();
        await until('the first answers', () => events.some((e) => e[0] === 'line'));
        world.answers = null;
        await until('offline', () => events.some((e) => e[0] === 'offline'));
        assert.equal(world.sockets[0].destroyed, true, 'the dead connection is dropped');
        assert.deepEqual(warnings, ['avr: no line from the receiver since the last state query: it is taken for gone']);
        // it is tried again and found silent again: dropped again, never called online, no second warning
        await until('two more tries', () => world.sockets.length >= 4);
        assert.ok(world.sockets[1].destroyed && world.sockets[2].destroyed);
        assert.equal(warnings.length, 1, 'once per streak');
        assert.deepEqual(
            events.filter((e) => e[0] !== 'line').map((e) => e[0]),
            ['online', 'offline'],
            'what takes the connection and says nothing is not a receiver',
        );
        // it talks again: the next silence is a new one
        world.answers = {'PW?': 'PWON', 'MV?': 'MV35'};
        const lines = events.filter((e) => e[0] === 'line').length;
        await until('answers again', () => events.filter((e) => e[0] === 'line').length > lines);
        world.answers = null;
        await until('the second warning', () => warnings.length === 2);
        c.stop();
    });

    test('a command ends: written, or told why not', async () => {
        const world = {sockets: [], written: [], refuse: false, holdWrites: true};
        const {c, warnings} = connection(world);
        c.connect();
        await until('connected', () => c.connected);
        // the state queries are before them in the queue, the first of those not yet confirmed
        const waiting = [c.send('MV40'), c.send('SIBD')];
        const outcomes = Promise.allSettled(waiting);
        world.sockets[0].emit('close');
        assert.deepEqual(
            (await outcomes).map((o) => o.reason?.message),
            [
                'avr: the connection went away before MV40 was written',
                'avr: the connection went away before SIBD was written',
            ],
        );

        // handed to the socket is not written: the socket says when it is
        world.holdWrites = false;
        world.answers = {'PW?': 'PWON', 'MV?': 'MV35'};
        await until('connected again', () => c.connected);
        await until('the queries are out', () => world.sockets.at(-1).written.length === 2);
        world.holdWrites = true;
        let settled = false;
        const held = c.send('MV41').then(
            () => (settled = 'written'),
            (err) => (settled = err.message),
        );
        await until('the line is with the socket', () => world.written.includes('MV41\r'));
        await tick(20);
        assert.equal(settled, false, 'not done before the socket confirms the write');
        world.sockets.at(-1).emit('close');
        await held;
        assert.equal(settled, 'avr: the connection went away before MV41 was written');

        // a write the socket refuses, later or at once
        world.holdWrites = false;
        await until('connected once more', () => c.connected);
        await until('the queries are out again', () => world.sockets.at(-1).written.length === 2);
        world.writeError = 'EPIPE';
        await assert.rejects(c.send('MV42'), /^Error: avr: MV42 was not written: EPIPE$/);
        world.writeError = null;
        world.writeThrows = 'socket is gone';
        await assert.rejects(c.send('MV43'), /^Error: avr: MV43 was not written: socket is gone$/);
        // the queue goes on after a failed line
        world.writeThrows = null;
        await c.send('MV44');
        assert.equal(world.written.at(-1), 'MV44\r');
        assert.deepEqual(warnings, [], 'a command tells its sender, not the log');
        c.stop();
    });

    test('a state query that cannot be written is said', async () => {
        const world = {sockets: [], written: [], refuse: false, writeError: 'EPIPE'};
        const {c, warnings} = connection(world);
        c.connect();
        await until('both queries failed', () => warnings.length === 2);
        assert.deepEqual(warnings, ['avr: PW? was not written: EPIPE', 'avr: MV? was not written: EPIPE']);
        c.stop();
    });
});
