import { describe, it, expect } from 'vitest'
import { missionPayload, PAX_KG, loadedKg, payoutRatio, planLoad, FUEL_KG_PER_L, fuelWeightKg, payloadBudgetKg, loadSummary, committedCargo, committedCargoKg } from './payload'
import type { Mission, AircraftSpec, OwnedAircraft, ArmedMission } from './types'
import type { SimSample } from '../sim/types'

const mission = (over: Partial<Mission> = {}): Mission => ({
  id: 'm1',
  type: 'MEDEVAC',
  title: 'Test run',
  description: '',
  fromIcao: 'YBAS',
  toIcao: 'YTNK',
  distanceNm: 300,
  seatsRequired: 1,
  urgency: 'ROUTINE',
  reward: 5000,
  penalty: 1000,
  postedDay: 1,
  expiresDay: 10,
  reputationReward: 2,
  cargoKg: 40,
  ...over,
})

const sample = (over: Partial<SimSample> = {}): SimSample => ({
  t: 0, lat: -23.8, lon: 133.9, headingTrue: 0, groundKts: 0, altFt: 0,
  onGround: true, fuelGal: 40, fuelCapacityGal: 50, enginesOn: false,
  title: 'Test aircraft', atcModel: 'Test',
  totalKg: 1250, emptyKg: 900, fuelKg: 165, pilotStationKg: 85,
  ...over,
})

const spec = (over: Partial<AircraftSpec> = {}): AircraftSpec => ({
  id: 'c172',
  name: 'Cessna 172S',
  category: 'Light piston',
  seats: 3,
  cruiseKts: 124,
  rangeNm: 640,
  minRunwayM: 500,
  fuelType: 'AVGAS',
  fuelCapacityL: 212,
  burnLph: 34,
  purchaseCost: 250_000,
  maintPerHour: 45,
  dailyFixedCost: 60,
  usefulLoadKg: 390,
  ...over,
})

describe('missionPayload', () => {
  it('derives PAX weight from the seat requirement and adds the stated freight', () => {
    const p = missionPayload(mission({ seatsRequired: 2, cargoKg: 40 }))
    expect(p.paxKg).toBe(2 * PAX_KG)
    expect(p.cargoKg).toBe(40)
    expect(p.totalKg).toBe(210)
  })

  it('reads a freightless mission as PAX only', () => {
    expect(missionPayload(mission({ seatsRequired: 4, cargoKg: 0 })).totalKg).toBe(4 * PAX_KG)
  })

  it('reads a freightless, seatless mission as no requirement at all', () => {
    expect(missionPayload(mission({ seatsRequired: 0, cargoKg: 0 })).totalKg).toBe(0)
  })

  // Hydration is potentially hostile (hand-edited / corrupt saves): a NaN here
  // would otherwise poison every comparison downstream.
  it('reads a corrupt freight figure as none rather than NaN', () => {
    expect(missionPayload(mission({ cargoKg: Number.NaN })).totalKg).toBe(PAX_KG)
    expect(missionPayload(mission({ cargoKg: -50 })).totalKg).toBe(PAX_KG)
  })
})

describe('loadedKg', () => {
  // The issue's own example: 185 kg of payload, 85 of it the pilot.
  it('reports payload minus the pilot station', () => {
    expect(loadedKg(sample())).toBe(100)
  })

  it('counts the whole payload when the pilot seat is empty', () => {
    expect(loadedKg(sample({ pilotStationKg: 0 }))).toBe(185)
  })

  it('never reports a negative load', () => {
    expect(loadedKg(sample({ pilotStationKg: 500 }))).toBe(0)
  })

  // #28's lesson applied to weight: a sim mid-load reports nonsense, and
  // nonsense must read as UNKNOWN — never as an empty aeroplane, which would
  // silently dock the player's reward.
  it('reads an unloading simulator as unknown, not as empty', () => {
    expect(loadedKg(sample({ totalKg: 0, emptyKg: 0, fuelKg: 0, pilotStationKg: 0 }))).toBeNull()
    expect(loadedKg(sample({ emptyKg: Number.NaN }))).toBeNull()
    expect(loadedKg(sample({ totalKg: 800, emptyKg: 900 }))).toBeNull() // lighter than empty
    expect(loadedKg(sample({ fuelKg: -1 }))).toBeNull()
    expect(loadedKg(sample({ totalKg: 5_000_000 }))).toBeNull()
  })
})

