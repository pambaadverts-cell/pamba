"use client";

import React, { useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import { auth, db, storage } from "@/lib/firebase";
import {
  doc,
  getDoc,
  getDocs,
  collection,
  query,
  where,
  limit,
} from "firebase/firestore";
import { ref, getDownloadURL, uploadBytesResumable } from "firebase/storage";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ArrowLeft } from "lucide-react";
import toast from "react-hot-toast";
import { PageLoader } from "@/components/ui/loader";
import Image from "next/image";
import { getCampaignProofSampleUrls } from "@/lib/proofs";
import { normalizeExternalLink } from "@/lib/external-link";
import { computeEarnerPayout } from "@/lib/task-pricing";

type Campaign = {
  id: string;
  title?: string;
  category?: string;
  description?: string;
  bannerUrl?: string;
  costPerLead?: number;
  budget?: number;
  reward?: number;
  externalLink?: string;
  videoUrl?: string;
  mediaUrl?: string; // Single media URL
  mediaUrls?: string[]; // Legacy: multiple media URLs
  productImages?: string[]; // Product images for "Share my Product" category
  participationProofSampleUrl?: string;
  participationProofSampleUrls?: string[];
  status?: string;
  dailyLimit?: number;
  locationRequirements?: string;
  ageRequirements?: string;
  goal?: string;
  advertiserName?: string;
  ownerId?: string;
  requiredProofCount?: number;
};

// Firestore document payload for campaigns (no id)
type CampaignData = Omit<Campaign, "id">;

// Minimal shape of an earner document used in this file
type EarnerData = {
  status?: string;
  strikeCount?: number;
  activated?: boolean;
};

const MAX_PROOF_FILE_SIZE_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_PROOF_SIZE_BYTES = 40 * 1024 * 1024;
const PROOF_UPLOAD_TIMEOUT_MS = 3 * 60 * 1000;
const SUBMISSION_REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
const SLOW_NETWORK_WARNING_MS = 60 * 1000;
const DAILY_EARNER_TASK_LIMIT = 5;

const formatBytes = (bytes: number) => {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
};

