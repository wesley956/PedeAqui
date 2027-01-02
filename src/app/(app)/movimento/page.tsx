import Link from "next/link";
import { PageHeader } from "@/components/ui/page-header";
import { OrdersTabs } from "@/features/orders/orders-tabs";
import type { OrderManagerRow } from "@/features/orders/manager-model";
import { MovementMode } from "@/features/operations/movement-mode";
import { isManualDeliveryMode } from "@/modules/manual-delivery";
import { isDeliveredWithPaymentPending, isFlexiblePaymentQueue, type PaymentCompletionPolicy } from "@/modules/payment-completion-policy";
import { ModuleAccessService } from "@/server/modules/module-access-service";
import { OrderService } from "@/server/orders/order-service";
import { OperationalHealthService } from "@/server/operations/operational-health-service";
import { NavigationAccessService } from "@/server/access/navigation-access-service";
import styles from "./movimento.module.css";

export default async function MovementPage() {
  const [ordersData, modules, access] = await Promise.all([OrderService.list(), ModuleAccessService.load(), NavigationAccessService.load()]);
  if (!ordersData.context.storeId) throw new Error("Selecione uma unidade.");
  const health = await OperationalHealthService.load(access);
  const paymentPolicy = ordersData.paymentCompletionPolicy as PaymentCompletionPolicy | null;
  const operationalOrders = (ordersData.orders as OrderManagerRow[]).filter((order) => !isFlexiblePaymentQueue(paymentPolicy) || !isDeliveredWithPaymentPending(order));
  return <section className={styles.page}>
    <PageHeader title="Modo Movimento" actions={<Link href="/pedidos">Ver quadro completo</Link>} />
    <OrdersTabs active="fila" />
    <MovementMode storeId={ordersData.context.storeId} initialOrders={operationalOrders} workflowMode={ordersData.workflowMode} manualDeliveryMode={isManualDeliveryMode(modules.enabledModuleKeys, ordersData.deliveryOperationLevel)} paymentPolicy={paymentPolicy} healthIssues={health.issues.filter((issue) => issue.severity === "P0" || issue.severity === "P1")} />
  </section>;
}
