import { getAirport } from '../data/airports'
import type { AircraftLoadSummary } from '../game/payload'

/**
 * The load block on a Fleet aircraft card (#33 follow-up). Holds no arithmetic —
 * everything comes from `loadSummary`. Advisory only: nothing here disables or
 * refuses anything, because `usefulLoadKg` is never enforced against the player.
 */
export function AircraftLoad({
  summary,
  offField,
  locationIcao,
}: {
  summary: AircraftLoadSummary
  offField: boolean
  /** Where the aircraft sits, used only to mark armed cargo that boarded
   *  somewhere else — the card never derives demand from it. */
  locationIcao: string
}) {
  const {
    aboardKg,
    committed,
    committedKg,
    routes,
    pendingTotalKg,
    payloadBudgetKg,
    freePayloadKg,
    aboardOverBudget: overBudget,
  } = summary

  // One formula for both the overweight and the zero-budget case: a zero budget
  // with cargo aboard is the MOST overweight an aircraft gets, so it reads full,
  // not empty — and the division is never performed at zero.
  const pct =
    payloadBudgetKg > 0
      ? Math.min(100, ((aboardKg ?? 0) / payloadBudgetKg) * 100)
      : (aboardKg ?? 0) > 0
        ? 100
        : 0

  return (
    <div className="mt mb">
      <div className="spread tiny muted">
        <span>⚖ Load</span>
        <span style={overBudget ? { color: 'var(--amber)' } : undefined}>
          {aboardKg === null ? '—' : `${Math.round(aboardKg)} kg aboard`}
        </span>
      </div>

      {aboardKg !== null && (
        <div className="meter">
          <span style={{ width: `${pct}%`, background: overBudget ? 'var(--amber)' : 'var(--green)' }} />
        </div>
      )}

      <div className="spread tiny muted mt">
        <span>Max payload</span>
        <span><b>{Math.round(payloadBudgetKg)} kg</b></span>
      </div>

      {freePayloadKg !== null && (
        <div className="spread tiny muted">
          <span>Free</span>
          <span><b>{Math.round(freePayloadKg)} kg</b></span>
        </div>
      )}

      {committedKg > 0 && (
        <>
          <div className="spread tiny muted">
            <span>Committed (armed)</span>
            <span><b>{Math.round(committedKg)} kg</b></span>
          </div>
          {/* Named, not just totalled: cargo armed at a field the aircraft has
              since left appears nowhere else in the UI — LoadPanel's underway
              list only covers missions departing where the aircraft sits now. */}
          {committed.map((c) => (
            <div key={c.mission.id} className="spread tiny" style={{ paddingLeft: 10 }}>
              <span className="muted">{c.mission.title}</span>
              <span className="muted">
                → {c.mission.toIcao} · {Math.round(c.requiredKg)} kg
                {c.mission.fromIcao !== locationIcao && ` (from ${c.mission.fromIcao})`}
              </span>
            </div>
          ))}
        </>
      )}

      {offField ? (
        <div className="tiny muted mt">Off-field — reposition to see route demand</div>
      ) : (
        routes.map((r) => (
          <div
            key={r.toIcao}
            className="spread tiny"
            style={r.fits ? undefined : { color: 'var(--amber)' }}
            // Deliberately does NOT promise a proportional payout. planLoad
            // refuses a mission that does not fit rather than arming it short —
            // paying proportionally is the R5 lone-candidate exception only
            // (payload.ts), not the general case.
            title={
              r.fits
                ? undefined
                : "This route's full demand exceeds what the aircraft can carry. Nothing is blocked, but missions that don't fit may not arm at engine start."
            }
          >
            <span>
              {r.fits ? '' : '⚠ '}→ {r.toIcao} {getAirport(r.toIcao).name}
            </span>
            <span>
              <b>{Math.round(r.requiredKg)} kg</b> · {r.missionCount} mission
              {r.missionCount === 1 ? '' : 's'}
            </span>
          </div>
        ))
      )}

      {routes.length > 1 && (
        <div className="spread tiny muted">
          <span>Total pending</span>
          <span><b>{Math.round(pendingTotalKg)} kg</b></span>
        </div>
      )}
    </div>
  )
}