export default function CampaignDetailPage() {
  const router = useRouter();
  const path = usePathname();
  const id = (path ?? "").split("/").pop() || "";

  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [loading, setLoading] = useState(true);
  const [earnerActivated, setEarnerActivated] = useState(true);

  // participation fields
  const [note, setNote] = useState("");
  const [socialHandle, setSocialHandle] = useState("");
  const [proofSlots, setProofSlots] = useState<Array<File | null>>([null]);
  const [submitting, setSubmitting] = useState(false);
  const [submissionPhase, setSubmissionPhase] = useState<"idle" | "uploading" | "submitting">("idle");
  const [slowNetworkNotice, setSlowNetworkNotice] = useState<string | null>(null);

  // Helper function to validate data sync
  const validateDataSync = async (userId: string, campaignId: string) => {
    const campaignRef = doc(db, "campaigns", campaignId);
    const earnerRef = doc(db, "earners", userId);
    const [campaignSnap, earnerSnap] = await Promise.all([
      getDoc(campaignRef),
      getDoc(earnerRef),
    ]);

    if (!campaignSnap.exists() || !earnerSnap.exists()) {
      return false;
    }

    const campaignData = campaignSnap.data() as CampaignData;
    const earnerData = earnerSnap.data() as EarnerData;
    if (!earnerData?.activated) {
      return false;
    }

    // Check if campaign is active and has budget
    if (campaignData?.status !== "Active" || (campaignData?.budget || 0) < (campaignData?.costPerLead || 0)) {
      return false;
    }

    // Check daily limits
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    // First check if user has submitted this campaign at all
    // Avoid composite-index queries by querying by userId only and filtering client-side
    const userSubmissionsQuery = query(
      collection(db, "earnerSubmissions"),
      where("userId", "==", userId),
      limit(250)
    );
    const userSubmissionsSnap = await getDocs(userSubmissionsQuery);
    const hasSubmittedForCampaign = userSubmissionsSnap.docs.some((d) => {
      const dd = d.data() as unknown
      const campaignField = (dd as { campaignId?: unknown }).campaignId
      return String(campaignField ?? '') === String(campaignId)
    })
    if (hasSubmittedForCampaign) {
      // User has already submitted this campaign
      return false;
    }

    // Then check daily limits separately
    // Check daily limits: query by userId and filter createdAt client-side to avoid index requirements
    const dailyByUserQuery = query(collection(db, "earnerSubmissions"), where("userId", "==", userId), limit(250))
    const dailyByUserSnap = await getDocs(dailyByUserQuery)
    const todayTime = today.getTime()
    const submissionsToday = dailyByUserSnap.docs.filter((d) => {
      const dd = d.data() as unknown
      const createdAt = (dd as { createdAt?: unknown }).createdAt
      if (!createdAt) return false
      // createdAt could be Firestore Timestamp, JS Date, or object with seconds
      const maybeWithToDate = createdAt as { toDate?: () => Date }
      if (maybeWithToDate.toDate && typeof maybeWithToDate.toDate === 'function') {
        return maybeWithToDate.toDate().getTime() >= todayTime
      }
      const maybeSeconds = createdAt as { seconds?: number }
      if (maybeSeconds && typeof maybeSeconds.seconds === 'number') {
        return (maybeSeconds.seconds * 1000) >= todayTime
      }
      const parsed = Date.parse(String(createdAt))
      if (!isNaN(parsed)) return parsed >= todayTime
      return false
    }).length
    if (submissionsToday >= DAILY_EARNER_TASK_LIMIT || submissionsToday >= (campaignData?.dailyLimit || Infinity)) {
      return false
    }

    return true;
  };

  useEffect(() => {
    if (!id) return;
    (async () => {
      try {
        const [snap, user] = await Promise.all([
          getDoc(doc(db, "campaigns", id)),
          Promise.resolve(auth.currentUser),
        ]);
        if (!snap.exists()) {
          toast.error("Task not found");
          router.back();
          return;
        }
        const data = snap.data() as Campaign;
        setCampaign({ ...data, id: snap.id });
        setProofSlots(Array.from({ length: Math.max(1, Number(data.requiredProofCount || 1)) }, () => null));
        if (user) {
          const earnerSnap = await getDoc(doc(db, "earners", user.uid));
          if (earnerSnap.exists()) {
            setEarnerActivated(Boolean((earnerSnap.data() as EarnerData).activated));
          }
        }
      } catch (err) {
        console.error(err);
        toast.error("Failed to load task");
      } finally {
        setLoading(false);
      }
    })();
  }, [id, router]);

  useEffect(() => {
    if (!submitting || typeof window === "undefined" || submissionPhase === "idle") return;

    const lockedUrl = window.location.href;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };

    const handlePopState = () => {
      window.history.pushState({ submissionLocked: true }, "", lockedUrl);
      toast.error("Please wait until your submission finishes.");
    };

    const handleAnchorClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      const anchor = target?.closest("a[href]");
      if (!anchor) return;

      event.preventDefault();
      event.stopPropagation();
      toast.error("Please wait until your submission finishes.");
    };

    window.history.pushState({ submissionLocked: true }, "", lockedUrl);
    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("popstate", handlePopState);
    document.addEventListener("click", handleAnchorClick, true);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("popstate", handlePopState);
      document.removeEventListener("click", handleAnchorClick, true);
    };
  }, [submitting, submissionPhase]);

  useEffect(() => {
    if (submissionPhase === "idle") {
      setSlowNetworkNotice(null);
      return;
    }

    setSlowNetworkNotice(null);
    const timeoutId = window.setTimeout(() => {
      setSlowNetworkNotice(
        submissionPhase === "uploading"
          ? "Slow network detected. Please stay on this page while your proof files finish uploading."
          : "Slow network detected. Please stay on this page while your submission is being sent."
      );
    }, SLOW_NETWORK_WARNING_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [submissionPhase]);

  const handleFileSelect = (index: number, selectedFile: File | null) => {
    if (!selectedFile) return;
    setProofSlots((current) =>
      current.map((slot, slotIndex) => (slotIndex === index ? selectedFile : slot))
    );
  };

  const addProofSlot = () => {
    setProofSlots((current) => {
      if (current.length >= 5) return current;
      return [...current, null];
    });
  };

  const uploadProofFile = async (file: File, uid: string) => {
    const storageRef = ref(storage, `earnerSubmissions/${uid}/${Date.now()}-${file.name}`);

    return new Promise<string>((resolve, reject) => {
      const uploadTask = uploadBytesResumable(storageRef, file);
      const timeoutId = window.setTimeout(() => {
        uploadTask.cancel();
        reject(new Error(`Proof upload timed out for ${file.name}. Please try a smaller file or a stronger network.`));
      }, PROOF_UPLOAD_TIMEOUT_MS);

      uploadTask.on(
        "state_changed",
        undefined,
        (error) => {
          window.clearTimeout(timeoutId);
          reject(error);
        },
        async () => {
          window.clearTimeout(timeoutId);

          try {
            const url = await getDownloadURL(uploadTask.snapshot.ref);
            resolve(url);
          } catch (error) {
            reject(error);
          }
        }
      );
    });
  };

  const hashProofFile = async (file: File) => {
    const bytes = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
  };

  const submitParticipation = async () => {
    const user = auth.currentUser;
    if (!user) return toast.error("You must be logged in to participate");
    if (!campaign) return;

    const earnerDoc = await getDoc(doc(db, "earners", user.uid));
    if (!earnerDoc.exists()) return toast.error("Earner profile not found");
    const earnerData = earnerDoc.data() as EarnerData;
    if (String(earnerData.status || "").toLowerCase() === "suspended") {
      toast.error("Your account is suspended. Please contact support for review.");
      return;
    }
    if (!earnerData.activated) {
      toast.error("Please pay your one-time membership fee before performing tasks.");
      router.push("/earner/transactions");
      return;
    }

    console.log("Checking previous submissions...");
    // Check if user has already participated (avoid composite-index queries)
    try {
      const userSubQ = query(collection(db, "earnerSubmissions"), where("userId", "==", user.uid), limit(250))
      const userSubs = await getDocs(userSubQ)
      const already = userSubs.docs.some((d) => {
        const dd = d.data() as Record<string, unknown>
        return String(dd['campaignId'] || '') === String(campaign.id)
      })
      if (already) {
        console.log("Found existing submission")
        toast.error("You have already participated in this task")
        return
      }
    } catch (queryError) {
      console.error("Error checking submissions:", queryError)
      toast.error("Error checking previous submissions")
      return
    }

  // basic validation depending on task type
  // Always require a screenshot for proof
    const files = proofSlots.filter((file): file is File => Boolean(file));

    const requiredProofCount = Math.max(1, Number(campaign.requiredProofCount || 1));
    if (files.length < requiredProofCount) {
      return toast.error(`Please attach all ${requiredProofCount} required proof files`);
    }
    if (files.length > 5) {
      return toast.error("You can upload up to 5 proof files only");
    }
    const oversizeFile = files.find((file) => file.size > MAX_PROOF_FILE_SIZE_BYTES);
    if (oversizeFile) {
      return toast.error(`${oversizeFile.name} is too large. Keep each proof under ${formatBytes(MAX_PROOF_FILE_SIZE_BYTES)}.`);
    }
    const totalProofSize = files.reduce((sum, file) => sum + file.size, 0);
    if (totalProofSize > MAX_TOTAL_PROOF_SIZE_BYTES) {
      return toast.error(`Your total proof size is too large. Keep all proofs under ${formatBytes(MAX_TOTAL_PROOF_SIZE_BYTES)}.`);
    }

  // For social tasks, also require the social handle
    if ([
      "Instagram Follow",
      "Instagram Like", 
      "Instagram Share",
      "Twitter Follow",
      "Twitter Retweet",
      "Facebook Like", 
      "Facebook Share",
      "TikTok Follow",
      "TikTok Like",
      "TikTok Share",
      "YouTube Subscribe",
      "YouTube Like",
      "YouTube Comment"
    ].includes(campaign.category || "")) {
      if (!socialHandle || socialHandle.trim().length < 3) {
        return toast.error("Please provide your social handle for verification");
      }
    }

    setSubmitting(true);
    try {
      // Log current state
      console.log("Starting submission with files:", files.map((proofFile) => proofFile.name));
      
      const isValid = await validateDataSync(user.uid, campaign.id);
      if (!isValid) {
        console.log("Data sync validation failed");
        toast.error("Unable to submit - please check task status and your limits");
        return;
      }

      let proofUrls: string[] = [];
      let proofHashes: string[] = [];
      if (files.length > 0) {
        console.log("Uploading proof files...");
        try {
          setSubmissionPhase("uploading");
          const uploadedProofs = await Promise.all(
            files.map(async (proofFile) => ({
              url: await uploadProofFile(proofFile, user.uid),
              hash: await hashProofFile(proofFile),
            }))
          );
          proofUrls = uploadedProofs.map((item) => item.url);
          proofHashes = uploadedProofs.map((item) => item.hash);
          console.log("Files uploaded successfully:", proofUrls);
        } catch (uploadErr) {
          console.error("File upload error:", uploadErr);
          toast.error("Failed to upload one or more proof files. Please try again.");
          return;
        }
      }

  console.log("Checking task status...");
  const campaignSnap = await getDoc(doc(db, "campaigns", campaign.id));
      if (!campaignSnap.exists()) {
        console.log("Task not found");
        toast.error("Task not found or has been removed");
        return;
      }
      const campaignData = campaignSnap.data() as CampaignData;
      if (campaignData?.status !== "Active") {
        toast.error("This task is no longer active");
        return;
      }
      if ((campaignData?.budget || 0) < (campaignData?.costPerLead || 0)) {
        toast.error("Task budget has been depleted");
        return;
      }

      const userSubsSnap = await getDocs(
  query(
    collection(db, "earnerSubmissions"),
    where("userId", "==", user.uid),
    limit(250)
  )
);

const today = new Date();
today.setHours(0, 0, 0, 0);
const todayTime = today.getTime();

const todayCount = userSubsSnap.docs.filter((d) => {
  const createdAt = d.data().createdAt;
  if (!createdAt) return false;

  if (createdAt.toDate) {
    return createdAt.toDate().getTime() >= todayTime;
  }

  if (createdAt.seconds) {
    return createdAt.seconds * 1000 >= todayTime;
  }

  return false;
}).length;

if (todayCount >= DAILY_EARNER_TASK_LIMIT || todayCount >= (campaignData?.dailyLimit || Infinity)) {
  toast.error(`You've reached your daily limit of ${DAILY_EARNER_TASK_LIMIT} tasks`);
  return;
}

      console.log("Creating submission document...");
      try {
        setSubmissionPhase("submitting");
        const idToken = await user.getIdToken()
        const controller = new AbortController()
        const timeoutId = window.setTimeout(() => controller.abort(), SUBMISSION_REQUEST_TIMEOUT_MS)
        const res = await fetch('/api/earner/submissions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            campaignId: campaign.id,
            proofUrl: proofUrls[0],
            proofUrls,
            proofHashes,
            note: note || null,
            socialHandle: socialHandle || null,
          }),
          signal: controller.signal,
        }).finally(() => window.clearTimeout(timeoutId))
        const submitData = await res.json().catch(() => ({}))
        if (!res.ok || !submitData?.success) {
          throw new Error(submitData?.message || 'Failed to submit participation')
        }
        toast.success("Submission sent. Awaiting review.");
        router.push("/earner/campaigns/done");
      } catch (submitError) {
        console.error("Error creating submission:", submitError);
        if (submitError instanceof DOMException && submitError.name === "AbortError") {
          throw new Error("Submission took too long to finish. Please check your network and try again.");
        }
        throw submitError; // Re-throw to be caught by outer catch block
      }
    } catch (err) {
      console.error("Submission error details:", err);
      if (err instanceof Error) {
        toast.error(`Failed to submit: ${err.message}`);
      } else {
        toast.error("Failed to submit participation");
      }
    } finally {
      setSubmissionPhase("idle");
      setSlowNetworkNotice(null);
      setSubmitting(false);
    }
  };

  if (loading) return (
    <div className="min-h-screen bg-gradient-to-br from-stone-200 via-amber-100 to-stone-300">
      <div className="px-6 py-8 max-w-3xl mx-auto">
        <PageLoader />
      </div>
    </div>
  );

  if (!campaign) return (
    <div className="min-h-screen bg-gradient-to-br from-stone-200 via-amber-100 to-stone-300">
      <div className="px-6 py-8 max-w-3xl mx-auto text-center">
  <p className="text-stone-700">Task not found</p>
      </div>
    </div>
  );

  const earnerPrice = computeEarnerPayout(campaign.costPerLead || 0);
  const participationProofSamples = getCampaignProofSampleUrls(campaign);

  return (
    <div className="min-h-screen bg-gradient-to-br from-stone-200 via-amber-100 to-stone-300">
      <div className="px-6 py-8 max-w-3xl mx-auto">
        <div className="mb-6 flex items-center gap-3">
          <Button
            variant="ghost"
            onClick={() => {
              if (submitting) {
                toast.error("Please wait until your submission finishes.");
                return;
              }
              router.back();
            }}
            disabled={submitting}
            className="hover:bg-white/20"
          >
            <ArrowLeft size={16} className="mr-2" /> Back
          </Button>
          <h1 className="text-2xl font-semibold text-stone-800">{campaign.title}</h1>
        </div>

        <Card className="bg-white/70 backdrop-blur border-none shadow-md hover:shadow-lg transition-all">
          <div className="relative h-48 w-full overflow-hidden rounded-t-lg">
            <div className="absolute inset-0 bg-stone-100">
              <Image
                src={campaign.bannerUrl || "/placeholders/default.jpg"}
                alt={campaign.title || "Task banner"}
                fill
                className="object-cover"
              />
            </div>
            <div className="absolute top-3 right-3">
              <span className="px-3 py-1 rounded-full text-xs font-medium bg-white/90 text-stone-800">
                {campaign.category}
              </span>
            </div>
          </div>
          <div className="p-6">
            <p className="text-stone-700">{campaign.description}</p>
            <div className="mt-4 p-4 bg-amber-50 rounded-lg border border-amber-100">
              <div className="text-sm font-medium text-stone-600">You earn per lead</div>
              <div className="text-2xl font-bold text-amber-600">₦{earnerPrice.toLocaleString()}</div>
            </div>
          </div>
        </Card>

        {/* Instructions & proof */}
        <Card className="mt-6 p-6 bg-white/70 backdrop-blur border-none shadow-md hover:shadow-lg transition-all">
          <h3 className="text-xl font-semibold mb-4 text-stone-800">How to participate</h3>
          <div className="space-y-3 text-stone-700">
            {/* Campaign Resources */}
            {(campaign.videoUrl || campaign.externalLink || campaign.mediaUrl || (campaign.mediaUrls?.length ?? 0) > 0 || participationProofSamples.length > 0) && (
              <div className="mb-4 p-3 bg-amber-50 rounded border border-amber-100">
                <h4 className="text-lg font-medium mb-2">Task Resources:</h4>
                
                {/* Video content */}
                {campaign.videoUrl && (
                  <div className="mb-3">
                    <h5 className="text-sm font-medium mb-2">Task Video</h5>
                    {campaign.videoUrl.includes('youtube.com') || campaign.videoUrl.includes('youtu.be') ? (
                      <div className="space-y-3">
                        {(() => {
                          const getYouTubeVideoId = (url: string) => {
                            const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=)([^#&?]*).*/;
                            const match = url.match(regExp);
                            return (match && match[2].length === 11) ? match[2] : null;
                          };
                          
                          const videoId = getYouTubeVideoId(campaign.videoUrl);
                          return videoId ? (
                            <iframe
                              src={`https://www.youtube.com/embed/${videoId}`}
                              className="w-full aspect-video rounded-lg"
                              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                              allowFullScreen
                            />
                          ) : null;
                        })()}
                        <div className="p-3 bg-white/50 rounded-lg border border-amber-100">
                          <p className="text-stone-700 mb-2">Video URL:</p>
                          <a 
                            href={campaign.videoUrl} 
                            target="_blank" 
                            rel="noopener noreferrer"
                            className="text-amber-600 hover:underline break-all"
                          >
                            {campaign.videoUrl}
                          </a>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <div className="p-3 bg-white/50 rounded-lg border border-amber-100">
                          <p className="text-stone-700 mb-2">Video URL:</p>
                          <a 
                            href={campaign.videoUrl} 
                            target="_blank" 
                            rel="noopener noreferrer"
                            className="text-amber-600 hover:underline break-all"
                          >
                            {campaign.videoUrl}
                          </a>
                        </div>
                        <div className="text-sm text-stone-600 bg-amber-50 p-3 rounded-lg">
                          Click the link above to watch the video in a new tab
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* External/Product Links */}
                {campaign.externalLink && (
                  <div className="mb-3">
                    <h5 className="text-sm font-medium mb-2">
                      {campaign.category === 'Advertise Product' ? 'Product Link' : 'Task Link'}
                    </h5>
                    {(() => {
                      const href = normalizeExternalLink(campaign.externalLink)
                      return (
                    <a
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-amber-600 hover:underline break-all"
                    >
                      {campaign.externalLink}
                    </a>
                      )
                    })()}
                  </div>
                )}

                {/* Media URL from newer campaigns */}
                {campaign.mediaUrl && (
                  <div className="mb-3">
                    <h5 className="text-sm font-medium mb-2">Task Media</h5>
                    <div className="aspect-square relative overflow-hidden rounded max-w-md mx-auto">
                      {(() => {
                        const url = campaign.mediaUrl || '';
                        const isYouTube = url.includes('youtube.com') || url.includes('youtu.be');
                        // If it's a YouTube link, render an iframe embed instead of an image
                        if (isYouTube) {
                          const getYouTubeVideoId = (u: string) => {
                            const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|&v=)([^#&?]*).*/;
                            const match = u.match(regExp);
                            return (match && match[2].length === 11) ? match[2] : null;
                          };
                          const vid = getYouTubeVideoId(url);
                          return vid ? (
                            <iframe
                              src={`https://www.youtube.com/embed/${vid}`}
                              className="w-full h-full rounded-lg"
                              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                              allowFullScreen
                            />
                          ) : (
                            <a href={url} target="_blank" rel="noopener noreferrer" className="text-amber-600 break-all">{url}</a>
                          );
                        }

                        // If it looks like an image URL, render with next/image
                        try {
                          const u = new URL(url);
                          const pathname = u.pathname || '';
                          const ext = pathname.split('.').pop()?.toLowerCase() || '';
                          if (['jpg','jpeg','png','webp','gif','bmp','svg'].includes(ext)) {
                            return (
                              <Image src={url} alt="Task media" fill className="object-contain" />
                            );
                          }
                        } catch {
                          // ignore invalid URL and fallthrough
                        }

                        // Fallback: show a clickable link
                        return (
                          <a href={url} target="_blank" rel="noopener noreferrer" className="text-amber-600 break-all">{url}</a>
                        );
                      })()}
                    </div>
                  </div>
                )}

                {/* Legacy media URLs */}
                {(campaign.mediaUrls?.length ?? 0) > 0 && (
                  <div>
                    <h5 className="text-sm font-medium mb-2">Additional Resources</h5>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {(campaign.mediaUrls || []).map((url, i) => (
                        <div key={i} className="aspect-square relative overflow-hidden rounded">
                          <Image
                            src={url}
                            alt={`Resource ${i + 1}`}
                            fill
                            className="object-cover"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Product Images for "Share my Product" category */}
                {(campaign.productImages?.length ?? 0) > 0 && (
                  <div className="mt-6 p-4 bg-white/80 rounded-lg border border-amber-100">
                    <h5 className="text-sm font-medium mb-4 text-stone-800">Product Images</h5>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                      {(campaign.productImages || []).map((imgUrl, idx) => (
                        <div key={idx} className="space-y-2">
                          <div className="aspect-square relative overflow-hidden rounded-lg border border-stone-200">
                            <Image
                              src={imgUrl}
                              alt={`Product ${idx + 1}`}
                              fill
                              className="object-cover hover:scale-105 transition-transform"
                            />
                          </div>
                          <a
                            href={imgUrl}
                            download
                            target="_blank"
                            rel="noreferrer"
                            className="block text-xs text-center text-amber-600 hover:text-amber-700 font-medium"
                          >
                            Download
                          </a>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {participationProofSamples.length > 0 && (
                  <div className="mt-6 rounded-lg border border-amber-100 bg-white/80 p-4">
                    <h5 className="text-sm font-medium mb-3 text-stone-800">Required Participation Proof Sample</h5>
                    <p className="mb-4 text-xs text-stone-500">
                      Use these samples as a guide for the kind of proof the advertiser expects you to submit.
                    </p>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                      {participationProofSamples.map((sampleUrl, idx) => (
                        <div key={`${sampleUrl}-${idx}`} className="space-y-2">
                          {/\.(mp4|mov|webm|ogg)$/i.test(sampleUrl) ? (
                            <video
                              src={sampleUrl}
                              controls
                              className="w-full rounded-lg border border-stone-200 bg-stone-950"
                            />
                          ) : (
                            <a
                              href={sampleUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="block overflow-hidden rounded-lg border border-stone-200 bg-stone-100"
                            >
                              <div className="relative h-56 w-full">
                                <Image
                                  src={sampleUrl}
                                  alt={`Participation proof sample ${idx + 1}`}
                                  fill
                                  className="object-contain"
                                />
                              </div>
                            </a>
                          )}
                          <a
                            href={sampleUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="block text-xs text-center text-amber-600 hover:text-amber-700 font-medium"
                          >
                            Open sample {idx + 1}
                          </a>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Task Instructions */}
            {campaign.description ? (
              <div className="p-3 bg-amber-50 rounded border border-amber-100">
                <div className="prose max-w-none">
                  <h4 className="text-lg font-medium mb-2 text-stone-800">Instructions from Advertiser:</h4>
                  <div className="whitespace-pre-wrap text-stone-700">{campaign.description}</div>
                </div>
              </div>
            ) : (
              <>
                <p className="text-stone-700">Follow the instructions below to complete the task and provide proof for verification.</p>
                <div className="p-3 bg-amber-50 rounded border border-amber-100 space-y-3">
                  <p className="font-medium text-stone-800">Required for all tasks:</p>
                  <ul className="list-disc pl-4 text-stone-700 space-y-2">
                    <li>Complete the task as instructed</li>
                    <li>Take a clear screenshot showing proof of completion</li>
                    <li>Upload the screenshot using the form below</li>
                  </ul>
                  {["Instagram Follow", "Instagram Like", "Instagram Share",
                    "Twitter Follow", "Twitter Retweet", "Facebook Like",
                    "Facebook Share", "TikTok Follow", "TikTok Like",
                    "TikTok Share", "YouTube Subscribe", "YouTube Like",
                    "YouTube Comment"].includes(campaign.category || "") && (
                    <div className="mt-4">
                      <p className="font-medium text-stone-800">For social media tasks:</p>
                      <p className="text-stone-700">Also provide your social media handle for verification</p>
                    </div>
                  )}
                </div>
              </>
            )}

            {/* Views requirement for status shares (Instagram/WhatsApp) */}
            {[
              "Instagram Share",
              "WhatsApp Status",
              "Whatsapp Status",
              "WhatsApp status",
            ].includes(campaign.category || "") && (
              <div className="mt-4 p-3 bg-amber-50 rounded border border-amber-100">
                <p className="text-sm text-stone-700">
                  for any task that is stated for you to share via whatsapp status or instagram status, ensure that you have up to 10 views before taking the proof screenshot and submitting; if not it will not be approved as completed
                </p>
              </div>
            )}

              {/* General requirement for share or product tasks */}
              {(() => {
                const cat = (campaign.category || '').toLowerCase()
                if (cat.includes('share') || cat.includes('product') || cat.includes('link')) {
                  return (
                    <div className="mt-4 p-3 bg-amber-50 rounded border border-amber-100">
                      <p className="text-sm text-stone-700">Any task that has to do with sharing links or product must have up to 10 views on wherever it is shared to before submission of proof or it will not be approved.</p>
                    </div>
                  )
                }
                return null
              })()}
          </div>

          <div className="mt-6 space-y-4">
            <div>
              <label className="text-sm font-medium text-stone-700">Note for advertiser (optional)</label>
              <Textarea
                placeholder="Any additional information you want to share..."
                value={note}
                onChange={(e) => setNote(e.target.value)}
                className="mt-1"
              />
            </div>

            {/* Always show upload field for proof (required for all tasks) */}
            <div className="space-y-3">
              <label className="block text-sm font-medium text-stone-700">Upload proof files</label>
              {proofSlots.map((selectedFile, index) => {
                const inputId = `proof-upload-${index}`

                return (
                  <div key={inputId} className="mt-1 flex justify-center rounded-lg border-2 border-amber-300 border-dashed px-6 pb-6 pt-5">
                    <div className="space-y-1 text-center">
                      <div className="text-sm text-stone-600">
                        <label htmlFor={inputId} className="relative cursor-pointer rounded-md bg-stone-50 px-3 py-1 font-medium text-amber-600 hover:text-amber-500">
                          <span>{selectedFile ? `Replace proof ${index + 1}` : `Upload proof ${index + 1}`}</span>
                          <input
                            id={inputId}
                            type="file"
                            accept="image/*,video/*"
                            onChange={(e) => handleFileSelect(index, e.target.files?.[0] || null)}
                            className="sr-only"
                          />
                        </label>
                        <p className="pl-1 text-stone-600">or drag and drop</p>
                      </div>
                      <p className="text-xs text-stone-500">
                        {[
                          "Instagram Follow",
                          "Instagram Like",
                          "Instagram Share",
                          "Twitter Follow",
                          "Twitter Retweet",
                          "Facebook Like",
                          "Facebook Share",
                          "TikTok Follow",
                          "TikTok Like",
                          "TikTok Share",
                          "YouTube Subscribe",
                          "YouTube Like",
                          "YouTube Comment",
                        ].includes(campaign.category || "")
                          ? "Screenshot showing your social handle and proof of task completion"
                          : "Upload a clear screenshot, image, or video of completion"}
                      </p>
                      {selectedFile ? (
                        <p className="text-sm text-amber-600">{selectedFile.name}</p>
                      ) : (
                        <p className="text-xs text-stone-400">No proof added yet</p>
                      )}
                    </div>
                  </div>
                )
              })}
              {proofSlots.length < 5 ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={addProofSlot}
                  className="rounded-full border-amber-300 text-amber-700 hover:bg-amber-50"
                >
                  Add more proof
                </Button>
              ) : null}
              <p className="text-xs text-stone-500">You can add up to 5 separate proofs if needed.</p>
            </div>

            {[
              "Instagram Follow",
              "Instagram Like",
              "Instagram Share",
              "Twitter Follow",
              "Twitter Retweet",
              "Facebook Like",
              "Facebook Share",
              "TikTok Follow",
              "TikTok Like",
              "TikTok Share",
              "YouTube Subscribe",
              "YouTube Like",
              "YouTube Comment",
            ].includes(campaign.category || "") && (
              <div>
                <label className="text-sm font-medium text-stone-700">Your social handle</label>
                <Input
                  placeholder="e.g. @yourhandle or https://..."
                  value={socialHandle}
                  onChange={(e) => setSocialHandle(e.target.value)}
                  className="mt-1"
                />
                <p className="text-xs text-stone-500 mt-1">We may ask for a link or screenshot as proof.</p>
              </div>
            )}

            <div className="rounded-lg border border-blue-100 bg-blue-50 px-4 py-3">
              <p className="text-sm text-blue-900">
                Submitted participations can take up to 48 hours to be reviewed and approved.
              </p>
            </div>
            {slowNetworkNotice ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
                <p className="text-sm text-amber-900">{slowNetworkNotice}</p>
              </div>
            ) : null}
            {!earnerActivated ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
                <div className="space-y-3">
                  <p className="text-sm text-amber-900">
                    Please pay your one-time membership fee before performing tasks. Non-membership earners cannot submit participation, withdraw funds, or use wallet balance for bills.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => router.push("/earner/transactions")}
                    className="border-amber-300 text-amber-900 hover:bg-amber-100"
                  >
                    Pay Membership Fee
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="flex gap-3 pt-4">
              <Button
                className="flex-1 bg-amber-500 hover:bg-amber-600 text-stone-900 font-medium h-12"
                onClick={submitParticipation}
                disabled={submitting || !earnerActivated}
              >
                {submitting ? "Submitting..." : `Submit Participation - ₦${earnerPrice}`}
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  if (submitting) {
                    toast.error("Please wait until your submission finishes.");
                    return;
                  }
                  router.push("/earner/campaigns");
                }}
                disabled={submitting}
                className="hover:bg-stone-100"
              >
                Cancel
              </Button>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
