import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticatePrintAgentRequest } from "@/server/printing/agent-api";
import { closeExhaustedPrintJobsThrottled } from "@/server/printing/print-queue-maintenance";
import { printClaimPreparationBudgetMs, PrintClaimPreparationError } from "@/server/printing/claim-preparation";
import { PrintQueueService } from "@/server/printing/print-queue-service";

const bodySchema = z.object({ limit: z.number().int().min(1).max(20).optional() });

export async function POST(request: Request) {
  const deadline = Date.now() + printClaimPreparationBudgetMs;
  const agent = await authenticatePrintAgentRequest(request);
  if (!agent) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  await closeExhaustedPrintJobsThrottled(agent);
  try {
    const jobs = await PrintQueueService.claim(agent, parsed.data.limit ?? 5, deadline);
    return NextResponse.json({ jobs });
  } catch (error) {
    if (error instanceof PrintClaimPreparationError) {
      return NextResponse.json({ error: "print_preparation_retry" }, { status: 503, headers: { "Retry-After": "1" } });
    }
    throw error;
  }
}
