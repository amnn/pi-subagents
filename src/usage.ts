// Copyright (c) Ashok Menon
// SPDX-License-Identifier: Apache-2.0

import { promises as fs } from "node:fs";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";

type Usage = UsageRecord["usage"];

/** Disjoint accounting buckets: never also put attributed usage on the tool result. */
export interface UsageSummary {
  records: UsageRecord[];
  unattributed?: Usage;
}

/**
 * Read the raw session once after child exit, not the compacted context or just
 * the current branch. All persisted work counts, including failed attempts.
 * Pi's parser tolerates an incomplete final line left by a terminated process.
 */
export async function readSubagentAccounting(
  sessionFile: string,
  agent: string,
): Promise<UsageSummary> {
  let content: string;
  try {
    content = await fs.readFile(sessionFile, "utf8");
  } catch (error) {
    // Pi may exit before persisting its first conversation entry.
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { records: [] };
    throw error;
  }

  const entries = parseSessionEntries(content);
  const totals = new Map<
    string,
    { provider?: string; model?: string; usage: Usage }
  >();
  for (const entry of entries) {
    let usage: Usage | undefined;
    let provider: string | undefined;
    let model: string | undefined;

    const type = entry.type;
    if (type === "usage") {
      usage = entry.usage;
      provider = entry.provider;
      model = entry.model;
    } else if (type === "message" && entry.message.role === "assistant") {
      usage = entry.message.usage;
      provider = entry.message.provider;
      model = entry.message.responseModel ?? entry.message.model;
    } else if (type === "message" && entry.message.role === "toolResult") {
      usage = entry.message.usage;
    } else if (type === "compaction" || type === "branch_summary") {
      usage = entry.usage;
    }

    if (!usage) continue;
    const key = JSON.stringify([provider, model]);
    let total = totals.get(key);
    if (!total) {
      total = { provider, model, usage: emptyUsage() };
      totals.set(key, total);
    }

    addUsage(total.usage, usage);
  }

  const summary: UsageSummary = { records: [] };
  for (const { provider, model, usage } of totals.values()) {
    if (provider === undefined || model === undefined) {
      summary.unattributed = usage;
    } else {
      summary.records.push({
        kind: "subagent",
        provider,
        model,
        note: agent,
        usage,
      });
    }
  }

  return summary;
}

/** Owned accumulator; optional token splits stay absent until reported. */
function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      totalFromProvider: true,
    },
  };
}

/** Add usage in-place, preserving optional token splits and cost provenance. */
function addUsage(total: Usage, usage: Usage): void {
  for (const field of [
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "totalTokens",
  ] as const) {
    total[field] += usage[field];
  }

  for (const field of [
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "total",
  ] as const) {
    total.cost[field] += usage.cost[field];
  }

  total.cost.totalFromProvider =
    total.cost.totalFromProvider === true &&
    usage.cost.totalFromProvider === true;

  for (const field of ["cacheWrite1h", "reasoning", "imageOutput"] as const) {
    if (usage[field] !== undefined)
      total[field] = (total[field] ?? 0) + usage[field];
  }
}
