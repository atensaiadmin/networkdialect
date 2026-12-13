/**
 * network-dialect — a deterministic OVS and FRR command interface that runs in
 * a process. No container, no root, no kernel, no dependencies.
 *
 * Two ways in:
 *
 *   const sw = createSwitch({ name: "sw1" });
 *   sw.exec("ovs-vsctl add-br br0");
 *
 *   runOvs(createOvsState(), "ovs-vsctl add-br br0");   // the engine, on plain state
 *
 * The device object is a thin wrapper: same engine, same state, plus a prompt
 * and a name so a test reads like a session.
 */

import { runOvs, createOvsState } from "./ovs.js";
import { runFrr, createFrrState, promptFor, networkOf } from "./frr.js";
import { tokenize } from "./result.js";

export { runOvs, createOvsState } from "./ovs.js";
export { runFrr, createFrrState, promptFor, routeTable, interfaceBrief, runningConfig, networkOf } from "./frr.js";
export { stableId, fnv1a } from "./format.js";

const asLines = (input) => (Array.isArray(input) ? input : [input]);

/**
 * A switch that speaks an OVS-compatible command set.
 *
 * @param {object} [options]
 * @param {string} [options.name] the prompt name
 * @param {object[]} [options.bridges] pre-built bridges
 * @param {object[]} [options.fdb] pre-learned forwarding entries
 */
export function createSwitch({ name = "sw1", bridges, fdb } = {}) {
  const state = createOvsState({ bridges, fdb });

  const device = {
    name,
    kind: "switch",
    state,
    prompt: () => `${name}>`,
    exec: (line) => runOvs(state, line),
    run: (lines) => asLines(lines).map((line) => runOvs(state, line)),

    /**
     * Record a forwarding entry, the way a switch does by watching a source
     * address. Deterministic replacement: the same MAC in the same VLAN moves
     * to the new port rather than appearing twice.
     */
    learn({ mac, port, vlan = 1, age = 0 }) {
      if (!device.state.bridges.some((b) => b.ports.some((p) => p.iface === port))) {
        throw new Error(`learn: ${port} is not a port on any bridge`);
      }
      const key = String(mac).toLowerCase();
      const existing = state.fdb.find((e) => e.mac === key && e.vlan === vlan);
      if (existing) {
        existing.port = port;
        existing.age = age;
        return existing;
      }
      const entry = { mac: key, port, vlan: Number(vlan), age: Number(age) };
      state.fdb.push(entry);
      return entry;
    },
  };

  return device;
}

/**
 * A router that speaks an FRR-compatible command set.
 *
 * @param {object} [options]
 * @param {string} [options.name] hostname, used in the prompt
 * @param {object[]} [options.interfaces] `{ name, ip, prefix, adminUp }`
 * @param {object[]} [options.staticRoutes] `{ network, prefix, nextHop }`
 */
export function createRouter({ name = "r1", interfaces, staticRoutes } = {}) {
  const state = createFrrState({ hostname: name, interfaces, staticRoutes });

  return {
    name,
    kind: "router",
    state,
    prompt: () => promptFor(state),
    exec: (line) => runFrr(state, line),
    run: (lines) => asLines(lines).map((line) => runFrr(state, line)),
  };
}

/**
 * Drive a device from a script, stopping at the first refusal.
 *
 * Throws with the failing line and the device's own words, which is what makes
 * a broken fixture obvious instead of mysterious.
 */
export function script(device, lines) {
  const results = [];
  for (const line of asLines(lines)) {
    if (!tokenize(line).length) continue;
    const result = device.exec(line);
    results.push({ line, ...result });
    if (!result.ok) {
      throw new Error(`${device.name}> ${line}\n${result.output}`);
    }
  }
  return results;
}
