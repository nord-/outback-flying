// Pure payload layer (#33 realistic cargo): what a mission demands be aboard,
// what the simulator says actually is, and how a short load is paid. Same
// contract as fields.ts and flightlog.ts — no React, no I/O, no store access.

import type { AircraftSpec, ArmedMission, FuelType, Mission, OwnedAircraft } from './types'
import type { SimSample } from '../sim/types'

/** Weight booked for one passenger/patient seat, kg. Deliberately one flat
 *  figure: the game asks the player to load kilograms, not to model a manifest. */
export const PAX_KG = 85

/** A sim's weight report is not exact (rounding, unit conversion, per-station
 *  quantisation), so a shortfall this small is not a shortfall. */
export const PAYLOAD_TOLERANCE_KG = 2

/** Reputation cost of arriving with less than the mission asked for. */
export const UNDERLOAD_REP_PENALTY = 2

const round2 = (n: number): number => Math.round(n * 100) / 100

/** Fuel density, kg per litre. Nominal figures at 15 °C — the game models
 *  neither temperature nor density altitude, the same stance aircraft.ts takes.
 *  Cross-checked in data/aircraft.test.ts against CubCrafters' published XCub
 *  full-fuel payload. */
export const FUEL_KG_PER_L: Record<FuelType, number> = { AVGAS: 0.72, JETA: 0.8 }

/**
 * The fuel's weight and where the figure came from: the sim's `fuelKg` when a
 * sample is present and that figure is usable, otherwise derived from the
 * game-truth litres.
 *
 * The usability check is deliberately this function's own and NOT `loadedKg`'s:
 * a nonsense payload-station weight must make the LOAD unknown without also
 * discarding a perfectly good fuel reading.
 */
export function fuelWeightKg(
  spec: AircraftSpec,
  fuelL: number,
  sample: SimSample | null
): { kg: number; measured: boolean } {
  if (sample && Number.isFinite(sample.fuelKg) && sample.fuelKg >= 0) {
    return { kg: round2(sample.fuelKg), measured: true }
  }
  const litres = Number.isFinite(fuelL) ? Math.max(0, fuelL) : 0
  return { kg: round2(litres * FUEL_KG_PER_L[spec.fuelType]), measured: false }
}

/**
 * The payload BUDGET once pilot and fuel are accounted for — what the aircraft
 * could carry, NOT what is still free after loading (subtract the measured load
 * for that; `loadSummary` exposes it as `freePayloadKg`).
 *
 * `usefulLoadKg` is MTOW minus empty weight, so pilot, passengers and freight
 * all come out of ONE budget (aircraft.ts). The pilot is booked at PAX_KG — the
 * same constant `missionPayload` derives passenger weight from — deliberately
 * rather than the sim's `pilotStationKg`: a stable budget that may be a few kg
 * off beats one that swings with the loaded aircraft and vanishes without a sim.
 *
 * Never negative: a heavy aircraft with full tanks genuinely has no budget left,
 * which is an operational state, not an error. Nothing is enforced on it.
 */
export function payloadBudgetKg(spec: AircraftSpec, fuelKg: number): number {
  const useful = Number.isFinite(spec.usefulLoadKg) ? Math.max(0, spec.usefulLoadKg) : 0
  const fuel = Number.isFinite(fuelKg) ? Math.max(0, fuelKg) : 0
  return Math.max(0, round2(useful - PAX_KG - fuel))
}

export interface CommittedCargo {
  mission: Mission
  requiredKg: number
}

/**
 * The missions this aircraft has armed, across ALL routes, each with what it
 * weighs. `committedCargoKg` is the SUM of this list and never a second reduce:
 * the committed-cargo rule already drifted once when three call sites each kept
 * their own copy (R3, #33), and naming the missions is no reason to start a
 * fourth.
 *
 * Sorted by destination then id. `armedMissions`' own order is arming order,
 * which shifts as the player flies — not a stable basis for rendering.
 */
export function committedCargo(
  accepted: Mission[],
  armed: ArmedMission[],
  aircraftId: string
): CommittedCargo[] {
  return armed
    .filter((r) => r.aircraftId === aircraftId)
    .map((r) => accepted.find((m) => m.id === r.missionId))
    .filter((m): m is Mission => m != null)
    .map((mission) => ({ mission, requiredKg: missionPayload(mission).totalKg }))
    .sort(
      (a, b) =>
        a.mission.toIcao.localeCompare(b.mission.toIcao) ||
        a.mission.id.localeCompare(b.mission.id)
    )
}

