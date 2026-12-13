import { readFile } from "node:fs/promises";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { CLAUDE_MODEL, getAnthropic } from "@/lib/anthropic";
import { logEvent } from "@/lib/log";
import { meteredClaude, recordFixtureUsage, type UsageContext } from "@/lib/metering";
import type { ParseTraceRecorder } from "@/lib/parse-trace";
import { CandidateProfileSchema, type CandidateProfile } from "@/lib/types";

export class ExtractionError extends Error {
  constructor(
    message: string,
    public readonly causeDetail?: unknown,
  ) {
    super(message);
    this.name = "ExtractionError";
  }
}

const ALIASES: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  k8s: "Kubernetes",
  kubernetes: "Kubernetes",
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
  psql: "PostgreSQL",
  reactjs: "React",
  "react.js": "React",
  react: "React",
  node: "Node.js",
  nodejs: "Node.js",
  "node.js": "Node.js",
  nextjs: "Next.js",
  "next.js": "Next.js",
  vue: "Vue.js",
  vuejs: "Vue.js",
  "vue.js": "Vue.js",
  gcp: "Google Cloud",
  "google cloud": "Google Cloud",
  "google cloud platform": "Google Cloud",
  aws: "AWS",
  "amazon web services": "AWS",
  azure: "Azure",
  py: "Python",
  python: "Python",
  golang: "Go",
  go: "Go",
  "c#": "C#",
  csharp: "C#",
  "c++": "C++",
  cpp: "C++",
  mongo: "MongoDB",
  mongodb: "MongoDB",
  mysql: "MySQL",
  sql: "SQL",
  html: "HTML",
  css: "CSS",
  graphql: "GraphQL",
  docker: "Docker",
  terraform: "Terraform",
  ml: "Machine Learning",
  "machine learning": "Machine Learning",
  ci: "CI/CD",
  "ci/cd": "CI/CD",
  "rest api": "REST APIs",
  "rest apis": "REST APIs",
  rest: "REST APIs",
  tailwind: "Tailwind CSS",
  tailwindcss: "Tailwind CSS",
  "tailwind css": "Tailwind CSS",
  redis: "Redis",
  kafka: "Kafka",
  llm: "LLMs",
  llms: "LLMs",
};

export function normalizeSkill(s: string): string {
  const t = s.trim().replace(/\s+/g, " ");
  if (!t) return "";
  const known = ALIASES[t.toLowerCase()];
  if (known) return known;
  return t
    .split(" ")
    .map((w) => (w.length === 0 ? w : w[0].toUpperCase() + w.slice(1).toLowerCase()))
    .join(" ");
}

/** Canonical, de-duplicated skills plus a readable list of what was changed. */
function canonicalSkills(skills: string[]): { skills: string[]; changes: string[] } {
  const seen = new Set<string>();
  const out: string[] = [];
  const changes: string[] = [];
  for (const s of skills) {
    const n = normalizeSkill(s);
    const key = n.toLowerCase();
    if (!n) continue;
    if (seen.has(key)) {
      changes.push(`${s} → duplicate of ${n}, removed`);
      continue;
    }
    seen.add(key);
    out.push(n);
    if (n !== s) changes.push(`${s} → ${n}`);
  }
  return { skills: out, changes };
}

function finalize(p: CandidateProfile, trace?: ParseTraceRecorder): CandidateProfile {
  const { skills, changes } = canonicalSkills(p.skills);
  trace?.add({
    lane: "skills",
    title: "Normalised skills",
    summary: changes.length === 0 ? "No changes needed" : `${changes.length} changed`,
    facts: [
      { label: "Skills received", value: String(p.skills.length) },
      { label: "Skills kept", value: String(skills.length) },
    ],
    items: changes,
  });
  return { ...p, skills };
}

const TOOL_NAME = "record_profile";

function profileJsonSchema(): Anthropic.Tool["input_schema"] {
  const schema = z.toJSONSchema(CandidateProfileSchema) as Record<string, unknown>;
  delete schema.$schema;
  return schema as Anthropic.Tool["input_schema"];
}

const SYSTEM = `You extract structured candidate profiles from resume PDFs.
Rules:
- Call the ${TOOL_NAME} tool exactly once with the profile. Do not reply with plain text.
- Use only facts present in the resume. Use null for anything not stated. Never invent employers, dates, or skills.
- Normalise skill names to canonical forms (e.g. "JavaScript" not "JS", "Kubernetes" not "k8s", "PostgreSQL" not "Postgres").
- Estimate yearsExperience from employment dates.
- Keep at most 4 concrete highlights per role.`;

