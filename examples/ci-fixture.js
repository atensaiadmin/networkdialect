/**
 * What this is for: a test that would today run against a hand-written mock.
 *
 * The mock would assert whatever the author believed. This asserts what the
 * command sequence actually produces, so a wrong belief about the device shows
 * up as a failing test rather than a lie the suite agrees with.
 *
 * Run it with: node examples/ci-fixture.js
 */

import { createSwitch, createRouter, script } from "../src/index.js";

/* ---- a switch setup, as automation would perform it --------------- */

const sw = createSwitch({ name: "sw1" });

script(sw, [
  "ovs-vsctl add-br br0",
  "ovs-vsctl add-port br0 eth1 tag=20",
  "ovs-vsctl add-port br0 eth2 tag=20",
]);

// Something has to be learned before a forwarding table can be read, and with no
// datapath here that is explicit rather than emergent.
sw.learn({ mac: "aa:bb:cc:00:00:01", port: "eth1", vlan: 20 });

const fdb = sw.exec("ovs-appctl fdb/show br0");
console.log("--- forwarding table ---");
console.log(fdb.output);

/* ---- a router setup ---------------------------------------------- */

const r1 = createRouter({ name: "r1", interfaces: [{ name: "eth1" }, { name: "eth2" }] });

script(r1, [
  "enable",
  "configure terminal",
  "interface eth1",
  "ip address 10.0.0.1/24",
  "exit",
  "interface eth2",
  "ip address 203.0.113.1/24",
  "exit",
  "ip route 10.9.0.0/24 203.0.113.2",
  "exit",
]);

console.log("--- routing table ---");
console.log(r1.exec("show ip route").output);

/* ---- what a failing script looks like ----------------------------- */

console.log("--- a command the device refuses ---");
const refusal = sw.exec("ovs-vsctl add-port br0 eth1");
console.log(`ok: ${refusal.ok}  error: ${refusal.error}`);
console.log(refusal.output);

/* ---- and the same thing asserting itself -------------------------- */

if (!fdb.ok || !fdb.output.includes("aa:bb:cc:00:00:01")) {
  throw new Error("the forwarding table did not contain what we just learned");
}

const route = r1.exec("show ip route").output;
if (!route.includes("S>* 10.9.0.0/24 [1/0] via 203.0.113.2, eth2")) {
  throw new Error("the static route was not installed where it should be");
}

console.log("--- checks passed ---");