/**
 * What the named aircraft already has armed, summed across EVERY route it is
 * committed to — not just the one a caller happens to be judging. Cargo
 * already armed is physically in the cabin and can't be unloaded to make
 * room, so this total is the anti-exploit at the heart of arming (R3, #33
 * review): `armInto` (store.ts), `LoadPanel`, and `loadSummary` all gate
 * against it, and they MUST agree — the rule already regressed once (R3)
 * when an earlier version let a route's first candidate arm unconditionally,
 * ignorant of cargo committed elsewhere. Shared here rather than copied three
 * times, because three copies is exactly how they stop agreeing.
 *
 * This is the SUM of `committedCargo` and never computed independently.
 */
export function committedCargoKg(accepted: Mission[], armed: ArmedMission[], aircraftId: string): number {
  return round2(
    committedCargo(accepted, armed, aircraftId).reduce((sum, c) => sum + c.requiredKg, 0)
  )
}

export interface RouteDemand {
  toIcao: string
  /** Σ missionPayload over accepted, not-yet-armed missions to this destination. */
  requiredKg: number
  missionCount: number
  /**
   * Whether the route's WHOLE demand fits the capacity budget:
   * `committedKg + requiredKg <= payloadBudgetKg + PAYLOAD_TOLERANCE_KG`.
   *
   * Deliberately a per-route verdict, NOT a per-mission one, and NOT a
   * prediction of arming. `planLoad` walks a route in priority order and arms
   * each mission while the accumulating demand stays inside budget, so a route
   * with two jobs where only the first fits will arm the first — `fits: false`
   * means "this route's full demand does not fit", not "nothing arms here".
   * It also measures against CAPACITY, where arming measures against the load
   * actually aboard: a route that fits can still be refused at engine start if
   * the player never loaded the cargo. Per-mission arming verdicts live in
   * LoadPanel, which is the right place for them.
   */
  fits: boolean
}

export interface AircraftLoadSummary {
  /** Measured load beyond the pilot, or null when unmeasurable. Never guessed. */
  aboardKg: number | null
  /** Armed for this aircraft on ALL routes — physically in the cabin. */
  committedKg: number
  /** The missions behind `committedKg`, so the UI can name them. */
  committed: CommittedCargo[]
  /** Accepted demand from this aircraft's field that is not yet armed to ANY
   *  aircraft, per destination — a mission armed elsewhere is aboard another
   *  aeroplane and can never arm here, so it is not pending demand either. */
  routes: RouteDemand[]
  pendingTotalKg: number
  /** Whether the measured load exceeds the budget by more than the tolerance.
   *  FALSE when `aboardKg` is null — an unmeasured load is not known to be
   *  overweight, the same fail-open stance `payoutRatio` takes. */
  aboardOverBudget: boolean
  /** The BUDGET (what could be carried), not what is free. */
  payloadBudgetKg: number
  /** budget − aboardKg, clamped at 0; null when the load is unmeasured. */
  freePayloadKg: number | null
}

/**
 * Everything the Fleet card shows about one aircraft's load, in one pass, so
 * the component holds no arithmetic.
 *
 * `accepted` and `armed` must both be ALL of the game's, not pre-filtered to
 * this aircraft or this field: this function filters `routes` on
 * `aircraft.locationIcao` and on this aircraft's OWN armed entries itself,
 * and needs the full lists for two things a pre-filtered list would get
 * wrong — resolving `committedKg` from armed entries on OTHER routes (this
 * aircraft's cargo is aboard wherever it is headed), and excluding from
 * `routes` any mission armed to ANOTHER aircraft (that cargo is aboard
 * someone else's cabin and can never arm here either).
 *
 * Deliberately does NOT call `planLoad`. That answers what *arms* against a
 * measured load; the Fleet card wants what is *required*, which holds with no
 * sim at all. `missionPayload` is reused directly, so PAX weight stays derived
 * in exactly one place.
 */
