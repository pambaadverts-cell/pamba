import { NextResponse } from "next/server"
import { initFirebaseAdmin } from "@/lib/firebaseAdmin"
import { confirmMonnifyPaymentWithRetries, isMonnifyImmediateSuccessResponse } from "@/lib/monnify-confirmation"
import { extractMonnifyReferenceCandidates } from "@/lib/paymentProcessing"
import { completeTaskLimitUpgrade, getTaskLimitUpgradeAmount } from "@/lib/task-limit-upgrades"

export async function POST(req: Request) {
  try {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "")
    if (!token) return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 })
    const body = await req.json()
    const { admin, dbAdmin } = await initFirebaseAdmin()
    if (!admin || !dbAdmin) return NextResponse.json({ success: false, message: "Server admin unavailable" }, { status: 500 })
    const userId = (await admin.auth().verifyIdToken(token)).uid
    const userRef = dbAdmin.collection("earners").doc(userId)
    const userSnap = await userRef.get()
    if (!userSnap.exists) return NextResponse.json({ success: false, message: "Earner profile not found" }, { status: 404 })
    const user = userSnap.data() || {}
    const currentLimit = Math.max(5, Number(user.dailyTaskLimit || user.taskLimit || 5))

    if (body?.action === "register") {
      const targetLimit = Number(body.targetLimit)
      if (![10, 15, 20].includes(targetLimit) || targetLimit <= currentLimit) {
        return NextResponse.json({ success: false, message: "Choose a higher daily task limit" }, { status: 400 })
      }
      const amount = getTaskLimitUpgradeAmount(currentLimit, targetLimit, Number(user.taskLimitUpgradeAmount || 0))
      const reference = String(body.reference || "")
      if (!reference || amount <= 0) return NextResponse.json({ success: false, message: "Missing upgrade payment details" }, { status: 400 })
      const attemptRef = dbAdmin.collection("taskLimitUpgradeAttempts").doc()
      await attemptRef.set({
        userId,
        reference,
        references: [reference],
        targetLimit,
        amount,
        status: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })
      return NextResponse.json({ success: true, attemptId: attemptRef.id, amount })
    }

    const reference = String(body?.reference || "")
    if (!reference) return NextResponse.json({ success: false, message: "Missing payment reference" }, { status: 400 })
    const candidates = extractMonnifyReferenceCandidates(reference, body?.monnifyResponse || null)
    const immediate = Boolean(body?.monnifyResponse) && isMonnifyImmediateSuccessResponse(body.monnifyResponse)
    const confirmation = immediate ? null : await confirmMonnifyPaymentWithRetries(reference, candidates)
    if (!immediate && !confirmation?.confirmed) {
      return NextResponse.json({ success: true, completed: false, pendingConfirmation: true, message: "Payment received. Awaiting Monnify confirmation." })
    }
    const attempts = await dbAdmin.collection("taskLimitUpgradeAttempts").where("userId", "==", userId).limit(25).get()
    const attempt = attempts.docs.find((doc) => {
      const data = doc.data()
      if (String(data.status || "") !== "pending") return false
      return [String(data.reference || ""), ...(Array.isArray(data.references) ? data.references : [])].some((value) => candidates.includes(String(value)) || String(value) === reference)
    })
    if (!attempt) return NextResponse.json({ success: false, message: "Upgrade payment reference not found" }, { status: 404 })
    await completeTaskLimitUpgrade(dbAdmin as import("firebase-admin").firestore.Firestore, admin, attempt.id)
    return NextResponse.json({ success: true, completed: true, message: "Daily task limit upgraded successfully" })
  } catch (error) {
    console.error("[task-limit-upgrade] error", error)
    return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "Upgrade payment failed" }, { status: 500 })
  }
}
