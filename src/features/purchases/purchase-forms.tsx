"use client";

import { useActionState, useMemo, useRef, useState } from "react";
import fields from "@/components/ui/operation-fields.module.css";
import { preserveRejectedFormFields } from "@/components/ui/preserve-rejected-form-fields";
import {
  cancelPurchaseAction, configureSupplierAction, correctPurchaseReceiptAction, createPurchaseAction, createSupplierAction,
  receivePurchaseAction, sendPurchaseAction, upsertSupplierCatalogAction, type PurchaseActionState,
} from "@/features/purchases/actions";

const initial: PurchaseActionState = { ok: false, message: null, error: null };
const inputStyle: React.CSSProperties = { minHeight: 40, borderRadius: "var(--radius-sm)", border: "1px solid var(--border)", background: "var(--surface-2)", color: "var(--text)", padding: "8px 10px", width: "100%" };
const buttonStyle: React.CSSProperties = { minHeight: 40, border: 0, borderRadius: "var(--radius-sm)", background: "var(--accent)", color: "var(--text-on-brand)", padding: "8px 12px", fontWeight: "var(--font-weight-bold)", cursor: "pointer" };
function Feedback({ state }: { state: PurchaseActionState }) { if (state.error) return <div role="alert" style={{ color: "var(--state-danger-text)", fontSize: "var(--font-size-xs)" }}>{state.error}</div>; if (state.message) return <div role="status" style={{ color: "var(--state-success-text)", fontSize: "var(--font-size-xs)" }}>{state.message}</div>; return null; }
type PurchaseServerAction = (previous: PurchaseActionState, formData: FormData) => Promise<PurchaseActionState>;
function useIdempotentAction(serverAction: PurchaseServerAction) {
  const keyRef = useRef<string | null>(null);
  return useActionState(async (previous: PurchaseActionState, formData: FormData) => {
    const idempotencyKey = keyRef.current ?? crypto.randomUUID();
    keyRef.current = idempotencyKey;
    formData.set("idempotencyKey", idempotencyKey);
    const next = await serverAction(previous, formData);
    if (next.ok) keyRef.current = null;
    return next;
  }, initial);
}
function moneyInput(cents: number | string) { return (Number(cents || 0) / 100).toFixed(2).replace(".", ","); }

export function SupplierCreateForm() {
  const [state, action, pending] = useActionState(createSupplierAction, initial);
  return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 8 }}>
    <label className={fields.field}><span>Nome do fornecedor</span><input name="name" required minLength={2} maxLength={160} placeholder="Nome do fornecedor" style={inputStyle} /></label>
    <label className={fields.field}><span>Razão social (opcional)</span><input name="legalName" maxLength={160} placeholder="Razão social (opcional)" style={inputStyle} /></label>
    <label className={fields.field}><span>CNPJ ou documento (opcional)</span><input name="taxDocument" maxLength={40} placeholder="CNPJ/Documento (opcional)" style={inputStyle} /></label>
    <div className={fields.paired}><label className={fields.field}><span>E-mail</span><input name="email" type="email" placeholder="E-mail" style={inputStyle} /></label><label className={fields.field}><span>Telefone</span><input name="phone" placeholder="Telefone" style={inputStyle} /></label></div>
    <div className={fields.paired}><label><span className="muted" style={{ fontSize: "var(--font-size-xs)" }}>PRAZO PADRÃO (DIAS)</span><input name="leadTimeDays" type="number" min={0} max={365} defaultValue={0} style={inputStyle} /></label><label><span className="muted" style={{ fontSize: "var(--font-size-xs)" }}>PEDIDO MÍNIMO (R$)</span><input name="minimumOrder" inputMode="decimal" defaultValue="0,00" style={inputStyle} /></label></div>
    <label className={fields.field}><span>Observações</span><textarea name="notes" maxLength={2000} placeholder="Observações" style={{ ...inputStyle, minHeight: 70 }} /></label>
    <button disabled={pending} style={buttonStyle}>{pending ? "Salvando…" : "Criar fornecedor"}</button><Feedback state={state} />
  </form>;
}

export function SupplierConfigForm({ supplierId, active, leadTimeDays, minimumOrderCents, notes }: { supplierId: string; active: boolean; leadTimeDays: number; minimumOrderCents: number | string; notes?: string | null }) {
  const [state, action, pending] = useActionState(configureSupplierAction, initial);
  return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 7 }}><input type="hidden" name="supplierId" value={supplierId} />
    <div className={fields.paired}><label className={fields.field}><span>Prazo padrão em dias</span><input name="leadTimeDays" type="number" min={0} max={365} defaultValue={leadTimeDays} style={inputStyle} /></label><label className={fields.field}><span>Pedido mínimo em reais</span><input name="minimumOrder" inputMode="decimal" defaultValue={moneyInput(minimumOrderCents)} style={inputStyle} /></label></div>
    <label className={fields.field}><span>Observações da unidade</span><input name="notes" maxLength={1000} defaultValue={notes ?? ""} placeholder="Observações da unidade" style={inputStyle} /></label><label style={{ fontSize: "var(--font-size-xs)" }}><input name="active" type="checkbox" defaultChecked={active} /> Ativo nesta unidade</label>
    <button disabled={pending} style={{ ...buttonStyle, background: "var(--surface-3, #333)" }}>{pending ? "Salvando…" : "Salvar condições"}</button><Feedback state={state} />
  </form>;
}

