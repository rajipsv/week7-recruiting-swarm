import { start } from "workflow/api";
import { fail, ok, withErrors } from "@/lib/api";
import { getRecruiterId } from "@/lib/auth";
import { logError } from "@/lib/log";
import { TOKENS_PER_RESUME_ESTIMATE } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { assertQuota } from "@/lib/quota";
import { loadApplicationDTO } from "@/lib/serializers";
import { candidatePipeline } from "@/workflows/candidate-pipeline";

export const runtime = "nodejs";

export const POST = withErrors(async (_req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const recruiterId = await getRecruiterId();
  if (!recruiterId) return fail("UNAUTHORIZED", "Unauthorized");
  const { id } = await params;
  const app = await prisma.application.findUnique({ where: { id }, include: { job: true } });
  if (!app || app.job.recruiterId !== recruiterId) return fail("NOT_FOUND", "Not found");
  if (app.stage !== "FAILED") return fail("INVALID_STAGE", `Only FAILED applications can be retried (is ${app.stage})`);
  // Quota pre-flight before resetting; QuotaExceededError -> 402 QUOTA_EXCEEDED via withErrors.
  await assertQuota(recruiterId, TOKENS_PER_RESUME_ESTIMATE);

  // Conditional reset so two quick clicks start only one run. Stale interview / follow-up emails are cleared
  // so the new run offers fresh slots; the INVITE draft is rewritten by the draft step.
  const reset = await prisma.application.updateMany({
    where: { id, stage: "FAILED" },
    data: { stage: "UPLOADED", failureReason: null, rejectionReason: null, workflowRunId: null },
  });
  if (reset.count === 0) return fail("CONFLICT", "Application is no longer FAILED");
  await prisma.interview.deleteMany({ where: { applicationId: id, status: { not: "BOOKED" } } });
  await prisma.outreachEmail.deleteMany({ where: { applicationId: id, kind: { not: "INVITE" } } });

  try {
    const run = await start(candidatePipeline, [id]);
    await prisma.application.update({ where: { id }, data: { workflowRunId: run.runId } });
  } catch (err) {
    logError("retry", "start_failed", err, { applicationId: id });
    await prisma.application.update({
      where: { id },
      data: { stage: "FAILED", failureReason: "Could not start the workflow run" },
    });
    return fail("WORKFLOW_START_FAILED", "Could not start the workflow run");
  }
  return ok(await loadApplicationDTO(id));
});
