import test from "node:test";
import assert from "node:assert/strict";

import { createFrrState, runFrr, promptFor, networkOf } from "../src/frr.js";

const run = (state, lines) => lines.map((line) => runFrr(state, line));
const text = (state, line) => runFrr(state, line).output;

/** Walk the modes the way a person does, then stop at privileged. */
function configured(lines = []) {
  const state = createFrrState({ hostname: "r1" });
  run(state, ["enable", "configure terminal"]);
  run(state, lines);
  return state;
}

test("the prompt follows the mode, because scripts match on it", () => {
  const state = createFrrState({ hostname: "r1" });
  assert.equal(promptFor(state), "r1>");

  runFrr(state, "enable");
  assert.equal(promptFor(state), "r1#");

  runFrr(state, "configure terminal");
  assert.equal(promptFor(state), "r1(config)#");

  runFrr(state, "interface eth1");
  assert.equal(promptFor(state), "r1(config-if)#");
});

test("an address on an interface becomes a connected route", () => {
  const state = configured(["interface eth1", "ip address 10.0.0.1/24", "exit"]);
  assert.deepEqual(state.interfaces, [{ name: "eth1", ip: "10.0.0.1", prefix: 24, adminUp: true }]);

  const table = text(state, "show ip route");
  assert.match(table, /C>\* 10\.0\.0\.0\/24 is directly connected, eth1/);
});

test("a static route is installed only when its next hop is reachable", () => {
  const state = configured([
    "interface eth1", "ip address 10.0.0.1/24", "exit",
    "interface eth2", "ip address 203.0.113.1/24", "exit",
    "ip route 10.9.0.0/24 203.0.113.2",
  ]);

  const installed = text(state, "show ip route");
  assert.match(installed, /S>\* 10\.9\.0\.0\/24 \[1\/0\] via 203\.0\.113\.2, eth2/);

  // shut the interface the next hop is reached through
  run(state, ["interface eth2", "shutdown", "exit"]);
  const unreachable = text(state, "show ip route");
  assert.match(unreachable, /S\s+10\.9\.0\.0\/24/, "no > means it is not installed");
  assert.doesNotMatch(unreachable, /S>\* 10\.9\.0\.0\/24/);

  const brief = text(state, "show ip interface brief");
  assert.match(brief, /eth2\s+admin down/);
});

test("the table is ordered longest prefix first, then by network", () => {
  const state = configured([
    "interface eth1", "ip address 10.0.0.1/24", "exit",
    "ip route 10.9.0.0/16 10.0.0.2",
    "ip route 10.9.0.0/24 10.0.0.2",
    "ip route 8.8.0.0/16 10.0.0.2",
  ]);

  const routes = text(state, "show ip route").split("\n").filter((l) => /^[CS][>* ]/.test(l));
  const staticOnly = routes.filter((l) => l.startsWith("S")).map((l) => /(\d+\.\d+\.\d+\.\d+\/\d+)/.exec(l)[1]);
  // longest prefix first, then numerically by network — 8.8.0.0 before 10.9.0.0
  assert.deepEqual(staticOnly, ["10.9.0.0/24", "8.8.0.0/16", "10.9.0.0/16"]);
});

test("read-only output is available without privilege except the running config", () => {
  const state = createFrrState({ hostname: "r1", interfaces: [{ name: "eth1", ip: "10.0.0.1", prefix: 24 }] });

  assert.equal(runFrr(state, "show ip route").ok, true, "a user may look at routes");
  assert.equal(runFrr(state, "show ip interface brief").ok, true);

  const refused = runFrr(state, "show running-config");
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "privilege required");

  runFrr(state, "enable");
  assert.equal(runFrr(state, "show running-config").ok, true);
});

test("a command in the wrong mode is refused rather than helpfully guessed", () => {
  const state = createFrrState({ hostname: "r1" });
  // ip address belongs in interface mode
  assert.equal(runFrr(state, "ip address 10.0.0.1/24").ok, false);
  // and interface belongs in config mode
  runFrr(state, "enable");
  assert.equal(runFrr(state, "interface eth1").ok, false);
});

test("bad input is refused with a usage line, not accepted", () => {
  const state = configured([]);
  assert.equal(runFrr(state, "ip route 10.9.0.0/24").ok, false);
  assert.equal(runFrr(state, "ip route 10.9.0.0/33 10.0.0.1").ok, false);
  assert.equal(runFrr(state, "ip route 10.9.0.0/24 banana").ok, false);
});

test("a duplicate static route is accepted once, not stacked", () => {
  const state = configured([
    "interface eth1", "ip address 10.0.0.1/24", "exit",
    "ip route 10.9.0.0/24 10.0.0.2",
    "ip route 10.9.0.0/24 10.0.0.2",
  ]);
  assert.equal(state.staticRoutes.length, 1);
});

test("removing a route or an address updates the table", () => {
  const state = configured([
    "interface eth1", "ip address 10.0.0.1/24", "exit",
    "ip route 10.9.0.0/24 10.0.0.2",
  ]);
  runFrr(state, "no ip route 10.9.0.0/24");
  assert.equal(state.staticRoutes.length, 0);

  run(state, ["interface eth1", "no ip address", "exit"]);
  assert.equal(state.interfaces[0].ip, null);
  assert.doesNotMatch(text(state, "show ip route"), /directly connected/);
});

test("the running config round-trips the state it claims to show", () => {
  const state = configured([
    "interface eth1", "ip address 10.0.0.1/24", "shutdown", "exit",
    "ip route 10.9.0.0/24 10.0.0.2",
  ]);
  const config = text(state, "show running-config");

  assert.match(config, /hostname r1/);
  assert.match(config, /interface eth1/);
  assert.match(config, /ip address 10\.0\.0\.1\/24/);
  assert.match(config, / shutdowntable| shutdown/);
  assert.match(config, /ip route 10\.9\.0\.0\/24 10\.0\.0\.2/);
});

test("there is no datapath, and ping says so instead of pretending", () => {
  const state = createFrrState({ hostname: "r1" });
  runFrr(state, "enable");
  const result = runFrr(state, "ping 10.0.0.1");

  assert.equal(result.ok, false);
  assert.equal(result.error, "no datapath");
  assert.match(result.output, /not a forwarding device/);
});

test("networkOf masks correctly at the edges", () => {
  assert.equal(networkOf("10.1.2.3", 24), "10.1.2.0");
  assert.equal(networkOf("10.1.2.3", 16), "10.1.0.0");
  assert.equal(networkOf("10.1.2.3", 32), "10.1.2.3");
  assert.equal(networkOf("10.1.2.3", 0), "0.0.0.0");
});

test("ip address accepts a dotted mask, because that is what people paste", () => {
  const state = configured(["interface eth1", "ip address 10.0.0.1 255.255.255.0", "exit"]);
  assert.equal(state.interfaces[0].ip, "10.0.0.1");
  assert.equal(state.interfaces[0].prefix, 24);
  assert.match(text(state, "show ip route"), /C>\* 10\.0\.0\.0\/24/);
});

test("a non-contiguous mask is refused rather than silently misread", () => {
  const state = configured(["interface eth1", "ip address 10.0.0.1 255.0.255.0", "exit"]);
  assert.equal(state.interfaces[0].ip, null);
});
