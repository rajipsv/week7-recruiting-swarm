import type Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { subFind, planFind, eventCreate, periodUpsert, transaction } = vi.hoisted(() => ({
  subFind: vi.fn(),
  planFind: vi.fn(),
  eventCreate: vi.fn(),
  periodUpsert: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    subscription: { findUnique: subFind },
    plan: { findUnique: planFind },
    usageEvent: { create: eventCreate },
    usagePeriod: { upsert: periodUpsert },
    $transaction: transaction,
  },
}));

import { __setAnthropicForTests } from "@/lib/anthropic";
import { extractProfile } from "@/lib/extract";
import { billedTokensFrom, meteredClaude, recordFixtureUsage, recordUsage, type UsageContext } from "@/lib/metering";
import { draftOutreach } from "@/lib/outreach";
import { computeScore } from "@/lib/scoring";

const ctx: UsageContext = { ownerId: "u1", operation: "parse", applicationId: "a1" };
const usage = (u: Partial<Anthropic.Usage>) => u as Anthropic.Usage;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
  subFind.mockResolvedValue(null);
  planFind.mockResolvedValue(null);
  eventCreate.mockImplementation((args: unknown) => ({ op: "event", args }));
  periodUpsert.mockImplementation((args: unknown) => ({ op: "period", args }));
  transaction.mockResolvedValue([]);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __setAnthropicForTests(undefined);
});

describe("billedTokensFrom", () => {
  it("adds input and output", () => {
    expect(billedTokensFrom(usage({ input_tokens: 1000, output_tokens: 250 }))).toBe(1250);
  });
  it("adds cache creation and cache read tokens when present", () => {
    expect(
      billedTokensFrom(
        usage({ input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000 }),
      ),
    ).toBe(5150);
  });
  it("treats null cache fields as 0", () => {
    expect(
      billedTokensFrom(usage({ input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: null, cache_read_input_tokens: null })),
    ).toBe(15);
  });
});