describe('payoutRatio', () => {
  it('pays in full for a full load, and for an overloaded one', () => {
    expect(payoutRatio(100, 100)).toBe(1)
    expect(payoutRatio(100, 400)).toBe(1)
  })

  it('forgives a shortfall inside the tolerance', () => {
    expect(payoutRatio(85, 83.4)).toBe(1)
  })

  it('pays the loaded fraction when short', () => {
    expect(payoutRatio(125, 40)).toBeCloseTo(0.32, 5)
  })

  // Fails OPEN, exactly as settleStop already treats an unjudgeable
  // time-critical window: a plumbing gap is not the player's fault.
  it('pays in full when the load is unmeasurable or nothing is required', () => {
    expect(payoutRatio(125, null)).toBe(1)
    expect(payoutRatio(0, 0)).toBe(1)
  })
})

// Shared across the planLoad describes below: A and B always share a route
// (the mission() factory's default fromIcao/toIcao), so they are a stand-in
// for "two candidates competing for the same kilograms" wherever they appear.
const a = mission({ id: 'A', seatsRequired: 1, cargoKg: 0, expiresDay: 3, reward: 1000 }) // 85 kg
const b = mission({ id: 'B', seatsRequired: 1, cargoKg: 0, expiresDay: 4, reward: 9000 }) // 85 kg

describe('planLoad', () => {
  // The issue's worked example.
  it('arms only the nearest deadline when the load cannot carry both', () => {
    const plan = planLoad([b, a], 100)
    expect(plan.map((e) => [e.mission.id, e.arms])).toEqual([['A', true], ['B', false]])
  })

  it('arms both when the load carries the sum', () => {
    expect(planLoad([a, b], 170).every((e) => e.arms)).toBe(true)
  })

  it('arms missions to different destinations independently — the leg flown is unknown until on-block', () => {
    const toZ = mission({ id: 'Z', toIcao: 'YPAD', seatsRequired: 1, cargoKg: 0, expiresDay: 9 })
    const plan = planLoad([a, toZ], 100)
    expect(plan.every((e) => e.arms)).toBe(true)
  })

  // R5 (#33 review): the old rule let the first entry in a group always arm
  // regardless of fit. That is now narrowed to a lone candidate only — a
  // two-mission group gets no free pass just because one of them is first in
  // priority order.
  it('refuses BOTH missions in a two-candidate group too short even for the top-priority one', () => {
    const plan = planLoad([a, b], 40)
    expect(plan.find((e) => e.mission.id === 'A')?.arms).toBe(false)
    expect(plan.find((e) => e.mission.id === 'B')?.arms).toBe(false)
  })

  it('arms everything when the load is unmeasurable', () => {
    expect(planLoad([a, b], null).every((e) => e.arms)).toBe(true)
  })

  it('breaks a deadline tie by time-critical first, then reward, then id', () => {
    const plain = mission({ id: 'P', expiresDay: 3, reward: 1000, seatsRequired: 1, cargoKg: 0 })
    const rich = mission({ id: 'R', expiresDay: 3, reward: 8000, seatsRequired: 1, cargoKg: 0 })
    const urgent = mission({ id: 'U', expiresDay: 3, reward: 1000, seatsRequired: 1, cargoKg: 0, windowMinutes: 40 })
    expect(planLoad([plain, rich, urgent], null).map((e) => e.mission.id)).toEqual(['U', 'R', 'P'])
  })

  it('reports the cumulative demand of a route so the UI can show what is missing', () => {
    const plan = planLoad([a, b], 100)
    expect(plan.find((e) => e.mission.id === 'B')?.cumulativeKg).toBe(170)
  })
})

