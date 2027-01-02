import type { DailyMetricRow, TagEntryRow } from "../db/types"

import type { PrimaryInsightMetric } from "./correlations"
import { fixedBPValue } from "./fixedB"
import { fitRidge, selectRidgeLambda } from "./regression"
import { groupTagsByName } from "./shared"
import {
  benjaminiHochberg,
  combinePValues,
  confidenceFromPValue,
  type ConfidenceLevel
} from "./stats"

// Every score the ridge model can target. The string values deliberately
// coincide with optimal.ts's ScoreCategory so Optimal can key its adjusted
// models by category without a mapping layer.
export type AdjustedEffectMetric = PrimaryInsightMetric | "activityScore"

export interface TagEffect {
  tag: string
  daysWithTag: number
  sameDayEffect: number | null
  sameDayConfidence: ConfidenceLevel | null
  sameDayStandardError: number | null
  // Design-matrix column of each coefficient, so a caller summing several
  // of them can look their covariances up on the model. Null when the tag
  // did not earn that column.
  sameDayIndex: number | null
  // The near-unpenalized estimate every test of this column uses (see
  // INFERENCE_LAMBDA). Omitted (in mocks) means the displayed value.
  sameDayTestEffect?: number | null
  nextDayEffect: number | null
  nextDayConfidence: ConfidenceLevel | null
  nextDayStandardError: number | null
  nextDayIndex: number | null
  nextDayTestEffect?: number | null
  // False when the design cannot separate the column from others (a tag
  // always logged with another tag, or only on one weekday): the
  // coefficient is then an arbitrary split chosen by the penalty, so it
  // gets no confidence and no standalone predictions use it.
  sameDayIdentifiable: boolean
  nextDayIdentifiable: boolean
  // Columns the tag cannot be told apart from, for the explanation shown in
  // place of its effect ("another tag", "Mondays", ...). Empty when none.
  confoundedWith: string[]
  // The repeated-routine contrast: same-day plus next-day effect (whichever
  // columns the tag earned), its covariance-aware standard error, and a
  // confidence that is Benjamini-Hochberg corrected across every tag's
  // steady-state contrast in this model and gated on the model's own day
  // counts. Null when the tag has no identifiable columns.
  steadyStateEffect: number | null
  // The inference fit's same-day plus next-day sum, the value tested
  // against steadyStateStandardError. Omitted means steadyStateEffect.
  steadyStateTestEffect?: number | null
  steadyStateStandardError: number | null
  steadyStateConfidence: ConfidenceLevel | null
  // Unadjusted p-value of the steady-state contrast and the day counts its
  // confidence is gated on, so a caller searching several models at once
  // can correct across that wider family (see pooledSteadyStateConfidence).
  steadyStatePValue: number | null
  steadyStateSupport: { tagged: number; comparison: number } | null
}

export interface TagEffectsModel {
  metric: AdjustedEffectMetric
  effects: Map<string, TagEffect>
  modeledDays: number
  untaggedDays: number
  lambda: number
  // Coefficient covariance of the inference fit on the score-point scale,
  // indexed by the column numbers on TagEffect: it prices the test effects,
  // not the shrunk displayed ones. Null when the fit did not produce one.
  covariance: number[][] | null
  // The fit's fixed-b share (see RidgeFit.fixedBShare). Every p-value from
  // this model's coefficients and covariance goes through modelPValue.
  // Omitted (in mocks) means 0, the normal test.
  fixedBShare?: number
}

// Two-sided p-value of a ratio of this model's coefficients (or a weighted
// sum of them) over its standard error, at the fixed-b null its Newey-West
// errors call for.
export function modelPValue(
  model: Pick<TagEffectsModel, "fixedBShare">,
  z: number
): number | null {
  return fixedBPValue(z, model.fixedBShare ?? 0)
}

// Two-sided p-value of a tag's same-day plus next-day contrast, from the
// ratio of each value over its standard error.
//
// Most tags have no next-day effect, and then the next-day column only adds
// noise: the contrast's error is about 1.7 times the same-day one, so real
// effects of two or three points rarely earned a badge (#104). When the
// next-day estimate does not point the other way, the same-day test is
// therefore combined with the contrast's own (the Cauchy combination, which
// allows for tests that depend on each other). When it does point the other
// way, the contrast stands alone, because a next-day effect that is not
// significant is still no evidence that it is zero. It also stands alone when
// many days after the tag have no score: the sign of the next-day estimate is
// then close to a coin flip and says nothing about a next day that cancels.
//
// Checked on 450 synthetic histories of 365 days with 14 tags: at the medium
// cut, a +2 effect on 30% of days was found in 34% of them instead of 20%,
// and tags without an effect stayed at 4%. In 400 more, tags whose next day
// cancels the same day stayed at 4% or less. Guarding less strictly found
// more, but let more of those through. A shorter Newey-West window found no
// more, and an adaptive Benjamini-Hochberg correction raised the badges of
// tags without an effect from 5% to 8%.
function contrastPValue(
  model: Pick<TagEffectsModel, "fixedBShare">,
  z: { contrast: number; sameDay: number | null; nextDay: number | null },
  days: { tagged: number; weakest: number }
): number | null {
  const pValue = modelPValue(model, z.contrast)
  if (
    z.sameDay === null ||
    z.nextDay === null ||
    z.sameDay * z.nextDay < 0 ||
    days.weakest < MIN_NEXT_DAY_COVERAGE * days.tagged
  ) {
    return pValue
  }
  const sameDayPValue = modelPValue(model, z.sameDay)
  return pValue === null || sameDayPValue === null
    ? pValue
    : combinePValues(pValue, sameDayPValue)
}