export function loadSummary(input: {
  aircraft: OwnedAircraft
  spec: AircraftSpec
  accepted: Mission[]
  armed: ArmedMission[]
  sample: SimSample | null
}): AircraftLoadSummary {
  const { aircraft, spec, accepted, armed, sample } = input

  const fuel = fuelWeightKg(spec, aircraft.fuelL, sample)
  const budget = payloadBudgetKg(spec, fuel.kg)
  const aboardKg = sample ? loadedKg(sample) : null

  const committed = committedCargo(accepted, armed, aircraft.id)
  const committedKg = committedCargoKg(accepted, armed, aircraft.id)

  // An off-field aircraft's locationIcao is deliberately stale (types.ts), so
  // "accepted departing from here" has no honest answer. The budget figures
  // above are still true and are returned regardless.
  //
  // A mission armed to ANY aircraft — not just this one — is physically
  // aboard another aeroplane and can never arm here, so it must not appear
  // as pending demand either (review Finding 1): checking the full `armed`
  // list, not just this aircraft's slice, is what keeps this aligned with
  // the store's own arming gate (`armInto`, store.ts), which disqualifies a
  // candidate armed to any aircraft.
  const pending = aircraft.offField
    ? []
    : accepted.filter(
        (m) => m.fromIcao === aircraft.locationIcao && !armed.some((r) => r.missionId === m.id)
      )

  const grouped = new Map<string, Mission[]>()
  for (const m of pending) {
    const group = grouped.get(m.toIcao)
    if (group) group.push(m)
    else grouped.set(m.toIcao, [m])
  }

  const routes: RouteDemand[] = [...grouped.entries()]
    .map(([toIcao, ms]) => {
      const requiredKg = round2(ms.reduce((s, m) => s + missionPayload(m).totalKg, 0))
      return {
        toIcao,
        requiredKg,
        missionCount: ms.length,
        fits: committedKg + requiredKg <= budget + PAYLOAD_TOLERANCE_KG,
      }
    })
    // Sorted so the card renders stably and the tests are deterministic.
    .sort((a, b) => a.toIcao.localeCompare(b.toIcao))

  const pendingTotalKg = round2(routes.reduce((s, r) => s + r.requiredKg, 0))

  return {
    aboardKg,
    committedKg,
    committed,
    routes,
    pendingTotalKg,
    aboardOverBudget: aboardKg !== null && aboardKg > budget + PAYLOAD_TOLERANCE_KG,
    payloadBudgetKg: budget,
    freePayloadKg: aboardKg === null ? null : Math.max(0, round2(budget - aboardKg)),
  }
}

export interface MissionPayload {
  paxKg: number
  cargoKg: number
  totalKg: number
}

/**
 * What the mission demands be aboard, split for display. PAX weight is
 * DERIVED from `seatsRequired` and never stored: a stored copy could contradict
 * the seat count after a balance change, and the seat count is already the
 * authority on how many people are aboard.
 */
export function missionPayload(m: Mission): MissionPayload {
  const paxKg = Math.max(0, m.seatsRequired) * PAX_KG
  const cargoKg = Number.isFinite(m.cargoKg) ? Math.max(0, m.cargoKg) : 0
  return { paxKg, cargoKg, totalKg: paxKg + cargoKg }
}

/** Above this the sim is describing something that is not an aeroplane (the
 *  heaviest ever built is ~640 t) — treat it as a bad read. */
const MAX_PLAUSIBLE_TOTAL_KG = 1_000_000

/**
 * What is aboard beyond the pilot, kg — or `null` when the sim's weight report
 * cannot be trusted. Deliberately separate from `isPlausibleSample`
 * (flightlog.ts): a nonsense weight must not discard the whole positional
 * sample, it must only make the LOAD unknown.
 */
export function loadedKg(s: SimSample): number | null {
  const parts = [s.totalKg, s.emptyKg, s.fuelKg, s.pilotStationKg]
  if (!parts.every((n) => Number.isFinite(n))) return null
  if (s.emptyKg <= 0 || s.fuelKg < 0 || s.pilotStationKg < 0) return null
  if (s.totalKg < s.emptyKg || s.totalKg > MAX_PLAUSIBLE_TOTAL_KG) return null
  return Math.max(0, round2(s.totalKg - s.emptyKg - s.fuelKg - s.pilotStationKg))
}

/**
 * Share of the reward a load earns: 1 for a full (or overweight, or
 * unjudgeable) load, the loaded fraction when short. Fails OPEN — an
 * unmeasurable load or a mission that demands nothing pays in full, the same
 * benefit of the doubt settleStop already gives an unjudgeable delivery window.
 */
