// Copyright (c) Ashok Menon
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  collectSubagentProcess,
  createSubagentFiles,
  runSubagent,
} from "../src/subagent.ts";

import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import type { SubagentProgress } from "../src/types.ts";

class FakeProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.kills.push(signal);
    return true;
  }

  send(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  sendRaw(value: string): void {
    this.stdout.write(`${value}\n`);
  }

  close(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }

  fail(error: Error): void {
    this.emit("error", error);
  }
}

function child(
  proc: FakeProcess,
): ChildProcessByStdio<null, Readable, Readable> {
  return proc as unknown as ChildProcessByStdio<null, Readable, Readable>;
}

function assistant(
  content: unknown[],
  stopReason:
    | "pending"
    | "stop"
    | "length"
    | "toolUse"
    | "error"
    | "aborted"
    | "deferred" = "stop",
  errorMessage?: string,
): Record<string, unknown> {
  return { role: "assistant", content, stopReason, errorMessage };
}

function finalEvents(
  proc: FakeProcess,
  message: Record<string, unknown>,
): void {
  proc.send({ type: "message_end", message });
  proc.send({ type: "agent_end", messages: [message] });
}

const task = {
  agent: "nits-review",
  label: "File order",
  task: "Review files",
};

const usage = {
  input: 100,
  output: 20,
  cacheRead: 30,
  cacheWrite: 40,
  totalTokens: 190,
  cost: {
    input: 0.1,
    output: 0.2,
    cacheRead: 0.03,
    cacheWrite: 0.04,
    total: 0.37,
    totalFromProvider: false,
  },
};

test("successful result uses only final assistant text", async () => {
  const proc = new FakeProcess();
  const progress: string[] = [];
  const pending = collectSubagentProcess(child(proc), task, {
    onProgress: (update) => progress.push(update.update),
  });

  proc.send({
    type: "session",
    version: 3,
    id: "test",
    timestamp: new Date(0).toISOString(),
    cwd: process.cwd(),
  });
  proc.send({ type: "turn_start" });
  const intermediate = assistant(
    [
      { type: "thinking", thinking: "private reasoning" },
      { type: "text", text: "intermediate narration" },
      { type: "toolCall", id: "1", name: "read", arguments: {} },
    ],
    "toolUse",
  );
  proc.send({ type: "message_end", message: intermediate });
  proc.send({ type: "tool_execution_start", toolName: "read" });
  const final = assistant([
    { type: "thinking", thinking: "final private reasoning" },
    { type: "text", text: "final report" },
  ]);
  proc.send({ type: "message_end", message: final });
  proc.send({
    type: "agent_end",
    messages: [intermediate, final],
    willRetry: false,
  });
  proc.send({ type: "agent_settled" });
  proc.close(0);

  const result = await pending;
  assert.equal(result.status, "completed");
  assert.equal(result.output, "final report");
  assert.equal(result.turns, 1);
  assert.equal(result.label, "File order");
  assert.doesNotMatch(result.output, /private|intermediate/);
  assert(progress.some((update) => update.includes("private reasoning")));
  assert(progress.includes("using read"));
});

test("system messages in Pi 0.87 lifecycle events are accepted", async () => {
  const proc = new FakeProcess();
  const progress: string[] = [];
  const pending = collectSubagentProcess(child(proc), task, {
    onProgress: (update) => progress.push(update.update),
  });
  const system = {
    role: "system",
    content: "private system instructions",
    timestamp: 0,
  };
  const final = assistant([{ type: "text", text: "final report" }]);

  proc.send({ type: "agent_start" });
  proc.send({ type: "turn_start" });
  proc.send({ type: "message_start", message: system });
  proc.send({ type: "message_end", message: system });
  proc.send({ type: "message_end", message: final });
  proc.send({
    type: "agent_end",
    messages: [system, final],
    willRetry: false,
  });
  proc.send({ type: "agent_settled" });
  proc.close(0);

  const result = await pending;
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.status, "completed");
  assert.equal(result.output, "final report");
  assert.equal(result.stopReason, "stop");
  assert(progress.every((update) => !update.includes(system.content)));
});

