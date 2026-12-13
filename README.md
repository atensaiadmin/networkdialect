# network-dialect

[![npm version](https://img.shields.io/npm/v/network-dialect)](https://www.npmjs.com/package/network-dialect)
[![ci](https://github.com/atensaiadmin/networkdialect/actions/workflows/ci.yml/badge.svg)](https://github.com/atensaiadmin/networkdialect/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/network-dialect)](./LICENSE)
[![node](https://img.shields.io/node/v/network-dialect)](./package.json)

A deterministic OVS and FRR command interface that runs inside a process — no
container, no root, no kernel, no dependencies.

```js
import { createSwitch, createRouter } from "network-dialect";

const sw = createSwitch({ name: "sw1" });
sw.exec("ovs-vsctl add-br br0");
sw.exec("ovs-vsctl add-port br0 eth1 tag=20");
console.log(sw.exec("ovs-appctl fdb/show br0").output);

const r1 = createRouter({ name: "r1" });
r1.run(["enable", "configure terminal", "interface eth1", "ip address 10.0.0.1/24", "exit", "exit"]);
console.log(r1.exec("show ip route").output);
```

Same module in Node and in the browser: plain ESM, no build step.

**See it working first:** [packetcruise.com](https://packetcruise.com) is a
browser bench built on the same ideas — place the devices, send a ping, and read
the decisions each one made. The console there speaks this module's OVS and FRR
vocabulary, so you can try a command before you write it into a test.

## Why this exists

People who write network automation have no real device in CI.

- **Mocks are lies by construction.** They return what the test author expected,
  so they can never disagree with the author. They catch regressions in your
  code; they never catch your wrong belief about the device.
- **Containers are real but heavy.** Root, a kernel, namespaces,
  `CAP_NET_ADMIN`, and many hosted CI runners will not give you privileged mode.

So the usual choice is "test against a lie" or "don't test the device
interaction at all". This is the third option: a command interface with state
behind it, deterministic, in-process, and honest about what it does not do.

## What it is not

Read this before comparing it to anything.

- **Not a datapath.** No packet is forwarded, no flow table is executed. `ping`
  is refused, on purpose, with a message saying why.
- **Not a conformance suite.** It models the commands automation actually calls,
  not every command either tool has.
- **Not a replacement** for containerlab, GNS3, or EVE-NG.
- **Not a source of truth** about hardware behaviour.

It is a **test double**. It is most useful when it says "no" to a command your
script got wrong.

## API

### `createSwitch({ name, bridges, fdb })`

| | |
|---|---|
| `exec(line)` | run one command → `{ ok, lines, output, error }` |
| `run(lines)` | run several, return every result (does not stop) |
| `prompt()` | `sw1>` |
| `learn({ mac, port, vlan })` | record a forwarding entry, the way a switch learns one |
| `.state` | `{ bridges: [{ name, ports: [{ iface, tag, state }] }], fdb: [] }` |

Commands: `ovs-vsctl add-br | del-br | add-port | del-port | set port | show |
list-ports | br-exists`, `ovs-appctl fdb/show`, `ip link show`,
`ip link set <iface> up|down`.

### `createRouter({ name, interfaces, staticRoutes })`

| | |
|---|---|
| `exec(line)` | run one command |
| `prompt()` | `r1>`, `r1#`, `r1(config)#`, `r1(config-if)#` — it follows the mode |
| `.state` | `{ hostname, mode, iface, interfaces, staticRoutes }` |

Modes behave as they do on the real CLI. Commands: `enable`,
`configure terminal`, `interface <name>`, `ip address <addr>/<prefix>`,
`no ip address`, `shutdown`, `no shutdown`, `ip route`, `no ip route`,
`hostname`, `end`, `exit`, `show ip route`, `show ip interface brief`,
`show running-config` (privileged), `write`.

### `script(device, lines)`

Runs a list and **throws on the first refusal**, quoting the line and the
device's own words. Use it in test setup so a broken fixture is obvious:

```js
script(sw, ["ovs-vsctl add-br br0", "ovs-vsctl add-port br0 eth1"]);
```

### Engines on plain state

If you would rather keep your own objects, the engines take state directly:

```js
import { createOvsState, runOvs, createFrrState, runFrr } from "network-dialect";
const state = createOvsState();
runOvs(state, "ovs-vsctl add-br br0");
```

## The CLI

```sh
npx network-dialect --switch sw1        # or: dial --switch sw1
```

```
sw1> ovs-vsctl add-br br0
sw1> ovs-appctl fdb/show br0
port   VLAN  MAC                Age
```

Piping works, which is the point — a script in, output out, exit code 1 if any
command was refused:

```sh
printf 'ovs-vsctl add-br br0\novs-vsctl show\n' | npx network-dialect --switch sw1
```

## Determinism

The same command sequence prints the same bytes, on every platform, every time.
There are no clocks, no randomness, and no locale-dependent formatting:

- `age` in the forwarding table is always `0`, because there is no clock.
- Bridge identifiers are hashed from the bridge name, not generated randomly, so
  `ovs-vsctl show` is diffable between runs.
- Routes are ordered longest-prefix-first, then numerically by network address.
- Every list is sorted by a stated key or kept in insertion order.

## Where this differs from the real tools

Written down rather than discovered later:

| | Real tool | Here |
|---|---|---|
| `ovs_version` | an OVS release | `"network-dialect"` — no false claim of version |
| `fdb/show` port column | OVS port *number* | the interface **name**, because that is what a test can assert against |
| Bridge UUID | random per database | hashed from the name, for diffable output |
| `show ip route` codes | FRR's full code set | `C` and `S` only, because no protocol runs |
| `ping`, `traceroute` | forwarded | refused: there is no datapath |

If a difference blocks your use case, that is a bug report worth writing.

## Licensing

This package is MIT. It is **not derived from** Open vSwitch (Apache-2.0) or
FRRouting (GPL-3.0).

- Command **syntax** and **output shapes** are functional interfaces.
- No source code was copied from either project.
- No documentation prose was copied; the help text here is written for this
  module.
- The package does not use either project's name as its own, and claims
  compatibility rather than conformance.

## Tests

```sh
npm test    # 32 tests, no dependencies
```

## Status

`0.1.0` — the command surfaces that automation calls are in place and tested.
Nothing here is stable until it has been used by something other than its own
tests; treat the API as provisional until `1.0.0`.
