// Copyright (c) Ashok Menon
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { readSubagentAccounting } from "../src/usage.ts";

const usage = {
  input: 100,
  output: 20,
  cacheRead: 30,
  cacheWrite: 40,
  totalTokens: 190,
  cacheWrite1h: 10,
  reasoning: 5,
  imageOutput: 2,
  cost: {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 4,
    total: 10,
    totalFromProvider: true,
  },
};

const message = {
  role: "assistant",
  provider: "provider",
  model: "requested",
  responseModel: "actual",
  content: [{ type: "text", text: "report" }],
  stopReason: "stop",
  usage,
};

async function session(
  t: { after: (fn: () => Promise<void>) => void },
  entries: object[],
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "subagent-usage-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: "session",
    cwd: dir,
    timestamp: new Date(0).toISOString(),
  };

  await fs.writeFile(
    file,
    [
      header,
      ...entries.map((entry, i) => ({
        id: `entry-${i}`,
        parentId: i ? `entry-${i - 1}` : null,
        timestamp: header.timestamp,
        ...entry,
      })),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );

  return file;
}

function times(n: number) {
  return {
    input: 100 * n,
    output: 20 * n,
    cacheRead: 30 * n,
    cacheWrite: 40 * n,
    totalTokens: 190 * n,
    cacheWrite1h: 10 * n,
    reasoning: 5 * n,
    imageOutput: 2 * n,
    cost: {
      input: n,
      output: 2 * n,
      cacheRead: 3 * n,
      cacheWrite: 4 * n,
      total: 10 * n,
      totalFromProvider: true,
    },
  };
}

test("aggregates identical responses as distinct work, preserving actual model and provider attribution", async (t) => {
  const file = await session(t, [
    { type: "message", message },
    { type: "message", message },
    { type: "message", message: { ...message, provider: "other" } },
    {
      type: "message",
      message: { ...message, model: "other-model", responseModel: undefined },
    },
  ]);

  const result = await readSubagentAccounting(file, "reviewer");
  assert.equal(result.unattributed, undefined);
  assert.deepEqual(result.records, [
    {
      kind: "subagent",
      provider: "provider",
      model: "actual",
      note: "reviewer",
      usage: times(2),
    },
    {
      kind: "subagent",
      provider: "other",
      model: "actual",
      note: "reviewer",
      usage,
    },
    {
      kind: "subagent",
      provider: "provider",
      model: "other-model",
      note: "reviewer",
      usage,
    },
  ]);
});

test("counts raw history across compaction, context edits and retries, with unattributed work separate", async (t) => {
  const file = await session(t, [
    { type: "message", message: { ...message, stopReason: "error" } },
    { type: "context_edit", targetId: "entry-0", replacement: null },
    {
      type: "compaction",
      summary: "summary",
      firstKeptEntryId: "entry-2",
      tokensBefore: 1000,
      usage,
    },
    { type: "message", message },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call",
        toolName: "tool",
        content: [],
        usage,
      },
    },
    { type: "branch_summary", fromId: "entry-4", summary: "summary", usage },
    {
      type: "usage",
      kind: "cache_warm",
      provider: "provider",
      model: "actual",
      usage,
    },
    // An unrecognised entry type which will be ignored.
    { type: "custom", customType: "unrelated", data: { usage } },
  ]);

  const result = await readSubagentAccounting(file, "reviewer");
  assert.deepEqual(result.unattributed, times(3));
  assert.deepEqual(result.records, [
    {
      kind: "subagent",
      provider: "provider",
      model: "actual",
      note: "reviewer",
      usage: times(3),
    },
  ]);
});

test("preserves persisted usage before a truncated final line", async (t) => {
  const file = await session(t, [{ type: "message", message }]);
  await fs.appendFile(file, '{"type":"message","id":"unfinished');
  const result = await readSubagentAccounting(file, "reviewer");
  assert.equal(result.records.length, 1);
  assert.deepEqual(result.records[0].usage, usage);
});

test("empty and missing sessions have no recorded usage; read errors are not hidden", async (t) => {
  const file = await session(t, []);
  assert.deepEqual(await readSubagentAccounting(file, "reviewer"), {
    records: [],
  });

  await fs.unlink(file);
  assert.deepEqual(await readSubagentAccounting(file, "reviewer"), {
    records: [],
  });

  await assert.rejects(readSubagentAccounting(path.dirname(file), "reviewer"));
});

test("unattributed totals share a bucket distinct from string-valued attribution", async (t) => {
  const file = await session(t, [
    {
      type: "message",
      message: {
        ...message,
        provider: "null",
        model: "null",
        responseModel: undefined,
      },
    },
    {
      type: "compaction",
      summary: "summary",
      firstKeptEntryId: "entry-1",
      tokensBefore: 1000,
      usage,
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call",
        toolName: "tool",
        content: [],
        usage,
      },
    },
  ]);

  const result = await readSubagentAccounting(file, "reviewer");
  assert.deepEqual(result.unattributed, times(2));
  assert.deepEqual(result.records, [
    {
      kind: "subagent",
      provider: "null",
      model: "null",
      note: "reviewer",
      usage,
    },
  ]);
});

test("single contributions initialize provenance without inventing optional token splits", async (t) => {
  const plain = {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 4,
    totalTokens: 10,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
  };

  const file = await session(t, [
    { type: "message", message: { ...message, usage: plain } },
  ]);

  const result = await readSubagentAccounting(file, "reviewer");
  assert.deepEqual(result.records[0].usage, {
    ...plain,
    cost: { ...plain.cost, totalFromProvider: false },
  });
});

test("optional splits survive aggregation and mixed cost provenance is not marked provider-reported", async (t) => {
  const plain = {
    ...usage,
    reasoning: undefined,
    imageOutput: undefined,
    cacheWrite1h: undefined,
    cost: { ...usage.cost, totalFromProvider: undefined },
  };

  const file = await session(t, [
    { type: "message", message },
    { type: "message", message: { ...message, usage: plain } },
  ]);

  const result = await readSubagentAccounting(file, "reviewer");
  assert.deepEqual(result.records[0].usage, {
    ...times(2),
    reasoning: 5,
    imageOutput: 2,
    cacheWrite1h: 10,
    cost: { ...times(2).cost, totalFromProvider: false },
  });
});
