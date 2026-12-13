/**
 * An OVS-compatible command interface, with state behind it.
 *
 * This is a test double for automation, not a datapath: nothing here forwards a
 * packet, and no flow table is executed. The commands modelled are the ones
 * automation actually calls when it sets up a bridge.
 *
 * Everything is a pure function of (state, argv) except the state mutation the
 * command itself performs, so the same sequence always prints the same bytes.
 */

import { accepted, refused, tokenize } from "./result.js";
import { pad, stableId } from "./format.js";

const VERSION = "network-dialect";

/** Bridge and interface names follow the lengths the real tool accepts. */
const BRIDGE_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,14}$/;
const IFACE_RE = /^[A-Za-z0-9_.:-]{1,15}$/;

/** @returns the empty state a switch starts from. */
export function createOvsState({ bridges = [], fdb = [] } = {}) {
  return {
    bridges: bridges.map((b) => ({
      name: b.name,
      ports: (b.ports || []).map((p) => normalizePort(p)),
    })),
    fdb: fdb.map((e) => normalizeFdb(e)),
  };
}

function normalizePort(port) {
  return {
    iface: port.iface,
    tag: port.tag ?? null,
    state: port.state === "down" ? "down" : "up",
  };
}

function normalizeFdb(entry) {
  return {
    mac: String(entry.mac).toLowerCase(),
    port: entry.port,
    vlan: Number(entry.vlan ?? 1),
    age: Number(entry.age ?? 0),
  };
}

const findBridge = (state, name) => state.bridges.find((b) => b.name === name);
const findPort = (state, iface) => {
  for (const bridge of state.bridges) {
    const port = bridge.ports.find((p) => p.iface === iface);
    if (port) return { bridge, port };
  }
  return null;
};

/**
 * Run one line against a switch.
 *
 * @param {object} state from createOvsState
 * @param {string} line
 * @returns {import("./result.js").Result}
 */
export function runOvs(state, line) {
  const argv = tokenize(line);
  if (!argv.length) return accepted();
  const [head, ...rest] = argv;

  if (head === "help" || head === "?") return accepted(help());
  if (head === "ovs-vsctl") return vsctl(state, rest);
  if (head === "ovs-appctl") return appctl(state, rest);
  if (head === "ip") return ipLink(state, rest);

  return refused(`unknown command: ${head}`, [`${head}: command not found`, "try: help"]);
}

function vsctl(state, argv) {
  const [verb, ...args] = argv;
  if (!verb) return refused("usage: ovs-vsctl <command>", ["usage: ovs-vsctl add-br|del-br|add-port|del-port|set|show|list-ports|br-exists ..."]);

  switch (verb) {
    case "add-br": {
      const name = args[0];
      if (!name) return refused("missing bridge name", ["ovs-vsctl: add-br requires a bridge name"]);
      if (!BRIDGE_RE.test(name)) return refused("invalid bridge name", [`ovs-vsctl: ${name}: invalid bridge name`]);
      if (findBridge(state, name)) {
        // Adding a bridge that exists is not an error in the real tool.
        return accepted([`bridge ${name} already exists`]);
      }
      state.bridges.push({ name, ports: [] });
      return accepted();
    }

    case "del-br": {
      const name = args[0];
      const bridge = name && findBridge(state, name);
      if (!bridge) return refused("no such bridge", [`ovs-vsctl: no bridge named ${name ?? ""}`]);
      state.bridges = state.bridges.filter((b) => b !== bridge);
      state.fdb = state.fdb.filter((e) => !bridge.ports.some((p) => p.iface === e.port));
      return accepted();
    }

    case "add-port": {
      const [name, iface, ...opts] = args;
      if (!name || !iface) {
        return refused("missing argument", ["ovs-vsctl: add-port requires a bridge and an interface"]);
      }
      const bridge = findBridge(state, name);
      if (!bridge) return refused("no such bridge", [`ovs-vsctl: no bridge named ${name}`]);
      if (!IFACE_RE.test(iface)) return refused("invalid interface name", [`ovs-vsctl: ${iface}: invalid interface name`]);

      const existing = findPort(state, iface);
      if (existing) {
        return refused(
          "interface already on a bridge",
          [`ovs-vsctl: ${iface} is already a port on ${existing.bridge.name}`]
        );
      }

      const tag = readTag(opts);
      if (tag.error) return refused(tag.error, [`ovs-vsctl: ${tag.error}`]);

      bridge.ports.push({ iface, tag: tag.value, state: "up" });
      return accepted();
    }

    case "del-port": {
      const [name, iface] = args;
      if (!name || !iface) {
        return refused("missing argument", ["ovs-vsctl: del-port requires a bridge and an interface"]);
      }
      const bridge = findBridge(state, name);
      if (!bridge) return refused("no such bridge", [`ovs-vsctl: no bridge named ${name}`]);
      const before = bridge.ports.length;
      bridge.ports = bridge.ports.filter((p) => p.iface !== iface);
      if (bridge.ports.length === before) {
        return refused("no such port", [`ovs-vsctl: no port named ${iface} on ${name}`]);
      }
      state.fdb = state.fdb.filter((e) => e.port !== iface);
      return accepted();
    }

    case "set": {
      // ovs-vsctl set port <iface> tag=<vlan>
      if (args[0] !== "port") return refused("unsupported set target", ["ovs-vsctl: set supports: port <iface> tag=<vlan>"]);
      const iface = args[1];
      const found = iface && findPort(state, iface);
      if (!found) return refused("no such port", [`ovs-vsctl: no port named ${iface ?? ""}`]);
      const tag = readTag(args.slice(2));
      if (tag.error) return refused(tag.error, [`ovs-vsctl: ${tag.error}`]);
      found.port.tag = tag.value;
      return accepted();
    }

    case "show":
      return accepted(showLines(state));

    case "list-ports": {
      const name = args[0];
      const bridge = name && findBridge(state, name);
      if (!bridge) return refused("no such bridge", [`ovs-vsctl: no bridge named ${name ?? ""}`]);
      return accepted(bridge.ports.map((p) => p.iface));
    }

    case "br-exists": {
      const name = args[0];
      return findBridge(state, name)
        ? accepted()
        : refused("no such bridge", [`ovs-vsctl: no bridge named ${name ?? ""}`]);
    }

    default:
      return refused(`unknown ovs-vsctl command: ${verb}`, [`ovs-vsctl: unknown command '${verb}'`]);
  }
}

