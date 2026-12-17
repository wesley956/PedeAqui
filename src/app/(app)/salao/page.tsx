import Link from "next/link";
import styles from "@/features/dining/dining.module.css";
import { DiningService } from "@/server/dining/dining-service";
import { formatOccupiedDuration } from "@/server/dining/model";
import { PageHeader } from "@/components/ui/page-header";

const money = (cents: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
const statusLabel: Record<string, string> = { available: "Livre", occupied: "Em atendimento", reserved: "Reservada", cleaning: "Limpeza", disabled: "Desativada" };

export default async function DiningPage() {
  const { tables } = await DiningService.listTables();
  const active = tables.filter((table) => table.tab);
  const settling = active.filter((table) => table.tab?.status === "settling");
  const available = tables.filter((table) => !table.tab && table.status === "available");

  return <div className={styles.page}>
    <PageHeader title="Salão e mesas" description="Veja quais mesas estão livres, em atendimento ou esperando o fechamento da conta." actions={<Link href="/configuracoes/salao" className={styles.secondary}>Configurar salão</Link>} />

    <div className={styles.diningSummary} aria-label="Resumo do salão">
      <span><strong>{available.length}</strong> {available.length === 1 ? "livre" : "livres"}</span>
      <span><strong>{active.length - settling.length}</strong> em atendimento</span>
      <span data-attention={settling.length > 0 ? "true" : undefined}><strong>{settling.length}</strong> aguardando fechamento</span>
    </div>

    <section className={styles.tableGrid} aria-label="Mesas da unidade">
      {tables.map((table) => {
        const tab = table.tab;
        const isSettling = tab?.status === "settling";
        const visualStatus = isSettling ? "settling" : table.status;
        return <Link href={`/salao/${table.id}`} key={table.id} className={styles.tableCard} data-table-status={visualStatus}>
          <div className={styles.cardTop}>
            <strong className={styles.tableName}>{table.name}</strong>
            <span className={styles.status} data-table-status={visualStatus}>{isSettling ? "Conta solicitada" : statusLabel[table.status] ?? table.status}</span>
          </div>
          <div className={styles.tableMeta}>{table.area || `${table.capacity} ${table.capacity === 1 ? "lugar" : "lugares"}`}</div>
          {tab ? <>
            <div className={styles.metric}>{money(table.due_cents)}</div>
            <div className={styles.sessionMeta}><span>{tab.guest_count} {tab.guest_count === 1 ? "pessoa" : "pessoas"}</span><span>{formatOccupiedDuration(tab.opened_at)}</span></div>
            <div className={styles.muted}>Comanda #{tab.display_number}</div>
          </> : table.status === "available" ? <div className={styles.freeState}>Toque para iniciar atendimento</div> : null}
        </Link>;
      })}
      {!tables.length ? <div className={styles.panel}><strong>Nenhuma mesa cadastrada</strong><span className={styles.muted}>Cadastre mesas em Configurações → Salão.</span><Link href="/configuracoes/salao" className={styles.button}>Configurar salão</Link></div> : null}
    </section>
  </div>;
}
