import fs from "node:fs";
import admin from "firebase-admin";

const SEED_BATCH = "whatsapp-video-links-2026-11-24";
const COST_PER_LEAD = 50;
const TARGET_LEADS = 1000;

function loadEnv() {
  for (const line of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
    }
  }
}

async function main() {
  loadEnv();
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_KEY is missing from .env");
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  const db = admin.firestore();
  const campaigns = await db.collection("campaigns").where("seedBatch", "==", SEED_BATCH).get();
  if (campaigns.size !== 223) throw new Error(`Expected 223 seeded tasks, found ${campaigns.size}`);

  const batch = db.batch();
  let submissions = 0;
  let verified = 0;
  for (const campaign of campaigns.docs) {
    const related = await db.collection("earnerSubmissions").where("campaignId", "==", campaign.id).get();
    submissions += related.size;
    verified += related.docs.filter((doc) => ["verified", "completed", "paid"].includes(String(doc.data().status || "").toLowerCase())).length;
    for (const submission of related.docs) {
      batch.update(submission.ref, { earnerPrice: 30, reservedAmount: COST_PER_LEAD });
    }
    batch.update(campaign.ref, {
      baseCostPerLead: COST_PER_LEAD,
      costPerLead: COST_PER_LEAD,
      earnerPrice: 30,
      budget: Math.max(0, TARGET_LEADS - related.size) * COST_PER_LEAD,
      originalBudget: TARGET_LEADS * COST_PER_LEAD,
      reservedBudget: related.size * COST_PER_LEAD,
      estimatedLeads: TARGET_LEADS,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  if (verified > 0) {
    throw new Error(`Found ${verified} already-paid submissions. No changes were written so paid balances can be reconciled first.`);
  }
  await batch.commit();
  console.log(`Repriced ${campaigns.size} tasks to ₦${COST_PER_LEAD} with ${TARGET_LEADS} leads each. Updated ${submissions} submissions.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