test("message updates are ignored until authoritative message end", async () => {
  const proc = new FakeProcess();
  const progress: string[] = [];
  const pending = collectSubagentProcess(child(proc), task, {
    onProgress: (update) => progress.push(update.update),
  });

  proc.send({
    type: "message_start",
    message: assistant([], "pending"),
  });
  proc.send({
    type: "message_update",
    message: assistant([{ type: "text", text: "legacy draft" }], "pending"),
  });
  proc.send({
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: "delta draft",
    },
  });
  finalEvents(proc, assistant([{ type: "text", text: "report" }]));
  proc.close(0);

  const result = await pending;
  assert.equal(result.status, "completed");
  assert.equal(result.output, "report");
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(result.diagnostics, []);
  assert.equal(progress.includes("legacy draft"), false);
  assert.equal(progress.includes("delta draft"), false);
  assert(progress.includes("report"));
});

test("pending stop reasons remain invalid on terminal messages", async () => {
  const proc = new FakeProcess();
  const pending = collectSubagentProcess(child(proc), task);

  proc.send({
    type: "message_end",
    message: assistant([{ type: "text", text: "unfinished" }], "pending"),
  });
  proc.send({
    type: "agent_end",
    messages: [assistant([{ type: "text", text: "unfinished" }], "pending")],
  });
  proc.close(0);

  const result = await pending;
  assert.equal(result.status, "failed");
  assert(result.diagnostics.some((line) => line.includes("invalid message")));
});

test("turn starts update metadata without replacing progress content", async () => {
  const proc = new FakeProcess();
  const progress: SubagentProgress[] = [];
  const pending = collectSubagentProcess(child(proc), task, {
    onProgress: (update) => progress.push(update),
  });

  proc.send({ type: "turn_start" });
  proc.send({
    type: "message_end",
    message: assistant([{ type: "text", text: "working" }], "toolUse"),
  });
  proc.send({ type: "turn_start" });
  finalEvents(proc, assistant([{ type: "text", text: "report" }]));
  proc.close(0);

  const result = await pending;
  assert.equal(result.turns, 2);
  assert(
    progress.some(
      (update) => update.turns === 1 && update.update === "starting…",
    ),
  );
  assert(
    progress.some(
      (update) => update.turns === 2 && update.update === "working",
    ),
  );
  assert.equal(
    progress.some((update) => /starting turn/i.test(update.update)),
    false,
  );
});

test("nonzero, null, and signaled exits map to failed status", async (t) => {
  for (const scenario of [
    { name: "nonzero", code: 7, signal: null },
    { name: "null", code: null, signal: null },
    { name: "signal", code: null, signal: "SIGTERM" as NodeJS.Signals },
  ]) {
    await t.test(scenario.name, async () => {
      const proc = new FakeProcess();
      const pending = collectSubagentProcess(child(proc), task);
      finalEvents(proc, assistant([{ type: "text", text: "report" }]));
      proc.close(scenario.code, scenario.signal);
      const result = await pending;
      assert.equal(result.status, "failed");
      assert.equal(result.output, "report");
      assert.deepEqual(result.diagnostics, []);
    });
  }
});

test("model error, aborted, and length stop reasons are not successful", async (t) => {
  for (const stopReason of ["error", "aborted", "length"] as const) {
    await t.test(stopReason, async () => {
      const proc = new FakeProcess();
      const pending = collectSubagentProcess(child(proc), task);
      finalEvents(
        proc,
        assistant(
          [{ type: "text", text: "partial report" }],
          stopReason,
          stopReason === "error" ? "provider failed" : undefined,
        ),
      );
      proc.close(0);
      const result = await pending;
      assert.equal(
        result.status,
        stopReason === "aborted" ? "aborted" : "failed",
      );
      assert.equal(result.output, "partial report");
      assert.equal(result.stopReason, stopReason);
    });
  }
});