// R3-R5 (#33 review): the anti-exploit central to the whole feature. Cargo
// already armed for this aircraft — on ANY route — is physically aboard and
// must shrink the budget a fresh arming pass judges against; the one
// exception (a mission entirely alone for the load) only fires against a
// genuinely empty slate.
describe('planLoad committedKg (#33 review)', () => {
  // Alone on its own route in every one of these cases — the group-size half
  // of R5 is never in question here; only the committedKg half is.
  const solo = mission({ id: 'S', seatsRequired: 1, cargoKg: 0, expiresDay: 5 }) // 85 kg

  it('omitting committedKg is equivalent to passing 0 — a caller with nothing armed yet', () => {
    const plan = planLoad([a, b], 100)
    expect(plan).toEqual(planLoad([a, b], 100, 0))
  })

  it('reduces the free budget by committedKg, refusing a mission a fresh load would have covered', () => {
    // 100 kg aboard, of which 50 is cargo this aircraft already has armed
    // elsewhere — only 50 kg is actually free, short of the 85 kg needed, and
    // committedKg > 0 means the lone-candidate exception does not apply.
    expect(planLoad([solo], 100, 50)[0].arms).toBe(false)
  })

  it('R5: a lone candidate arms even when short, PROVIDED nothing is committed yet', () => {
    expect(planLoad([solo], 40, 0)[0].arms).toBe(true) // 85 kg needed, 40 kg free, alone
  })

  it('R5 does NOT fire once anything is already committed, even for a lone candidate', () => {
    // Same shortfall as the case above, but 10 kg of the load is already
    // spoken for — the candidate is no longer competing against nothing.
    expect(planLoad([solo], 40, 10)[0].arms).toBe(false)
  })

  it('R5 does NOT fire for a candidate that has company in its own route group, even at committedKg 0', () => {
    // a and b share a route (see above) — two candidates, so neither gets the
    // lone-candidate exception regardless of committedKg.
    const plan = planLoad([a, b], 40, 0)
    expect(plan.every((e) => !e.arms)).toBe(true)
  })

  // R5 corner 4: "alone" is a per-route-group question. A candidate with
  // company on a DIFFERENT route must not count against a genuinely solo
  // candidate on its own route — "alone" computed over the whole candidate
  // list instead of per group would wrongly deny this mission the exception.
  it('R5 still fires for a lone candidate even when other routes have their own competing candidates', () => {
    const soloOtherRoute = mission({ id: 'S2', toIcao: 'YPAD', seatsRequired: 1, cargoKg: 0, expiresDay: 5 }) // 85 kg, alone on YBAS→YPAD
    const plan = planLoad([soloOtherRoute, a, b], 40, 0) // a and b share YBAS→YTNK, two candidates there
    expect(plan.find((e) => e.mission.id === 'S2')?.arms).toBe(true)
    expect(plan.filter((e) => e.mission.id === 'A' || e.mission.id === 'B').every((e) => !e.arms)).toBe(true)
  })

  // The owner's mission-4 variant, isolated to planLoad: two candidates on one
  // route, 100 kg aboard, 50 kg of it already committed to a mission armed on
  // ANOTHER route (so only 50 kg is actually free). The 75 kg job is top
  // priority (expires today) but does not fit; the 50 kg job behind it does.
  it("mirrors the owner's mission-4 case: the pricier top-priority job is refused, the one behind it arms", () => {
    const four = mission({ id: '4', seatsRequired: 0, cargoKg: 75, expiresDay: 1 }) // top priority
    const three = mission({ id: '3', seatsRequired: 0, cargoKg: 50, expiresDay: 5 })
    const plan = planLoad([four, three], 100, 50)
    expect(plan.find((e) => e.mission.id === '4')?.arms).toBe(false)
    expect(plan.find((e) => e.mission.id === '3')?.arms).toBe(true)
  })
})

describe('FUEL_KG_PER_L', () => {
  it('prices both fuel types, Jet A-1 heavier than Avgas', () => {
    expect(FUEL_KG_PER_L.AVGAS).toBe(0.72)
    expect(FUEL_KG_PER_L.JETA).toBe(0.8)
    expect(FUEL_KG_PER_L.JETA).toBeGreaterThan(FUEL_KG_PER_L.AVGAS)
  })
})

