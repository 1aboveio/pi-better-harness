import { readFileSync } from "node:fs";

function usesLocalAccountFiles() {
    const config = readFileSync("/etc/nsswitch.conf", "latin1");
    if (config.includes("\0")) return false;
    const seen = new Set<string>();
    for (const line of config.split("\n")) {
        const rule = line.split("#", 1)[0];
        const database = /^[ \t\r\f\v]*(passwd|group|initgroups)(?=[ \t\r\f\v:]|$)/.exec(rule)?.[1];
        if (!database) continue;
        if (seen.has(database) || !/^[ \t\r\f\v]*\w+[ \t\r\f\v]*:[ \t\r\f\v]*files[ \t\r\f\v]*$/.test(rule)) return false;
        seen.add(database);
    }
    // When initgroups is absent, NSS uses the group database for supplementary membership.
    return seen.has("passwd") && seen.has("group");
}

function* localRecords(path: string, fieldCount: number) {
    // Keep names byte-exact and reject records we cannot interpret, including NIS directives.
    for (const line of readFileSync(path, "latin1").split("\n")) {
        if (/^[ \t\r\f\v]*(?:#|$)/.test(line)) continue;
        const fields = line.split(":");
        const [name] = fields;
        if (fields.length !== fieldCount || !name || /^[+-]|[ \t\r\f\v]/.test(name) || line.includes("\0")) {
            throw new Error(`Invalid account record in ${path}`);
        }
        yield fields;
    }
}

function parseId(value: string) {
    const id = Number(value);
    if (!/^[0-9]+$/.test(value) || id >= 0xffff_ffff) throw new Error("Invalid Linux account ID");
    return id;
}

function readPrivateGid(): number | null {
    if (process.platform !== "linux" || !process.getuid) return null;
    try {
        if (!usesLocalAccountFiles()) return null;
        const uid = process.getuid();
        const accounts = Array.from(localRecords("/etc/passwd", 7), ([name, , uid, gid]) => ({
            name, uid: parseId(uid), gid: parseId(gid),
        }));
        const owner = accounts.find(account => account.uid === uid);
        if (!owner || accounts.some(account => account !== owner &&
            (account.uid === uid || account.name === owner.name || account.gid === owner.gid))) return null;

        let found = false;
        for (const [name, , gidText, members] of localRecords("/etc/group", 4)) {
            const gid = parseId(gidText);
            if (gid !== owner.gid && name !== owner.name) continue;
            if (found || gid !== owner.gid || name !== owner.name) return null;
            if (members && members.split(",").some(member => member !== owner.name)) return null;
            found = true;
        }
        return found ? owner.gid : null;
    } catch {
        return null;
    }
}

export function createPrivateGroupCheck(): (gid: number) => boolean {
    // One lazy snapshot per launch, including when local membership cannot be established.
    let privateGid: number | null | undefined;
    return gid => {
        if (privateGid === undefined) privateGid = readPrivateGid();
        return privateGid !== null && gid === privateGid;
    };
}
