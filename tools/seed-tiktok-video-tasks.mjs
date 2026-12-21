import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import admin from "firebase-admin";

const OWNER_ID = "A6ZXANrkB1NEyWk7acRh5IkBMYi1";
const DOCX_PATH = process.argv[2] || "C:\\Users\\ADMIN\\Downloads\\TikTok_Links.docx";
const COST_PER_LEAD = 50;
const EARNER_PRICE = 30;
const TARGET_LEADS = 1000;
const SEED_BATCH = "tiktok-video-links-2026-12-18";

function loadEnv() {
  for (const line of fs.readFileSync(path.resolve(".env"), "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
  }
}

function paragraphs(filePath) {
  const command = `Add-Type -AssemblyName System.IO.Compression.FileSystem;$zip=[IO.Compression.ZipFile]::OpenRead($env:DOCX_PATH);$entry=$zip.GetEntry('word/document.xml');$reader=[IO.StreamReader]::new($entry.Open());$xml=[xml]$reader.ReadToEnd();$reader.Dispose();$zip.Dispose();$ns=New-Object Xml.XmlNamespaceManager -ArgumentList $xml.NameTable;$ns.AddNamespace('w','http://schemas.openxmlformats.org/wordprocessingml/2006/main');@($xml.SelectNodes('//w:p',$ns)|ForEach-Object{($_.SelectNodes('.//w:t',$ns)|ForEach-Object{$_.'#text'}) -join ''}|Where-Object{$_})|ConvertTo-Json -Compress`;
  const result = execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { env: { ...process.env, DOCX_PATH: filePath }, encoding: "utf8" });
  const parsed = JSON.parse(result);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function linksFromDocx(filePath) {
  const links = [];
  for (const paragraph of paragraphs(filePath)) {
    const matches = String(paragraph).match(/https?:\/\/[^\s<]+/gi) || [];
    for (const url of matches) links.push(url.replace(/[),.;]+$/, ""));
  }
  return [...new Set(links)];
}

function parseServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_KEY is missing from .env");
  return JSON.parse(raw);
}

async function main() {
  loadEnv();
  if (!fs.existsSync(DOCX_PATH)) throw new Error(`Document not found: ${DOCX_PATH}`);
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(parseServiceAccount()) });
  const db = admin.firestore();
  const ownerSnap = await db.collection("advertisers").doc(OWNER_ID).get();
  if (!ownerSnap.exists) throw new Error(`Advertiser ${OWNER_ID} was not found`);
  const owner = ownerSnap.data() || {};
  const advertiserName = String(owner.fullName || owner.businessName || owner.name || owner.companyName || owner.email || OWNER_ID);
  const links = linksFromDocx(DOCX_PATH);
  if (!links.length) throw new Error("No links were found in the document");
  const existing = await db.collection("campaigns").where("ownerId", "==", OWNER_ID).where("seedBatch", "==", SEED_BATCH).get();
  if (!existing.empty) throw new Error(`Seed batch already exists with ${existing.size} tasks; refusing to duplicate it.`);

  const batch = db.batch();
  for (const url of links) {
    const ref = db.collection("campaigns").doc();
    batch.set(ref, {
      ownerId: OWNER_ID, ownerType: "advertiser", advertiserName,
      title: "TikTok video: follow, watch and share task",
      category: "TikTok video: follow, watch and share",
      description: `Watch the TikTok video carefully, follow the account, and share the video using TikTok's normal share option. Open the video here: ${url}\n\nProof required: upload clear screenshots showing that you followed the account, watched the video, and shared it. All three proofs are required for approval.`,
      externalLink: url, mediaUrl: "", bannerUrl: "/icons/tiktok-share.svg",
      baseCostPerLead: COST_PER_LEAD, costPerLead: COST_PER_LEAD, earnerPrice: EARNER_PRICE,
      budget: TARGET_LEADS * COST_PER_LEAD, originalBudget: TARGET_LEADS * COST_PER_LEAD,
      reservedBudget: 0, estimatedLeads: TARGET_LEADS, status: "Active", priorityEnabled: false, priorityMultiplier: 1,
      seededTask: true, seedBatch: SEED_BATCH, seededWithoutWalletDeduction: true,
      requiredProofCount: 3, proofRequirements: ["Follow screenshot", "Watch screenshot", "Share screenshot"],
      participationProofSampleUrls: [], createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();
  console.log(`Created ${links.length} TikTok tasks for ${OWNER_ID} at ₦${COST_PER_LEAD} cost and ₦${EARNER_PRICE} earner payout, without wallet deduction.`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
