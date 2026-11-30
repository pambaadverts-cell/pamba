import type { Firestore } from "firebase-admin/firestore"
import type { FirebaseAdminCompat } from "@/lib/firebase-admin-compat"

export const TASK_LIMIT_UPGRADE_OPTIONS = [
  { limit: 10, totalUpgradeAmount: 2000 },
  { limit: 15, totalUpgradeAmount: 4000 },
  { limit: 20, totalUpgradeAmount: 6000 },
] as const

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
