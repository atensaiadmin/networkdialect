import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { createSwitch, createRouter, script } from "../src/index.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

test("a switch session reads like a session", () => {
  const sw = createSwitch({ name: "sw1" });
  assert.equal(sw.prompt(), "sw1>");

  script(sw, [
    "ovs-vsctl add-br br0",
    "ovs-vsctl add-port br0 eth1 tag=20",
  ]);

  sw.learn({ mac: "AA:BB:CC:00:00:01", port: "eth1", vlan: 20 });
  const fdb = sw.exec("ovs-appctl fdb/show br0");
  assert.match(fdb.output, /aa:bb:cc:00:00:01/, "MACs are normalised to lower case");
});

test("learning the same MAC again moves it instead of duplicating it", () => {
  const sw = createSwitch({ name: "sw1" });
  script(sw, ["ovs-vsctl add-br br0", "ovs-vsctl add-port br0 eth1", "ovs-vsctl add-port br0 eth2"]);

  sw.learn({ mac: "aa:bb:cc:00:00:01", port: "eth1" });
  sw.learn({ mac: "aa:bb:cc:00:00:01", port: "eth2" });

  assert.equal(sw.state.fdb.length, 1);
  assert.equal(sw.state.fdb[0].port, "eth2");
});

test("learning on a port that does not exist is a programming error, not a silent no-op", () => {
  const sw = createSwitch({ name: "sw1" });
  script(sw, ["ovs-vsctl add-br br0", "ovs-vsctl add-port br0 eth1"]);
  assert.throws(() => sw.learn({ mac: "aa:bb:cc:00:00:01", port: "eth9" }), /not a port on any bridge/);
});

test("a router session walks the modes and reports the prompt at each step", () => {
  const r1 = createRouter({ name: "r1" });
  const prompts = [];
  for (const line of ["enable", "configure terminal", "interface eth1", "ip address 10.0.0.1/24", "exit", "exit"]) {
    prompts.push(r1.prompt());
    r1.exec(line);
  }
  prompts.push(r1.prompt());

  assert.deepEqual(prompts, [
    "r1>", "r1#", "r1(config)#", "r1(config-if)#", "r1(config-if)#", "r1(config)#", "r1#",
  ]);
});

test("script stops at the first refusal and says which line", () => {
  const sw = createSwitch({ name: "sw1" });
  assert.throws(
    () => script(sw, ["ovs-vsctl add-br br0", "ovs-vsctl add-port br9 eth1", "ovs-vsctl add-port br0 eth1"]),
    (error) => {
      assert.match(error.message, /sw1> ovs-vsctl add-port br9 eth1/);
      assert.match(error.message, /no bridge named br9/);
      return true;
    }
  );
  assert.equal(sw.state.bridges[0].ports.length, 0, "nothing after the failure ran");
});

test("the same script produces byte-identical output on a fresh device", () => {
  const session = () => {
    const sw = createSwitch({ name: "sw1" });
    const out = script(sw, [
      "ovs-vsctl add-br br0",
      "ovs-vsctl add-port br0 eth1 tag=20",
      "ovs-vsctl add-port br0 eth2",
      "ovs-vsctl show",
      "ovs-appctl fdb/show br0",
    ]);
    return out.map((r) => r.output).join("\n");
  };

  assert.equal(session(), session());
});

test("nothing in src imports a Node builtin, so the browser build is real", () => {
  // The package promises plain ESM with no build step. An accidental `node:`
  // import would break that silently, because it still works under test.
  for (const file of readdirSync(SRC).filter((f) => f.endsWith(".js"))) {
    const text = readFileSync(join(SRC, file), "utf8");
    assert.doesNotMatch(text, /from\s+["']node:/, `${file} imports a Node builtin`);
    assert.doesNotMatch(text, /require\(/, `${file} uses require`);
  }
});

test("the package is dependency-free and describes itself honestly", () => {
  const pkg = JSON.parse(readFileSync(join(SRC, "..", "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined, "no runtime dependencies");
  assert.equal(pkg.type, "module");
  assert.ok(pkg.exports["."], "an entry point is exported");
  // Says what it is compatible with, not what it is.
  assert.doesNotMatch(pkg.description, /implements|conformant|replacement for/i);
  assert.match(pkg.description, /deterministic/i);
});