describe('fuelWeightKg', () => {
  it('prefers the simulator figure and marks it measured', () => {
    const w = fuelWeightKg(spec(), 100, sample({ fuelKg: 165 }))
    expect(w).toEqual({ kg: 165, measured: true })
  })

  it('derives weight from the game-truth litres when there is no sample', () => {
    // 142 L AVGAS x 0.72 = 102.24 kg
    expect(fuelWeightKg(spec(), 142, null)).toEqual({ kg: 102.24, measured: false })
  })

  it('uses the fuel type, not one blanket density', () => {
    const jet = fuelWeightKg(spec({ fuelType: 'JETA' }), 100, null)
    expect(jet.kg).toBe(80)
  })

  // A broken station weight must not discard an otherwise usable fuel figure,
  // so this check is fuelWeightKg's own, NOT loadedKg's.
  it('falls back to the derived figure when the sim reports junk fuel', () => {
    expect(fuelWeightKg(spec(), 142, sample({ fuelKg: Number.NaN })).measured).toBe(false)
    expect(fuelWeightKg(spec(), 142, sample({ fuelKg: -5 })).measured).toBe(false)
    expect(fuelWeightKg(spec(), 142, sample({ fuelKg: Number.NaN })).kg).toBe(102.24)
  })

  // Hydration is potentially hostile (hand-edited / corrupt saves).
  it('reads a corrupt litre figure as an empty tank rather than NaN', () => {
    expect(fuelWeightKg(spec(), Number.NaN, null).kg).toBe(0)
    expect(fuelWeightKg(spec(), -50, null).kg).toBe(0)
  })
})

describe('payloadBudgetKg', () => {
  it('books the pilot at PAX_KG and subtracts the fuel', () => {
    // C172S: 390 useful - 85 pilot - 102.24 fuel (142 L AVGAS)
    expect(payloadBudgetKg(spec(), 102.24)).toBe(202.76)
  })

  it('leaves the whole useful load less the pilot on an empty tank', () => {
    expect(payloadBudgetKg(spec(), 0)).toBe(390 - PAX_KG)
  })

  // A heavy aircraft with full tanks can legitimately have no payload budget
  // at all. That is a real operational state, not an error.
  it('clamps to zero rather than going negative', () => {
    expect(payloadBudgetKg(spec({ usefulLoadKg: 245 }), 200)).toBe(0)
  })

  it('reads a corrupt fuel weight as an empty tank rather than NaN', () => {
    expect(payloadBudgetKg(spec(), Number.NaN)).toBe(390 - PAX_KG)
    expect(payloadBudgetKg(spec(), -10)).toBe(390 - PAX_KG)
  })
})

const aircraft = (over: Partial<OwnedAircraft> = {}): OwnedAircraft => ({
  id: 'a1',
  specId: 'c172',
  registration: 'VH-ABC',
  hoursFlown: 128.4,
  condition: 82,
  locationIcao: 'YBAS',
  fuelL: 142,
  ...over,
})

const armedFor = (missionId: string, aircraftId = 'a1'): ArmedMission => ({ missionId, aircraftId })

