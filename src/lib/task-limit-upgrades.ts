import type { Firestore } from "firebase-admin/firestore"
import type { FirebaseAdminCompat } from "@/lib/firebase-admin-compat"

export const TASK_LIMIT_UPGRADE_OPTIONS = [
  { limit: 10, totalUpgradeAmount: 2000 },
  { limit: 15, totalUpgradeAmount: 4000 },
  { limit: 20, totalUpgradeAmount: 6000 },
] as const

export const DEFAULT_DAILY_TASK_LIMIT = 5
export const MAX_DAILY_TASK_LIMIT = 20

export function getEffectiveDailyTaskLimit(user: Record<string, unknown> | null | undefined) {
  const raw = Number(user?.dailyTaskLimit ?? user?.taskLimit ?? DEFAULT_DAILY_TASK_LIMIT)
  return Math.min(MAX_DAILY_TASK_LIMIT, Math.max(DEFAULT_DAILY_TASK_LIMIT, Number.isFinite(raw) ? raw : DEFAULT_DAILY_TASK_LIMIT))
}

export function getAfricaLagosDayStart(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return new Date(`${values.year}-${values.month}-${values.day}T00:00:00+01:00`)
}

export function getTaskWindowStart(user: Record<string, unknown> | null | undefined, date = new Date()) {
  const dayStart = getAfricaLagosDayStart(date).getTime()
  const resetAt = getCreatedAtMs(user?.dailyTaskLimitResetAt)
  return new Date(Math.max(dayStart, resetAt || 0))
}

export function getCreatedAtMs(value: unknown) {
  if (!value) return 0
  if (value instanceof Date) return value.getTime()
  if (typeof value === "object" && value !== null) {
    const candidate = value as { toDate?: () => Date; seconds?: number }
    if (typeof candidate.toDate === "function") return candidate.toDate().getTime()
    if (typeof candidate.seconds === "number") return candidate.seconds * 1000
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

export function getTaskLimitUpgradeAmount(currentLimit: number, targetLimit: number, recordedAmount = 0) {
  const currentPaid = recordedAmount > 0 ? recordedAmount : Math.max(0, (currentLimit - 5) / 5) * 2000
  const targetPaid = Math.max(0, (targetLimit - 5) / 5) * 2000
  return Math.max(0, targetPaid - currentPaid)
}

export async function completeTaskLimitUpgrade(
  db: Firestore,
  admin: FirebaseAdminCompat,
  attemptId: string,
) {
  const attemptRef = db.collection("taskLimitUpgradeAttempts").doc(attemptId)
  let completed = false
  await db.runTransaction(async (transaction) => {
    const attemptSnap = await transaction.get(attemptRef)
    if (!attemptSnap.exists) throw new Error("Upgrade payment reference not found")
    const attempt = attemptSnap.data() || {}
    if (String(attempt.status || "") === "completed") return

    const userId = String(attempt.userId || "")
    const targetLimit = Number(attempt.targetLimit || 0)
    const amount = Number(attempt.amount || 0)
    if (!userId || ![10, 15, 20].includes(targetLimit) || amount <= 0) {
      throw new Error("Invalid task limit upgrade")
    }

    const userRef = db.collection("earners").doc(userId)
    const userSnap = await transaction.get(userRef)
    if (!userSnap.exists) throw new Error("Earner profile not found")
    const user = userSnap.data() || {}
    const currentLimit = Math.max(5, Number(user.dailyTaskLimit || user.taskLimit || 5))
    const currentUpgradeAmount = Number(user.taskLimitUpgradeAmount || 0)
    const requiredAmount = getTaskLimitUpgradeAmount(currentLimit, targetLimit, currentUpgradeAmount)
    if (targetLimit <= currentLimit || requiredAmount !== amount) {
      throw new Error("This task limit upgrade is no longer valid")
    }

    transaction.update(userRef, {
      dailyTaskLimit: targetLimit,
      taskLimit: targetLimit,
      taskLimitUpgradeAmount: currentUpgradeAmount + amount,
      taskLimitPaymentStatus: "paid",
      taskLimitUpgradedAt: admin.firestore.FieldValue.serverTimestamp(),
    })
    transaction.set(db.collection("earnerTransactions").doc(), {
      userId,
      type: "task_limit_upgrade",
      amount: -amount,
      status: "completed",
      targetDailyTaskLimit: targetLimit,
      paymentReference: attempt.reference || null,
      note: `Upgrade to ${targetLimit} tasks daily`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    })
    transaction.update(attemptRef, {
      status: "completed",
      completedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    })
    completed = true
  })
  return { completed }
}
