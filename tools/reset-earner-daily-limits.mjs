import fs from "node:fs";
import admin from "firebase-admin";

for (const line of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
  const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
}
const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_KEY is missing from .env");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
const db = admin.firestore();
const snap = await db.collection("earners").get();
let batch = db.batch();
let count = 0;
for (const doc of snap.docs) {
  batch.set(doc.ref, { dailyTaskLimitResetAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
  count++;
  if (count % 400 === 0) { await batch.commit(); batch = db.batch(); }
}
if (count % 400) await batch.commit();
console.log(`Reset daily task windows for ${count} earners without deleting submission history.`);