test("deferred responses are valid protocol but not completed reports", async () => {
  const proc = new FakeProcess();
  const pending = collectSubagentProcess(child(proc), task);
  finalEvents(
    proc,
    assistant([{ type: "text", text: "queued report" }], "deferred"),
  );
  proc.close(0);

  const result = await pending;
  assert.equal(result.status, "failed");
  assert.equal(result.output, "queued report");
  assert.equal(result.stopReason, "deferred");
  assert(
    result.diagnostics.includes("Final assistant stop reason was deferred"),
  );
});

test("malformed and unknown events fail an otherwise successful process", async () => {
  const proc = new FakeProcess();
  const pending = collectSubagentProcess(child(proc), task);
  proc.sendRaw("not-json");
  proc.send({ type: "future_event" });
  finalEvents(proc, assistant([{ type: "text", text: "report" }]));
  proc.close(0);

  const result = await pending;
  assert.equal(result.status, "failed");
  assert(result.diagnostics.some((line) => line.includes("Malformed JSON")));
  assert(
    result.diagnostics.some((line) => line.includes("Unknown JSON event")),
  );
});

test("missing agent_end or final text fails", async (t) => {
  await t.test("missing agent_end", async () => {
    const proc = new FakeProcess();
    const pending = collectSubagentProcess(child(proc), task);
    proc.send({
      type: "message_end",
      message: assistant([{ type: "text", text: "partial" }]),
    });
    proc.close(0);
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.equal(result.output, "partial");
    assert(result.diagnostics.includes("Missing agent_end event"));
  });

  await t.test("missing final text", async () => {
    const proc = new FakeProcess();
    const pending = collectSubagentProcess(child(proc), task);
    finalEvents(proc, assistant([{ type: "thinking", thinking: "secret" }]));
    proc.close(0);
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.equal(result.output, "");
    assert(
      result.diagnostics.includes("Final assistant response contained no text"),
    );
  });
});

test("a final tool-use message is not accepted as a report", async () => {
  const proc = new FakeProcess();
  const pending = collectSubagentProcess(child(proc), task);
  finalEvents(
    proc,
    assistant(
      [
        { type: "text", text: "I need another read" },
        { type: "toolCall", id: "1", name: "read", arguments: {} },
      ],
      "toolUse",
    ),
  );
  proc.close(0);
  const result = await pending;
  assert.equal(result.status, "failed");
  assert(
    result.diagnostics.some((line) => line.includes("still requested tools")),
  );
});

test("caller cancellation replaces incomplete-response diagnostics and retains partial output", async (t) => {
  for (const terminal of ["missing", "toolUse", "deferred"] as const) {
    await t.test(terminal, async () => {
      const proc = new FakeProcess();
      const controller = new AbortController();
      const pending = collectSubagentProcess(child(proc), task, {
        signal: controller.signal,
      });

      proc.send({
        type: "message_end",
        message: assistant(
          [{ type: "text", text: "partial report" }],
          "toolUse",
        ),
      });

      if (terminal !== "missing") {
        finalEvents(
          proc,
          assistant(
            terminal === "toolUse"
              ? [{ type: "toolCall", id: "1", name: "read", arguments: {} }]
              : [],
            terminal,
          ),
        );
      }

      controller.abort();
      proc.close(null, "SIGTERM");

      const result = await pending;
      assert.equal(result.status, "aborted");
      assert.equal(result.output, "partial report");
      assert.deepEqual(result.diagnostics, ["Subagent cancelled by caller."]);
    });
  }
});

test("model cancellation has a distinct diagnostic without requiring a final report", async () => {
  const proc = new FakeProcess();
  const pending = collectSubagentProcess(child(proc), task);
  finalEvents(proc, assistant([], "aborted"));
  proc.close(0);

  const result = await pending;
  assert.equal(result.status, "aborted");
  assert.equal(result.output, "");
  assert.deepEqual(result.diagnostics, ["Subagent response was aborted."]);
});