// Share of a tag's days whose next day needs a score for the same-day test to
// join the steady-state one. Counted in days, because the standard error of a
// sparse column is itself too noisy to judge by.
const MIN_NEXT_DAY_COVERAGE = 0.75
const MIN_MODELED_DAYS = 60
// Variance inflation above this (R^2 >= 0.95 against the other columns)
// means the data cannot tell the column apart from the rest of the design.
const MAX_IDENTIFIABLE_VIF = 20
// Pairwise correlation that names a specific column as the confounder.
const CONFOUNDER_CORRELATION = 0.9
// Days a tag must be ABSENT for, inside the sample, before its coefficient
// has anything to contrast against.
const MIN_COMPARISON_DAYS = 8
const MIN_TAG_DAYS = 5
// Penalty of the fit every p-value comes from. The displayed effects use
// the cross-validated lambda, but a ridge coefficient is biased: it spreads
// a real tag's effect onto correlated columns, so testing it would credit
// a co-occurring null tag with part of that effect far more often than the
// nominal rate. This lambda, on the raw 0/1 scale, is effectively least
// squares (it shrinks a tag on 5 of 60 days by under 0.01%), whose
// coefficients are unbiased under "this tag has no effect", while still
// keeping the factorization defined for nearly collinear columns.
const INFERENCE_LAMBDA = 1e-4
// Separate runs a streaky column must have in its rarer state (on or off,
// in sample order) before its coefficient may earn a badge. A tag that
// comes in long streaks and switches state only a few times holds very
// little independent evidence against a persistent score: on AR 0.9
// scores, a tag switching about ten times in 200 days got a false 5% badge
// about 14% of the time, and no Newey-West window fixed that, since the
// window already sits at its cap there. Such columns keep their estimate
// but stay low. Columns whose rarer state comes in single days (a tag on
// isolated nights) are independent evidence day by day and keep the usual
// day-count gates.
const MIN_TAG_EPISODES = 10
// Average run length of the rarer state from which a column counts as
// streaky.
const STREAKY_RUN_LENGTH = 2

// Marks the night after a tag among the names in confoundedWith.
export const DAY_BEFORE_SUFFIX = " (the day before)"

