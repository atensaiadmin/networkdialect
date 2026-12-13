/**
 * An FRR-compatible command interface, with state behind it.
 *
 * Modes behave the way they do on the real CLI (user, privileged, config,
 * interface) because automation and humans both depend on that shape. What
 * happens underneath is a small routing table, not a routing daemon: no
 * protocol runs, and nothing is forwarded.
 */

import { accepted, refused, tokenize } from "./result.js";
import { pad } from "./format.js";

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

const isIpv4 = (text) => {
  const m = IPV4_RE.exec(String(text ?? ""));
  return Boolean(m) && m.slice(1).every((part) => Number(part) <= 255);
};

const ipToInt = (ip) => String(ip).split(".").reduce((acc, part) => (acc * 256 + Number(part)) >>> 0, 0);
const intToIp = (n) => [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");

/** The network an address/prefix pair sits in. */
export function networkOf(ip, prefix) {
  if (prefix === 0) return "0.0.0.0";
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return intToIp((ipToInt(ip) & mask) >>> 0);
}

const contains = (ip, network, prefix) => networkOf(ip, prefix) === network;

/**
 * Order routes the way a router prints them: longest prefix first, then by
 * network address numerically — "8.8.0.0" before "10.9.0.0", which string
 * ordering gets backwards.
 */
const byRoute = (a, b) => b.prefix - a.prefix || ipToInt(a.network) - ipToInt(b.network);

/** @returns the state a router starts from. */
export function createFrrState({ hostname = "r1", interfaces = [], staticRoutes = [] } = {}) {
  return {
    hostname,
    mode: "user",
    iface: null,
    interfaces: interfaces.map((i) => ({
      name: i.name,
      ip: i.ip ?? null,
      prefix: i.prefix ?? (i.ip ? 32 : null),
      adminUp: i.adminUp !== false,
    })),
    staticRoutes: staticRoutes.map((r) => ({
      network: r.network,
      prefix: Number(r.prefix),
      nextHop: r.nextHop,
    })),
  };
}

/** The prompt for the current mode, the way the real CLI shows it. */
export function promptFor(state) {
  const { hostname } = state;
  switch (state.mode) {
    case "privileged": return `${hostname}#`;
    case "config": return `${hostname}(config)#`;
    case "interface": return `${hostname}(config-if)#`;
    default: return `${hostname}>`;
  }
}

const ifaceNamed = (state, name) => state.interfaces.find((i) => i.name === name);

function ensureIface(state, name) {
  let found = ifaceNamed(state, name);
  if (!found) {
    found = { name, ip: null, prefix: null, adminUp: true };
    state.interfaces.push(found);
  }
  return found;
}

/**
 * Run one line against a router.
 *
 * @param {object} state from createFrrState
 * @param {string} line
 * @returns {import("./result.js").Result}
 */
export function runFrr(state, line) {
  const argv = tokenize(line);
  if (!argv.length) return accepted();

  const [head, ...rest] = argv;

  if (head === "help" || head === "?") return accepted(help(state));

  if (head === "ping" || head === "traceroute") {
    return refused(
      "no datapath",
      [`${head}: this is a command interface, not a forwarding device — there is no path to test`]
    );
  }

  if (state.mode === "user") return userMode(state, head, rest);
  if (state.mode === "privileged") return privilegedMode(state, head, rest);
  if (state.mode === "config") return configMode(state, head, rest);
  return interfaceMode(state, head, rest);
}

function userMode(state, head, rest) {
  if (head === "enable") {
    state.mode = "privileged";
    return accepted();
  }
  if (head === "exit") return accepted();
  if (head === "show") return showCommand(state, rest, { privileged: false });
  return refused("unknown command", [`% unknown command at the user prompt: ${head}`]);
}

function privilegedMode(state, head, rest) {
  if (head === "configure" && (rest[0] === "terminal" || rest[0] === "t")) {
    state.mode = "config";
    return accepted();
  }
  if (head === "disable") {
    state.mode = "user";
    return accepted();
  }
  if (head === "write" || (head === "copy" && rest[0] === "running-config")) {
    return accepted(["Building configuration...", "Configuration saved"]);
  }
  if (head === "exit") {
    state.mode = "user";
    return accepted();
  }
  if (head === "show") return showCommand(state, rest, { privileged: true });
  return refused("unknown command", [`% unknown command at the privileged prompt: ${head}`]);
}

function configMode(state, head, rest) {
  if (head === "interface") {
    const name = rest[0];
    if (!name) return refused("missing interface", ["% interface requires a name"]);
    ensureIface(state, name);
    state.iface = name;
    state.mode = "interface";
    return accepted();
  }

  if (head === "hostname") {
    const name = rest[0];
    if (!name) return refused("missing hostname", ["% hostname requires a name"]);
    state.hostname = name;
    return accepted();
  }

  if (head === "ip" && rest[0] === "route") {
    const [target, nextHop] = rest.slice(1);
    return addStaticRoute(state, target, nextHop);
  }

  if (head === "no" && rest[0] === "ip" && rest[1] === "route") {
    const target = rest[2];
    const parsed = parseTarget(target);
    if (!parsed) return refused("invalid route", ["% usage: no ip route <network>/<prefix> [next-hop]"]);
    const before = state.staticRoutes.length;
    state.staticRoutes = state.staticRoutes.filter(
      (r) => !(r.network === parsed.network && r.prefix === parsed.prefix &&
        (rest[3] === undefined || r.nextHop === rest[3]))
    );
    if (state.staticRoutes.length === before) {
      return refused("no such route", [`% no static route for ${target}`]);
    }
    return accepted();
  }

  if (head === "exit" || head === "end") {
    state.mode = "privileged";
    return accepted();
  }

  if (head === "show") return showCommand(state, rest, { privileged: true });

  return refused("unknown command", [`% unknown command in configuration mode: ${head}`]);
}

function interfaceMode(state, head, rest) {
  const iface = ifaceNamed(state, state.iface);
  if (!iface) {
    // The interface cannot vanish, but be explicit rather than throwing.
    state.mode = "config";
    return refused("no such interface", [`% interface ${state.iface} is not selected`]);
  }

  if (head === "ip" && rest[0] === "address") {
    const parsed = parseAddress(rest.slice(1));
    if (!parsed) {
      return refused("invalid address", ["% usage: ip address <address>/<prefix> | <address> <mask>"]);
    }
    iface.ip = parsed.address;
    iface.prefix = parsed.prefix;
    return accepted();
  }

  if (head === "no" && rest[0] === "ip" && rest[1] === "address") {
    iface.ip = null;
    iface.prefix = null;
    return accepted();
  }

  if (head === "shutdown") {
    iface.adminUp = false;
    return accepted();
  }

  if (head === "no" && rest[0] === "shutdown") {
    iface.adminUp = true;
    return accepted();
  }

  if (head === "exit") {
    state.iface = null;
    state.mode = "config";
    return accepted();
  }

  if (head === "end") {
    state.iface = null;
    state.mode = "privileged";
    return accepted();
  }

  return refused("unknown command", [`% unknown interface command: ${head}`]);
}

/** `<network>/<prefix>`, or a bare address as a host route. */
function parseTarget(text) {
  if (!text) return null;
  const [address, prefixText] = String(text).split("/");
  if (!isIpv4(address)) return null;
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  return { network: networkOf(address, prefix), prefix, address };
}

/** A dotted mask as a prefix length, or null when it is not contiguous. */
export function maskToPrefix(mask) {
  if (!isIpv4(mask)) return null;
  const bits = ipToInt(mask).toString(2).padStart(32, "0");
  if (!/^1*0*$/.test(bits)) return null;
  return bits.indexOf("0") === -1 ? 32 : bits.indexOf("0");
}

/** `ip address` takes either `10.0.0.1/24` or `10.0.0.1 255.255.255.0`. */
function parseAddress(args) {
  const [address, mask] = args;
  if (!address) return null;
  if (address.includes("/")) return parseTarget(address);
  const prefix = maskToPrefix(mask);
  return prefix === null ? null : parseTarget(`${address}/${prefix}`);
}

function addStaticRoute(state, target, nextHop) {
  const parsed = parseTarget(target);
  if (!parsed) return refused("invalid route", ["% usage: ip route <network>/<prefix> <next-hop>"]);
  if (!isIpv4(nextHop)) return refused("invalid next hop", [`% ${nextHop ?? ""}: not an IPv4 address`]);

  const duplicate = state.staticRoutes.some(
    (r) => r.network === parsed.network && r.prefix === parsed.prefix && r.nextHop === nextHop
  );
  if (duplicate) return accepted([`route to ${parsed.network}/${parsed.prefix} already exists`]);

  state.staticRoutes.push({ network: parsed.network, prefix: parsed.prefix, nextHop });
  return accepted();
}

/* ------------------------------------------------------------------ */
/* read-only output                                                    */
/* ------------------------------------------------------------------ */

function showCommand(state, argv, { privileged }) {
  const what = argv.join(" ");

  if (what === "ip route" || what === "ip route detail") return accepted(routeTable(state));
  if (what === "ip interface brief" || what === "interface brief" || what === "ip int brief") {
    return accepted(interfaceBrief(state));
  }
  if (what === "running-config" || what === "run" || what === "conf") {
    return privileged
      ? accepted(runningConfig(state))
      : refused("privilege required", ["% enable first: show running-config needs privileged mode"]);
  }
  if (what === "version") {
    return accepted(["network-dialect — a command interface, not a routing daemon", `${state.interfaces.length} interface(s), ${state.staticRoutes.length} static route(s)`]);
  }

  return refused("unknown show target", [`% 'show ${what}' is not modelled here`]);
}

/**
 * Connected routes come from addresses, not from a protocol, so the table is
 * derived on every call and cannot drift from the interface state.
 */
export function routeTable(state) {
  const lines = [
    "Codes: C - connected, S - static",
    "",
  ];

  const connected = state.interfaces
    .filter((i) => i.ip && i.prefix !== null)
    .map((i) => ({
      network: networkOf(i.ip, i.prefix),
      prefix: i.prefix,
      iface: i.name,
      installed: i.adminUp,
    }))
    .sort(byRoute);

  for (const route of connected) {
    lines.push(
      `${route.installed ? "C>*" : "C  "} ${route.network}/${route.prefix} is directly connected, ${route.iface}`
    );
  }

  const statics = state.staticRoutes
    .map((r) => {
      const via = viaInterface(state, r.nextHop);
      return { ...r, iface: via?.name ?? null, installed: Boolean(via && via.adminUp) };
    })
    .sort(byRoute);

  for (const route of statics) {
    lines.push(
      `${route.installed ? "S>*" : "S  "} ${route.network}/${route.prefix} [1/0] via ${route.nextHop}, ${route.iface ?? "unknown"}`
    );
  }

  if (!connected.length && !statics.length) lines.push("no routes — no interface has an address");
  return lines;
}

/** Which interface would reach this next hop, by longest match on connected routes. */
function viaInterface(state, nextHop) {
  const candidates = state.interfaces
    .filter((i) => i.ip && i.prefix !== null && contains(nextHop, networkOf(i.ip, i.prefix), i.prefix))
    .sort((a, b) => b.prefix - a.prefix);
  return candidates[0] ?? null;
}

export function interfaceBrief(state) {
  const lines = [`${pad("Interface", 11)}${pad("Status", 12)}Address`];
  if (!state.interfaces.length) {
    lines.push("no interfaces configured");
    return lines;
  }
  for (const i of state.interfaces) {
    const status = i.adminUp ? (i.ip ? "up" : "up (no address)") : "admin down";
    lines.push(`${pad(i.name, 11)}${pad(status, 12)}${i.ip ? `${i.ip}/${i.prefix}` : "unassigned"}`);
  }
  return lines;
}

export function runningConfig(state) {
  const lines = ["Building configuration...", "", "Current configuration:", "!", `hostname ${state.hostname}`, "!"];
  for (const i of state.interfaces) {
    lines.push(`interface ${i.name}`);
    if (i.ip) lines.push(` ip address ${i.ip}/${i.prefix}`);
    if (!i.adminUp) lines.push(" shutdown");
    lines.push("!");
  }
  for (const r of state.staticRoutes) {
    lines.push(`ip route ${r.network}/${r.prefix} ${r.nextHop}`);
  }
  lines.push("!", "end");
  return lines;
}

function help(state) {
  const common = [
    "  show ip route                 the routing table",
    "  show ip interface brief       interfaces and addresses",
    "  show running-config           current configuration (privileged)",
    "  help                          this list",
  ];
  if (state.mode === "user") return ["enable", ...common.map((l) => `  ${l.trim()}`)];
  if (state.mode === "privileged") {
    return [
      "  configure terminal            enter configuration mode",
      "  write                         save (a no-op here)",
      ...common,
    ];
  }
  if (state.mode === "config") {
    return [
      "  interface <name>              select or create an interface",
      "  ip route <network>/<prefix> <next-hop>",
      "  no ip route <network>/<prefix> [next-hop]",
      "  hostname <name>",
      "  end | exit                    back to privileged mode",
      ...common,
    ];
  }
  return [
    "  ip address <address>/<prefix>",
    "  no ip address",
    "  shutdown | no shutdown",
    "  end | exit",
    ...common,
  ];
}
