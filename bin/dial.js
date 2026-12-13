#!/usr/bin/env node
/**
 * dial — a device in your terminal.
 *
 * Two modes, deliberately:
 *
 *   dial --switch sw1              interact with a switch
 *   echo "ovs-vsctl show" | dial --switch sw1
 *
 * The second is the useful one for CI: a script of commands in, the device's
 * output out, no prompt, no colour, exit code 1 if any line was refused.
 */

import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { createSwitch, createRouter } from "../src/index.js";

function parseArgs(argv) {
  const options = { kind: "switch", name: null, file: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--switch") options.kind = "switch";
    else if (arg === "--router") options.kind = "router";
    else if (arg === "--name") { i += 1; options.name = argv[i]; }
    else if (arg === "--file" || arg === "-f") { i += 1; options.file = argv[i]; }
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (!arg.startsWith("-") && !options.name) options.name = arg;
  }
  return options;
}

const HELP = `dial — a deterministic OVS / FRR command interface

usage:
  dial [--switch|--router] [--name NAME]        interactive
  dial [--switch|--router] --file SCRIPT        run a file of commands
  ... | dial [--switch|--router]                run commands from stdin

options:
  --switch        an OVS-compatible switch (default)
  --router        an FRR-compatible router
  --name NAME     hostname shown in the prompt
  --file PATH     read commands from a file
  -h, --help      this text

exit code is 1 when any command was refused, which is what makes this usable
as a CI step.`;

function makeDevice(options) {
  return options.kind === "router"
    ? createRouter({ name: options.name || "r1" })
    : createSwitch({ name: options.name || "sw1" });
}

/** Run lines without a prompt; print each refusal's own words. */
function runBatch(device, lines) {
  let failed = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const result = device.exec(line);
    if (result.output) process.stdout.write(`${result.output}\n`);
    if (!result.ok) failed += 1;
  }
  return failed;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }

  const device = makeDevice(options);
  const source = options.file ? readFileSync(options.file, "utf8").split("\n") : null;

  if (source) {
    const failed = runBatch(device, source);
    process.exitCode = failed ? 1 : 0;
    return;
  }

  if (!process.stdin.isTTY) {
    let buffered = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { buffered += chunk; });
    process.stdin.on("end", () => {
      const failed = runBatch(device, buffered.split("\n"));
      process.exitCode = failed ? 1 : 0;
    });
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: `${device.prompt()} ` });
  rl.prompt();
  rl.on("line", (line) => {
    if (line.trim() === "quit" || line.trim() === "exit-all") { rl.close(); return; }
    const result = device.exec(line);
    if (result.output) process.stdout.write(`${result.output}\n`);
    rl.setPrompt(`${device.prompt()} `);
    rl.prompt();
  });
  rl.on("close", () => process.stdout.write("\n"));
}

main();
