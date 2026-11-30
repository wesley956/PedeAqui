import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PlatformConfiguracoesPage from "@/app/platform/configuracoes/page";

const mocks = vi.hoisted(() => ({ configuration: vi.fn(), loadSettings: vi.fn() }));
vi.mock("@/server/platform/platform-governance-service", () => ({
  PlatformGovernanceService: { loadSettingsAndPrivacy: mocks.loadSettings },
}));
vi.mock("@/server/billing/platform-billing-source-service", () => ({
  PlatformBillingSourceService: { configuration: mocks.configuration },
}));
vi.mock("@/features/platform-governance/actions", () => ({
  savePlatformSettingAction: vi.fn(),
  setPlatformBillingEnabledAction: vi.fn(),
}));

function settings(enabled: boolean) {
  return {
    settings: [{
      key: "billing.mercado_pago.source", value: { enabled }, description: "Fonte da assinatura", active: true,
    }],
  };
}

describe("platform billing status", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadSettings.mockResolvedValue(settings(true));
  });

  it("shows the provider block while preserving the action to pause", async () => {
    mocks.configuration.mockResolvedValue({ enabled: false });
    const html = renderToStaticMarkup(await PlatformConfiguracoesPage());
    expect(html).toContain("Cobrança bloqueada pela fonte Mercado Pago");
    expect(html).toContain("Pausar novas cobranças");
    expect(html).not.toContain("Cobrança ativa");
  });

  it("shows active billing when the resolved source can issue charges", async () => {
    mocks.configuration.mockResolvedValue({ enabled: true });
    expect(renderToStaticMarkup(await PlatformConfiguracoesPage())).toContain("Cobrança ativa");
  });

  it("reports an unavailable status without hiding the settings when the query fails", async () => {
    mocks.configuration.mockRejectedValue(new Error("unavailable"));
    expect(renderToStaticMarkup(await PlatformConfiguracoesPage())).toContain("Status da cobrança indisponível");
  });

  it("shows the intentionally paused state without querying Mercado Pago readiness", async () => {
    mocks.loadSettings.mockResolvedValue(settings(false));
    expect(renderToStaticMarkup(await PlatformConfiguracoesPage())).toContain("Cobrança pausada");
    expect(mocks.configuration).not.toHaveBeenCalled();
  });
});
