import styles from "./cashflow-chart.module.css";

export type CashflowDay = {
  day: string;
  net_cents: number | string;
  inflow_cents?: number | string | null;
  outflow_cents?: number | string | null;
};

const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const axisCurrency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });

function dateLabel(value: string, full = false) {
  const [year, month, day] = value.slice(0, 10).split("-");
  return day && month ? `${day}/${month}${full ? `/${year}` : ""}` : value;
}

function optionalCents(value: number | string | null | undefined) {
  if (value == null) return null;
  const cents = Number(value);
  return Number.isFinite(cents) && cents >= 0 ? cents : null;
}

export function CashflowChart({ daily }: { daily: readonly CashflowDay[] }) {
  const rows = daily.map(row => ({
    day: row.day,
    net: Number(row.net_cents),
    inflow: optionalCents(row.inflow_cents),
    outflow: optionalCents(row.outflow_cents),
  })).filter(row => Number.isFinite(row.net));

  if (rows.length === 0) {
    return <p className={styles.empty}>Sem entradas ou saídas realizadas no período.</p>;
  }

  const hasBreakdown = rows.every(row => row.inflow !== null && row.outflow !== null);
  const width = 720;
  const height = 220;
  const left = 96;
  const right = 12;
  const top = 16;
  const bottom = 28;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const max = Math.max(0, ...rows.map(row => hasBreakdown ? (row.inflow ?? 0) : row.net));
  const min = Math.min(0, ...rows.map(row => hasBreakdown ? -(row.outflow ?? 0) : row.net));
  const span = max - min || 1;
  const y = (cents: number) => top + ((max - cents) / span) * plotHeight;
  const zero = y(0);
  const band = plotWidth / rows.length;
  const barWidth = Math.min(28, band * 0.72);
  const labelDays = new Set(rows.length <= 3 ? rows.map((_, index) => index) : [0, Math.floor((rows.length - 1) / 2), rows.length - 1]);

  return (
    <figure className={styles.figure}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" className={styles.svg} aria-label={hasBreakdown ? "Entradas acima da linha zero e saídas abaixo, por dia" : "Saldo realizado por dia"}>
        <g className={styles.grid}>
          {max > 0 ? <><line x1={left} x2={width - right} y1={y(max)} y2={y(max)} /><text x={left - 8} y={y(max) + 4} textAnchor="end">{axisCurrency.format(max / 100)}</text></> : null}
          {min < 0 ? <><line x1={left} x2={width - right} y1={y(min)} y2={y(min)} /><text x={left - 8} y={y(min) + 4} textAnchor="end">{axisCurrency.format(min / 100)}</text></> : null}
        </g>
        {rows.map((row, index) => {
          const x = left + index * band + (band - barWidth) / 2;
          const above = hasBreakdown ? (row.inflow ?? 0) : Math.max(0, row.net);
          const below = hasBreakdown ? (row.outflow ?? 0) : Math.max(0, -row.net);
          const tooltip = hasBreakdown
            ? `${dateLabel(row.day, true)} · Entradas ${currency.format(above / 100)} · Saídas ${currency.format(below / 100)}`
            : `${dateLabel(row.day, true)} · Saldo ${currency.format(row.net / 100)}`;

          return <g key={row.day}>
            <title>{tooltip}</title>
            {above > 0 ? <rect x={x} y={y(above)} width={barWidth} height={zero - y(above)} className={styles.positive} /> : null}
            {below > 0 ? <rect x={x} y={zero} width={barWidth} height={y(-below) - zero} className={styles.negative} /> : null}
            {labelDays.has(index) ? <text x={x + barWidth / 2} y={height - 8} textAnchor="middle" className={styles.axisText}>{dateLabel(row.day)}</text> : null}
          </g>;
        })}
        <line x1={left} x2={width - right} y1={zero} y2={zero} className={styles.zero} />
        <text x={left - 8} y={zero + 4} textAnchor="end" className={styles.axisText}>R$ 0</text>
      </svg>
      <figcaption className={styles.caption}>
        <span><i className={styles.swatchPositive} />{hasBreakdown ? "Entradas" : "Saldo positivo"}</span>
        <span><i className={styles.swatchNegative} />{hasBreakdown ? "Saídas" : "Saldo negativo"}</span>
      </figcaption>
      <details className={styles.dailyDetails}>
        <summary>Ver valores por dia</summary>
        <table className={styles.dailyTable}>
          <caption>Valores realizados por dia</caption>
          <thead>
            <tr><th scope="col">Dia</th>{hasBreakdown ? <><th scope="col">Entradas</th><th scope="col">Saídas</th></> : null}<th scope="col">Saldo</th></tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.day}>
                <th scope="row">{dateLabel(row.day, true)}</th>
                {hasBreakdown ? <><td>{currency.format((row.inflow ?? 0) / 100)}</td><td>{currency.format((row.outflow ?? 0) / 100)}</td></> : null}
                <td>{currency.format(row.net / 100)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