test("cancellation preserves independent protocol and model diagnostics", async () => {
  const proc = new FakeProcess();
  const controller = new AbortController();
  const pending = collectSubagentProcess(child(proc), task, {
    signal: controller.signal,
  });

  proc.sendRaw("not-json");
  proc.send({
    type: "message_end",
    message: assistant([], "error", "provider failed"),
  });

  controller.abort();
  proc.close(null, "SIGTERM");

  const result = await pending;
  assert.equal(result.status, "aborted");
  assert.deepEqual(result.diagnostics, [
    "Subagent cancelled by caller.",
    "Malformed JSON on stdout line 1: not-json",
    "Model reported an error",
    "Assistant reported an error message",
  ]);
  assert.equal(result.errorMessage, "provider failed");
});

test("an already-aborted call is rejected before spawning", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runSubagent(
      process.cwd(),
      {
        name: "test",
        description: "test",
        prompt: "test",
        file: "/tmp/test-agent.md",
      },
      task,
      controller.signal,
    ),
    { name: "AbortError" },
  );
});

test("parent abort terminates, escalates, and cleans up once", async () => {
  const proc = new FakeProcess();
  const controller = new AbortController();
  let cleanupCalls = 0;
  let removedListeners = 0;
  const removeEventListener = controller.signal.removeEventListener.bind(
    controller.signal,
  );
  controller.signal.removeEventListener = (
    type: string,
    callback: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    removedListeners++;
    return removeEventListener(type, callback, options);
  };

  const pending = collectSubagentProcess(child(proc), task, {
    signal: controller.signal,
    killGraceMs: 5,
    cleanup: () => {
      cleanupCalls++;
    },
  });

  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(proc.kills, ["SIGTERM", "SIGKILL"]);
  proc.close(null, "SIGKILL");

  const result = await pending;
  assert.equal(result.status, "aborted");
  assert.deepEqual(result.diagnostics, ["Subagent cancelled by caller."]);
  assert.equal(cleanupCalls, 1);
  assert.equal(removedListeners, 1);
});

test("settlement clears the abort escalation timer", async () => {
  const proc = new FakeProcess();
  const controller = new AbortController();
  const pending = collectSubagentProcess(child(proc), task, {
    signal: controller.signal,
    killGraceMs: 5,
  });

  controller.abort();
  proc.close(null, "SIGTERM");
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(proc.kills, ["SIGTERM"]);
});