/** `tag=20` or `tag=[]` (clear). Only the first tag option matters. */
function readTag(opts) {
  const raw = opts.find((o) => o.startsWith("tag="));
  if (!raw) return { value: null };
  const text = raw.slice(4);
  if (text === "[]" || text === "") return { value: null };
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 4094) {
    return { error: `tag must be an integer in 1-4094 (got "${text}")` };
  }
  return { value: n };
}

/**
 * The shape `ovs-vsctl show` prints.
 *
 * Bridges appear in the order they were created and ports in the order they
 * were added, because that is the order a test wrote them in.
 */
function showLines(state) {
  const lines = [stableId(state.bridges.map((b) => b.name).join(",") || "empty")];

  for (const bridge of state.bridges) {
    lines.push(`    Bridge ${bridge.name}`);
    if (bridge.ports.length) {
      for (const port of bridge.ports) {
        lines.push(`        Port ${port.iface}`);
        if (port.tag !== null) lines.push(`            tag: ${port.tag}`);
        lines.push(`            Interface ${port.iface}`);
        if (port.state === "down") lines.push(`            error: "interface ${port.iface} is down"`);
      }
    }
    lines.push(`        Port ${bridge.name}`);
    lines.push(`            Interface ${bridge.name}`);
    lines.push(`            type: internal`);
  }
  lines.push(`    ovs_version: "${VERSION}"`);
  return lines;
}

function appctl(state, argv) {
  const [verb, name] = argv;
  if (verb !== "fdb/show") {
    return refused(`unknown ovs-appctl command: ${verb ?? ""}`, [`ovs-appctl: unknown command '${verb ?? ""}'`]);
  }
  const bridge = name && findBridge(state, name);
  if (!bridge) return refused("no such bridge", [`ovs-appctl: no bridge named ${name ?? ""}`]);

  const rows = state.fdb
    .filter((e) => bridge.ports.some((p) => p.iface === e.port))
    .map((e) => ({ ...e }))
    .sort((a, b) => a.mac.localeCompare(b.mac) || a.vlan - b.vlan);

  const lines = [`${pad("port", 7)}${pad("VLAN", 6)}${pad("MAC", 19)}Age`];
  if (!rows.length) {
    // The real tool prints only the header when nothing has been learned.
    return accepted(lines);
  }
  for (const e of rows) lines.push(`${pad(e.port, 7)}${pad(e.vlan, 6)}${pad(e.mac, 19)}${e.age}`);
  return accepted(lines);
}

function ipLink(state, argv) {
  const [verb, what, ...rest] = argv;

  if (verb === "link" && what === "show") {
    const ports = state.bridges.flatMap((b) => b.ports);
    if (!ports.length) return accepted(["no interfaces on any bridge"]);
    return accepted(ports.map((p) => `${pad(p.iface, 10)} ${p.state.toUpperCase()}`));
  }

  if (verb === "link" && what === "set") {
    const iface = rest[0];
    const action = rest[1];
    const found = iface && findPort(state, iface);
    if (!found) return refused("no such interface", [`Cannot find device "${iface ?? ""}"`]);
    if (action !== "up" && action !== "down") {
      return refused("unsupported action", ["usage: ip link set <iface> up|down"]);
    }
    found.port.state = action === "down" ? "down" : "up";
    return accepted();
  }

  return refused("unsupported ip command", ["ip: supported here: link show, link set <iface> up|down"]);
}

function help() {
  return [
    "ovs-vsctl add-br <bridge>                  create a bridge",
    "ovs-vsctl del-br <bridge>                  delete it and its ports",
    "ovs-vsctl add-port <bridge> <iface> [tag=<vlan>]",
    "ovs-vsctl del-port <bridge> <iface>",
    "ovs-vsctl set port <iface> tag=<vlan>      retag an existing port",
    "ovs-vsctl list-ports <bridge>",
    "ovs-vsctl br-exists <bridge>               ok, or refused when absent",
    "ovs-vsctl show",
    "ovs-appctl fdb/show <bridge>               forwarding table",
    "ip link show",
    "ip link set <iface> up|down",
    "help",
  ];
}
