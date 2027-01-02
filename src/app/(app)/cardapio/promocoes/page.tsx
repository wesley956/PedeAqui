import { Button } from "@/components/ui/button";
import { ConfirmSubmitButton } from "@/components/ui/confirm-submit-button";
import { Input, MoneyInput } from "@/components/ui/form-controls";
import { SemanticStatus } from "@/components/ui/status";
import { ResilientMutationForm } from "@/features/catalog/resilient-mutation-form";
import { removePromotionAction, savePromotionAction, updatePromotionDetailsAction, updatePromotionItemAction } from "@/features/promotions/actions";
import { ProductService } from "@/server/catalog/product-service";
import { PromotionService } from "@/server/promotions/promotion-service";
import { CatalogRow, CatalogSectionHeader } from "@/features/catalog/catalog-list";
import styles from "../catalog-management.module.css";

const days = [
  [0, "Dom"], [1, "Seg"], [2, "Ter"], [3, "Qua"], [4, "Qui"], [5, "Sex"], [6, "Sáb"],
] as const;

function money(cents: number) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
}

function time(value: string | null) { return value ? value.slice(0, 5) : ""; }

function dateLabel(value: string | null) {
  if (!value) return null;
  const [year, month, day] = value.split("-");
  return `${day}/${month}/${year}`;
}

function weekdayLabel(values: number[]) {
  return values.map((day) => days.find(([value]) => value === day)?.[1]).filter(Boolean).join(", ");
}

