import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CashflowChart } from "@/features/finance/cashflow-chart";

const page = readFileSync("src/app/(app)/financeiro/page.tsx", "utf8");
const chart = readFileSync("src/features/finance/cashflow-chart.tsx", "utf8");

describe("gráfico do Financeiro", () => {
  it("usa a série diária do relatório canônico", () => {
    expect(page).toContain("<CashflowChart daily={report.cashflow.daily ?? []} />");
    expect(page).toContain("Fluxo de caixa por dia");
  });

  it("desenha barras a partir do zero, com estado vazio e leitura acessível", () => {
    expect(chart).toContain("const zero = y(0);");
    expect(chart).toContain("Sem entradas ou saídas realizadas no período.");
    expect(chart).toContain('role="img"');
    expect(chart).toContain("<title>");
  });
  it("mostra entradas e saídas simultâneas, preservando o saldo e os centavos", () => {
    const result = renderToStaticMarkup(createElement(CashflowChart, { daily: [{
      day: "2026-12-20", inflow_cents: 5375, outflow_cents: 2025, net_cents: 3350,
    }] }));
    expect(result).toContain('scope="col">Entradas');
    expect(result).toContain('scope="col">Saídas');
    expect(result).toContain("53,75");
    expect(result).toContain("20,25");
    expect(result).toContain("33,50");
    expect((result.match(/<rect /g) ?? []).length).toBe(2);
  });

  it("mantém o saldo para versões anteriores do relatório", () => {
    const result = renderToStaticMarkup(createElement(CashflowChart, { daily: [{
      day: "2026-12-20", net_cents: -275,
    }] }));
    expect(result).toContain('aria-label="Saldo realizado por dia"');
    expect(result).toContain("2,75");
    expect(result).not.toContain('scope="col">Entradas');
  });
});
