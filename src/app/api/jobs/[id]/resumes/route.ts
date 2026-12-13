import { start } from "workflow/api";
import { fail, ok, withErrors } from "@/lib/api";
import { getRecruiterId } from "@/lib/auth";
import { storeResume } from "@/lib/blob";
import { logError } from "@/lib/log";
import { TOKENS_PER_RESUME_ESTIMATE } from "@/lib/plans";
import { prisma } from "@/lib/prisma";
import { assertQuota } from "@/lib/quota";
import { candidatePipeline } from "@/workflows/candidate-pipeline";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_FILES = 20;
const MAX_BYTES = 10 * 1024 * 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]; // %PDF

const hasPdfMagic = (b: Uint8Array) => PDF_MAGIC.every((v, i) => b[i] === v);

export const POST = withErrors(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const recruiterId = await getRecruiterId();
  if (!recruiterId) return fail("UNAUTHORIZED", "Unauthorized");
  const { id: jobId } = await params;
  const job = await prisma.job.findUnique({ where: { id: jobId } });
  if (!job || job.recruiterId !== recruiterId) return fail("NOT_FOUND", "Not found");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail("VALIDATION_FAILED", "Expected multipart/form-data");
  }
  const files = form.getAll("files").filter((f): f is File => typeof f !== "string");
  if (files.length === 0) return fail("INVALID_FILE", "No files provided (field name: files)");
  if (files.length > MAX_FILES) return fail("INVALID_FILE", `At most ${MAX_FILES} files per upload`);

  // Validate everything before storing anything.
  const loaded: { name: string; bytes: Uint8Array }[] = [];
  for (const f of files) {
    if (f.type !== "application/pdf") return fail("INVALID_FILE", `${f.name}: only PDF files are accepted`);
    if (f.size > MAX_BYTES) return fail("FILE_TOO_LARGE", `${f.name}: larger than 10 MB`);
    const bytes = new Uint8Array(await f.arrayBuffer());
    if (bytes.length === 0) return fail("INVALID_FILE", `${f.name}: file is empty`);
    if (bytes.length > MAX_BYTES) return fail("FILE_TOO_LARGE", `${f.name}: larger than 10 MB`);
    if (!hasPdfMagic(bytes)) return fail("INVALID_FILE", `${f.name}: not a valid PDF`);
    loaded.push({ name: f.name, bytes });
  }

  // Quota pre-flight before storing anything; QuotaExceededError -> 402 QUOTA_EXCEEDED via withErrors.
  await assertQuota(recruiterId, loaded.length * TOKENS_PER_RESUME_ESTIMATE);

  const applications: { id: string; runId: string | null }[] = [];
  for (const file of loaded) {
    const { url } = await storeResume(file.name, file.bytes);
    const candidate = await prisma.candidate.create({
      data: { name: file.name.replace(/\.pdf$/i, ""), resumeBlobUrl: url },
    });
    const application = await prisma.application.upsert({
      where: { jobId_candidateId: { jobId, candidateId: candidate.id } },
      create: { jobId, candidateId: candidate.id },
      update: {},
    });
    let runId: string | null = null;
    try {
      const run = await start(candidatePipeline, [application.id]);
      runId = run.runId;
      await prisma.application.update({ where: { id: application.id }, data: { workflowRunId: runId } });
    } catch (err) {
      logError("upload", "start_failed", err, { applicationId: application.id });
      await prisma.application.update({
        where: { id: application.id },
        data: { stage: "FAILED", failureReason: "Could not start the workflow run" },
      });
    }
    applications.push({ id: application.id, runId });
  }
  return ok({ applications }, 201);
});
