import test from "node:test";
import assert from "node:assert/strict";

import { createOvsState, runOvs } from "../src/ovs.js";

const run = (state, lines) => lines.map((line) => ({ line, ...runOvs(state, line) }));
const text = (state, line) => runOvs(state, line).output;

test("adding a bridge and a port produces the state the commands describe", () => {
  const state = createOvsState();
  assert.equal(runOvs(state, "ovs-vsctl add-br br0").ok, true);
  assert.equal(runOvs(state, "ovs-vsctl add-port br0 eth1 tag=20").ok, true);

  assert.deepEqual(state.bridges, [
    { name: "br0", ports: [{ iface: "eth1", tag: 20, state: "up" }] },
  ]);
});

test("show prints bridges, ports and tags in the order they were created", () => {
  const state = createOvsState();
  run(state, ["ovs-vsctl add-br br0", "ovs-vsctl add-port br0 eth1 tag=20", "ovs-vsctl add-port br0 eth2"]);

  const lines = text(state, "ovs-vsctl show").split("\n");
  assert.match(lines[1], /Bridge br0/);
  assert.match(lines[2], /Port eth1/);
  assert.match(lines[3], /tag: 20/);
  assert.match(lines[4], /Interface eth1/);
  assert.match(lines[5], /Port eth2/);
  assert.ok(lines.some((l) => l.includes("ovs_version")));
});

test("the bridge identifier is stable for the same name and different for another", () => {
  const one = text(createOvsState({ bridges: [{ name: "br0" }] }), "ovs-vsctl show").split("\n")[0];
  const two = text(createOvsState({ bridges: [{ name: "br0" }] }), "ovs-vsctl show").split("\n")[0];
  const other = text(createOvsState({ bridges: [{ name: "br1" }] }), "ovs-vsctl show").split("\n")[0];

  assert.equal(one, two, "the same bridge must hash to the same identifier");
  assert.notEqual(one, other);
  assert.match(one, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("a command that cannot be honoured is refused and changes nothing", () => {
  const state = createOvsState();
  runOvs(state, "ovs-vsctl add-br br0");

  const missingBridge = runOvs(state, "ovs-vsctl add-port nowhere eth1");
  assert.equal(missingBridge.ok, false);
  assert.equal(missingBridge.error, "no such bridge");

  const badTag = runOvs(state, "ovs-vsctl add-port br0 eth1 tag=9999");
  assert.equal(badTag.ok, false);
  assert.match(badTag.error, /tag/);

  assert.deepEqual(state.bridges[0].ports, [], "nothing was half-added");
});

test("an interface can only live on one bridge", () => {
  const state = createOvsState();
  run(state, ["ovs-vsctl add-br br0", "ovs-vsctl add-br br1", "ovs-vsctl add-port br0 eth1"]);

  const clash = runOvs(state, "ovs-vsctl add-port br1 eth1");
  assert.equal(clash.ok, false);
  assert.equal(clash.error, "interface already on a bridge");
  assert.match(clash.output, /already a port on br0/);
});

test("retagging an existing port does not add a second one", () => {
  const state = createOvsState();
  run(state, ["ovs-vsctl add-br br0", "ovs-vsctl add-port br0 eth1"]);

  assert.equal(runOvs(state, "ovs-vsctl set port eth1 tag=30").ok, true);
  assert.equal(state.bridges[0].ports.length, 1);
  assert.equal(state.bridges[0].ports[0].tag, 30);
});

test("deleting a port also removes what it had learned", () => {
  const state = createOvsState({
    bridges: [{ name: "br0", ports: [{ iface: "eth1" }, { iface: "eth2" }] }],
    fdb: [{ mac: "aa:bb:cc:dd:ee:ff", port: "eth1", vlan: 1 }],
  });

  runOvs(state, "ovs-vsctl del-port br0 eth1");
  assert.equal(state.fdb.length, 0, "a removed port cannot still own a MAC");
});

test("the forwarding table is deterministic and sorted by MAC", () => {
  const state = createOvsState({
    bridges: [{ name: "br0", ports: [{ iface: "eth1" }, { iface: "eth2" }] }],
    fdb: [
      { mac: "ff:ff:ff:ff:ff:01", port: "eth2", vlan: 1 },
      { mac: "aa:bb:cc:dd:ee:01", port: "eth1", vlan: 1 },
    ],
  });

  const lines = text(state, "ovs-appctl fdb/show br0").split("\n");
  assert.match(lines[0], /port\s+VLAN\s+MAC\s+Age/);
  assert.match(lines[1], /aa:bb:cc:dd:ee:01/);
  assert.match(lines[2], /ff:ff:ff:ff:ff:01/);
});

test("an empty forwarding table prints a header and nothing else", () => {
  const state = createOvsState({ bridges: [{ name: "br0" }] });
  const result = runOvs(state, "ovs-appctl fdb/show br0");
  assert.equal(result.ok, true);
  assert.equal(result.lines.length, 1, "no invented rows");
});

test("link state is visible, and a down port says so in show", () => {
  const state = createOvsState({ bridges: [{ name: "br0", ports: [{ iface: "eth1" }] }] });

  assert.equal(runOvs(state, "ip link set eth1 down").ok, true);
  assert.match(text(state, "ip link show"), /eth1\s+DOWN/);
  assert.match(text(state, "ovs-vsctl show"), /error: "interface eth1 is down"/);

  runOvs(state, "ip link set eth1 up");
  assert.match(text(state, "ip link show"), /eth1\s+UP/);
});

test("br-exists is a question, so a missing bridge is a refusal not an error", () => {
  const state = createOvsState({ bridges: [{ name: "br0" }] });
  assert.equal(runOvs(state, "ovs-vsctl br-exists br0").ok, true);

  const absent = runOvs(state, "ovs-vsctl br-exists br9");
  assert.equal(absent.ok, false);
  assert.equal(absent.error, "no such bridge");
});

test("an unknown command is refused, never silently accepted", () => {
  const state = createOvsState();
  for (const line of ["ovs-vsctl frobnicate br0", "ovs-appctl bond/show br0", "wibble"]) {
    const result = runOvs(state, line);
    assert.equal(result.ok, false, `${line} must not pass`);
  }
});