function profileFromFilename(hint: string | undefined): CandidateProfile {
  const stem = hint ? path.basename(hint, path.extname(hint)) : "candidate";
  const name =
    stem
      .replace(/[-_.]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .filter(Boolean)
      .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
      .join(" ") || "Unknown Candidate";
  return {
    name,
    email: null,
    phone: null,
    location: null,
    summary: `Fixture profile generated for ${name}.`,
    skills: ["JavaScript", "TypeScript", "React", "Node.js"],
    yearsExperience: 4,
    education: [],
    experience: [
      {
        company: "Example Corp",
        title: "Software Engineer",
        startDate: "2021",
        endDate: null,
        highlights: ["Built and shipped web application features"],
      },
    ],
  };
}

async function fixtureProfile(hint: string | undefined, trace?: ParseTraceRecorder): Promise<CandidateProfile> {
  const record = (origin: string) =>
    trace?.add({
      lane: "claude",
      title: "Claude was not called",
      summary: "Sample profile used",
      status: "warn",
      text: `There is no reasoning to show. Fixture mode is on or ANTHROPIC_API_KEY is missing, so the profile is ${origin}. The PDF was not read.`,
    });
  if (hint) {
    const stem = path.basename(hint, path.extname(hint));
    const file = path.join(process.cwd(), "fixtures", "profiles", `${stem}.json`);
    try {
      const raw = await readFile(/*turbopackIgnore: true*/ file, "utf8");
      const profile = CandidateProfileSchema.parse(JSON.parse(raw));
      record("a stored sample matched by file name");
      return finalize(profile, trace);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        logEvent("extract", "fixture_invalid", { file, error: String(err) });
      }
    }
  }
  record("a generic placeholder named after the file");
  return finalize(profileFromFilename(hint), trace);
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Adds the reasoning step and the tool-call step for one response. The tool input is not validated yet. */
function recordResponse(
  trace: ParseTraceRecorder,
  res: Anthropic.Message,
  block: Anthropic.ToolUseBlock | undefined,
  attempt: number,
  durationMs: number,
) {
  const reasoning = res.content
    .flatMap((b) => (b.type === "thinking" && b.thinking.trim() ? [b.thinking.trim()] : []))
    .join("\n\n");
  trace.add({
    lane: "claude",
    title: "Read the resume",
    summary: reasoning ? "Reasoning available" : "No reasoning returned",
    attempt,
    durationMs,
    text: reasoning || "Claude answered this one without returning any reasoning.",
    facts: [
      { label: "Model", value: res.model },
      { label: "Input tokens", value: res.usage.input_tokens.toLocaleString("en-US") },
      { label: "Output tokens", value: res.usage.output_tokens.toLocaleString("en-US") },
      { label: "Stop reason", value: res.stop_reason ?? "unknown" },
    ],
  });

  if (!block) {
    const said = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n\n");
    trace.add({
      lane: "claude",
      title: "No profile returned",
      summary: `${TOOL_NAME} not called`,
      status: "error",
      attempt,
      text: said || null,
    });
    return;
  }
  const input = (block.input ?? {}) as Record<string, unknown>;
  const size = (k: string) => (Array.isArray(input[k]) ? input[k].length : 0);
  const missing = Object.keys(input).filter((k) => input[k] == null || (Array.isArray(input[k]) && size(k) === 0));
  trace.add({
    lane: "claude",
    title: "Returned a profile",
    summary: `${count(size("skills"), "skill")}, ${count(size("experience"), "role")}`,
    attempt,
    facts: [
      { label: "Skills", value: String(size("skills")) },
      { label: "Roles", value: String(size("experience")) },
      { label: "Education", value: String(size("education")) },
      { label: "Years of experience", value: typeof input.yearsExperience === "number" ? String(input.yearsExperience) : "not stated" },
    ],
    items: missing.map((f) => `${f}: not found in the resume`),
  });
}

export async function extractProfile(
  pdf: Uint8Array,
  opts?: { filenameHint?: string; trace?: ParseTraceRecorder; usage?: UsageContext },
): Promise<CandidateProfile> {
  const trace = opts?.trace;
  const usage = opts?.usage;
  const client = getAnthropic();
  trace?.setSource(client ? "claude" : "fixture", client ? CLAUDE_MODEL : null);
  if (!client) {
    await recordFixtureUsage(usage, "parse");
    return fixtureProfile(opts?.filenameHint, trace);
  }

  const data = Buffer.from(pdf).toString("base64");
  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data } },
        { type: "text", text: `Extract this candidate profile by calling the ${TOOL_NAME} tool.` },
      ],
    },
  ];
  const tool: Anthropic.Tool = {
    name: TOOL_NAME,
    description: "Record the structured candidate profile extracted from the resume.",
    input_schema: profileJsonSchema(),
  };

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const sentAt = Date.now();
    // Every attempt is metered (each one costs tokens).
    const request: Promise<Anthropic.Message> = meteredClaude(usage, client, {
      model: CLAUDE_MODEL,
      max_tokens: 8000,
      // This model always thinks, but the text comes back empty by default; ask for the readable summary.
      thinking: { type: "adaptive", display: "summarized" },
      system: SYSTEM,
      tools: [tool],
      // Forced tool_choice (type "tool"/"any") is rejected by claude-sonnet-5-5, so use auto and instruct via prompt.
      tool_choice: { type: "auto" },
      messages,
    });
    const res = await request.catch((err: unknown) => {
      trace?.add({
        lane: "claude",
        title: "Request failed",
        summary: "No response from Claude",
        status: "error",
        attempt: attempt + 1,
        durationMs: Date.now() - sentAt,
        text: err instanceof Error ? err.message : String(err),
      });
      throw err;
    });
    const block = res.content.find(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === TOOL_NAME,
    );
    if (trace) recordResponse(trace, res, block, attempt + 1, Date.now() - sentAt);
    if (!block) {
      lastError = new Error("No record_profile tool call in response");
    } else {
      const parsed = CandidateProfileSchema.safeParse(block.input);
      trace?.add({
        lane: "validation",
        title: parsed.success ? "Passed validation" : "Failed validation",
        summary: parsed.success ? "Matches the schema" : count(parsed.error.issues.length, "problem"),
        status: parsed.success ? "ok" : "error",
        attempt: attempt + 1,
        text: parsed.success
          ? "Every field has the expected type. This checks the shape of the data, not whether it is true."
          : "The profile did not match the schema. Claude gets two tries before parsing stops.",
        items: parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".") || "profile"}: ${i.message}`),
      });
      if (parsed.success) return finalize(parsed.data, trace);
      lastError = parsed.error;
    }
    logEvent("extract", "validation_failed", { attempt, error: String(lastError) });
  }
  throw new ExtractionError("Resume extraction failed validation after retry", lastError);
}
