import type Anthropic from "@anthropic-ai/sdk";
import { CLAUDE_MODEL, getAnthropic } from "@/lib/anthropic";
import { logError } from "@/lib/log";
import { meteredClaude, recordFixtureUsage, type UsageContext } from "@/lib/metering";
import type { CandidateProfile, DraftEmail, DraftSource, ScoreBreakdown, Slot } from "@/lib/types";

const TOOL_NAME = "write_outreach";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Escapes the text and splits it into <p> paragraphs on blank lines. Single newlines become <br>. */
export function textToHtml(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

/** Inverse of textToHtml, used by the editable textarea. */
export function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<\/?p[^>]*>/gi, "");
  return unescapeHtml(withBreaks.replace(/<[^>]+>/g, "")).trim();
}

function fixtureDraft(profile: CandidateProfile, jobTitle: string): { subject: string; body: string } {
  const first = profile.name.split(" ")[0] || profile.name;
  const skills = profile.skills.slice(0, 3).join(", ");
  const latest = profile.experience[0];
  const lines: string[] = [`Hi ${first},`];
  const facts: string[] = [];
  if (latest) facts.push(`your work as ${latest.title} at ${latest.company}`);
  if (skills) facts.push(`your experience with ${skills}`);
  if (profile.yearsExperience != null) facts.push(`your ${profile.yearsExperience} years in the field`);
  lines.push(
    `We are hiring for a ${jobTitle} and your background stood out, in particular ${facts.join(", ") || "your resume"}.`,
  );
  lines.push(`Would you be open to a short conversation about the ${jobTitle} role?`);
  return { subject: `${jobTitle}: a conversation?`, body: lines.join("\n\n") };
}

const SYSTEM = `You write short, honest recruiting outreach emails.
Rules:
- Call the ${TOOL_NAME} tool exactly once with {subject, body}. Do not reply with plain text.
- Cite 2-3 concrete facts taken from the candidate profile, and name the role title.
- Invent nothing: no claims about the candidate or the company that are not in the input.
- Under 150 words, 2-3 short paragraphs, plain text (no HTML, no markdown).
- No links, no meeting times or slots, no sign-off or signature. Start with a greeting.`;

export async function draftOutreach(i: {
  profile: CandidateProfile;
  job: { title: string; description: string };
  score: ScoreBreakdown;
  /** When given, the Claude call (or the fixture stand-in) is recorded against this owner's quota. */
  usage?: UsageContext;
}): Promise<DraftEmail & { source: DraftSource }> {
  const client = getAnthropic();
  if (!client) await recordFixtureUsage(i.usage, "draft");
  if (client) {
    try {
      const tool: Anthropic.Tool = {
        name: TOOL_NAME,
        description: "Return the outreach email subject and plain-text body.",
        input_schema: {
          type: "object",
          properties: {
            subject: { type: "string" },
            body: { type: "string", description: "Plain text, paragraphs separated by blank lines" },
          },
          required: ["subject", "body"],
        },
      };
      const res = await meteredClaude(i.usage, client, {
        model: CLAUDE_MODEL,
        max_tokens: 2000,
        system: SYSTEM,
        tools: [tool],
        // Forced tool_choice is rejected by claude-sonnet-5-5; use auto and instruct via prompt.
        tool_choice: { type: "auto" },
        messages: [
          {
            role: "user",
            content: JSON.stringify({
              roleTitle: i.job.title,
              roleDescription: i.job.description,
              candidateProfile: i.profile,
              matchedSkills: i.score.matchedSkills,
            }),
          },
        ],
      });
      const block = res.content.find(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === TOOL_NAME,
      );
      const input = block?.input as { subject?: unknown; body?: unknown } | undefined;
      if (input && typeof input.subject === "string" && typeof input.body === "string" && input.body.trim()) {
        return { subject: input.subject.trim(), bodyHtml: textToHtml(input.body), source: "claude" };
      }
      logError("outreach", "bad_tool_output", new Error("missing subject/body"));
    } catch (err) {
      logError("outreach", "draft_failed", err);
    }
  }
  const f = fixtureDraft(i.profile, i.job.title);
  return { subject: f.subject, bodyHtml: textToHtml(f.body), source: "template" };
}

function formatSlot(slot: Slot, timezone: string): string {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "long",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
    return fmt.format(new Date(slot.start));
  } catch {
    return slot.start;
  }
}

export function composeInviteHtml(i: {
  bodyHtml: string;
  slots: Slot[];
  bookingUrl: string;
  timezone: string;
  recruiterName?: string;
}): string {
  const items = i.slots.map((s) => `<li>${escapeHtml(formatSlot(s, i.timezone))}</li>`).join("");
  const sign = escapeHtml(i.recruiterName?.trim() || "The Recruiting Team");
  return [
    i.bodyHtml,
    `<p>I have a few times that could work (${escapeHtml(i.timezone)}):</p>`,
    `<ul>${items}</ul>`,
    `<p><a href="${escapeHtml(i.bookingUrl)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:6px;text-decoration:none;">Pick a time</a></p>`,
    `<p>Best regards,<br>${sign}</p>`,
  ].join("\n");
}

export function composeFollowupEmail(i: {
  candidateName: string;
  jobTitle: string;
  bookingUrl: string;
}): DraftEmail {
  const first = i.candidateName.split(" ")[0] || i.candidateName;
  return {
    subject: `Following up: ${i.jobTitle}`,
    bodyHtml: [
      `<p>Hi ${escapeHtml(first)},</p>`,
      `<p>I wanted to follow up on my earlier note about the ${escapeHtml(i.jobTitle)} role. If you are still interested, you can pick a time that suits you here:</p>`,
      `<p><a href="${escapeHtml(i.bookingUrl)}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#ffffff;border-radius:6px;text-decoration:none;">Pick a time</a></p>`,
      `<p>If the timing is not right, no worries at all.</p>`,
    ].join("\n"),
  };
}

export function composeReminderEmail(i: {
  kind: "REMINDER_24H" | "REMINDER_1H";
  candidateName: string;
  jobTitle: string;
  startsAt: string;
  timezone: string;
  meetUrl: string | null;
}): DraftEmail {
  const first = i.candidateName.split(" ")[0] || i.candidateName;
  const when = escapeHtml(formatSlot({ start: i.startsAt, end: i.startsAt }, i.timezone));
  const lead = i.kind === "REMINDER_24H" ? "tomorrow" : "in about an hour";
  const parts = [
    `<p>Hi ${escapeHtml(first)},</p>`,
    `<p>A reminder that your interview for the ${escapeHtml(i.jobTitle)} role is ${lead}: ${when}.</p>`,
  ];
  if (i.meetUrl) {
    parts.push(`<p>Join here: <a href="${escapeHtml(i.meetUrl)}">${escapeHtml(i.meetUrl)}</a></p>`);
  }
  parts.push(`<p>Looking forward to speaking with you.</p>`);
  return {
    subject: i.kind === "REMINDER_24H" ? `Reminder: interview tomorrow for ${i.jobTitle}` : `Starting soon: interview for ${i.jobTitle}`,
    bodyHtml: parts.join("\n"),
  };
}