export default async function PromotionsPage() {
  const [products, promotions] = await Promise.all([ProductService.list(), PromotionService.list()]);
  const productMap = new Map(products.map((product) => [product.id, product]));
  const eligibleProducts = products.filter((product) => product.active && product.availability !== "inactive");

  const groups = new Map<string, typeof promotions>();
  for (const promotion of promotions) {
    const key = promotion.promotion_group_id || promotion.id;
    groups.set(key, [...(groups.get(key) ?? []), promotion]);
  }
  const campaigns = [...groups.entries()];
  const activeCount = campaigns.filter(([, rows]) => rows.some((row) => row.active)).length;

  const newPromotionForm = (
    <ResilientMutationForm action={savePromotionAction} successReset className={styles.editBody}>
      <p className={styles.formHint}>Selecione os produtos e preencha a programação dos itens marcados. Cada produto pode ter um preço e um período diferente.</p>

      <Input id="promotion-name" label="Nome da promoção" name="campaignName" maxLength={80} placeholder="Ex.: Promoção da semana" />

      <div className={styles.sectionCardHeader}>
        <div>
          <h3>Produtos da promoção</h3>
          <p className={styles.formHint}>{eligibleProducts.length === 0 ? "Cadastre e ative um produto antes de criar uma promoção." : "Marque os produtos desejados e informe o preço promocional."}</p>
        </div>
      </div>

      <div className={styles.productList} role="list">
        {eligibleProducts.map((product) => <article key={product.id} className={styles.promotionProduct} role="listitem">
          <div className={styles.managementTop}>
            <div className={styles.productMain}>
              <div className={styles.productTitleRow}>
                <label className={styles.promotionProductChoice}>
                  <input type="checkbox" name="productId" value={product.id} />
                  <span className={styles.productName}>{product.name}</span>
                </label>
              </div>
              <span className="muted">Preço normal: {money(product.price_cents)}</span>
            </div>
            <div className={styles.promotionProductPrice}>
              <MoneyInput id={`promotion-price-${product.id}`} label="Preço promocional" name={`price_${product.id}`} placeholder="Ex.: 6,50" aria-label={`Preço promocional de ${product.name}`} />
            </div>
          </div>

          <details className={styles.editDetails}>
            <summary>Dias, horário e período de {product.name}</summary>
            <div className={styles.editBody}>
          <fieldset className={styles.promotionDays}>
            <legend>Dias desse produto</legend>
            <div className={styles.dayChips}>
              {days.map(([value, label]) => <label key={value} className={styles.dayChip}>
                <input type="checkbox" name={`weekday_${product.id}`} value={value} />
                <span>{label}</span>
              </label>)}
            </div>
          </fieldset>

            <p className={styles.formHint}>Horário e período são opcionais. Sem data final, a promoção continua recorrente nos dias marcados.</p>
            <div className={styles.formGrid}>
              <Input id={`promotion-start-date-${product.id}`} label="Começa em" type="date" name={`startsOn_${product.id}`} />
              <Input id={`promotion-end-date-${product.id}`} label="Termina em" type="date" name={`endsOn_${product.id}`} />
              <Input id={`promotion-start-time-${product.id}`} label="Horário inicial" type="time" name={`startsAt_${product.id}`} />
              <Input id={`promotion-end-time-${product.id}`} label="Horário final" type="time" name={`endsAt_${product.id}`} />
            </div>
            </div>
          </details>
        </article>)}
      </div>

      <Input id="promotion-label" label="Texto curto da campanha" name="label" maxLength={48} placeholder="Ex.: Oferta especial" />

      <div className={styles.promotionFormActions}>
        <label className={styles.promotionActiveToggle}><input type="checkbox" name="active" defaultChecked /> Ativar promoção ao salvar</label>
        <Button type="submit" disabled={eligibleProducts.length === 0}>Criar promoção</Button>
      </div>
    </ResilientMutationForm>
  );

  return <section className={styles.page}>
    <CatalogSectionHeader
      title="Promoções"
      description="Crie campanhas com vários produtos e defina dias, horários e períodos diferentes para cada item."
      actions={[{ id: "nova-promocao", label: "Nova promoção", content: newPromotionForm }]}
    />

    <div className={styles.summary} aria-label="Resumo das promoções">
      <span><strong>{campaigns.length}</strong> promoções</span>
      <span><strong>{activeCount}</strong> ativas</span>
      <span><strong>{eligibleProducts.length}</strong> produtos disponíveis</span>
    </div>

    {campaigns.length === 0 ? <article className={`card ${styles.empty}`}>
      <h2>Nenhuma promoção cadastrada</h2>
      <p className="muted">Toque em Nova promoção para escolher os produtos e definir a programação.</p>
    </article> : <div className={styles.groupList}>
      {campaigns.map(([groupId, rows]) => {
        const first = rows[0];
        if (!first) return null;
        const active = rows.some((row) => row.active);
        const name = first.campaign_name || first.label || "Promoção";
        return <section className={styles.groupCard} key={groupId} aria-label={`Promoção ${name}`}>
          <div className={styles.productList}>
            <CatalogRow
              listItem={false}
              main={<>
                <div className={styles.productTitleRow}>
                  <span className={styles.productName}>{name}</span>
                  <SemanticStatus tone={active ? "success" : "neutral"} icon={active ? "✓" : "○"} label={active ? "Ativa" : "Desativada"} />
                </div>
                <div className={styles.productMeta}>
                  <span className={styles.metaChip}>{rows.length} {rows.length === 1 ? "produto" : "produtos"}</span>
                  {first.label ? <span className={styles.metaChip}>{first.label}</span> : null}
                  <span className={styles.metaChip}>Em sobreposição, vale o menor preço ativo</span>
                </div>
              </>}
              editLabel={`Editar promoção ${name}`}
              editor={<ResilientMutationForm action={updatePromotionDetailsAction} successReset={false} className={styles.editBody}>
                <input type="hidden" name="promotionGroupId" value={groupId} />
                <Input id={`campaign-name-${groupId}`} label="Nome da promoção" name="campaignName" maxLength={80} defaultValue={first.campaign_name ?? ""} />
                <Input id={`campaign-label-${groupId}`} label="Texto curto da campanha" name="label" maxLength={48} defaultValue={first.label ?? ""} />
                <label className={styles.promotionActiveToggle}><input type="checkbox" name="active" defaultChecked={active} /> Promoção ativa</label>
                <Button type="submit">Salvar promoção</Button>
              </ResilientMutationForm>}
              menuLabel={`Ações da promoção ${name}`}
              menu={
                <ResilientMutationForm action={removePromotionAction} successReset={false} className={styles.menuForm}>
                  <input type="hidden" name="promotionGroupId" value={groupId} />
                  <ConfirmSubmitButton tone="secondary" size="md" confirmation={`Remover a promoção ${name}? Os preços normais dos produtos serão preservados.`}>Remover promoção</ConfirmSubmitButton>
                </ResilientMutationForm>
              }
            />
            <div role="list" aria-label={`Produtos da promoção ${name}`}>{rows.map((promotion) => {
              const product = productMap.get(promotion.product_id);
              const startDate = dateLabel(promotion.starts_on);
              const endDate = dateLabel(promotion.ends_on);
              const schedule = `${time(promotion.starts_at) || "Dia inteiro"}${promotion.ends_at ? ` – ${time(promotion.ends_at)}` : ""}`;
              return <CatalogRow
                key={promotion.id}
                compact
                main={<>
                  <span>{product?.name ?? "Produto removido"}</span>
                  <div className={styles.productMeta}>
                    <span className={styles.metaChip}>{weekdayLabel(promotion.weekdays) || "Sem dias"}</span>
                    <span className={styles.metaChip}>{schedule}</span>
                    {(startDate || endDate) ? <span className={styles.metaChip}>{startDate ?? "Sem início"} → {endDate ?? "Sem fim"}</span> : null}
                  </div>
                </>}
                aside={<span className={styles.promotionPriceBlock}>
                  {product ? <span className={styles.promotionOldPrice}>{money(product.price_cents)}</span> : null}
                  <strong>{money(promotion.promotional_price_cents)}</strong>
                </span>}
                editLabel={product ? `Editar programação de ${product.name}` : undefined}
                editor={product ? <ResilientMutationForm action={updatePromotionItemAction} successReset={false} className={styles.editBody}>
                  <input type="hidden" name="promotionId" value={promotion.id} />
                  <input type="hidden" name="revision" value={promotion.updated_at} />
                  <MoneyInput id={`edit-price-${promotion.id}`} label="Preço promocional" name="price" defaultValue={(promotion.promotional_price_cents / 100).toFixed(2).replace(".", ",")} required />
                  <fieldset className={styles.promotionDays}>
                    <legend>Dias da promoção</legend>
                    <div className={styles.dayChips}>
                      {days.map(([value, label]) => <label key={value} className={styles.dayChip}>
                        <input type="checkbox" name="weekday" value={value} defaultChecked={promotion.weekdays.includes(value)} />
                        <span>{label}</span>
                      </label>)}
                    </div>
                  </fieldset>
                  <div className={styles.formGrid}>
                    <Input id={`edit-start-date-${promotion.id}`} label="Começa em" type="date" name="startsOn" defaultValue={promotion.starts_on ?? ""} />
                    <Input id={`edit-end-date-${promotion.id}`} label="Termina em" type="date" name="endsOn" defaultValue={promotion.ends_on ?? ""} />
                    <Input id={`edit-start-time-${promotion.id}`} label="Horário inicial" type="time" name="startsAt" defaultValue={time(promotion.starts_at)} />
                    <Input id={`edit-end-time-${promotion.id}`} label="Horário final" type="time" name="endsAt" defaultValue={time(promotion.ends_at)} />
                  </div>
                  <Button type="submit">Salvar programação</Button>
                </ResilientMutationForm> : undefined}
              />;
            })}</div>
          </div>
        </section>;
      })}
    </div>}
  </section>;
}