export function payoutRatio(requiredKg: number, loaded: number | null): number {
  if (requiredKg <= 0 || loaded == null) return 1
  if (requiredKg - loaded <= PAYLOAD_TOLERANCE_KG) return 1
  return Math.max(0, Math.min(1, loaded / requiredKg))
}

export interface LoadPlanEntry {
  mission: Mission
  requiredKg: number
  /** This mission plus everything ahead of it on the same route — what the load
   *  would have to reach for this entry to arm. */
  cumulativeKg: number
  arms: boolean
}

/** Nearest deadline first, then time-critical, then the larger reward, then id.
 *  Total and deterministic: the same board must always plan the same way, or
 *  the gate stops being testable and stops being explainable to the player. */
function byPriority(a: Mission, b: Mission): number {
  if (a.expiresDay !== b.expiresDay) return a.expiresDay - b.expiresDay
  const critical = (m: Mission) => (m.windowMinutes != null ? 0 : 1)
  if (critical(a) !== critical(b)) return critical(a) - critical(b)
  if (a.reward !== b.reward) return b.reward - a.reward
  return a.id.localeCompare(b.id)
}

/**
 * Which of these missions the measured load can carry.
 *
 * Missions are grouped by ROUTE — origin *and* destination. Same-route missions
 * compete for the same kilograms; two missions to *different* destinations are
 * judged independently, because until on-block there is no telling which one is
 * being flown.
 *
 * The budget every group is measured against is `loaded − committedKg`, not the
 * raw load (R3, #33 review). Cargo this aircraft already has armed — on ANY
 * route, not just this one — is physically in the cabin and cannot be unloaded
 * to make room for a fresh job, so it eats into what a new mission can claim
 * regardless of where that mission is headed. `armInto` sums `missionPayload`
 * over every mission the aircraft already has armed and passes the total as
 * `committedKg`; a caller with nothing armed yet (including `LoadPanel`'s
 * "pending" prediction) passes 0, which recovers the plain `loaded` budget.
 *
 * Within a route the nearest deadline goes first (R4) and arms only while the
 * accumulating demand stays inside budget (+ `PAYLOAD_TOLERANCE_KG`) — a later
 * mission never displaces an earlier one just because it would fit alone.
 *
 * ONE exception (R5): a mission that stands entirely alone for this load —
 * nothing else already committed for the aircraft, AND it is the only
 * candidate on its own route — arms even when short, so `payoutRatio` still
 * has something to price proportionally. Either half of that failing (some
 * other mission is already aboard, or this route has competition) means a
 * mission that does not fit is refused outright rather than arming at a
 * fraction of its reward. This replaces an earlier rule where the first
 * mission in a group always armed regardless of committedKg: that let a
 * player arm mission A with a tight load, then accept a same-route mission B
 * and re-arm at a later engine start, where B — now first in a candidate list
 * that no longer included the already-armed A — armed unconditionally and
 * both A and B billed in full off one load (review finding).
 *
 * A `null` load (no sim, or an untrustworthy weight report) arms everything —
 * the honour system's answer, and the same fail-open stance as payoutRatio.
 */
export function planLoad(
  missions: Mission[],
  loaded: number | null,
  committedKg = 0
): LoadPlanEntry[] {
  const routes = new Map<string, Mission[]>()
  for (const m of missions) {
    const key = `${m.fromIcao}→${m.toIcao}`
    const group = routes.get(key)
    if (group) group.push(m)
    else routes.set(key, [m])
  }

  const plan: LoadPlanEntry[] = []
  for (const group of routes.values()) {
    const sorted = [...group].sort(byPriority)
    // R5: the lone-candidate exception only fires against a genuinely empty
    // slate. An aircraft that already has cargo committed can't claim "nothing
    // else is competing" — that committed cargo IS the competition, it just
    // happens to be on a different route.
    const alone = committedKg === 0 && sorted.length === 1
    let armedKg = 0
    for (const mission of sorted) {
      const requiredKg = missionPayload(mission).totalKg
      const cumulativeKg = armedKg + requiredKg
      const arms =
        loaded == null || alone || cumulativeKg <= loaded - committedKg + PAYLOAD_TOLERANCE_KG
      if (arms) armedKg = cumulativeKg
      plan.push({ mission, requiredKg, cumulativeKg, arms })
    }
  }
  return plan
}
