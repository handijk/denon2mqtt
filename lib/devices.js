/** The receivers from `--devices`, and the topic level of a name. */

export function slugify(name) {
    return (
        String(name)
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, '_')
            .replace(/^_+|_+$/g, '') || 'receiver'
    );
}

/**
 * `name=host[:port],name2=host2` → [{name, host, port}]. Two names that give the same topic level
 * are refused like any other mistake in the list: the second receiver would have no topics of its
 * own to show that it is left out.
 */
export function parsePinned(spec, defaultPort = 23) {
    if (!spec) {
        return [];
    }
    const topics = new Map(); // topic level → name
    return String(spec)
        .split(/[,\s]+/)
        .filter(Boolean)
        .map((entry) => {
            const eq = entry.indexOf('=');
            if (eq <= 0) {
                throw new Error(`--devices: "${entry}" is not <name>=<host>`);
            }
            const name = entry.slice(0, eq);
            const [host, port] = entry.slice(eq + 1).split(':');
            if (!host) {
                throw new Error(`--devices: "${entry}" has no host`);
            }
            const key = slugify(name);
            if (topics.has(key)) {
                throw new Error(`--devices: "${topics.get(key)}" and "${name}" would share the topic ${key}`);
            }
            topics.set(key, name);
            return {name, host, port: port ? Number(port) : defaultPort};
        });
}
