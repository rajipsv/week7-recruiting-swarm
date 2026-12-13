import type Anthropic from "@anthropic-ai/sdk";
import { logError } from "@/lib/log";
import { FIXTURE_TOKENS } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { getSubscription } from "@/lib/subscription";

export type UsageContext = { ownerId: string; operation: "parse" | "draft" | "embed"; applicationId?: string };

type UsageRecord = {
  provider: "anthropic" | "voyage";
  model: string;
  inputTokens: number;
  outputTokens: number;
  billedTokens: number;
};

const nonNeg = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0);

/**
 * Records one provider call: a UsageEvent plus the owner's UsagePeriod counter for the current period, in one
 * transaction. Logs and swallows every error: metering must never break the pipeline.
 */
export async function recordUsage(ctx: UsageContext, u: UsageRecord): Promise<void> {
  try {
    const { periodStart } = await getSubscription(ctx.ownerId);
    const billed = nonNeg(u.billedTokens);
    await prisma.$transaction([
      prisma.usageEvent.create({
        data: {
          ownerId: ctx.ownerId,
          provider: u.provider,
          operation: ctx.operation,
          model: u.model,
          inputTokens: nonNeg(u.inputTokens),
          outputTokens: nonNeg(u.outputTokens),
          billedTokens: billed,
          applicationId: ctx.applicationId ?? null,
        },
      }),
      prisma.usagePeriod.upsert({
        where: { ownerId_periodStart: { ownerId: ctx.ownerId, periodStart } },
        create: { ownerId: ctx.ownerId, periodStart, tokensUsed: billed },
        update: { tokensUsed: { increment: billed } },
      }),
    ]);
  } catch (err) {
    logError("metering", "record_failed", err, {
      ownerId: ctx.ownerId,
      operation: ctx.operation,
      applicationId: ctx.applicationId,
      billedTokens: u.billedTokens,
    });
  }
}

/** Tokens that count toward the quota: input + output + cache creation/read input tokens when present. */
export function billedTokensFrom(usage: Anthropic.Usage): number {
  return (
    nonNeg(usage?.input_tokens) +
    nonNeg(usage?.output_tokens) +
    nonNeg(usage?.cache_creation_input_tokens) +
    nonNeg(usage?.cache_read_input_tokens)
  );
}

/** Calls Claude and, when `ctx` is given, records the usage. Returns the message unchanged. */
export async function meteredClaude(
  ctx: UsageContext | undefined,
  client: Anthropic,
  params: Anthropic.MessageCreateParamsNonStreaming,
): Promise<Anthropic.Message> {
  const msg = await client.messages.create(params);
  if (ctx && msg?.usage) {
    await recordUsage(ctx, {
      provider: "anthropic",
      model: msg.model ?? params.model,
      inputTokens: nonNeg(msg.usage.input_tokens),
      outputTokens: nonNeg(msg.usage.output_tokens),
      billedTokens: billedTokensFrom(msg.usage),
    });
  }
  return msg;
}

/** Fixture mode (no Claude client): records FIXTURE_TOKENS[op] so quotas are testable offline. */
export async function recordFixtureUsage(ctx: UsageContext | undefined, op: "parse" | "draft"): Promise<void> {
  if (!ctx) return;
  const tokens = FIXTURE_TOKENS[op];
  await recordUsage(ctx, { provider: "anthropic", model: "fixture", inputTokens: tokens, outputTokens: 0, billedTokens: tokens });
}
