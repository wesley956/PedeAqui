import { expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { createServer as createPrinter } from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

vi.mock("server-only", () => ({}));
const runtime = vi.hoisted(() => ({ url: "" }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => createClient(runtime.url, "isolated-database-key", { auth: { persistSession: false, autoRefreshToken: false } }) }));
vi.mock("@/server/printing/agent-api", () => ({ authenticatePrintAgentRequest: async () => ({ id: "agent", organization_id: "org", store_id: "store", name: "QA" }) }));
vi.mock("@/server/printing/print-queue-maintenance", () => ({ closeExhaustedPrintJobsThrottled: async () => 0 }));
vi.mock("@/server/access/authorize", () => ({ authorize: vi.fn() }));
vi.mock("@/server/audit/audit-service", () => ({ AuditService: {} }));
import { POST } from "@/app/api/print-agent/claim/route";

it("recovers an 8s upstream stall through the actual HTTP route, Supabase SDK and installed agent without waiting 90s or printing twice", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "print-latency-proof-"));
  let child: ReturnType<typeof spawn> | undefined;
  let ack = 0, claims = 0, slowResponse = true;
  const contents: Buffer[] = [], reservations: Array<Record<string, unknown>> = [];
  const releases: Array<Record<string, unknown>> = [];
  const claimResponses: Array<{ status: number; milliseconds: number }> = [];
  const delayed = new Set<ReturnType<typeof setTimeout>>();
  const printer = createPrinter(socket => {
    const chunks: Buffer[] = [];
    socket.on("data", data => chunks.push(Buffer.from(data)));
    socket.on("end", () => { if (chunks.length) contents.push(Buffer.concat(chunks)); });
  });
  printer.listen(0, "127.0.0.1"); await once(printer, "listening");
  const printerAddress = printer.address();
  if (!printerAddress || typeof printerAddress === "string") throw new Error("No fixture printer");
  const printerConfig = { id: "printer", name: "QA", connectionType: "network", address: "127.0.0.1", port: printerAddress.port, paperWidthMm: 80 };
  const api = createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    const url = new URL(request.url!, runtime.url);
    const send = (data: unknown, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(data)); };
    if (url.pathname === "/rest/v1/rpc/print_agent_claim_internal") {
      const row = reservations[0];
      if (ack || row?.status === "processing") return send([]);
      const next = { id: "qa-job", organization_id: "org", store_id: "store", order_id: "qa-order", printer_id: "printer", status: "processing", claimed_by_agent_id: "agent", attempts: (Number(row?.attempts) || 0) + 1, processing_at: new Date().toISOString(), lease_expires_at: new Date(Date.now() + 90_000).toISOString(), rendered_content: "2x Frango\nTOTAL: 47,50\n", document_type: "counter", text_size: "normal", line_spacing: "normal", copies: 1 };
      reservations[0] = next; return send([next]);
    }
    if (url.pathname === "/rest/v1/printers") return send([{ id: "printer", name: "QA", connection_type: "network", connection_address: "127.0.0.1", connection_port: printerAddress.port, paper_width_mm: 80 }]);
    if (url.pathname === "/rest/v1/store_print_preferences") {
      if (!slowResponse) return send(null);
      slowResponse = false;
      const timer = setTimeout(() => { delayed.delete(timer); if (!response.destroyed) send(null); }, 8000); delayed.add(timer); return;
    }
    if (url.pathname === "/rest/v1/external_orders") return send([]);
    if (url.pathname === "/rest/v1/print_jobs" && request.method === "PATCH") {
      const values = JSON.parse(body), row = reservations[0];
      if (!row) return send({ error: "no fixture reservation" }, 404);
      const matches = [...url.searchParams].every(([key, condition]) => condition.startsWith("eq.") && String(row[key]) === condition.slice(3));
      if (matches) { Object.assign(row, values); releases.push(values); }
      return send(null);
    }
    if (url.pathname === "/api/print-agent/claim") {
      claims++;
      const start = performance.now();
      const result = await POST(new Request(runtime.url + url.pathname, { method: "POST", headers: { "content-type": "application/json" }, body }));
      claimResponses.push({ status: result.status, milliseconds: performance.now() - start });
      response.writeHead(result.status, Object.fromEntries(result.headers)); response.end(await result.text()); return;
    }
    if (url.pathname === "/api/print-agent/config") return send({ printers: [printerConfig] });
    if (url.pathname === "/api/print-agent/heartbeat") return send({ ok: true });
    if (url.pathname === "/api/print-agent/order-alerts") return send({ events: [] });
    if (url.pathname === "/api/print-agent/ack") { ack++; return send({ ok: true }); }
    return send({ error: "fixture endpoint unavailable" }, 404);
  });
  api.listen(0, "127.0.0.1"); await once(api, "listening");
  const apiAddress = api.address();
  if (!apiAddress || typeof apiAddress === "string") throw new Error("No fixture API");
  runtime.url = `http://127.0.0.1:${apiAddress.port}`;
  let output = "";
  try {
    await cp(path.resolve("print-agent/src"), path.join(directory, "src"), { recursive: true });
    child = spawn(process.execPath, [path.join(directory, "src/index.mjs")], { env: { ...process.env, PEDEAQUI_URL: runtime.url, PEDEAQUI_PRINT_AGENT_TOKEN: "isolated-token-only-for-test", PEDEAQUI_PRINT_SPOOL_DIR: path.join(directory, "spool"), PEDEAQUI_PRINT_REQUEST_TIMEOUT_MS: "8000", PEDEAQUI_PRINT_POLL_MS: "5000", PEDEAQUI_AGENT_WATCHDOG: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.on("data", data => { output += data; }); child.stderr!.on("data", data => { output += data; });
    const started = Date.now();
    while (ack === 0 && Date.now() - started < 15_000) await new Promise(resolve => setTimeout(resolve, 30));
    expect(ack, output).toBe(1);
    expect(contents).toHaveLength(1);
    expect(contents[0]!.toString("latin1")).toContain("2x Frango");
    expect(claimResponses[0]!.status).toBe(503);
    expect(claimResponses[0]!.milliseconds).toBeGreaterThanOrEqual(4300);
    expect(claimResponses[0]!.milliseconds).toBeLessThan(7500);
    expect(claimResponses[1]!.status).toBe(200);
    expect(releases).toHaveLength(1);
    expect(reservations[0]!.attempts).toBe(2);
    expect(claims).toBe(2);
    console.log("PRINT_LATENCY_HTTP_PROOF", JSON.stringify({ timeoutRequestMs: Math.round(claimResponses[0]!.milliseconds), retryRequestMs: Math.round(claimResponses[1]!.milliseconds), acknowledgements: ack, physicalDeliveriesToFixture: contents.length, releaseBefore90Seconds: true }));
  } finally {
    if (child && child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    for (const timer of delayed) clearTimeout(timer);
    api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve()));
    await new Promise<void>(resolve => printer.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);
