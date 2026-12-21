import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

type Baseline = { projectRef?: string; migrations: [string, string][] };
const root = process.cwd();
const script = path.join(root, "scripts/check-db-drift.mjs");
const base = JSON.parse(fs.readFileSync(path.join(root, "supabase/production-migrations.json"), "utf8")) as Baseline;
const tailPath = path.join(root, "supabase/production-migrations-tail.json");
const tail: Baseline = fs.existsSync(tailPath)
  ? JSON.parse(fs.readFileSync(tailPath, "utf8")) as Baseline
  : { migrations: [] as [string, string][] };
const baseline: Baseline = { migrations: [...base.migrations, ...tail.migrations] };

function writeRemote(entries: [string, string][]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pedeaqui-drift-"));
  const file = path.join(dir, "remote.txt");
  fs.writeFileSync(file, `${entries.map(([version, name]) => `${version}|${name}`).join("\n")}\n`);
  return file;
}

function run(remote: [string, string][]) {
  return spawnSync(process.execPath, [script, "--remote-file", writeRemote(remote)], {
    cwd: root,
    encoding: "utf8",
  });
}

function verifyTarget(connection: string) {
  return spawnSync(process.execPath, [script, "--verify-production-target"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, SUPABASE_DB_URL: connection },
  });
}

describe("database drift checker", () => {
  it("accepts the reconciled append-only baseline", () => {
    const output = execFileSync(process.execPath, [script, "--remote-file", writeRemote(baseline.migrations)], {
      cwd: root,
      encoding: "utf8",
    });
    expect(output).toContain("remoto confere");
  });

  it("detects a migration present remotely but absent from the Git baseline", () => {
    const result = run([...baseline.migrations, ["20991231235959", "controlled_remote_only"]]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("existe no remoto e falta no baseline Git");
    expect(result.stderr).not.toContain("SUPABASE_DB_URL");
  });

  it("detects a divergent migration name without exposing credentials", () => {
    const changed = baseline.migrations.map((entry) => [...entry] as [string, string]);
    const last = changed.at(-1);
    if (!last) throw new Error("baseline precisa conter migrations");
    last[1] = "controlled_wrong_name";
    const result = run(changed);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Divergência na posição");
    expect(result.stderr).not.toMatch(/postgres(?:ql)?:\/\//i);
  });

  it("checks the active project's direct and shared connection formats", () => {
    const ref = tail.projectRef ?? base.projectRef;
    expect(verifyTarget(`postgresql://migration_reader@db.${ref}.supabase.co/postgres`).status).toBe(0);
    expect(verifyTarget(`postgresql://migration_reader.${ref}@aws-0-sa-east-1.pooler.supabase.com/postgres`).status).toBe(0);
  });

  it("rejects the superseded project and keeps its connection details out of logs", () => {
    const legacyRef = base.projectRef;
    expect(legacyRef).not.toBe(tail.projectRef);
    const result = verifyTarget(`postgresql://migration_reader:example-secret@db.${legacyRef}.supabase.co/postgres`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("não identifica o projeto Supabase de produção esperado");
    expect(result.stdout + result.stderr).not.toMatch(/example-secret|postgres(?:ql)?:\/\//i);
  });
});