for (const outcome of ["completed", "failed", "aborted"] as const) {
  for (const postFailure of outcome === "completed"
    ? ["no", "accounting", "cleanup"]
    : ["no"]) {
    test(`runSubagent preserves ${outcome} outcome with ${postFailure} post-processing failure`, async (t) => {
      const root = await fs.mkdtemp(
        path.join(os.tmpdir(), "subagent-spawn-test-"),
      );

      const proc = new FakeProcess();
      let notifySpawn!: (args: string[]) => void;
      const spawned = new Promise<string[]>((resolve) => {
        notifySpawn = resolve;
      });

      const spawnProcess = t.mock.fn<
        NonNullable<Parameters<typeof runSubagent>[5]>
      >((_command, args, _options) => {
        notifySpawn(args);
        return child(proc);
      });

      let leftoverDirectory: string | undefined;
      const readFile = fs.readFile;
      const rm = fs.rm;

      if (postFailure === "accounting") {
        t.mock.method(
          fs,
          "readFile",
          async (...args: Parameters<typeof fs.readFile>) => {
            if (String(args[0]).endsWith("/session.jsonl"))
              throw new Error("accounting unavailable");
            return readFile(...args);
          },
        );
      }

      if (postFailure === "cleanup") {
        t.mock.method(fs, "rm", async (...args: Parameters<typeof fs.rm>) => {
          if (path.basename(String(args[0])).startsWith("pi-subagent-")) {
            leftoverDirectory = String(args[0]);
            throw new Error("cleanup unavailable");
          }
          return rm(...args);
        });
      }

      try {
        const controller = new AbortController();
        const pending = runSubagent(
          root,
          {
            name: "test",
            description: "test",
            prompt: "Review carefully.",
            file: path.join(root, "test-agent.md"),
          },
          { agent: "test", label: "Spawn", task: "Do one thing" },
          controller.signal,
          undefined,
          spawnProcess,
        );

        const args = await spawned;
        assert.equal(spawnProcess.mock.callCount(), 1);
        const [command, , options] = spawnProcess.mock.calls[0].arguments;
        assert.equal(command, "pi");
        assert.deepEqual(options, {
          cwd: root,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
        assert(args.includes("--no-extensions"));
        assert.equal(args.at(-1), "Do one thing");
        const sessionFile = args[args.indexOf("--session") + 1];
        const promptPath = args[args.indexOf("--append-system-prompt") + 1];
        assert.equal((await fs.stat(sessionFile)).mode & 0o777, 0o600);
        assert.equal(
          (await fs.stat(path.dirname(sessionFile))).mode & 0o777,
          0o700,
        );
        assert.equal(path.dirname(promptPath), path.dirname(sessionFile));

        const header = {
          type: "session",
          version: 3,
          id: "test",
          timestamp: new Date(0).toISOString(),
          cwd: root,
        };

        const message = {
          ...assistant([{ type: "text", text: "spawned report" }]),
          provider: "test",
          model: "model-a",
          usage,
        };

        await fs.writeFile(
          sessionFile,
          [
            header,
            {
              type: "message",
              id: "m1",
              parentId: null,
              timestamp: header.timestamp,
              message,
            },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n",
        );

        proc.send(header);
        proc.send({ type: "turn_start" });
        proc.send({ type: "message_start", message });
        proc.send({ type: "message_end", message });

        if (outcome === "aborted") {
          controller.abort();
          assert.deepEqual(proc.kills, ["SIGTERM"]);
          proc.close(null, "SIGTERM");
        } else {
          proc.send({ type: "turn_end", message });
          proc.send({ type: "agent_end", messages: [message] });
          proc.send({ type: "agent_settled" });
          proc.close(outcome === "failed" ? 1 : 0);
        }

        const result = await pending;
        if (postFailure === "accounting") {
          assert.equal(result.accounting, undefined);
          assert.deepEqual(result.diagnostics, []);
        } else {
          assert.deepEqual(result.accounting?.records, [
            {
              kind: "subagent",
              provider: "test",
              model: "model-a",
              usage,
              note: "test",
            },
          ]);
        }

        assert.equal(result.status, outcome);
        assert.equal(result.output, "spawned report");
        assert.equal(result.accounting?.unattributed, undefined);

        if (postFailure === "cleanup") {
          assert.deepEqual(result.diagnostics, []);
          assert.equal(leftoverDirectory, path.dirname(sessionFile));
          await rm(leftoverDirectory!, {
            recursive: true,
            force: true,
          });
        }

        await assert.rejects(fs.stat(sessionFile), { code: "ENOENT" });
        await assert.rejects(fs.stat(path.dirname(sessionFile)), {
          code: "ENOENT",
        });
        await assert.rejects(fs.stat(promptPath), { code: "ENOENT" });
      } finally {
        t.mock.restoreAll();
        if (leftoverDirectory)
          await rm(leftoverDirectory, { recursive: true, force: true });
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  }
}

test("temporary subagent files are private and directory cleanup is idempotent", async () => {
  const files = await createSubagentFiles("secret");
  const dir = path.dirname(files.promptPath);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  assert.equal(path.dirname(files.sessionPath), dir);

  for (const file of [files.promptPath, files.sessionPath]) {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }

  assert.equal(await fs.readFile(files.promptPath, "utf8"), "secret");
  assert.equal(await fs.readFile(files.sessionPath, "utf8"), "");
  await files.remove();
  await files.remove(); // idempotency test
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
});

test("process error and close race settles and cleans up once", async () => {
  const proc = new FakeProcess();
  let cleanupCalls = 0;
  const pending = collectSubagentProcess(child(proc), task, {
    cleanup: async () => {
      cleanupCalls++;
    },
  });

  proc.fail(new Error("spawn failed"));
  proc.close(1);
  const result = await pending;
  assert.equal(result.status, "failed");
  assert.equal(cleanupCalls, 1);
  assert(result.diagnostics.some((line) => line.includes("spawn failed")));
});
