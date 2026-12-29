/**
 * One receiver over telnet: a connection that is kept open (the receiver sends every state
 * change on it) and reconnected, lines split on CR, commands written with a pause between
 * them (the receivers drop commands that come too fast), the full state asked for at connect
 * and every poll interval. The socket factory is injectable for the tests.
 */

import {EventEmitter} from 'node:events';
import net from 'node:net';

const COMMAND_GAP_MS = 60;

export class AvrConnection extends EventEmitter {
    /**
     * @param {object} a
     * @param {string} a.host
     * @param {number} [a.port]
     * @param {string} a.label for log lines
     * @param {object} a.log
     * @param {string[]} a.queries the lines that ask for the full state
     * @param {number} [a.reconnectMs]
     * @param {number} [a.pollMs] 0 = never
     * @param {(opts: {host: string, port: number}) => import('node:net').Socket} [a.createSocket]
     */
    constructor({
        host,
        port = 23,
        label,
        log,
        queries,
        reconnectMs = 10_000,
        pollMs = 60_000,
        createSocket = net.connect,
    }) {
        super();
        this.host = host;
        this.port = port;
        this.label = label;
        this.log = log;
        this.queries = queries;
        this.reconnectMs = reconnectMs;
        this.pollMs = pollMs;
        this.createSocket = createSocket;
        this.socket = null;
        this.connected = false; // the socket is up: lines can be written
        this.online = false; // the receiver has said something on it
        this.stopped = false;
        this.buffer = '';
        this.queue = []; // {line, resolve?, reject?}: a command carries its promise, a state query does not
        this.unwritten = new Set(); // handed to the socket, its write not yet confirmed
        this.writing = false;
        this.timer = null;
        this.pollTimer = null;
        this.failures = 0;
        this.asked = false; // a state query has gone out on this connection
        this.heard = false; // a line came in since the last state query
    }

    connect() {
        if (this.stopped || this.socket) {
            return;
        }
        let socket;
        try {
            socket = this.createSocket({host: this.host, port: this.port});
        } catch (err) {
            this.log.warn(`${this.label}: ${err.message}`);
            this.lost();
            return;
        }
        this.socket = socket;
        this.buffer = '';
        this.log.debug(`${this.label} < connecting ${this.host}:${this.port}`);
        socket.setEncoding?.('ascii');
        socket.on('connect', () => {
            if (this.socket !== socket) {
                return;
            }
            this.connected = true;
            this.asked = false;
            this.heard = false;
            this.log.debug(`${this.label} < connected, asking for its state`);
            this.query();
            this.startPoll();
        });
        socket.on('data', (data) => {
            if (this.socket === socket) {
                this.onData(String(data));
            }
        });
        socket.on('error', (err) => {
            if (this.socket === socket) {
                this.failed(err.message);
            }
        });
        socket.on('close', () => {
            if (this.socket === socket) {
                this.lost();
            }
        });
    }

    /** This connection does not work: say why (once per streak of failures), drop it, try again later. */
    failed(why) {
        if (this.failures === 0) {
            this.log.warn(`${this.label}: ${why}`);
        }
        this.failures++;
        this.lost();
    }

    onData(text) {
        // A receiver is there when it talks: whatever takes the connection and says nothing is not
        // one, and is dropped at the next state query.
        this.heard = true;
        this.failures = 0;
        if (!this.online) {
            this.online = true;
            this.log.info(`${this.label} connected (${this.host})`);
            this.emit('online');
        }
        this.buffer += text;
        const lines = this.buffer.split(/\r\n?|\n/);
        this.buffer = lines.pop() || '';
        for (const line of lines) {
            if (line.trim()) {
                this.log.debug(`${this.label} < ${line.trim()}`);
                this.emit('line', line.trim());
            }
        }
    }

    lost() {
        const was = this.online;
        this.close();
        if (was) {
            this.log.info(`${this.label} disconnected`);
        }
        if (this.stopped) {
            return;
        }
        if (was) {
            this.emit('offline');
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.connect();
        }, this.reconnectMs);
        this.timer.unref?.();
    }

    close() {
        clearTimeout(this.timer);
        this.timer = null;
        this.stopPoll();
        const waiting = [...this.unwritten, ...this.queue];
        this.unwritten.clear();
        this.queue = [];
        this.writing = false;
        const socket = this.socket;
        this.socket = null;
        this.connected = false;
        this.online = false;
        for (const entry of waiting) {
            entry.reject?.(new Error(`${this.label}: the connection went away before ${entry.line} was written`));
        }
        if (socket) {
            try {
                socket.destroy();
            } catch (err) {
                this.log.debug(`${this.label}: closing: ${err.message}`);
            }
        }
    }

    stop() {
        this.stopped = true;
        this.close();
    }

    startPoll() {
        if (this.pollTimer || !(this.pollMs > 0)) {
            return;
        }
        this.pollTimer = setInterval(() => this.query(), this.pollMs);
        this.pollTimer.unref?.();
    }

    stopPoll() {
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
    }

    /**
     * Ask for the full state; not again while the previous round is still going out. A receiver
     * answers every query, so a round that brought no line at all means nobody is there: a
     * receiver that vanished without closing the connection (mains off) leaves a socket that
     * stays "connected" until the kernel gives up on it, many minutes later.
     */
    query() {
        if (!this.connected || this.queue.length > 0) {
            return;
        }
        if (this.asked && !this.heard) {
            this.failed('no line from the receiver since the last state query: it is taken for gone');
            return;
        }
        this.asked = true;
        this.heard = false;
        for (const line of this.queries) {
            this.queue.push({line});
        }
        this.drain();
    }

    /**
     * Queue a command line; lines go out one at a time with a pause between them. Resolves when
     * the socket confirms the write, rejects when the connection goes first or the write fails.
     * Written is not acted upon: the receiver's own report tells that.
     */
    send(line) {
        return new Promise((resolve, reject) => {
            if (!this.socket || !this.connected) {
                reject(new Error(`${this.label} is not connected`));
                return;
            }
            this.queue.push({line, resolve, reject});
            this.drain();
        });
    }

    drain() {
        if (this.writing || this.queue.length === 0 || !this.socket) {
            return;
        }
        this.writing = true;
        const entry = this.queue.shift();
        this.log.debug(`${this.label} > ${entry.line}`);
        this.unwritten.add(entry);
        const written = (err) => {
            if (!this.unwritten.delete(entry)) {
                return; // the connection went first: `close` has told the command
            }
            if (!err) {
                entry.resolve?.();
                return;
            }
            const failure = new Error(`${this.label}: ${entry.line} was not written: ${err.message}`);
            if (entry.reject) {
                entry.reject(failure);
            } else {
                // a state query: the next round finds that nothing came back
                this.log.warn(failure.message);
            }
        };
        try {
            this.socket.write(`${entry.line}\r`, written);
        } catch (err) {
            written(err);
        }
        const t = setTimeout(() => {
            this.writing = false;
            this.drain();
        }, COMMAND_GAP_MS);
        t.unref?.();
    }
}
