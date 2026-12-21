import { NextResponse } from "next/server"
import { initFirebaseAdmin } from "@/lib/firebaseAdmin"
import { requireAdminSession } from "@/lib/admin-session"

export async function GET() {
  try {
    await requireAdminSession()
    const { dbAdmin } = await initFirebaseAdmin()
    if (!dbAdmin) return NextResponse.json({ success: false, message: "Firebase unavailable" }, { status: 500 })
    const snap = await dbAdmin.collection("withdrawalProofs").orderBy("createdAt", "desc").limit(200).get()
    return NextResponse.json({ success: true, proofs: snap.docs.map((item) => ({ id: item.id, ...(item.data() as Record<string, unknown>) })) })
  } catch (error) {
    console.error("[admin][withdrawal-proofs][GET]", error)
    return NextResponse.json({ success: false, message: "Failed to load withdrawal proofs" }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    await requireAdminSession()
    const { admin, dbAdmin } = await initFirebaseAdmin()
    if (!admin || !dbAdmin) return NextResponse.json({ success: false, message: "Firebase unavailable" }, { status: 500 })
    const form = await request.formData()
    const files = form.getAll("proof").filter((value): value is File => value instanceof File)
    const title = String(form.get("title") || "Withdrawal proof").trim()
    if (!files.length || files.some((file) => !file.type.startsWith("image/"))) return NextResponse.json({ success: false, message: "Please upload one or more image proofs" }, { status: 400 })
    const bucketName = process.env.FIREBASE_STORAGE_BUCKET || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET
    if (!bucketName) return NextResponse.json({ success: false, message: "Storage bucket is not configured" }, { status: 500 })
    const bucket = admin.storage().bucket(bucketName)
    const now = admin.firestore.FieldValue.serverTimestamp()
    const uploaded: Array<{ id: string; title: string; imageUrl: string; storagePath: string }> = []
    for (const file of files) {
      const proofRef = dbAdmin.collection("withdrawalProofs").doc()
      const extension = file.name.split(".").pop() || "jpg"
      const storagePath = `withdrawalProofs/${proofRef.id}/proof.${extension}`
      const bucketFile = bucket.file(storagePath)
      await bucketFile.save(Buffer.from(await file.arrayBuffer()), { metadata: { contentType: file.type, cacheControl: "public,max-age=3600" } })
      const [imageUrl] = await bucketFile.getSignedUrl({ action: "read", expires: "03-01-2035" })
      uploaded.push({ id: proofRef.id, title, imageUrl, storagePath })
    }
    const batch = dbAdmin.batch()
    for (const proof of uploaded) batch.set(dbAdmin.collection("withdrawalProofs").doc(proof.id), { ...proof, createdAt: now, updatedAt: now })
    await batch.commit()
    return NextResponse.json({ success: true, uploaded: uploaded.length })
  } catch (error) {
    console.error("[admin][withdrawal-proofs][POST]", error)
    return NextResponse.json({ success: false, message: "Failed to upload withdrawal proof" }, { status: 500 })
  }
}
