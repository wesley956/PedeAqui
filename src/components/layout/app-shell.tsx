import type { CSSProperties, ReactNode } from "react";
import { PedeAquiLogo } from "@/components/brand/pedeaqui-brand";
import { DesktopNavigation, type ShellNavigationItem } from "@/components/layout/desktop-navigation";
import { MobileNavigation } from "@/components/layout/mobile-navigation";
import { OperationTopbar } from "@/components/layout/operation-topbar";
import type { OperationalContext } from "@/components/layout/navigation-model";
import { HumanAttentionAlert } from "@/features/conversations/human-attention-alert";
import { CustomerMessageBanner } from "@/features/customer-messages/customer-message-banner";
import { OrderAlertProvider } from "@/features/orders/use-order-alert";
import { NewUserGuide } from "@/features/user-guide/new-user-guide";
import type { UserGuideStep } from "@/features/user-guide/guide-model";
import type { ExperienceMode } from "@/modules/user-experience";
import type { OperationHeaderData } from "@/server/access/operation-header-service";
import type { HumanAttentionAlertData } from "@/server/conversations/human-attention-alert-service";
import type { UserGuideState } from "@/server/onboarding/user-guide-service";
import type { ResolvedBranding } from "@/server/platform/branding-read-service";
import type { CustomerPanelMessageState } from "@/server/platform/customer-panel-message-service";

export function AppShell({ children, email, branding, navigationItems, operationalContexts, operationHeader, userGuide, guideSteps, experienceMode, storeId, humanAttentionAlert, customerMessages }: { children: ReactNode; email: string | null; branding: ResolvedBranding; navigationItems: readonly ShellNavigationItem[]; operationalContexts: readonly OperationalContext[]; operationHeader: OperationHeaderData; userGuide: UserGuideState; guideSteps: readonly UserGuideStep[]; experienceMode: ExperienceMode; storeId: string | null; humanAttentionAlert: HumanAttentionAlertData | null; customerMessages: CustomerPanelMessageState }) {
  const style = {
    ...(branding.primaryColor ? { "--accent": branding.primaryColor } : {}),
    ...(branding.secondaryColor ? { "--accent-strong": branding.secondaryColor } : {}),
  } as CSSProperties;
  const usesPlatformDefault = branding.productName === "PedeAqui" && !branding.logoUrl;
  const driverOnly = operationalContexts.length === 1 && operationalContexts[0] === "delivery";

  return (
    <OrderAlertProvider storeId={storeId}>
      <div className="app-shell" style={style} data-experience={experienceMode}>
        <a className="skip-link" href="#main-content">Pular para o conteúdo principal</a>
        <aside className="app-sidebar">
          <DesktopNavigation items={navigationItems} experienceMode={experienceMode}>
            <div className="brand-row" aria-label={branding.productName}>
              {usesPlatformDefault ? <>
                <PedeAquiLogo size="sm" className="sidebar-logo-light" decorative />
                <PedeAquiLogo size="sm" surface="dark" className="sidebar-logo-dark" decorative />
              </> : <>
                {branding.logoUrl ? <img src={branding.logoUrl} alt="" width={32} height={32} className="brand-logo-image" /> : <div className="brand-mark" aria-hidden>{branding.productName.slice(0, 1).toUpperCase()}</div>}
                <strong className="brand-wordmark"><span>{branding.productName}</span></strong>
              </>}
            </div>
          </DesktopNavigation>
        </aside>
        <div className="app-main">
          <OperationTopbar email={email} data={operationHeader} storeId={storeId} experienceMode={experienceMode} driverOnly={driverOnly} customerMessages={customerMessages} canSearchCatalog={navigationItems.some((item) => item.key === "catalog")} hasGuide={guideSteps.length > 0} />
          <CustomerMessageBanner messages={customerMessages.messages} />
          {storeId && humanAttentionAlert ? <HumanAttentionAlert storeId={storeId} alert={humanAttentionAlert} /> : null}
          <main id="main-content" className="app-content" tabIndex={-1}>{children}</main>
          {!branding.hidePedeAquiBranding && !usesPlatformDefault ? <footer className="platform-footer" aria-label="Tecnologia PedeAqui"><span>Tecnologia</span><PedeAquiLogo size="xs" decorative /></footer> : null}
        </div>
        <MobileNavigation items={navigationItems} contexts={operationalContexts} experienceMode={experienceMode} hasGuide={guideSteps.length > 0} />
        <NewUserGuide initialStatus={userGuide.status} initialStep={userGuide.currentStep} autoOpen={userGuide.autoOpen} steps={guideSteps} />
      </div>
    </OrderAlertProvider>
  );
}
