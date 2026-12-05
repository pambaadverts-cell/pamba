"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { auth, db } from "@/lib/firebase";
import { onAuthStateChanged } from "firebase/auth";
import { collection, doc, getDoc, limit, onSnapshot, query, where } from "firebase/firestore";
import Image from "next/image";
import toast from "react-hot-toast";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ArrowLeft, PackageSearch } from "lucide-react";
import { PageLoader } from "@/components/ui/loader";
import { computeEarnerPayout } from "@/lib/task-pricing";
import { getCreatedAtMs, getEffectiveDailyTaskLimit, getTaskWindowStart } from "@/lib/task-limit-upgrades";
import { PaymentSelector } from "@/components/payment-selector";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Campaign = {
  id: string;
  title: string;
  category?: string;
  budget?: number;
  reservedBudget?: number;
  costPerLead?: number;
  baseCostPerLead?: number;
  priorityEnabled?: boolean;
  priorityMultiplier?: number;
  reward?: number;
  bannerUrl?: string;
  status?: string;
  createdAt?: import("firebase/firestore").Timestamp | Date | { seconds: number; nanoseconds: number } | string | undefined;
};

const TASK_TYPES = [
  "Instagram video: like, comment and share",
  "YouTube video: like, comment and share",
  "Facebook video: like, comment and share",
  "TikTok video: like, comment and share",
  "Video",
  "Social media live task",
  "Share my Product",
  "Product Sharing Task",
  "other website tasks",
  "Survey",
  "App Download",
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
  "WhatsApp Status",
  "WhatsApp Group Join",
  "Telegram Group Join",
  "Facebook Group Join",
];