// Local calendar shift; src/dashboard/format.ts has the same helper, but the
// analysis layer must not import from the dashboard layer.
export function shiftDate(date: string, days: number) {
  const shifted = new Date(`${date}T12:00:00`)
  shifted.setDate(shifted.getDate() + days)
  const year = shifted.getFullYear()
  const month = String(shifted.getMonth() + 1).padStart(2, "0")
  const day = String(shifted.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

function dayOfWeek(date: string) {
  return new Date(`${date}T12:00:00`).getDay()
}

function dayNumber(date: string) {
  return Date.parse(`${date}T12:00:00`) / 86400000
}

// Whole calendar-day number from the date's own fields, independent of the
// local timezone: consecutive dates always differ by exactly 1, even where
// local noon moves across a daylight saving change.
function calendarDayNumber(date: string) {
  const [year, month, day] = date.split("-").map(Number)
  return Date.UTC(year, month - 1, day) / 86400000
}

// Whether a displayed (shrunk) value and the test value behind it point
// the same way. Ridge shrinkage can move a value across zero in a
// collinear design; such a value has no test at all, so its p-value is
// left out of the family.
export function sameDirection(displayed: number, tested: number) {
  return Math.sign(displayed) !== 0 && Math.sign(displayed) === Math.sign(tested)
}

// Whether the test behind a badge backs the value shown beside it. The
// shown value comes from the cross-validated ridge fit, the test from the
// nearly unpenalized inference fit, and shrinkage can leave the shown value
// a small part of what was tested. A badge must not vouch for a size the
// number beside it does not show ("-0.2, high" for a tested -5), so such a
// value shows a low badge (#102). Only the badge level changes: the p-value
// stays in its Benjamini-Hochberg family, since dropping weak tests from
// the family would loosen the correction for every other tag.
export const MIN_SHOWN_SHARE_OF_TESTED = 0.5

export function testBacksShownValue(displayed: number, tested: number) {
  return (
    sameDirection(displayed, tested) &&
    Math.abs(displayed) >= MIN_SHOWN_SHARE_OF_TESTED * Math.abs(tested)
  )
}

// A badge level, lowered to low when its test does not back the value
// shown beside it.
function backedLevel(
  level: ConfidenceLevel,
  shown: number,
  tested: number
): ConfidenceLevel {
  return level === "low" || testBacksShownValue(shown, tested) ? level : "low"
}

// Fits one ridge model per metric: outcome = intercept + tag effects
// + next-day (lag-1) tag effects + day-of-week + linear trend.
//
// The sample is the full metric history trimmed to the tagging span (first
// to last effective tag date, plus one trailing day so the last tag's
// next-day effect has a target). Untagged days inside the span identify the
// tag coefficients; days outside the span are excluded because an untracked
// era is not a tag-free era and would bias every coefficient.
//
// The caller passes timing-shifted tag entries (effectiveTagEntries), so
// each entry's date is already the day it counts for; the lag-1 column is
// always that date plus one calendar day. Do not special-case the timing
// mode here, or sameDay mode would double shift.
export function calculateTagEffects(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[],
  metric: AdjustedEffectMetric,
  // Test seam: sees the calendar day of each fitted row.
  options: { onFit?: (input: { rowDays: number[] }) => void } = {}
): TagEffectsModel | null {
  if (tags.length === 0) return null

  let firstTagDate = tags[0].date
  let lastTagDate = tags[0].date
  for (const entry of tags) {
    if (entry.date < firstTagDate) firstTagDate = entry.date
    if (entry.date > lastTagDate) lastTagDate = entry.date
  }
  const sampleEnd = shiftDate(lastTagDate, 1)

  const sampleDays = metrics
    .filter(
      (day) =>
        day.date >= firstTagDate &&
        day.date <= sampleEnd &&
        day[metric] != null
    )
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const modeledDays = sampleDays.length
  if (modeledDays < MIN_MODELED_DAYS) return null

  const datesByTag = groupTagsByName(tags)
  const taggedDates = new Set<string>()
  for (const dates of datesByTag.values()) {
    for (const date of dates) taggedDates.add(date)
  }
  // Reported for context only. It deliberately does not gate the fit: what
  // identifies a tag's coefficient is the contrast between days with that
  // tag and days without it, not days without ANY tag. Requiring bare days
  // used to deny a model outright to anyone who logs a routine daily, even
  // when every coefficient was perfectly estimable, and the whole product
  // then fell back to naive numbers with nothing said about it.
  const untaggedDays = sampleDays.filter(
    (day) => !taggedDates.has(day.date)
  ).length

  // Gate columns: a tag needs enough same-day (and separately enough
  // next-day) matches inside the sample, and enough days without it to
  // contrast against. Tags that blanket the sample drop their column while
  // the rest of the model still fits; if that leaves nothing, the emptiness
  // check below ends the fit.
  type Column = {
    tag: string
    dates: Set<string>
    count: number
    // False when the column comes in few long streaks (see MIN_TAG_EPISODES).
    enoughEpisodes: boolean
  }
  const sameDayTags: Column[] = []
  const lagTags: Column[] = []
  // Whether a column has enough separate runs of its rarer state, or comes
  // in short enough runs that each day is its own evidence.
  const hasEnoughEpisodes = (isOn: (date: string) => boolean) => {
    let onRuns = 0
    let offRuns = 0
    let onDays = 0
    let previous: boolean | null = null
    for (const day of sampleDays) {
      const on = isOn(day.date)
      if (on) onDays += 1
      if (on !== previous) {
        if (on) onRuns += 1
        else offRuns += 1
      }
      previous = on
    }
    const offDays = sampleDays.length - onDays
    const [rareDays, rareRuns] =
      onDays <= offDays ? [onDays, onRuns] : [offDays, offRuns]
    if (rareRuns === 0) return false
    return (
      rareRuns >= MIN_TAG_EPISODES || rareDays / rareRuns < STREAKY_RUN_LENGTH
    )
  }
  for (const [tag, dates] of datesByTag) {
    let sameDayCount = 0
    let lagCount = 0
    for (const day of sampleDays) {
      if (dates.has(day.date)) sameDayCount += 1
      if (dates.has(shiftDate(day.date, -1))) lagCount += 1
    }
    if (
      sameDayCount >= MIN_TAG_DAYS &&
      modeledDays - sameDayCount >= MIN_COMPARISON_DAYS
    ) {
      sameDayTags.push({
        tag,
        dates,
        count: sameDayCount,
        enoughEpisodes: hasEnoughEpisodes((date) => dates.has(date))
      })
    }
    if (
      lagCount >= MIN_TAG_DAYS &&
      modeledDays - lagCount >= MIN_COMPARISON_DAYS
    ) {
      lagTags.push({
        tag,
        dates,
        count: lagCount,
        enoughEpisodes: hasEnoughEpisodes((date) => dates.has(shiftDate(date, -1)))
      })
    }
  }
  if (sameDayTags.length === 0 && lagTags.length === 0) return null

  const firstDayNumber = dayNumber(sampleDays[0].date)
  const lastDayNumber = dayNumber(sampleDays[modeledDays - 1].date)
  const span = lastDayNumber - firstDayNumber

  const rows: number[][] = []
  const outcomes: number[] = []
  for (const day of sampleDays) {
    const row: number[] = []
    for (const column of sameDayTags) {
      row.push(column.dates.has(day.date) ? 1 : 0)
    }
    for (const column of lagTags) {
      row.push(column.dates.has(shiftDate(day.date, -1)) ? 1 : 0)
    }
    // Day-of-week dummies, Monday through Saturday, Sunday as reference.
    const weekday = dayOfWeek(day.date)
    for (let dow = 1; dow <= 6; dow += 1) row.push(weekday === dow ? 1 : 0)
    // Annual seasonality (one sine and cosine over the year), so a tag
    // logged mostly in one season is not credited with that season's
    // baseline shift (winter sleep, summer activity). On short spans these
    // columns are nearly collinear with the trend term. They are not
    // penalized, but that only makes the split between the controls
    // arbitrary: the tag coefficients depend on the span of the controls,
    // not on how it is divided among them.
    const yearAngle = (2 * Math.PI * dayNumber(day.date)) / 365.25
    row.push(Math.sin(yearAngle))
    row.push(Math.cos(yearAngle))
    row.push(span === 0 ? 0 : (dayNumber(day.date) - firstDayNumber) / span)
    rows.push(row)
    outcomes.push(day[metric] as number)
  }

  // Only the tag columns are shrunk. The weekday, season and trend columns
  // are there to be held constant; shrinking them would hold them only
  // partly constant, and a tag concentrated on weekends (or in one season)
  // would absorb part of that weekday's effect.
  const tagColumnCount = sameDayTags.length + lagTags.length
  const penalized = rows[0].map((_, index) => index < tagColumnCount)
  // Penalized on the 0/1 scale, so a tag seen on few days is shrunk more
  // than one seen on many (see RidgePenaltyOptions.rawScale).
  const lambda = selectRidgeLambda(rows, outcomes, { penalized, rawScale: true })
  // Serial-correlation-robust errors over calendar lags: persistent scores
  // and streaky tags otherwise pass for many independent observations.
  // Whole calendar days from the date fields: local-noon timestamps shift
  // by an hour across a daylight saving change, which made day numbers
  // fractional or, rounded, put two dates on one day.
  const rowDays = sampleDays.map((day) => calendarDayNumber(day.date))
  options.onFit?.({ rowDays })
  const fit = fitRidge(rows, outcomes, {
    lambda,
    computeStandardErrors: false,
    penalized,
    rawScale: true
  })
  if (fit === null) return null
  // Inference: standard errors, covariance, identifiability and every
  // p-value come from the near-unpenalized fit of the same design (see
  // INFERENCE_LAMBDA). Falls back to the displayed fit only if that one
  // cannot be factored.
  const inference =
    fitRidge(rows, outcomes, {
      lambda: INFERENCE_LAMBDA,
      neweyWestLags: "auto",
      penalized,
      rawScale: true,
      rowDays
    }) ??
    fitRidge(rows, outcomes, {
      lambda,
      neweyWestLags: "auto",
      penalized,
      rawScale: true,
      rowDays
    })
  if (inference === null) return null

  const columnLabels = [
    ...sameDayTags.map((column) => column.tag),
    ...lagTags.map((column) => `${column.tag}${DAY_BEFORE_SUFFIX}`),
    ...["Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"],
    "the season",
    "the season",
    "the long-term trend"
  ]
  const identifiable = (index: number) =>
    (inference.varianceInflation?.[index] ?? 0) < MAX_IDENTIFIABLE_VIF
  const confoundersOf = (index: number) =>
    identifiable(index) ? [] : strongCorrelates(rows, index, columnLabels)

  const effects = new Map<string, TagEffect>()
  const effectFor = (tag: string): TagEffect => {
    const existing = effects.get(tag)
    if (existing) return existing
    const created: TagEffect = {
      tag,
      daysWithTag: 0,
      sameDayEffect: null,
      sameDayConfidence: null,
      sameDayStandardError: null,
      sameDayIndex: null,
      nextDayEffect: null,
      nextDayConfidence: null,
      nextDayStandardError: null,
      nextDayIndex: null,
      sameDayIdentifiable: true,
      nextDayIdentifiable: true,
      confoundedWith: [],
      steadyStateEffect: null,
      steadyStateStandardError: null,
      steadyStateConfidence: null,
      steadyStatePValue: null,
      steadyStateSupport: null
    }
    effects.set(tag, created)
    return created
  }
  // Every tag coefficient in this fit is one simultaneous test, so a badge
  // based on its own z-score alone would promote whichever tag happened to
  // land furthest from zero. Benjamini-Hochberg over the whole tag family
  // (same-day and lag columns, control columns excluded since they are not
  // claims the product displays) fixes the same winner's curse the observed
  // side already corrects for in insightConfidence.ts. The family is one
  // metric's fit: the models are fitted and memoized independently per
  // metric, so a cross-metric family would couple them. The observed side
  // spans tags and metrics together, which makes this the narrower of the
  // two corrections.
  // Unidentifiable columns are left out of the family: their p-values
  // would describe an arbitrary split, not evidence.
  // Columns with too few on/off episodes are left out the same way (see
  // MIN_TAG_EPISODES).
  const columnEpisodes = [...sameDayTags, ...lagTags].map(
    (column) => column.enoughEpisodes
  )
  const enoughEpisodes = (index: number) => columnEpisodes[index]
  const coefficientPValues: Array<number | null> = []
  for (let index = 0; index < tagColumnCount; index += 1) {
    const standardError = inference.standardErrors[index]
    coefficientPValues.push(
      standardError > 0 &&
        identifiable(index) &&
        enoughEpisodes(index) &&
        sameDirection(fit.coefficients[index], inference.coefficients[index])
        ? fixedBPValue(
            inference.coefficients[index] / standardError,
            inference.fixedBShare
          )
        : null
    )
  }
  const coefficientQValues = benjaminiHochberg(coefficientPValues)

  sameDayTags.forEach((column, index) => {
    const effect = effectFor(column.tag)
    effect.daysWithTag = column.count
    effect.sameDayEffect = fit.coefficients[index]
    effect.sameDayTestEffect = inference.coefficients[index]
    effect.sameDayStandardError = inference.standardErrors[index]
    effect.sameDayIndex = index
    effect.sameDayIdentifiable = identifiable(index)
    effect.confoundedWith.push(...confoundersOf(index))
    effect.sameDayConfidence = backedLevel(
      confidenceFromPValue(
        coefficientQValues[index],
        column.count,
        modeledDays - column.count
      ),
      fit.coefficients[index],
      inference.coefficients[index]
    )
  })
  lagTags.forEach((column, lagIndex) => {
    const index = sameDayTags.length + lagIndex
    const effect = effectFor(column.tag)
    if (effect.daysWithTag === 0) {
      effect.daysWithTag = sampleDays.filter((day) =>
        column.dates.has(day.date)
      ).length
    }
    effect.nextDayEffect = fit.coefficients[index]
    effect.nextDayTestEffect = inference.coefficients[index]
    effect.nextDayStandardError = inference.standardErrors[index]
    effect.nextDayIndex = index
    // The count gate uses lagCount (column.count for a lag column: days whose
    // PREVIOUS day carried the tag), not the tag-day count. That is
    // deliberate: the lag coefficient is estimated from the treated next-day
    // observations, so lagCount is its actual support. The tag-day count would
    // overstate it whenever a tag day has no valid following day in the sample.
    effect.nextDayIdentifiable = identifiable(index)
    effect.confoundedWith.push(...confoundersOf(index))
    effect.nextDayConfidence = backedLevel(
      confidenceFromPValue(
        coefficientQValues[index],
        column.count,
        modeledDays - column.count
      ),
      fit.coefficients[index],
      inference.coefficients[index]
    )
  })

  // The steady-state contrast is the quantity the cards rank, Optimal sums,
  // and the detail panel calls Steady state, so it is assessed as a whole:
  // both components with their covariance, never a subset picked by their
  // individual significance (a nonsignificant opposing component is not
  // evidence that it is zero). Each tag's contrast is one test in a family
  // across all tags, corrected with Benjamini-Hochberg, because the cards
  // are the winners of a search over that family.
  // Days supporting each column of a tag: tag days for the same-day column,
  // days after a tag day for the next-day column.
  const columnSupport = new Map<string, number[]>()
  for (const column of [...sameDayTags, ...lagTags]) {
    columnSupport.set(column.tag, [
      ...(columnSupport.get(column.tag) ?? []),
      column.count
    ])
  }
  const columnZ = (index: number | null) =>
    index !== null && inference.standardErrors[index] > 0
      ? inference.coefficients[index] / inference.standardErrors[index]
      : null
  const steadyStates = Array.from(effects.values()).map((effect) => {
    const indices = [effect.sameDayIndex, effect.nextDayIndex].filter(
      (index): index is number => index !== null
    )
    const usable =
      indices.length > 0 && indices.every((index) => identifiable(index))
    const sum = indices.reduce((total, index) => total + fit.coefficients[index], 0)
    const testSum = indices.reduce(
      (total, index) => total + inference.coefficients[index],
      0
    )
    const standardError = usable
      ? sumStandardError(inference.covariance, indices)
      : null
    const pValue =
      standardError !== null &&
      standardError > 0 &&
      indices.every((index) => enoughEpisodes(index)) &&
      sameDirection(sum, testSum)
        ? contrastPValue(inference, {
            contrast: testSum / standardError,
            sameDay: columnZ(effect.sameDayIndex),
            nextDay: columnZ(effect.nextDayIndex)
          }, {
            tagged: effect.daysWithTag,
            weakest: Math.min(...(columnSupport.get(effect.tag) ?? [0]))
          })
        : null
    return { effect, usable, sum, testSum, standardError, pValue }
  })
  const steadyStateQValues = benjaminiHochberg(
    steadyStates.map((state) => state.pValue)
  )
  steadyStates.forEach((state, index) => {
    if (!state.usable) return
    state.effect.steadyStateEffect = state.sum
    state.effect.steadyStateTestEffect = state.testSum
    state.effect.steadyStateStandardError = state.standardError
    state.effect.steadyStatePValue = state.pValue
    // Gated on the model's own sample, the same counts every view uses:
    // the support of the columns in the contrast, so a lag-only tag is
    // judged by its next-day days, and a two-column contrast by the
    // thinner of its columns on either side.
    const support = columnSupport.get(state.effect.tag) ?? [state.effect.daysWithTag]
    const taggedSupport = Math.min(...support)
    const comparisonSupport = Math.min(...support.map((count) => modeledDays - count))
    state.effect.steadyStateSupport = {
      tagged: taggedSupport,
      comparison: comparisonSupport
    }
    state.effect.steadyStateConfidence = backedLevel(
      confidenceFromPValue(
        steadyStateQValues[index],
        taggedSupport,
        comparisonSupport
      ),
      state.sum,
      state.testSum
    )
  })

  return {
    metric,
    effects,
    modeledDays,
    untaggedDays,
    lambda,
    covariance: inference.covariance,
    fixedBShare: inference.fixedBShare
  }
}

// The dashboard recomputes reactive blocks on unrelated state changes, so
// memoize on input identities; DashboardPage only replaces the arrays when
// the underlying data or analysis settings actually change.
const memo = new Map<
  AdjustedEffectMetric,
  {
    metrics: DailyMetricRow[]
    tags: TagEntryRow[]
    result: TagEffectsModel | null
  }
>()

export function calculateTagEffectsMemoized(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[],
  metric: AdjustedEffectMetric
): TagEffectsModel | null {
  const cached = peekTagEffects(metrics, tags, metric)
  if (cached !== undefined) return cached
  const result = calculateTagEffects(metrics, tags, metric)
  memo.set(metric, { metrics, tags, result })
  return result
}

function meetsMediumConfidence(level: ConfidenceLevel | null) {
  return level === "medium" || level === "high"
}

// The steady-state effect one model may report on its own: the full
// same-day plus next-day contrast, only when its family-corrected
// confidence within that model is at least medium. The views gate on the
// shared family instead (sharedSteadyStateAssessments). Null otherwise, which
// callers treat as "the model cannot speak". Confidence here measures
// precision, not truth: a confounded coefficient can be tightly estimated,
// so callers must still guard the sign against the observed effect.
export function adjustedHeadlineEffect(
  effect: TagEffect | null | undefined
): number | null {
  return effect != null && meetsMediumConfidence(effect.steadyStateConfidence)
    ? effect.steadyStateEffect
    : null
}

// The same headline effect with its covariance-aware standard error.
export function adjustedHeadlineEffectWithSe(
  model: TagEffectsModel | null,
  tag: string
): { effect: number; testEffect: number; standardError: number | null } | null {
  if (model === null) return null
  const effect = model.effects.get(tag)
  const headline = adjustedHeadlineEffect(effect)
  if (headline === null || effect == null) return null
  return {
    effect: headline,
    testEffect: effect.steadyStateTestEffect ?? headline,
    standardError: effect.steadyStateStandardError
  }
}

// A tag's steady-state confidence corrected within its own model and gated
// on the model's own day counts. The views show the shared family's badge
// instead (pooledSteadyStateConfidence, sharedSteadyStateAssessments),
// which equals this one only for a model outside the sleep and readiness
// pair. Null when the model has no identifiable steady state.
export function summedEffectConfidence(
  model: TagEffectsModel | null,
  tag: string
): ConfidenceLevel | null {
  return model?.effects.get(tag)?.steadyStateConfidence ?? null
}

// Steady-state confidence corrected across every tag's contrast in several
// models at once, keyed "metric:tag". The Insights cards are picked from
// the sleep and readiness models together, so their badges (and the detail
// panel's, which must match) are corrected across that whole pooled family,
// not each model's own. Gated on each contrast's own model-sample support.
export function pooledSteadyStateConfidence(
  models: Array<TagEffectsModel | null>
): Map<string, ConfidenceLevel> {
  const levels = new Map<string, ConfidenceLevel>()
  for (const [key, assessment] of pooledSteadyStateAssessments(models)) {
    levels.set(key, assessment.level)
  }
  return levels
}

export interface SteadyStateAssessment {
  level: ConfidenceLevel
  pValue: number
  qValue: number
  // Contrasts in the corrected family, the largest factor a q-value can
  // carry over its p-value.
  familySize: number
  support: { tagged: number; comparison: number }
}

// The pooled family behind pooledSteadyStateConfidence, with the p- and
// q-values, so a caller that reports a rescaled contrast (Optimal) can
// carry the same correction over to it.
export function pooledSteadyStateAssessments(
  models: Array<TagEffectsModel | null>
): Map<string, SteadyStateAssessment> {
  const members: Array<{ key: string; effect: TagEffect }> = []
  for (const model of models) {
    if (model === null) continue
    for (const effect of model.effects.values()) {
      if (effect.steadyStatePValue !== null && effect.steadyStateSupport !== null) {
        members.push({ key: `${model.metric}:${effect.tag}`, effect })
      }
    }
  }
  const qValues = benjaminiHochberg(
    members.map((member) => member.effect.steadyStatePValue)
  )
  const assessments = new Map<string, SteadyStateAssessment>()
  members.forEach((member, index) => {
    const support = member.effect.steadyStateSupport!
    const qValue = qValues[index] as number
    assessments.set(member.key, {
      level: backedLevel(
        confidenceFromPValue(qValue, support.tagged, support.comparison),
        member.effect.steadyStateEffect ?? 0,
        member.effect.steadyStateTestEffect ??
          member.effect.steadyStateEffect ??
          0
      ),
      pValue: member.effect.steadyStatePValue!,
      qValue,
      familySize: members.length,
      support
    })
  })
  return assessments
}

// The score models whose steady-state badges are corrected as one family
// wherever they appear: the Insights cards and detail panel, discoveries,
// and Optimal. Other models (activity) keep their own family.
export const insightFamilyMetrics: AdjustedEffectMetric[] = [
  "sleepScore",
  "readinessScore"
]

// Steady-state assessments for any set of models, keyed "metric:tag":
// the sleep and readiness models corrected together, every other model on
// its own, so one model effect gets one badge in every view.
export function sharedSteadyStateAssessments(
  models: Array<TagEffectsModel | null | undefined>
): Map<string, SteadyStateAssessment> {
  const present = models.filter(
    (model): model is TagEffectsModel => model != null
  )
  const result = pooledSteadyStateAssessments(
    present.filter((model) => insightFamilyMetrics.includes(model.metric))
  )
  for (const model of present) {
    if (insightFamilyMetrics.includes(model.metric)) continue
    for (const [key, assessment] of pooledSteadyStateAssessments([model])) {
      result.set(key, assessment)
    }
  }
  return result
}

// A tag's same-day and next-day coefficients combined with separate
// weights, the same combination of the test coefficients (what a badge
// for it must test), and the covariance-aware standard error of that
// combination (null when the fit has no covariance for its columns). Null
// when the tag has no identifiable steady state.
export function weightedSteadyStateEffect(
  model: TagEffectsModel,
  tag: string,
  weights: { sameDay: number; nextDay: number }
): {
  effect: number
  testEffect: number
  standardError: number | null
  // Null without a standard error.
  pValue: number | null
} | null {
  const effect = model.effects.get(tag)
  if (effect == null || effect.steadyStateEffect === null) return null
  const terms: Array<{
    index: number | null
    weight: number
    value: number
    testValue: number
  }> = []
  if (effect.sameDayEffect !== null) {
    terms.push({
      index: effect.sameDayIndex,
      weight: weights.sameDay,
      value: effect.sameDayEffect,
      testValue: effect.sameDayTestEffect ?? effect.sameDayEffect
    })
  }
  if (effect.nextDayEffect !== null) {
    terms.push({
      index: effect.nextDayIndex,
      weight: weights.nextDay,
      value: effect.nextDayEffect,
      testValue: effect.nextDayTestEffect ?? effect.nextDayEffect
    })
  }
  if (terms.length === 0) return null
  const value = terms.reduce((total, term) => total + term.weight * term.value, 0)
  const testValue = terms.reduce(
    (total, term) => total + term.weight * term.testValue,
    0
  )
  const covariance = model.covariance
  const indices = terms.map((term) => term.index)
  if (
    covariance === null ||
    indices.some((index) => index == null || covariance[index] === undefined)
  ) {
    return { effect: value, testEffect: testValue, standardError: null, pValue: null }
  }
  let variance = 0
  terms.forEach((row, rowIndex) => {
    terms.forEach((column, columnIndex) => {
      variance +=
        row.weight *
        column.weight *
        covariance[indices[rowIndex] as number][indices[columnIndex] as number]
    })
  })
  const standardError = Math.sqrt(Math.max(0, variance))
  // A weight does not change a column's own ratio, except that a column with
  // no weight has no part in this combination.
  const columnZ = (index: number | null, testValue: number | null, weight: number) => {
    const columnVariance = index === null ? 0 : covariance[index][index]
    return testValue !== null && weight > 0 && columnVariance > 0
      ? testValue / Math.sqrt(columnVariance)
      : null
  }
  return {
    effect: value,
    testEffect: testValue,
    standardError,
    pValue:
      standardError > 0
        ? contrastPValue(model, {
            contrast: testValue / standardError,
            sameDay: columnZ(
              effect.sameDayIndex,
              effect.sameDayTestEffect ?? effect.sameDayEffect,
              weights.sameDay
            ),
            nextDay: columnZ(
              effect.nextDayIndex,
              effect.nextDayTestEffect ?? effect.nextDayEffect,
              weights.nextDay
            )
          }, {
            tagged: effect.daysWithTag,
            weakest: effect.steadyStateSupport?.tagged ?? 0
          })
        : null
  }
}

// Guarded variant of the combined same-day prediction for a tag selection:
// every selected tag must carry a medium+ same-day coefficient, otherwise
// the sum would predict a different combination than the one selected.
// Unidentifiable coefficients are always low, so they never qualify.
export function combinedGuardedSameDayEffect(
  model: TagEffectsModel | null,
  tags: string[]
): number | null {
  return combinedGuardedSameDayEffectWithSe(model, tags)?.effect ?? null
}

export function combinedGuardedSameDayEffectWithSe(
  model: TagEffectsModel | null,
  tags: string[]
): { effect: number; testEffect: number; standardError: number | null } | null {
  if (model === null || tags.length === 0) return null
  let sum = 0
  let testSum = 0
  const indices: Array<number | null> = []
  for (const tag of tags) {
    const effect = model.effects.get(tag)
    if (
      effect?.sameDayEffect == null ||
      !effect.sameDayIdentifiable ||
      !meetsMediumConfidence(effect.sameDayConfidence)
    ) {
      return null
    }
    sum += effect.sameDayEffect
    testSum += effect.sameDayTestEffect ?? effect.sameDayEffect
    indices.push(effect.sameDayIndex)
  }
  return {
    effect: sum,
    testEffect: testSum,
    standardError: sumStandardError(model.covariance, indices)
  }
}

// Support for a tag selection under the per-tag count policy: the smallest
// tagged count AND the smallest comparison count across the selected tags,
// each from that tag's own model sample. Both sides gate a badge, so one
// tag's thin comparison side must not be hidden behind another tag's
// thin tagged side. Null when the model is absent or any selected tag never
// earned a modeled row.
export function weakestTagSupport(
  model: TagEffectsModel | null,
  tags: string[]
): { taggedCount: number; untaggedCount: number } | null {
  if (model === null || tags.length === 0) return null
  let taggedCount = Number.POSITIVE_INFINITY
  let untaggedCount = Number.POSITIVE_INFINITY
  for (const tag of tags) {
    const effect = model.effects.get(tag)
    if (effect == null || effect.daysWithTag <= 0) return null
    taggedCount = Math.min(taggedCount, effect.daysWithTag)
    untaggedCount = Math.min(untaggedCount, model.modeledDays - effect.daysWithTag)
  }
  return { taggedCount, untaggedCount }
}

// Labels of the design columns most correlated with column `index`, used to
// explain an unidentifiable coefficient. When no single column stands out,
// the overlap comes from a combination of them.
function strongCorrelates(rows: number[][], index: number, labels: string[]) {
  const n = rows.length
  const columnStats = (column: number) => {
    let mean = 0
    for (let i = 0; i < n; i += 1) mean += rows[i][column]
    mean /= n
    let variance = 0
    for (let i = 0; i < n; i += 1) variance += (rows[i][column] - mean) ** 2
    return { mean, variance }
  }
  const target = columnStats(index)
  if (target.variance === 0) return []
  const names = new Set<string>()
  for (let other = 0; other < labels.length; other += 1) {
    if (other === index) continue
    const stats = columnStats(other)
    if (stats.variance === 0) continue
    let covariance = 0
    for (let i = 0; i < n; i += 1) {
      covariance += (rows[i][index] - target.mean) * (rows[i][other] - stats.mean)
    }
    const correlation = covariance / Math.sqrt(target.variance * stats.variance)
    if (Math.abs(correlation) >= CONFOUNDER_CORRELATION) names.add(labels[other])
  }
  return names.size > 0
    ? Array.from(names)
    : ["a combination of other tags and the weekday, season, and trend"]
}

// Var(sum of coefficients) is the sum of every entry of their covariance
// submatrix, off-diagonal terms included. Null when the covariance is
// missing or a component has no column to look up, since a partial answer
// would understate the uncertainty.
function sumStandardError(
  covariance: number[][] | null,
  indices: Array<number | null>
) {
  if (covariance === null || indices.length === 0) return null
  const columns: number[] = []
  for (const index of indices) {
    if (index === null || covariance[index] === undefined) return null
    columns.push(index)
  }
  let variance = 0
  for (const row of columns) {
    for (const column of columns) {
      variance += covariance[row][column]
    }
  }
  // Rounding noise can push a near-zero variance slightly negative.
  return Math.sqrt(Math.max(0, variance))
}

// Returns the memoized model without computing: the result (possibly null,
// when the data is below the model gates) on a cache hit, undefined on a
// miss. Lets the view skip its deferred "computing" state on remounts.
export function peekTagEffects(
  metrics: DailyMetricRow[],
  tags: TagEntryRow[],
  metric: AdjustedEffectMetric
): TagEffectsModel | null | undefined {
  const cached = memo.get(metric)
  if (cached && cached.metrics === metrics && cached.tags === tags) {
    return cached.result
  }
  return undefined
}
