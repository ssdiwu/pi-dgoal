import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";

export interface AuditUsageRecord {
  timestamp: string;
  parentSessionId: string;
  project: string;
  scope: "phase" | "goal";
  model: string;
  attempt: number;
  usage: Record<string, unknown>;
  dedupKey: string;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function sanitizeAuditUsage(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") return {};
  const raw = value as Record<string, unknown>;
  const cost = raw.cost && typeof raw.cost === "object" ? raw.cost as Record<string, unknown> : undefined;
  const usage: Record<string, unknown> = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
    const number = finiteNumber(raw[key]);
    if (number !== undefined) usage[key] = number;
  }
  if (cost) {
    const cleanCost: Record<string, number> = {};
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
      const number = finiteNumber(cost[key]);
      if (number !== undefined) cleanCost[key] = number;
    }
    if (Object.keys(cleanCost).length) usage.cost = cleanCost;
  }
  return usage;
}

/** Only complete usage from Pi's JSON stream can be written as a Pi UsageEntry. */
export function readAuditModelUsage(message: { provider?: unknown; model?: unknown; usage?: unknown }): Omit<UsageRecord, "kind" | "note"> | undefined {
  const { provider, model } = message;
  if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) return undefined;
  if (!message.usage || typeof message.usage !== "object") return undefined;
  const raw = message.usage as Record<string, unknown>;
  const clean = sanitizeAuditUsage(raw);
  const cost = clean.cost as Record<string, unknown> | undefined;
  const counters = ["input", "output", "cacheRead", "cacheWrite"];
  const isCount = (value: unknown) => typeof value === "number" && value >= 0;
  if (!cost || ![...counters, "total"].every((key) => isCount(cost[key]))) return undefined;
  if (![...counters, "totalTokens"].every((key) => isCount(clean[key]))) return undefined;
  const usage = clean as unknown as UsageRecord["usage"];
  if (usage.totalTokens === 0 && usage.cost.total === 0) return undefined;
  for (const key of ["cacheWrite1h", "reasoning", "imageOutput"] as const) {
    const value = finiteNumber(raw[key]);
    if (value !== undefined && value >= 0) usage[key] = value;
  }
  const totalFromProvider = (raw.cost as Record<string, unknown>).totalFromProvider;
  if (typeof totalFromProvider === "boolean") usage.cost.totalFromProvider = totalFromProvider;
  return { provider, model, usage };
}

export function buildAuditUsageRecord(args: {
  timestamp?: string;
  parentSessionId: string;
  project: string;
  scope: "phase" | "goal";
  model: string;
  attempt: number;
  usage: unknown;
}): AuditUsageRecord {
  const timestamp = args.timestamp ?? new Date().toISOString();
  const usage = sanitizeAuditUsage(args.usage);
  const identity = JSON.stringify({
    timestamp,
    parentSessionId: args.parentSessionId,
    project: args.project,
    scope: args.scope,
    model: args.model,
    attempt: args.attempt,
    usage,
  });
  return {
    timestamp,
    parentSessionId: args.parentSessionId,
    project: args.project,
    scope: args.scope,
    model: args.model,
    attempt: args.attempt,
    usage,
    dedupKey: createHash("sha256").update(identity).digest("hex").slice(0, 32),
  };
}

export async function appendAuditUsage(path: string, record: AuditUsageRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, { encoding: "utf-8", mode: 0o600 });
}