export default function AvailableCampaignsPage() {
  const router = useRouter();
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);
  const [activated, setActivated] = useState<boolean | null>(null);
  const [accountStatus, setAccountStatus] = useState<string>("active");
  const [activatingLoading, setActivatingLoading] = useState(true);
  const [participatedIds, setParticipatedIds] = useState<string[]>([]);
  const [todayTaskCount, setTodayTaskCount] = useState(0);
  const [dailyTaskLimit, setDailyTaskLimit] = useState(5);
  const [upgradeOptionsOpen, setUpgradeOptionsOpen] = useState(false);
  const [upgradeTarget, setUpgradeTarget] = useState<number | null>(null);
  const [filterType, setFilterType] = useState<string>("All");
  const [currentPage, setCurrentPage] = useState(1);
  const [authReady, setAuthReady] = useState(false);
  const activationReloadedRef = useRef(false);
  const previousActivatedRef = useRef<boolean | null>(null);
  const campaignsPerPage = 3;

  const getCampaignDate = (value: Campaign["createdAt"]) => {
    if (!value) return null;
    if (value instanceof Date) return value;
    if (typeof value === "object" && "seconds" in value && typeof value.seconds === "number") {
      return new Date(value.seconds * 1000);
    }
    if (typeof value === "string") {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    return null;
  };

  useEffect(() => {
    let unsubProfile: (() => void) | null = null;
    let unsubCampaigns: (() => void) | null = null;
    let unsubParticipations: (() => void) | null = null;
    let currentEarnerProfile: Record<string, unknown> = {};
    const unsub = onAuthStateChanged(auth, (u) => {
      setAuthReady(true)
      unsubProfile?.()
      unsubCampaigns?.()
      unsubParticipations?.()
      unsubProfile = null
      unsubCampaigns = null
      unsubParticipations = null

      if (!u) {
        router.replace("/auth/sign-in");
        setActivated(false);
        setActivatingLoading(false);
        return;
      }
      if (!u.emailVerified) {
        router.replace("/auth/verify-email");
        setActivated(false);
        setActivatingLoading(false);
        return;
      }

      const earnerDoc = doc(db, "earners", u.uid);
      unsubProfile = onSnapshot(earnerDoc, (snapshot) => {
        if (!snapshot.exists()) {
          router.replace("/auth/sign-in");
          setActivatingLoading(false);
          return;
        }
        if (!snapshot.data()?.onboarded) {
          router.replace("/earner/onboarding");
          setActivatingLoading(false);
          return;
        }

        currentEarnerProfile = snapshot.data() as Record<string, unknown>;
        const nextActivated = Boolean(currentEarnerProfile.activated);
        setDailyTaskLimit(getEffectiveDailyTaskLimit(currentEarnerProfile));
        setActivated(nextActivated);
        setAccountStatus(String(snapshot.data()?.status || "active"));

        if (
          previousActivatedRef.current === false &&
          nextActivated &&
          !activationReloadedRef.current
        ) {
          activationReloadedRef.current = true;
          toast.success("Your membership is now confirmed. Refreshing this page...");
          setTimeout(() => window.location.reload(), 700);
        }

        previousActivatedRef.current = nextActivated;
        setActivatingLoading(false);
      });

      const liveCampaignsQuery = query(collection(db, "campaigns"), where("status", "==", "Active"), limit(1000));
      unsubCampaigns = onSnapshot(liveCampaignsQuery, { includeMetadataChanges: true }, (snapshot) => {
        const mapped = snapshot.docs.map((campaignDoc) => {
          const data = campaignDoc.data() as Partial<Campaign>;
          return {
            id: campaignDoc.id,
            title: data.title || "Untitled task",
            category: data.category,
            budget: data.budget,
            reservedBudget: data.reservedBudget,
            costPerLead: data.costPerLead,
            baseCostPerLead: data.baseCostPerLead,
            priorityEnabled: data.priorityEnabled,
            priorityMultiplier: data.priorityMultiplier,
            reward: data.reward,
            bannerUrl: data.bannerUrl,
            status: data.status,
            createdAt: data.createdAt,
          } as Campaign;
        });

        // Keep the feed chronological. Priority and payout should not change
        // the order in which earners discover newly created tasks.
        mapped.sort((a, b) => {
          const aTime = getCampaignDate(a.createdAt)?.getTime() || 0;
          const bTime = getCampaignDate(b.createdAt)?.getTime() || 0;
          return bTime - aTime || b.id.localeCompare(a.id);
        });

        setCampaigns(mapped);
        setCurrentPage(1);
        setLoading(false);
      });

      const participationsQuery = query(collection(db, "earnerSubmissions"), where("userId", "==", u.uid), limit(1000));
      type SubmissionStub = { campaignId?: string; status?: string; createdAt?: { toDate?: () => Date; seconds?: number } | null };
      unsubParticipations = onSnapshot(participationsQuery, (snapshot) => {
        const startOfToday = getTaskWindowStart(currentEarnerProfile);
        setParticipatedIds(
          snapshot.docs
            .map((submissionDoc) => (submissionDoc.data() as SubmissionStub).campaignId)
            .filter(Boolean) as string[]
        );
        setTodayTaskCount(snapshot.docs.reduce((count, submissionDoc) => {
          const createdAt = (submissionDoc.data() as SubmissionStub).createdAt;
          const createdTime = getCreatedAtMs(createdAt);
          return count + (createdTime >= startOfToday.getTime() ? 1 : 0);
        }, 0));
      });

    });

    return () => {
      unsub();
      if (unsubProfile) unsubProfile();
      if (unsubCampaigns) unsubCampaigns();
      if (unsubParticipations) unsubParticipations();
    };
  }, [router]);

  const filteredCampaigns = campaigns
    .filter((campaign) => {
      // `budget` already represents the remaining spendable balance on the task.
      // `reservedBudget` is tracked separately for accounting and should not be
      // subtracted here, otherwise fully valid active tasks disappear early.
      const costPerLead = Number(campaign.costPerLead || 0);
      const totalBudget = Number(campaign.budget || 0);
      return costPerLead > 0 && totalBudget >= costPerLead;
    })
    .filter((campaign) => filterType === "All" || campaign.category === filterType)
    .filter((campaign) => !participatedIds.includes(campaign.id));
  const sortedCampaigns = [...filteredCampaigns].sort((a, b) => {
    const aTime = getCampaignDate(a.createdAt)?.getTime() || 0;
    const bTime = getCampaignDate(b.createdAt)?.getTime() || 0;
    return bTime - aTime || b.id.localeCompare(a.id);
  });

  const totalPages = Math.max(1, Math.ceil(sortedCampaigns.length / campaignsPerPage));
  const visiblePages = Array.from(
    new Set([1, totalPages, currentPage - 1, currentPage, currentPage + 1].filter((page) => page >= 1 && page <= totalPages))
  ).sort((a, b) => a - b);
  const paginatedCampaigns = sortedCampaigns.slice(
    (currentPage - 1) * campaignsPerPage,
    currentPage * campaignsPerPage
  );

  const activationRequiredCard = (
    <Card className="border border-amber-200 bg-amber-50 p-6 shadow-sm">
      <div className="space-y-3">
        <p className="text-xs font-semibold uppercase tracking-[0.28em] text-amber-700">Membership fee required</p>
        <h3 className="text-2xl font-semibold text-stone-900">Pay your one-time membership fee before performing tasks</h3>
        <p className="max-w-2xl text-sm leading-6 text-amber-900">
          Non-activated earners cannot participate in tasks, withdraw funds, or use wallet balance for bills until the one-time membership fee has been paid successfully.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button
            onClick={() => router.push("/earner/transactions")}
            className="bg-amber-500 hover:bg-amber-600 text-stone-900"
          >
            Pay Membership Fee
          </Button>
          <Button variant="outline" onClick={() => router.push("/earner")}>
            Back to dashboard
          </Button>
        </div>
      </div>
    </Card>
  );

  return (
    <div className="min-h-screen bg-gradient-to-br from-stone-200 via-amber-100 to-stone-300">
      <div className="px-6 py-8 max-w-6xl mx-auto">
        <div className="mb-6 flex items-center gap-3">
          <Button variant="ghost" onClick={() => router.back()} className="hover:bg-white/20">
            <ArrowLeft size={16} className="mr-2" /> Back
          </Button>
          <h1 className="text-2xl font-semibold text-stone-800">Available Tasks</h1>
        </div>

        <Card className="mb-6 border-none bg-white/75 p-6 shadow-lg backdrop-blur">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.28em] text-amber-700">Task marketplace</p>
              <h2 className="mt-2 text-3xl font-semibold text-stone-900">Pick from live tasks and start earning</h2>
              <p className="mt-2 max-w-2xl text-sm leading-6 text-stone-600">
                Browse active tasks, filter by category, and jump into any task you have not submitted yet. The newest tasks show first where timestamps are available.
              </p>
              <p className="mt-3 text-sm font-medium text-emerald-700">
                Newest tasks appear first. You can complete up to 5 tasks each day.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3 md:min-w-[240px]">
              <div className="rounded-2xl border border-stone-200 bg-stone-50 px-4 py-3">
                <div className="text-xs uppercase tracking-wide text-stone-500">Available</div>
                <div className="mt-1 text-2xl font-semibold text-stone-900">{filteredCampaigns.length}</div>
              </div>
              <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3">
                <div className="text-xs uppercase tracking-wide text-amber-700">This page</div>
                <div className="mt-1 text-2xl font-semibold text-stone-900">{paginatedCampaigns.length}</div>
              </div>
              <div className="col-span-2 rounded-2xl border border-blue-200 bg-blue-50 px-4 py-3">
                <div className="text-xs uppercase tracking-wide text-blue-700">Daily task limit</div>
                <div className="mt-1 text-2xl font-semibold text-stone-900">{Math.max(0, dailyTaskLimit - todayTaskCount)} left</div>
                <div className="text-xs text-stone-600">{todayTaskCount} of {dailyTaskLimit} submitted today</div>
                {dailyTaskLimit < 20 ? (
                  <Button size="sm" variant="outline" className="mt-3 w-full" onClick={() => setUpgradeOptionsOpen(true)}>
                    Upgrade account
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </Card>

        {!authReady || activatingLoading || loading ? (
          <PageLoader />
        ) : activated === false ? (
          activationRequiredCard
        ) : (
          <div>
            <Card className="mb-6 border-none bg-white/75 p-4 shadow backdrop-blur">
              <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
                <div>
                  <label className="block text-sm font-medium text-stone-700 mb-2">Filter by task type</label>
                  <select
                    className="w-full md:w-72 rounded-xl border border-stone-300 bg-white px-4 py-2 text-stone-800 font-medium focus:outline-none focus:ring-2 focus:ring-amber-500"
                    value={filterType}
                    onChange={(event) => {
                      setFilterType(event.target.value);
                      setCurrentPage(1);
                    }}
                  >
                    <option value="All">All Task Types</option>
                    {TASK_TYPES.map((taskType) => (
                      <option key={taskType} value={taskType}>
                        {taskType}
                      </option>
                    ))}
                  </select>
                </div>
                <p className="text-sm text-stone-600">
                  Only tasks you have not participated in are shown here. {Math.max(0, dailyTaskLimit - todayTaskCount)} daily submissions remain.
                </p>
              </div>
            </Card>

            {filteredCampaigns.length === 0 ? (
              <Card className="border-none bg-white/80 p-10 shadow-lg backdrop-blur">
                <div className="flex flex-col items-center justify-center py-10 text-center">
                  <PackageSearch className="mb-6 h-16 w-16 text-stone-400" />
                  <h3 className="text-3xl font-bold text-stone-800">No Available Tasks</h3>
                  <p className="mt-2 text-lg text-stone-600">Nothing is open right now.</p>
                  <p className="mt-2 max-w-md text-sm leading-6 text-stone-500">
                    Check back later for fresh tasks to complete and earn from.
                  </p>
                </div>
              </Card>
            ) : (
              <div className="space-y-4">
                {paginatedCampaigns.map((campaign) => {
                  const earnerPrice = computeEarnerPayout(campaign.costPerLead || 0);

                  return (
                    <Card key={campaign.id} className="overflow-hidden border-none bg-white/80 shadow-md backdrop-blur transition duration-300 hover:shadow-xl">
                      <div className="grid gap-0 md:grid-cols-[260px_1fr]">
                        <div className="relative min-h-[220px] overflow-hidden bg-stone-100">
                          <Image
                            src={campaign.bannerUrl || "/placeholders/default.jpg"}
                            alt={campaign.title || "task banner"}
                            fill
                            style={{ objectFit: "cover" }}
                          />
                        </div>
                        <div className="p-6">
                          <div className="flex flex-wrap items-start justify-between gap-4">
                            <div>
                              <div className="inline-flex rounded-full bg-amber-50 px-3 py-1 text-xs font-medium text-amber-700">
                                {campaign.category || "General task"}
                              </div>
                              {Number(campaign.priorityMultiplier || 1) > 1 ? (
                                <div className="ml-2 inline-flex rounded-full bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-700">
                                  Priority x{campaign.priorityMultiplier || 1}
                                </div>
                              ) : null}
                              <h3 className="mt-3 text-xl font-semibold text-stone-800">{campaign.title}</h3>
                              <p className="mt-2 text-sm leading-6 text-stone-600">
                                Complete the task instructions carefully, submit clear proof, and wait for review before payout.
                              </p>
                            </div>
                            <div className="rounded-2xl border border-stone-200 bg-stone-50 px-4 py-3 min-w-[150px]">
                              <div className="text-xs uppercase tracking-wide text-stone-500">Earn per lead</div>
                              <div className="mt-1 text-xl font-bold text-amber-600">₦{earnerPrice.toLocaleString()}</div>
                            </div>
                          </div>

                          <div className="mt-5 flex flex-wrap items-center gap-3">
                            <Button
                              onClick={async () => {
                                const user = auth.currentUser;
                                if (!user) {
                                  toast.error("Please login to participate in tasks");
                                  router.push("/auth/sign-in");
                                  return;
                                }
                                if (accountStatus === "suspended") {
                                  toast.error("Your account is suspended. Please contact support for review.");
                                  return;
                                }
                                if (!activated) {
                                  toast.error("Please pay your one-time membership fee before performing tasks.");
                                  router.push("/earner/transactions");
                                  return;
                                }
                                try {
                                  const freshSnap = await getDoc(doc(db, "campaigns", campaign.id));
                                  if (!freshSnap.exists()) {
                                    toast.error("This task is no longer available.");
                                    setCampaigns((prev) => prev.filter((item) => item.id !== campaign.id));
                                    return;
                                  }
                                  const fresh = freshSnap.data() as Partial<Campaign>;
                                  const freshStatus = String(fresh.status || "");
                                  const freshCost = Number(fresh.costPerLead || 0);
                                  const freshBudget = Number(fresh.budget || 0);
                                  // `budget` is the remaining spendable amount. Reserved funds are
                                  // already deducted from it, so do not subtract reservedBudget again.
                                  if (freshStatus !== "Active" || freshCost <= 0 || freshBudget < freshCost) {
                                    toast.error("This task budget is exhausted.");
                                    setCampaigns((prev) => prev.filter((item) => item.id !== campaign.id));
                                    return;
                                  }
                                } catch (error) {
                                  console.error("Failed to confirm task availability:", error);
                                  toast.error("Could not confirm task availability. Please try again.");
                                  return;
                                }
                                router.push(`/earner/campaigns/${campaign.id}`);
                              }}
                              className="bg-amber-500 hover:bg-amber-600 text-stone-900 font-medium"
                            >
                              Participate
                            </Button>
                            <span className="text-sm text-stone-500">Task opens in full detail before submission.</span>
                          </div>
                        </div>
                      </div>
                    </Card>
                  );
                })}

                {totalPages > 1 ? (
                  <Card className="border-none bg-white/75 p-4 shadow backdrop-blur">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <p className="shrink-0 text-sm text-stone-600">
                        Showing {(currentPage - 1) * campaignsPerPage + 1} to {Math.min(currentPage * campaignsPerPage, filteredCampaigns.length)} of {filteredCampaigns.length}
                      </p>
                      <div className="flex min-w-0 max-w-full items-center gap-2 overflow-x-auto pb-1 sm:justify-end">
                        <Button
                          variant="outline"
                          className="shrink-0"
                          disabled={currentPage === 1}
                          onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}
                        >
                          Previous
                        </Button>
                        {visiblePages.map((page, index) => {
                          const previousPage = visiblePages[index - 1];
                          return (
                            <React.Fragment key={page}>
                              {previousPage && page - previousPage > 1 ? (
                                <span className="shrink-0 px-1 text-stone-500">...</span>
                              ) : null}
                              <Button
                                variant={page === currentPage ? "default" : "outline"}
                                className={`shrink-0 ${page === currentPage ? "bg-stone-900 text-white hover:bg-stone-800" : ""}`}
                                onClick={() => setCurrentPage(page)}
                              >
                                {page}
                              </Button>
                            </React.Fragment>
                          );
                        })}
                        <Button
                          variant="outline"
                          className="shrink-0"
                          disabled={currentPage === totalPages}
                          onClick={() => setCurrentPage((page) => Math.min(totalPages, page + 1))}
                        >
                          Next
                        </Button>
                      </div>
                    </div>
                  </Card>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>
      <Dialog open={upgradeOptionsOpen} onOpenChange={setUpgradeOptionsOpen}>
        <DialogContent className="max-w-md bg-white">
          <DialogHeader><DialogTitle>Upgrade your daily task limit</DialogTitle></DialogHeader>
          <p className="text-sm text-stone-600">You can complete more tasks each day. You only pay the difference from your current level.</p>
          <div className="space-y-3">
            {[10, 15, 20].filter((limit) => limit > dailyTaskLimit).map((limit) => {
              const amount = ((limit - dailyTaskLimit) / 5) * 2000;
              return (
                <Button key={limit} variant="outline" className="h-auto w-full justify-between py-4" onClick={() => { setUpgradeTarget(limit); setUpgradeOptionsOpen(false); }}>
                  <span>Up to {limit} tasks daily</span><strong>₦{amount.toLocaleString()}</strong>
                </Button>
              );
            })}
          </div>
        </DialogContent>
      </Dialog>
      {upgradeTarget ? (
        <PaymentSelector
          open={Boolean(upgradeTarget)}
          amount={((upgradeTarget - dailyTaskLimit) / 5) * 2000}
          email={auth.currentUser?.email || undefined}
          fullName={auth.currentUser?.displayName || "Earner"}
          description={`Upgrade to ${upgradeTarget} tasks daily`}
          onMonnifyReferenceCreated={async (reference) => {
            const token = await auth.currentUser?.getIdToken();
            const response = await fetch("/api/earner/task-limit-upgrade", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
              body: JSON.stringify({ action: "register", reference, targetLimit: upgradeTarget }),
            });
            if (!response.ok) throw new Error("Could not register upgrade payment");
          }}
          onClose={() => setUpgradeTarget(null)}
          onPaymentSuccess={async (reference, provider, monnifyResponse) => {
            const token = await auth.currentUser?.getIdToken();
            const response = await fetch("/api/earner/task-limit-upgrade", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
              body: JSON.stringify({ reference, targetLimit: upgradeTarget, provider, monnifyResponse }),
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.success) throw new Error(data.message || "Upgrade payment failed");
            setUpgradeTarget(null);
            toast.success(data.pendingConfirmation ? "Payment received. Your upgrade is awaiting confirmation." : "Account upgraded successfully");
          }}
        />
      ) : null}
    </div>
  );
}
