/**
 * The bridge: the receivers from --devices, one connection each, their lines as status items
 * under `status/<device>/...`, the commands from `set/<device>/...`. MQTT only through the
 * adapter, the connection through a factory, so a test runs it with fakes.
 */

import {commandLines, confirmation, parseLine, QUERIES} from './protocol.js';
import {slugify} from './devices.js';

/**
 * How long the receiver gets to report what a command asked for. Denon's protocol document names
 * one wait: after a power on command the next line should come a second later. 3 s is that second
 * and the query that follows the command, with room to spare; it is not a measured figure.
 */
export const ANSWER_MS = 3000;

export class AvrBridge {
    /**
     * @param {object} a
     * @param {object} a.adapter from createAdapter (log, pubStatus, setDeviceConnected)
     * @param {object} a.config devices (parsed: [{name, host, port}]), zones, volumeMax, rawSet
     * @param {(device: {key: string, name: string, host: string, port: number}, queries: string[]) => import('./avr.js').AvrConnection} a.createConnection
     * @param {object} [a.log]
     * @param {number} [a.answerMs] how long the receiver gets to report what a command asked for
     */
    constructor({adapter, config, createConnection, log, answerMs = ANSWER_MS}) {
        this.adapter = adapter;
        this.config = config;
        this.createConnection = createConnection;
        this.log = log || adapter.log;
        this.answerMs = answerMs;
        this.devices = new Map(); // key → {key, name, host, port, connection, online}
    }

    deviceList() {
        return [...this.devices.values()].map(({key, name, host, online}) => ({key, name, host, online}));
    }

    start() {
        const queries = QUERIES[this.config.zones] || QUERIES[2];
        for (const pinned of this.config.devices) {
            const key = slugify(pinned.name);
            const device = {
                key,
                name: pinned.name,
                host: pinned.host,
                port: pinned.port,
                online: false,
                connection: null,
                last: new Map(), // item → the value the receiver reported last on this connection
            };
            device.connection = this.createConnection(device, queries);
            this.devices.set(key, device);
            this.wire(device);
            this.adapter.pubStatus(`${key}/online`, false);
            this.adapter.pubStatus(`${key}/address`, device.host);
            this.log.info(`receiver "${device.name}" at ${device.host}:${device.port} → ${key}`);
            device.connection.connect();
        }
        this.updateConnected();
    }

    wire(device) {
        const {key, connection} = device;
        connection.on('online', () => {
            device.online = true;
            this.adapter.pubStatus(`${key}/online`, true);
            this.updateConnected();
        });
        connection.on('offline', () => {
            device.online = false;
            device.last.clear();
            this.adapter.pubStatus(`${key}/online`, false);
            this.updateConnected();
        });
        connection.on('line', (line) => {
            const parsed = parseLine(line);
            if (parsed) {
                device.last.set(parsed.item, parsed.value);
                this.adapter.pubStatus(`${key}/${parsed.item}`, parsed.value);
            }
        });
    }

    updateConnected() {
        this.adapter.setDeviceConnected([...this.devices.values()].some((d) => d.online));
    }

    /** `set/<device>/<item...>` */
    async handleSet(parts, value) {
        const [key, ...rest] = parts;
        const device = this.devices.get(key);
        if (!device) {
            throw new Error(`unknown device ${key}`);
        }
        const lines = commandLines(rest, value, {volumeMax: this.config.volumeMax, rawSet: this.config.rawSet});
        const expected = confirmation(rest, lines[0]);
        const item = rest.join('/');
        const asked = Number(String(value).replace(',', '.'));
        if (rest.at(-1) === 'volume' && (asked < 0 || asked > this.config.volumeMax)) {
            // the limit is what --volume-max is for: the command is not refused, the log says what is sent instead
            this.log.warn(
                `${device.name}: ${item} ${asked} is outside 0 to ${this.config.volumeMax} (--volume-max): ${expected.value} is sent`,
            );
        }
        for (const line of lines) {
            await device.connection.send(line);
        }
        const sent = `${device.name}: ${item} ${JSON.stringify(value)} → ${lines.join(' ')}`;
        if (!expected) {
            this.log.info(`${sent} (written; what the receiver makes of a raw line is not checked)`);
            return;
        }
        // The command is written: from here the receiver's report of the item counts, its own
        // one of the change or its answer to the query (it reads its lines in order, so that
        // answer is given with the command read).
        const [reported] = await Promise.all([this.reported(device, expected), device.connection.send(expected.query)]);
        if (expected.value === undefined) {
            // A volume step or a sound mode names no value to look for, and a receiver in standby
            // (a zone that is off) answers the query all the same while it leaves the line unread.
            const zone = rest.length > 1 ? rest[0] : null;
            if (zone ? device.last.get(`${zone}/power`) === 'OFF' : device.last.get('power') === 'STANDBY') {
                throw new Error(
                    `${device.name}${zone ? ` ${zone} is off` : ' is in standby'} and reports ${item} ${JSON.stringify(reported)}`,
                );
            }
        }
        this.log.info(`${sent}; the receiver reports ${item} ${JSON.stringify(reported)}`);
    }

    /**
     * Wait for the receiver to report `item`: with `value` when the command says exactly what
     * it must be, any value otherwise. Rejects when it reports something else or nothing within
     * `answerMs`, or when the connection goes. A receiver in standby takes a volume or input
     * line without a word and without doing anything; only its report tells.
     */
    reported(device, {item, value}) {
        const {connection, name} = device;
        return new Promise((resolve, reject) => {
            let other; // what it reported instead
            const settle = (done, result) => {
                clearTimeout(timer);
                connection.off('line', onLine);
                connection.off('offline', onOffline);
                done(result);
            };
            const onLine = (line) => {
                const parsed = parseLine(line);
                if (!parsed || parsed.item !== item) {
                    return;
                }
                if (value === undefined || parsed.value === value) {
                    settle(resolve, parsed.value);
                } else {
                    // not final: the report of the change may still be on its way
                    other = parsed.value;
                }
            };
            const onOffline = () =>
                settle(reject, new Error(`${name}: the connection went away before the receiver reported ${item}`));
            const timer = setTimeout(
                () =>
                    settle(
                        reject,
                        new Error(
                            other === undefined
                                ? `no report of ${item} from ${name} within ${this.answerMs / 1000} s`
                                : `${name} reports ${item} ${JSON.stringify(other)}, not ${JSON.stringify(value)}`,
                        ),
                    ),
                this.answerMs,
            );
            connection.on('line', onLine);
            connection.on('offline', onOffline);
        });
    }

    stop() {
        for (const device of this.devices.values()) {
            device.connection.stop();
            // `online` is retained: it must not outlive the process that knew it
            device.online = false;
            this.adapter.pubStatus(`${device.key}/online`, false);
        }
    }
}