export function SupplierCatalogForm({ supplierId, inventory }: { supplierId: string; inventory: Array<{ id: string; name: string; base_unit: string }> }) {
  const [state, action, pending] = useActionState(upsertSupplierCatalogAction, initial);
  return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 7 }}><input type="hidden" name="supplierId" value={supplierId} />
    <label className={fields.field}><span>Insumo</span><select name="inventoryItemId" required defaultValue="" style={inputStyle}><option value="" disabled>Selecione o insumo</option>{inventory.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.base_unit === "unit" ? "un" : item.base_unit}</option>)}</select></label>
    <div className={fields.paired}><label className={fields.field}><span>Código no fornecedor</span><input name="supplierSku" placeholder="Código no fornecedor" style={inputStyle} /></label><label className={fields.field}><span>Unidade de compra</span><input name="purchaseUnitLabel" required placeholder="Ex.: caixa 12un / saco 5kg" style={inputStyle} /></label></div>
    <div className={fields.paired}><label className={fields.field}><span>Unidades-base por embalagem</span><input name="baseUnitsPerPurchaseUnit" required inputMode="decimal" placeholder="Unidades-base por embalagem" style={inputStyle} /></label><label className={fields.field}><span>Custo por embalagem (R$)</span><input name="unitCostInput" inputMode="decimal" placeholder="Custo por embalagem (R$)" style={inputStyle} /></label></div>
    <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: "var(--font-size-xs)" }}><label><input name="active" type="checkbox" defaultChecked /> Ativo</label><label><input name="preferred" type="checkbox" /> Fornecedor preferencial</label></div>
    <button disabled={pending || inventory.length === 0} style={buttonStyle}>{pending ? "Salvando…" : "Salvar item do catálogo"}</button><Feedback state={state} />
  </form>;
}

type CatalogRow = { supplier_id: string; inventory_item_id: string; purchase_unit_label: string; base_units_per_purchase_unit: string | number; last_unit_cost_cents: string | number; inventory: { id: string; name: string; base_unit: string } | null };
export function PurchaseCreateForm({ suppliers, catalog }: { suppliers: Array<{ id: string; name: string }>; catalog: CatalogRow[] }) {
  const [state, action, pending] = useIdempotentAction(createPurchaseAction);
  const [supplierId,setSupplierId] = useState(suppliers[0]?.id ?? ""); const rows = useMemo(() => catalog.filter((row) => row.supplier_id === supplierId && row.inventory), [catalog,supplierId]);
  return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 10 }}>
    <select name="supplierId" required value={supplierId} onChange={(e) => setSupplierId(e.target.value)} aria-label="Fornecedor" style={inputStyle}><option value="" disabled>Fornecedor</option>{suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}</select>
    {rows.length === 0 ? <div className="muted" style={{ fontSize: "var(--font-size-xs)" }}>Cadastre os insumos deste fornecedor antes de criar a compra.</div> : rows.map((row) => <div key={row.inventory_item_id} className={fields.itemRow}>
      <div><strong style={{ fontSize: "var(--font-size-xs)" }}>{row.inventory?.name}</strong><div className="muted" style={{ fontSize: "var(--font-size-xs)" }}>{row.purchase_unit_label} = {String(row.base_units_per_purchase_unit)} {row.inventory?.base_unit}</div><input type="hidden" name="inventoryItemId" value={row.inventory_item_id} /></div>
      <label className={fields.field}><span>Quantidade</span><input name="quantity" inputMode="decimal" placeholder="Qtd." aria-label={`Quantidade de ${row.inventory?.name ?? "insumo"}`} style={inputStyle} /></label>
      <label className={fields.field}><span>Custo por embalagem (R$)</span><input name="unitCostInput" inputMode="decimal" defaultValue={moneyInput(row.last_unit_cost_cents)} placeholder="R$/embalagem" aria-label={`Custo de ${row.inventory?.name ?? "insumo"}`} style={inputStyle} /></label>
    </div>)}
    <div className={fields.paired}><label><span className="muted" style={{ fontSize: "var(--font-size-xs)" }}>PREVISÃO</span><input name="expectedAt" type="datetime-local" style={inputStyle} /></label><label><span className="muted" style={{ fontSize: "var(--font-size-xs)" }}>OBSERVAÇÃO</span><input name="notes" maxLength={2000} style={inputStyle} /></label></div>
    <button disabled={pending || rows.length === 0} style={buttonStyle}>{pending ? "Criando…" : "Criar pedido de compra"}</button><Feedback state={state} />
  </form>;
}

