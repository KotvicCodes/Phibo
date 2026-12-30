export type OuraScope =
  | "daily"
  | "email"
  | "heart_health"
  | "heartrate"
  | "personal"
  | "session"
  | "spo2"
  | "tag"
  | "workout"

// One row holds the Oura connection. "user_token" rows are personal access
// tokens saved by earlier versions; Oura stopped accepting those in
// December 2025, so only "oauth" rows count as connected. An OAuth row keeps
// the user's own Oura application credentials beside the tokens, so an
// expired access token can be renewed without asking again.
export interface AuthTokenRow {
  id: "oura"
  accessToken: string
  clientId?: string
  clientSecret?: string
  expiresAt: string | null
  lastSyncedAt?: string | null
  lastValidatedAt?: string | null
  refreshToken?: string | null
  scopes: OuraScope[]
  source?: "oauth" | "user_token"
  tokenType: "bearer"
  updatedAt: string
}

export interface DailyMetricRow {
  activeCalories?: number | null
  activityContributorMeetDailyTargets?: number | null
  activityContributorMoveEveryHour?: number | null
  activityContributorRecoveryTime?: number | null
  activityContributorStayActive?: number | null
  activityContributorTrainingFrequency?: number | null
  activityContributorTrainingVolume?: number | null
  date: string
  sleepScore: number | null
  readinessScore: number | null
  activityScore: number | null
  averageBreath?: number | null
  averageHeartRate?: number | null
  hrvBalance: number | null
  averageHrv: number | null
  averageMetMinutes?: number | null
  awakeMinutes?: number | null
  // Derived at load time from bedtimeStart/bedtimeEnd, not stored.
  bedtimeStartHour?: number | null
  bedtimeEndHour?: number | null
  breathingDisturbanceIndex?: number | null
  cardiovascularAge?: number | null
  pulseWaveVelocity?: number | null
  recoveryHighMinutes?: number | null
  resilienceContributorDaytimeRecovery?: number | null
  resilienceContributorSleepRecovery?: number | null
  resilienceContributorStress?: number | null
  resilienceLevelScore?: number | null
  spo2AveragePercentage?: number | null
  stressHighMinutes?: number | null
  vo2Max?: number | null
  workoutCalories?: number | null
  workoutCount?: number | null
  workoutMinutes?: number | null
  equivalentWalkingDistance?: number | null
  highActivityMetMinutes?: number | null
  highActivityMinutes?: number | null
  lightSleepMinutes?: number | null
  lowActivityMinutes?: number | null
  mediumActivityMetMinutes?: number | null
  mediumActivityMinutes?: number | null
  nonWearMinutes?: number | null
  readinessContributorActivityBalance?: number | null
  readinessContributorBodyTemperature?: number | null
  readinessContributorHrvBalance?: number | null
  readinessContributorPreviousDayActivity?: number | null
  readinessContributorPreviousNight?: number | null
  readinessContributorRecoveryIndex?: number | null
  readinessContributorRestingHeartRate?: number | null
  readinessContributorSleepBalance?: number | null
  readinessScoreDelta?: number | null
  restingMinutes?: number | null
  restingHeartRate: number | null
  restlessPeriods?: number | null
  sedentaryMinutes?: number | null
  sleepContributorDeepSleep?: number | null
  sleepContributorEfficiency?: number | null
  sleepContributorLatency?: number | null
  sleepContributorRemSleep?: number | null
  sleepContributorRestfulness?: number | null
  sleepContributorTiming?: number | null
  sleepContributorTotalSleep?: number | null
  sleepEfficiency: number | null
  sleepLatencyMinutes: number | null
  sleepScoreDelta?: number | null
  steps?: number | null
  targetCalories?: number | null
  timeInBedMinutes?: number | null
  totalCalories?: number | null
  deepSleepMinutes: number | null
  remSleepMinutes: number | null
  totalSleepMinutes: number | null
  bedtimeStart: string | null
  bedtimeEnd: string | null
  sourceUpdatedAt: string | null
  syncedAt: string
}

export interface TagEntryRow {
  id: string
  date: string
  tag: string
  comment: string | null
  source?: "oura" | "user"
  sourceUpdatedAt: string | null
  syncedAt: string
  // Fields the user changed in Phibo (a tag rename or a day note edit). A
  // re-import or sync keeps these local values instead of the source's.
  // Unindexed, so no schema version bump is needed.
  localEdits?: TagLocalEdits
}

export interface TagLocalEdits {
  comment?: true
  tag?: true
}

export interface DeletedTagIdRow {
  id: string
  deletedAt: string
  // Snapshot of the deleted row so an accidental deletion can be restored
  // from the UI. Unindexed, so no schema version bump is needed.
  entry?: TagEntryRow
}

export interface ImportRunRow {
  id: string
  startedAt: string
  finishedAt: string | null
  status: "running" | "success" | "error"
  source?: "api_sync" | "file_import"
  startDate: string
  endDate: string
  recordsSynced: number
  errorMessage: string | null
}
