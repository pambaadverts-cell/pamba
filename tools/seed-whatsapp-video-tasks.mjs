import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import admin from "firebase-admin";

const OWNER_ID = "A6ZXANrkB1NEyWk7acRh5IkBMYi1";
const DOCX_PATH = process.argv[2] || "C:\\Users\\ADMIN\\Downloads\\whatsapp_links_by_platform.docx";
const COST_PER_LEAD = 50;
const TARGET_LEADS = 1000;

function loadEnv() {
  const envPath = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, "");
    }
  }
}

function getParagraphsFromDocx(filePath) {
  const command = `
    Add-Type -AssemblyName System.IO.Compression.FileSystem;
    $zip = [IO.Compression.ZipFile]::OpenRead($env:DOCX_PATH);
    $entry = $zip.GetEntry('word/document.xml');
    $reader = [IO.StreamReader]::new($entry.Open());
    $document = [xml]$reader.ReadToEnd();
    $reader.Dispose(); $zip.Dispose();
    $ns = New-Object Xml.XmlNamespaceManager($document.NameTable);
    $ns.AddNamespace('w','http://schemas.openxmlformats.org/wordprocessingml/2006/main');
    $paragraphs = @($document.SelectNodes('//w:p', $ns) | ForEach-Object {
      $text = ($_.SelectNodes('.//w:t', $ns) | ForEach-Object { $_.'#text' }) -join '';
      if ($text) { $text }
    });
    $paragraphs | ConvertTo-Json -Compress;
  `;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-Command", command], {
    env: { ...process.env, DOCX_PATH: filePath },
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function parseLinks(paragraphs) {
  let platform = "";
  const links = [];
  for (const paragraph of paragraphs) {
    const heading = paragraph.match(/^(YouTube|Facebook|TikTok|Instagram)\s+\(/i);
    if (heading) {
      platform = heading[1].toLowerCase();
      continue;
    }
    if (!/^https?:\/\//i.test(paragraph)) continue;
    // The supplied document declares one link per paragraph and 223 total.
    // A few exported lines contain a duplicated/concatenated URL; keep the
    // first URL in that paragraph so the documented 223-task batch is kept.
    const match = paragraph.match(/https?:\/\/.*?(?=https?:\/\/|\s+\[|$)/i);
    const url = match?.[0]?.trim();
    if (url) links.push({ platform, url });
  }
  return links;
}

function categoryFor(platform) {
  const label = platform === "youtube" ? "YouTube" : platform[0].toUpperCase() + platform.slice(1);
  return `${label} video: like, comment and share`;
}

function bannerFor(platform) {
  const icon = {
    youtube: "youtube-subscribe.svg",
    facebook: "facebook-share.svg",
    tiktok: "tiktok-share.svg",
    instagram: "instagram-share.svg",
  }[platform];
  return icon ? `/icons/${icon}` : "/placeholders/default.jpg";
}

function taskDescription(platform, url) {
  const label = platform[0].toUpperCase() + platform.slice(1);
  return [
    `Watch the ${label} video carefully, then complete all three actions below:`,
    "1. Like the video.",
    "2. Leave a genuine, relevant comment.",
    "3. Share the video using the platform's normal share option.",
    `Open the video here: ${url}`,
    "Proof required: upload three clear screenshots, one showing that you liked the video, one showing your comment, and one showing that you shared it. All three proofs are required for approval.",
  ].join("\n");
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
  const links = parseLinks(getParagraphsFromDocx(DOCX_PATH));
  if (links.length !== 223) {
    throw new Error(`Expected 223 links from the document, found ${links.length}. No tasks were created.`);
  }

  const existing = await db.collection("campaigns")
    .where("ownerId", "==", OWNER_ID)
    .where("seedBatch", "==", "whatsapp-video-links-2026-11-24")
    .get();
  if (!existing.empty) {
    const repairBatch = db.batch();
    for (const task of existing.docs) {
      const category = String(task.data().category || "");
      const platform = category.split(" ")[0].toLowerCase();
      repairBatch.update(task.ref, { bannerUrl: bannerFor(platform) });
    }
    await repairBatch.commit();
    console.log(`Seed batch already exists with ${existing.size} tasks; repaired platform thumbnails without changing wallets.`);
    return;
  }

  const batch = db.batch();
  for (const { platform, url } of links) {
    const ref = db.collection("campaigns").doc();
    const category = categoryFor(platform);
    batch.set(ref, {
      ownerId: OWNER_ID,
      ownerType: "advertiser",
      advertiserName,
      title: `${category} task`,
      category,
      description: taskDescription(platform, url),
      externalLink: url,
      mediaUrl: "",
      bannerUrl: bannerFor(platform),
      baseCostPerLead: COST_PER_LEAD,
      costPerLead: COST_PER_LEAD,
      earnerPrice: Math.round(COST_PER_LEAD * 0.6),
      budget: TARGET_LEADS * COST_PER_LEAD,
      originalBudget: TARGET_LEADS * COST_PER_LEAD,
      reservedBudget: 0,
      estimatedLeads: TARGET_LEADS,
      status: "Active",
      priorityEnabled: false,
      priorityMultiplier: 1,
      seededTask: true,
      seedBatch: "whatsapp-video-links-2026-11-24",
      seededWithoutWalletDeduction: true,
      requiredProofCount: 3,
      proofRequirements: ["Like screenshot", "Comment screenshot", "Share screenshot"],
      participationProofSampleUrls: [],
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();
  console.log(`Created ${links.length} seeded tasks for ${OWNER_ID} without changing the advertiser wallet.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