describe('loadSummary', () => {
  // 390 useful - 85 pilot - 102.24 fuel (142 L AVGAS) = 202.76 kg budget
  const base = { aircraft: aircraft(), spec: spec(), armed: [], sample: null }

  it('groups this field\'s pending demand per destination, sorted by ICAO', () => {
    // YTNK is passed BEFORE YMTI — Map preserves insertion order, so this
    // only comes out ['YMTI', 'YTNK'] if loadSummary actually sorts. A
    // fixture that happened to already be alphabetical let this test pass
    // even with the sort deleted (review Finding 3).
    const s = loadSummary({
      ...base,
      accepted: [
        mission({ id: 'm2', fromIcao: 'YBAS', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 }),
        mission({ id: 'm1', fromIcao: 'YBAS', toIcao: 'YMTI', seatsRequired: 0, cargoKg: 200 }),
      ],
    })
    expect(s.routes.map((r) => r.toIcao)).toEqual(['YMTI', 'YTNK'])
    expect(s.routes[0]).toMatchObject({ requiredKg: 200, missionCount: 1 })
    expect(s.routes[1]).toMatchObject({ requiredKg: PAX_KG, missionCount: 1 })
  })

  it('sums several missions sharing a destination into one route', () => {
    const s = loadSummary({
      ...base,
      accepted: [
        mission({ id: 'm1', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 }),
        mission({ id: 'm2', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 }),
      ],
    })
    expect(s.routes).toHaveLength(1)
    expect(s.routes[0]).toMatchObject({ requiredKg: 2 * PAX_KG, missionCount: 2 })
  })

  it('never counts a mission departing another field', () => {
    const s = loadSummary({
      ...base,
      accepted: [mission({ id: 'm1', fromIcao: 'YPKU', toIcao: 'YTNK' })],
    })
    expect(s.routes).toEqual([])
    expect(s.pendingTotalKg).toBe(0)
  })

  it('moves an armed mission out of the pending routes and into committedKg', () => {
    const m = mission({ id: 'm1', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const s = loadSummary({ ...base, accepted: [m], armed: [armedFor('m1')] })
    expect(s.routes).toEqual([])
    expect(s.committedKg).toBe(PAX_KG)
  })

  // committedKg is what is physically in the cabin, so it counts armed cargo on
  // EVERY route — the same total armInto computes. Passing a list pre-filtered
  // to this field would lose the YPKU mission and under-count.
  it('sums armed cargo across all routes, not just this field\'s', () => {
    const here = mission({ id: 'm1', fromIcao: 'YBAS', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const elsewhere = mission({ id: 'm2', fromIcao: 'YPKU', toIcao: 'YMTI', seatsRequired: 0, cargoKg: 30 })
    const s = loadSummary({
      ...base,
      accepted: [here, elsewhere],
      armed: [armedFor('m1'), armedFor('m2')],
    })
    expect(s.committedKg).toBe(PAX_KG + 30)
  })

  // A mission armed to a DIFFERENT aircraft is physically aboard that other
  // aeroplane, not this one — committedKg (THIS aircraft's cabin) stays 0 —
  // but it can never arm here either, so it must not show up as pending
  // demand at this field. The store's own gate agrees: armInto (store.ts)
  // disqualifies a candidate already armed to ANY aircraft, not just this
  // one (review Finding 1) — a pending route for cargo that is physically
  // elsewhere would be a number the Fleet card could never actually deliver.
  it('excludes a mission armed to another aircraft from committedKg, and from pending routes too', () => {
    const m = mission({ id: 'm1', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const s = loadSummary({ ...base, accepted: [m], armed: [armedFor('m1', 'a2')] })
    expect(s.committedKg).toBe(0)
    expect(s.routes).toEqual([])
  })

  it('skips an armed entry whose mission is gone from the accepted list', () => {
    const s = loadSummary({ ...base, accepted: [], armed: [armedFor('ghost')] })
    expect(s.committedKg).toBe(0)
  })

  it('reports aboardKg as null without a sample and measured with one', () => {
    expect(loadSummary({ ...base, accepted: [] }).aboardKg).toBeNull()
    // sample(): total 1250, empty 900, fuel 165, pilot 85 -> 100 kg aboard
    expect(loadSummary({ ...base, accepted: [], sample: sample() }).aboardKg).toBe(100)
  })

  it('derives freePayloadKg from the budget only when the load is measured', () => {
    const dry = loadSummary({ ...base, accepted: [] })
    expect(dry.freePayloadKg).toBeNull()
    // Sample fuel 165 kg is authoritative -> budget 390 - 85 - 165 = 140,
    // aboard 100 -> 40 free.
    const wet = loadSummary({ ...base, accepted: [], sample: sample() })
    expect(wet.payloadBudgetKg).toBe(140)
    expect(wet.freePayloadKg).toBe(40)
  })

  it('clamps freePayloadKg at zero when the load exceeds the budget', () => {
    const s = loadSummary({
      ...base,
      accepted: [],
      sample: sample({ totalKg: 1400, emptyKg: 900, fuelKg: 165, pilotStationKg: 85 }), // 250 aboard
    })
    expect(s.aboardKg).toBe(250)
    expect(s.freePayloadKg).toBe(0)
  })

  it('fails fits when the committed cargo plus the route exceeds the budget', () => {
    const m = mission({ id: 'm1', toIcao: 'YTNK', seatsRequired: 0, cargoKg: 200 })
    const armedM = mission({ id: 'm2', fromIcao: 'YPKU', toIcao: 'YMTI', seatsRequired: 1, cargoKg: 0 })
    const s = loadSummary({
      ...base,
      accepted: [m, armedM],
      armed: [armedFor('m2')],
    })
    // budget 202.76, committed 85, route 200 -> 285 > 204.76
    expect(s.committedKg).toBe(PAX_KG)
    expect(s.routes[0].fits).toBe(false)
  })

  it('holds fits within PAYLOAD_TOLERANCE_KG', () => {
    // budget 202.76; a route demanding 204 kg is over by 1.24, inside the 2 kg tolerance
    const s = loadSummary({
      ...base,
      accepted: [mission({ id: 'm1', toIcao: 'YTNK', seatsRequired: 0, cargoKg: 204 })],
    })
    expect(s.routes[0].fits).toBe(true)
  })

  // Centralising the "aboardKg over budget" verdict so the Fleet card (task 5
  // review, Finding 1) does not re-derive its own tolerance-adjusted threshold
  // check — the same shape of rule `fits` already computes, and the rule
  // already drifted once when three call sites each kept their own copy.
  describe('aboardOverBudget', () => {
    it('reads false when the load is unmeasured — unmeasured is not known to be overweight', () => {
      expect(loadSummary({ ...base, accepted: [], sample: null }).aboardOverBudget).toBe(false)
    })

    it('reads false for a measured load inside the budget', () => {
      // sample(): 100 kg aboard; budget 140 (390 useful - 85 pilot - 165 sample fuel)
      expect(loadSummary({ ...base, accepted: [], sample: sample() }).aboardOverBudget).toBe(false)
    })

    it('reads true when the measured load exceeds the budget by more than the tolerance', () => {
      // budget 140; 145 kg aboard is 5 kg over, well past the 2 kg tolerance
      const s = loadSummary({
        ...base,
        accepted: [],
        sample: sample({ totalKg: 1295, emptyKg: 900, fuelKg: 165, pilotStationKg: 85 }),
      })
      expect(s.aboardKg).toBe(145)
      expect(s.aboardOverBudget).toBe(true)
    })

    it('holds the tolerance boundary: a load over budget by less than PAYLOAD_TOLERANCE_KG reads false', () => {
      // budget 140; 141.24 kg aboard is 1.24 kg over, inside the 2 kg tolerance
      const s = loadSummary({
        ...base,
        accepted: [],
        sample: sample({ totalKg: 1291.24, emptyKg: 900, fuelKg: 165, pilotStationKg: 85 }),
      })
      expect(s.aboardKg).toBe(141.24)
      expect(s.aboardOverBudget).toBe(false)
    })
  })

  // Pins the documented semantics from the spec: fits is a WHOLE-ROUTE verdict.
  // planLoad would arm the first of these two missions; fits still reports false
  // for the route. If someone later switches this to per-mission flagging, this
  // test must be changed deliberately, not silently.
  it('reports fits false for a route where only the first mission would fit', () => {
    const s = loadSummary({
      ...base,
      accepted: [
        mission({ id: 'm1', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0, expiresDay: 2 }),
        mission({ id: 'm2', toIcao: 'YTNK', seatsRequired: 0, cargoKg: 190, expiresDay: 9 }),
      ],
    })
    expect(s.routes[0].requiredKg).toBe(PAX_KG + 190)
    expect(s.routes[0].fits).toBe(false)
  })

  it('totals pending demand across routes', () => {
    const s = loadSummary({
      ...base,
      accepted: [
        mission({ id: 'm1', toIcao: 'YMTI', seatsRequired: 0, cargoKg: 100 }),
        mission({ id: 'm2', toIcao: 'YTNK', seatsRequired: 0, cargoKg: 100 }),
      ],
    })
    expect(s.pendingTotalKg).toBe(200)
    expect(s.routes.every((r) => r.fits)).toBe(true) // each route fits alone
  })

  // locationIcao is deliberately stale for an off-field aircraft (types.ts), so
  // "departing from here" has no honest answer. The budget figures still do.
  it('reports no routes for an off-field aircraft but keeps the budget figures', () => {
    const s = loadSummary({
      ...base,
      aircraft: aircraft({ offField: { lat: -24.1, lon: 134.2 } }),
      accepted: [mission({ id: 'm1', fromIcao: 'YBAS', toIcao: 'YTNK' })],
    })
    expect(s.routes).toEqual([])
    expect(s.pendingTotalKg).toBe(0)
    expect(s.payloadBudgetKg).toBe(202.76)
  })

  // pilotStationKg: -1 trips loadedKg's own `< 0` guard (payload.ts comment
  // on fuelWeightKg explains why that guard is loadedKg's own and not shared
  // with fuelWeightKg's separate usability check).
  it('reads the load as unknown on a bad station weight', () => {
    const s = loadSummary({ ...base, accepted: [], sample: sample({ pilotStationKg: -1 }) })
    expect(s.aboardKg).toBeNull()
    expect(s.freePayloadKg).toBeNull()
  })
})

describe('committedCargo', () => {
  it('names the missions this aircraft has armed, across all routes', () => {
    const here = mission({ id: 'm1', fromIcao: 'YBAS', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const elsewhere = mission({ id: 'm2', fromIcao: 'YPKU', toIcao: 'YMTI', seatsRequired: 0, cargoKg: 30 })
    const list = committedCargo([here, elsewhere], [armedFor('m1'), armedFor('m2')], 'a1')
    expect(list.map((c) => c.mission.id)).toEqual(['m2', 'm1']) // YMTI before YTNK
    expect(list.map((c) => c.requiredKg)).toEqual([30, PAX_KG])
  })

  it('ignores armed entries belonging to another aircraft', () => {
    const m = mission({ id: 'm1' })
    expect(committedCargo([m], [armedFor('m1', 'a2')], 'a1')).toEqual([])
  })

  it('skips an armed entry whose mission is gone from the accepted list', () => {
    expect(committedCargo([], [armedFor('ghost')], 'a1')).toEqual([])
  })

  it('breaks a same-destination tie on mission id so the order is total', () => {
    const b = mission({ id: 'mb', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const a = mission({ id: 'ma', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const list = committedCargo([b, a], [armedFor('mb'), armedFor('ma')], 'a1')
    expect(list.map((c) => c.mission.id)).toEqual(['ma', 'mb'])
  })

  // The two must never be computed independently — that rule already drifted
  // once across three copies (R3, #33; Task 3 review).
  it('agrees with committedCargoKg by construction', () => {
    const ms = [
      mission({ id: 'm1', toIcao: 'YTNK', seatsRequired: 2, cargoKg: 15 }),
      mission({ id: 'm2', toIcao: 'YMTI', seatsRequired: 0, cargoKg: 40 }),
    ]
    const armed = [armedFor('m1'), armedFor('m2')]
    const sum = committedCargo(ms, armed, 'a1').reduce((s, c) => s + c.requiredKg, 0)
    expect(committedCargoKg(ms, armed, 'a1')).toBe(sum)
    expect(sum).toBe(2 * PAX_KG + 15 + 40)
  })
})

describe('loadSummary committed list', () => {
  const base = { aircraft: aircraft(), spec: spec(), sample: null }

  it('carries the armed missions alongside their total', () => {
    const here = mission({ id: 'm1', fromIcao: 'YBAS', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const elsewhere = mission({ id: 'm2', fromIcao: 'YPKU', toIcao: 'YMTI', seatsRequired: 0, cargoKg: 30 })
    const s = loadSummary({
      ...base,
      accepted: [here, elsewhere],
      armed: [armedFor('m1'), armedFor('m2')],
    })
    expect(s.committed.map((c) => c.mission.id)).toEqual(['m2', 'm1'])
    expect(s.committedKg).toBe(PAX_KG + 30)
  })

  it('reports an empty committed list when nothing is armed', () => {
    const s = loadSummary({ ...base, accepted: [mission({ id: 'm1' })], armed: [] })
    expect(s.committed).toEqual([])
    expect(s.committedKg).toBe(0)
  })

  // An off-field aircraft has no honest route demand, but its armed cargo is
  // still physically aboard and must still be named.
  it('still names armed cargo for an off-field aircraft', () => {
    const m = mission({ id: 'm1', fromIcao: 'YBAS', toIcao: 'YTNK', seatsRequired: 1, cargoKg: 0 })
    const s = loadSummary({
      ...base,
      aircraft: aircraft({ offField: { lat: -24.1, lon: 134.2 } }),
      accepted: [m],
      armed: [armedFor('m1')],
    })
    expect(s.routes).toEqual([])
    expect(s.committed.map((c) => c.mission.id)).toEqual(['m1'])
    expect(s.committedKg).toBe(PAX_KG)
  })
})