describe("recordUsage", () => {
  it("writes the event and increments the current period in one transaction", async () => {
    await recordUsage(ctx, { provider: "anthropic", model: "m", inputTokens: 100, outputTokens: 20, billedTokens: 120 });
    expect(transaction).toHaveBeenCalledOnce();
    const ops = transaction.mock.calls[0][0] as { op: string }[];
    expect(ops.map((o) => o.op)).toEqual(["event", "period"]);
    expect(eventCreate).toHaveBeenCalledWith({
      data: {
        ownerId: "u1",
        provider: "anthropic",
        operation: "parse",
        model: "m",
        inputTokens: 100,
        outputTokens: 20,
        billedTokens: 120,
        applicationId: "a1",
      },
    });
    const periodStart = new Date("2026-12-01T00:00:00.000Z");
    expect(periodUpsert).toHaveBeenCalledWith({
      where: { ownerId_periodStart: { ownerId: "u1", periodStart } },
      create: { ownerId: "u1", periodStart, tokensUsed: 120 },
      update: { tokensUsed: { increment: 120 } },
    });
  });

  it("uses the PRO period start for an active PRO owner", async () => {
    subFind.mockResolvedValue({
      tier: "PRO",
      status: "ACTIVE",
      currentPeriodStart: new Date("2026-11-20T06:00:00Z"),
      currentPeriodEnd: new Date("2026-12-20T06:00:00Z"),
      cancelAtPeriodEnd: false,
      razorpaySubscriptionId: "sub_1",
    });
    await recordUsage(ctx, { provider: "anthropic", model: "m", inputTokens: 1, outputTokens: 1, billedTokens: 2 });
    expect(periodUpsert.mock.calls[0][0].where.ownerId_periodStart.periodStart).toEqual(new Date("2026-11-20T06:00:00Z"));
  });

  it("logs and swallows a failing transaction", async () => {
    transaction.mockRejectedValue(new Error("db down"));
    await expect(
      recordUsage(ctx, { provider: "anthropic", model: "m", inputTokens: 1, outputTokens: 1, billedTokens: 2 }),
    ).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledOnce();
    expect(String((console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0])).toContain("record_failed");
  });

  it("swallows a failing subscription lookup too", async () => {
    subFind.mockRejectedValue(new Error("db down"));
    await expect(
      recordUsage(ctx, { provider: "voyage", model: "v", inputTokens: 5, outputTokens: 0, billedTokens: 0 }),
    ).resolves.toBeUndefined();
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("meteredClaude", () => {
  const msg = { id: "msg_1", model: "claude-x", content: [], usage: { input_tokens: 700, output_tokens: 300, cache_read_input_tokens: 50 } };
  const client = (create = vi.fn().mockResolvedValue(msg)) => ({ create, c: { messages: { create } } as unknown as Anthropic });
  const params = { model: "claude-x", max_tokens: 10, messages: [] } as Anthropic.MessageCreateParamsNonStreaming;

  it("returns the message unchanged and records billed tokens when ctx is given", async () => {
    const { c, create } = client();
    expect(await meteredClaude(ctx, c, params)).toBe(msg);
    expect(create).toHaveBeenCalledWith(params);
    expect(eventCreate.mock.calls[0][0].data).toMatchObject({ model: "claude-x", inputTokens: 700, outputTokens: 300, billedTokens: 1050 });
  });

  it("does not record without ctx", async () => {
    const { c } = client();
    await meteredClaude(undefined, c, params);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("propagates API errors without recording", async () => {
    const { c } = client(vi.fn().mockRejectedValue(new Error("429")));
    await expect(meteredClaude(ctx, c, params)).rejects.toThrow("429");
    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns the message even when recording fails", async () => {
    transaction.mockRejectedValue(new Error("db down"));
    const { c } = client();
    expect(await meteredClaude(ctx, c, params)).toBe(msg);
  });
});

describe("fixture mode", () => {
  it("recordFixtureUsage records FIXTURE_TOKENS for the op", async () => {
    await recordFixtureUsage({ ownerId: "u1", operation: "draft" }, "draft");
    expect(eventCreate.mock.calls[0][0].data).toMatchObject({ model: "fixture", operation: "draft", billedTokens: 3000 });
  });

  it("recordFixtureUsage is a no-op without ctx", async () => {
    await recordFixtureUsage(undefined, "parse");
    expect(transaction).not.toHaveBeenCalled();
  });

  it("extractProfile without a client records 9,000 parse tokens when usage is given", async () => {
    __setAnthropicForTests(null);
    await extractProfile(new Uint8Array([1]), { filenameHint: "jane-doe.pdf", usage: ctx });
    expect(eventCreate.mock.calls[0][0].data).toMatchObject({ operation: "parse", billedTokens: 9000, applicationId: "a1" });
  });

  it("extractProfile without usage records nothing", async () => {
    __setAnthropicForTests(null);
    await extractProfile(new Uint8Array([1]), { filenameHint: "jane-doe.pdf" });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("draftOutreach without a client records 3,000 draft tokens", async () => {
    __setAnthropicForTests(null);
    const score = computeScore({ cosine: 0.5, candidateSkills: ["React"], requiredSkills: ["React"], yearsExperience: 3, minYears: 1 });
    const profile = { name: "A B", email: null, phone: null, location: null, summary: "", skills: ["React"], yearsExperience: 3, education: [], experience: [] };
    await draftOutreach({ profile, job: { title: "Eng", description: "d" }, score, usage: { ownerId: "u1", operation: "draft" } });
    expect(eventCreate.mock.calls[0][0].data).toMatchObject({ operation: "draft", billedTokens: 3000 });
  });

  it("draftOutreach with a client meters the Claude call", async () => {
    const create = vi.fn().mockResolvedValue({
      model: "claude-x",
      content: [{ type: "tool_use", name: "write_outreach", input: { subject: "Hi", body: "Hello" } }],
      usage: { input_tokens: 400, output_tokens: 100 },
    });
    __setAnthropicForTests({ messages: { create } } as unknown as Anthropic);
    const score = computeScore({ cosine: 0.5, candidateSkills: ["React"], requiredSkills: ["React"], yearsExperience: 3, minYears: 1 });
    const profile = { name: "A B", email: null, phone: null, location: null, summary: "", skills: ["React"], yearsExperience: 3, education: [], experience: [] };
    const d = await draftOutreach({ profile, job: { title: "Eng", description: "d" }, score, usage: { ownerId: "u1", operation: "draft" } });
    expect(d.source).toBe("claude");
    expect(eventCreate.mock.calls[0][0].data).toMatchObject({ operation: "draft", billedTokens: 500, model: "claude-x" });
  });
});