export function SendPurchaseForm({ orderId }: { orderId: string }) { const [state,action,pending] = useActionState(sendPurchaseAction,initial); return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 5 }}><input type="hidden" name="purchaseOrderId" value={orderId} /><button disabled={pending} style={buttonStyle}>{pending ? "Enviando…" : "Marcar enviado"}</button><Feedback state={state} /></form>; }
export function CancelPurchaseForm({ orderId }: { orderId: string }) { const [state,action,pending] = useActionState(cancelPurchaseAction,initial); return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 5 }}><input type="hidden" name="purchaseOrderId" value={orderId} /><input name="reason" required minLength={3} maxLength={500} placeholder="Motivo do cancelamento" aria-label="Motivo do cancelamento" style={inputStyle} /><button disabled={pending} style={{ ...buttonStyle, background: "var(--state-danger)" }}>{pending ? "Cancelando…" : "Cancelar pedido"}</button><Feedback state={state} /></form>; }

type PurchaseItem = { id: string; inventory_name_snapshot: string; purchase_unit_label_snapshot: string; ordered_purchase_quantity: string | number; received_purchase_quantity: string | number; unit_cost_cents: string | number };
export function ReceivePurchaseForm({ orderId, items }: { orderId: string; items: PurchaseItem[] }) {
  const [state,action,pending] = useIdempotentAction(receivePurchaseAction);
  const open = items.filter((item) => Number(item.received_purchase_quantity) < Number(item.ordered_purchase_quantity));
  return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 8 }}><input type="hidden" name="purchaseOrderId" value={orderId} />
    {open.map((item) => <div key={item.id} className={fields.itemRow}><div><strong style={{ fontSize: "var(--font-size-xs)" }}>{item.inventory_name_snapshot}</strong><div className="muted" style={{ fontSize: "var(--font-size-xs)" }}>{item.received_purchase_quantity}/{item.ordered_purchase_quantity} {item.purchase_unit_label_snapshot}</div><input type="hidden" name="purchaseOrderItemId" value={item.id} /></div><label className={fields.field}><span>Quantidade recebida</span><input name="quantity" inputMode="decimal" placeholder="Recebido" aria-label={`Quantidade recebida de ${item.inventory_name_snapshot}`} style={inputStyle} /></label><label className={fields.field}><span>Custo recebido (R$)</span><input name="unitCostInput" inputMode="decimal" defaultValue={moneyInput(item.unit_cost_cents)} aria-label={`Custo recebido de ${item.inventory_name_snapshot}`} style={inputStyle} /></label></div>)}
    <div className={fields.paired}><input name="reference" maxLength={120} placeholder="NF / referência" aria-label="Nota fiscal ou referência" style={inputStyle} /><input name="notes" maxLength={2000} placeholder="Observação" aria-label="Observação do recebimento" style={inputStyle} /></div>
    <button disabled={pending || open.length === 0} style={buttonStyle}>{pending ? "Recebendo…" : "Registrar recebimento"}</button><Feedback state={state} />
  </form>;
}

export function CorrectReceiptForm({ orderId, receiptId, items }: { orderId: string; receiptId: string; items: PurchaseItem[] }) {
  const [state,action,pending] = useIdempotentAction(correctPurchaseReceiptAction);
  return <form ref={preserveRejectedFormFields} action={action} data-form-rejected={Boolean(state.error)} style={{ display: "grid", gap: 7 }}><input type="hidden" name="purchaseOrderId" value={orderId} /><input type="hidden" name="receiptId" value={receiptId} />
    {items.map((item) => <div key={item.id} className={fields.itemRow}><div><strong style={{ fontSize: "var(--font-size-xs)" }}>{item.inventory_name_snapshot}</strong><div className="muted" style={{ fontSize: "var(--font-size-xs)" }}>Use + para complementar e − para estornar</div><input type="hidden" name="purchaseOrderItemId" value={item.id} /></div><label className={fields.field}><span>Correção de quantidade</span><input name="quantityDelta" inputMode="decimal" placeholder="Ex.: -0,5" aria-label={`Correção de quantidade de ${item.inventory_name_snapshot}`} style={inputStyle} /></label><label className={fields.field}><span>Custo corrigido (R$)</span><input name="unitCostInput" inputMode="decimal" defaultValue={moneyInput(item.unit_cost_cents)} aria-label={`Custo corrigido de ${item.inventory_name_snapshot}`} style={inputStyle} /></label></div>)}
    <input name="reason" required minLength={3} maxLength={500} placeholder="Motivo da correção" aria-label="Motivo da correção" style={inputStyle} /><button disabled={pending} style={{ ...buttonStyle, background: "var(--surface-3, #333)" }}>{pending ? "Corrigindo…" : "Registrar correção"}</button><Feedback state={state} />
  </form>;
}
