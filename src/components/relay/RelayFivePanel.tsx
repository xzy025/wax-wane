import type { RelayFive } from '../../services/relayHistory'

function value(n: number | null, unit: string, fraction?: string | null) {
  return (
    <>
      {n === null ? '—' : n + unit}
      {fraction && <small>{fraction}</small>}
    </>
  )
}

export function RelayFivePanel({ five }: { five: RelayFive }) {
  const method =
    five.method === 'e' ? '逐票交集 e' : five.method === 'c' ? '分档换算 c' : '取法未核'
  const coverage = five.rows.slice(0, 5).filter((r) => r.raw !== null || r.strict !== null).length
  return (
    <section className="relay-five" aria-label="五数复算">
      <div className="relay-history-row">
        <strong>五数复算</strong>
        <span>可算 {coverage}/5 项</span>
        <span>前日 {five.previousDate ?? '未核'}</span>
      </div>
      {coverage === 0 && (
        <div className="relay-history-warning">
          这一天缺少可复算的逐股证据。参考列仅展示工作台日线表数据。
        </div>
      )}
      <div className="relay-history-table">
        <table aria-label="五数与分档晋级率">
          <thead>
            <tr>
              <th>指标</th>
              <th>原① 复算</th>
              <th>严② 复算</th>
              <th>工作台参考</th>
              <th>同口径对照</th>
            </tr>
          </thead>
          <tbody>
            {five.rows.map((row) => (
              <tr key={row.id}>
                <td>{row.label}</td>
                <td>{value(row.raw, row.unit, row.rawFraction)}</td>
                <td>{value(row.strict, row.unit, row.strictFraction)}</td>
                <td>
                  {value(row.reference, row.unit)}
                  {row.reference !== null && (
                    <small>{{ raw: '原①', strict: '严②', unknown: '范围未核' }[row.scope]}</small>
                  )}
                </td>
                <td className={row.comparison === 'different' ? 'relay-history-warning' : ''}>
                  {{ match: '一致', different: '有差异', unavailable: '不可比' }[row.comparison]}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        880863 指数代理 {value(five.proxyPct, '%')} · 参考晋级率取法 {method}
      </div>
      <div>① 含 ST 和北交所 · ② 剔除两者 · — 缺数据或分母为零</div>
      <details>
        <summary>计算依据与缺口（{five.sources.length} 份来源）</summary>
        <p>
          复算以本地逐股名单为准。晋级率取前后两日交集，分档逐股核对板数。炸板率为炸板家数除以涨停与炸板家数之和，参考列由日线表家数推算。昨涨停今表现为前日涨停股当日涨跌幅等权平均，均值下方数字为覆盖数
          / 样本数。指数代理单列。
        </p>
        <p>
          参考取法为 c
          时不判定晋级率一致性。参考等权样本范围未核，仅供查阅。同源一致不代表行情已独立验真。
        </p>
        {five.warnings.map((item) => (
          <div key={item} className="relay-history-warning">
            {item}
          </div>
        ))}
        {five.sources.map((item) => (
          <code key={item}>{item}</code>
        ))}
      </details>
    </section>
  )
}
