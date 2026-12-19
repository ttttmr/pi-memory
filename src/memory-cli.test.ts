import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { createMemoryTestDirectory } from "../test/memory-fixtures.ts";
import { createMemoryStoreHandle, readMemoryNote, writeMemoryNote } from "./memory-store.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = resolve(packageRoot, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

test("real Pi CLI loads Markdown package and shows empty memory usage offline with isolated configuration", async (ctx) => {
  const directory = await createMemoryTestDirectory(ctx);
  const project = join(directory, "project");
  await mkdir(project);
  const agentDir = join(directory, "agent");
  const root = join(directory, "memory");
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_MEMORY_DIR: root,
    PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", JITI_FS_CACHE: "false" };
  const args = [cliPath, "--offline", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
    "--no-context-files", "--no-session", "--approve", "-e", packageRoot];
  const help = spawnSync(process.execPath, [...args, "--help"], { cwd: project, env, encoding: "utf8", timeout: 15000 });
  assert.equal(help.status, 0, help.stderr || help.error?.message);
  assert.match(help.stdout + help.stderr, /--pi-memory-no-recall/);
  assert.match(help.stdout + help.stderr, /--pi-memory-no-dream/);
  const usage = spawnSync(process.execPath, [...args, "-p", "/memory"], { cwd: project, env, encoding: "utf8", timeout: 15000 });
  assert.equal(usage.status, 0, usage.stderr || usage.error?.message);
  assert.match(usage.stdout + usage.stderr, /Usage: \/memory <what to remember>/);
  assert.ok(!(await readdir(directory)).includes("memory"), "Empty command creates no memory library and starts no model turn");
  assert.ok(!(await readdir(agentDir)).includes("sessions"), "--no-session never persists a session");
});


for (const busy of [false, true]) {
  test(`real Pi RPC memory ${busy ? "busy follow-up" : "idle request"} completes scripted writes and fresh-session recall without network`, { timeout: 15000 }, async (ctx) => {
    const directory = await createMemoryTestDirectory(ctx);
    const project = join(directory, "project");
    await mkdir(project);
    const agentDir = join(directory, "agent");
    const root = join(directory, "memory");
    const trace = join(directory, "provider-trace.jsonl");
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_MEMORY_DIR: root, PI_MEMORY_TEST_TRACE: trace,
      PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", JITI_FS_CACHE: "false" };
    const args = ["--offline", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
      "--no-context-files", "--no-session", "--approve", "-e", packageRoot,
      "-e", join(packageRoot, "test/memory-cli-provider.ts"), "--pi-memory-no-dream"];
    const client = new RpcClient({ cliPath, cwd: project, env, args, provider: "memory-cli-test", model: "scripted" });
    ctx.after(() => client.stop());
    await client.start();
    const commands = await client.getCommands();
    assert.ok(commands.some((command) => command.name === "memory"));
    assert.ok(!commands.some((command) => command.name === "pi-memory"));
    const events = client.collectEvents(5000);
    if (busy) {
      const streaming = new Promise<void>((resolve) => {
        const unsubscribe = client.onEvent((event) => {
          if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            unsubscribe();
            resolve();
          }
        });
      });
      assert.equal(await client.prompt("SYNTHETIC_BUSY_TASK"), "started");
      await streaming;
    }
    assert.equal(await client.prompt("/memory Prefer concise fixture responses."), "handled",
      "Slash dispatch is handled, but its emitted user request starts a separate foreground run");
    await events;
    assert.equal(await client.getLastAssistantText(), "SYNTHETIC_MEMORY_SAVED");
    if (busy) {
      const messages = await client.getMessages();
      const busyResponse = messages.findIndex((message) => message.role === "assistant" &&
        JSON.stringify(message.content).includes("SYNTHETIC_BUSY_FINISHED"));
      const request = messages.findIndex((message) => message.role === "user" &&
        JSON.stringify(message.content).includes("Remember this for future turns and sessions"));
      assert.ok(busyResponse >= 0 && request > busyResponse, "The memory request follows the completed busy response, without steering or aborting it");
    }
    const handle = createMemoryStoreHandle(root, project, "project");
    assert.equal((await readMemoryNote(handle, "preferences.md"))?.content, "Prefer concise fixture responses.");
    assert.match((await readMemoryNote(handle, "MEMORY.md"))?.content ?? "", /preferences.md/);
    assert.equal((await client.newSession()).cancelled, false);
    await client.promptAndWait("An unrelated fresh session question", undefined, 5000);
    assert.equal(await client.getLastAssistantText(), "SYNTHETIC_INDEX_RECALLED");
    await client.promptAndWait("A follow-up question", undefined, 5000);
    const index = (await readMemoryNote(handle, "MEMORY.md"))!;
    await writeMemoryNote(handle, { path: "MEMORY.md", content: "# Revised index", expectedHash: index.hash });
    await client.promptAndWait("One more question", undefined, 5000);
    const calls = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(calls.length, busy ? 6 : 5);
    const fresh = calls.at(-3).users;
    assert.equal(fresh.length, 2);
    assert.match(JSON.stringify(fresh[0]), /unrelated fresh session question/);
    assert.match(JSON.stringify(fresh[1]), /preferences.md/);
    const followUp = calls.at(-2).users;
    assert.deepEqual(followUp.slice(0, -1), fresh, "Follow-ups keep the first request intact");
    const revised = calls.at(-1).users;
    assert.deepEqual(revised.slice(0, -2), followUp, "Updating the index only appends messages");
    assert.match(JSON.stringify(revised.at(-1)), /Revised index/);
    const history = await client.getMessages();
    assert.equal(history.filter((m) => m.role === "user").length, 3);
    assert.equal(history.filter((m) => m.role === "custom" && m.customType === "pi-memory-recall" && !m.display).length, 2);

    assert.equal(calls[busy ? 1 : 0].prompt, "Remember this for future turns and sessions using the memory tools:\n\nPrefer concise fixture responses.");
    assert.ok(!(await readdir(agentDir)).includes("sessions"), "Both invocations use ephemeral sessions");
  });
}
