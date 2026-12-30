import * as React from "react";
import { 
  Heart, Calendar, CreditCard, Clock, ShieldCheck, 
  Trash2, ArrowRight, DollarSign, Hammer, 
Upload, Check, Pencil, Eye, X,
  RefreshCw, ClipboardList, Car, Gavel,
LayoutDashboard, AlarmClock, GitBranch, History, CalendarClock, MapPin
} from "lucide-react";
import { Button } from "@/src/components/ui/Button";
import { Input } from "@/src/components/ui/Input";
import { Badge } from "@/src/components/ui/Badge";
import { 
  Profile, Inspection, 
  Offer, SalesNotification
} from "@/src/lib/db";
import { supabase, isRealSupabase } from "@/src/lib/supabaseClient";
import { notificationService, useNotifications } from "@/src/lib/notifications";
import { auctionService, AuctionActor, AuctionRecord, AUCTION_OPEN_STATES } from "@/src/lib/auctions";
import { calculateListingEmi } from "@/src/lib/finance";
import { LiveSystemAlertsHub } from "./LiveSystemAlertsHub";

// The Admin CMS is a very large module (~6k lines) that only Admins ever render.
// Loading it lazily keeps the RoleDashboards chunk small so buyer/seller/dealer
// dashboards open fast on mobile instead of downloading the entire admin panel.
const AdminCMS = React.lazy(() => import("./AdminCMS").then(m => ({ default: m.AdminCMS })));
import { DealerAuctions } from "./auctions/DealerAuctions";
import { SellerAuctions } from "./auctions/SellerAuctions";
import { toast } from "@/src/lib/toast";
import { useCatalogCars } from "@/src/lib/useCatalogCars";
import { Inspection120FormModal } from "./Inspection120FormModal";
import { Full120PointReport } from "@/src/data/inspection120Data";
import { CreateCarWizard } from "./CreateCarWizard";
import { saveCar, errorMessage, flattenCarRow } from "@/src/lib/carPersistence";
import { brandData as defaultBrandData, BRAND_LOGOS as defaultBrandLogos } from "./SellCarView";
import {
  SellCatalog, catalogFromLegacy, mergeCatalog, getStoredSellCatalog, DEFAULT_POPULAR_SELL_BRANDS
} from "@/src/lib/sellFormData";
import { useSalesData } from "@/src/components/sales/SalesCrmBits";
import { SalesLeads } from "@/src/components/sales/SalesLeads";
import { SalesOverview } from "@/src/components/sales/SalesOverview";
import { SalesFollowUps } from "@/src/components/sales/SalesFollowUps";
import { SalesPipeline } from "@/src/components/sales/SalesPipeline";
import { SalesActivities } from "@/src/components/sales/SalesActivities";
import { SalesAppointments } from "@/src/components/sales/SalesAppointments";
import { getSavedCarsLocal, setSavedCarsLocal, loadSavedCarsFromDb, setSavedCarInDb } from "@/src/lib/savedCars";

// ---- Buyer-dashboard data helpers -----------------------------------------
// The Buyer Dashboard reads a signed-in buyer's bookings from Supabase
// (sales_notifications — where BookingModal / BuyNowCheckout already persist
// them) so refresh / re-login on any device keeps the history. localStorage
// stays as the cache + mock-mode source; when both exist the DB wins and the
// local cache is only used as a fallback (older DBs / RLS not deployed yet).

const normMobile = (m: any) => String(m || "").replace(/\D/g, "").slice(-10);

// Resolve a request or reject after `ms` so a stalled Supabase call can never
// leave the dashboard's first-load overlay spinning forever.
const withTimeout = async <T,>(p: PromiseLike<T>, ms = 12000): Promise<T> => {
  let timer: number | undefined;
  try {
    return await Promise.race([
      Promise.resolve(p),
      new Promise<T>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("Request timed out")), ms);
      })
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
};

const safeParseLocalArray = (key: string): any[] => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
};

// Recover the drive-away amount BuyNowCheckout stores inside the lead notes
// ("Token ₹6,000 | Total ₹24,00,000 | Ref …") — sales_notifications has no
// price column, so the order card falls back to ₹0 when absent.
const parseAmountFromNotes = (notes: any): number => {
  try {
    const m = String(notes || "").match(/Total\s*₹?\s*([\d.,]+)/);
    return m ? parseInt(m[1].replace(/[^\d]/g, ""), 10) || 0 : 0;
  } catch {
    return 0;
  }
};

// Lead row -> Buyer Dashboard "My Test Drive Bookings" card.
const testDriveFromLead = (l: any) => ({
  id: l.id,
  status: l.status || "scheduled",
  car_title: `${l.car_brand || ""} ${l.car_model || "Vehicle"}`.trim(),
  car_id: l.car_id,
  date: l.preferred_date,
  time: l.preferred_time,
  buyer_name: l.name,
  buyer_mobile: l.mobile
});

// Lead row -> Buyer Dashboard "Active Deposits & Bookings" card.
const orderFromLead = (l: any) => ({
  id: l.id,
  status:
    l.status === "payment_submitted" ? "Payment Submitted" :
    l.status === "booked" ? "Booking Confirmed" :
    "Booking Received",
  car_title: `${l.car_brand || ""} ${l.car_model || "Vehicle"}`.trim(),
  date: l.preferred_date || (l.created_at || "").slice(0, 10),
  price: parseAmountFromNotes(l.notes)
});

interface OrderRow {
  id: string;
  status: string;
  car_title: string;
  date?: string;
  price?: number;
}

// Shared Indian-formatting for buyer money figures (matches CarCard / CarDetails).
const inrFormat = (n: number) =>
  new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(n);

// Test-drive status chip labels (state values are lowercase engine statuses).
const tdStatusLabel = (s: string) =>
  !s || s === "scheduled" || s === "Approved" ? "Scheduled" :
  s === "cancelled" ? "Cancelled" : s;

interface RoleDashboardsProps {
  currentUser: Profile;
  onLogout: () => void;
  onNavigateToInventory: () => void;
  onNavigateToSell?: () => void;
  onViewCar?: (id: string) => void;
  onReloadAllData?: () => void;
}

export function RoleDashboards({ currentUser, onLogout, onNavigateToInventory, onNavigateToSell, onViewCar, onReloadAllData }: RoleDashboardsProps) {
  const [activeTab, setActiveTab] = React.useState("");
  const [isLoading, setIsLoading] = React.useState(true);
  // Tracks whether the dashboard has rendered data at least once, so the full
  // loading overlay only appears on the very first load — refreshes after
  // Accept/Reject actions no longer blank out already-visible content.
  const [hasLoadedOnce, setHasLoadedOnce] = React.useState(false);

  // Sales CRM (Phase 1) shared data — real queries scoped to this associate
  // (leads, owned cars, test drives, follow-ups). Used by the upgraded
  // Leads / Appointments tabs below.
  const salesData = useSalesData(currentUser.id, false);

  // Dealer KYC gate: a dealer whose application is pending admin approval must
  // NOT see the dealer dashboard. Only after approval may they participate in
  // auctions, so the dashboard renders a locked "under review" screen instead.
  const [dealerPending, setDealerPending] = React.useState<null | boolean>(null);

  const checkDealerApproval = React.useCallback(async () => {
    if (currentUser.role !== "Dealer") {
      setDealerPending(false);
      return;
    }
    try {
      const { data: apps, error: appsErr } = await supabase
        .from("dealer_applications")
        .select("status")
        .eq("user_id", currentUser.id)
        .order("created_at", { ascending: false })
        .limit(1);
      if (!appsErr && Array.isArray(apps) && apps.length > 0) {
        setDealerPending(apps[0].status === "pending_approval" || apps[0].status === "rejected");
        return;
      }
    } catch (e) {}
    const localDealers = JSON.parse(localStorage.getItem("1stcars_cms_dealers") || "[]");
    const localMatch = localDealers.find(
      (d: any) => (d.email || "").toLowerCase() === (currentUser.email || "").toLowerCase()
    );
    if (localMatch) {
      setDealerPending(
        localMatch.is_approved === false ||
        String(localMatch.status || "").toLowerCase() === "pending_approval" ||
        String(localMatch.status || "").toLowerCase() === "rejected"
      );
      return;
    }
    setDealerPending(currentUser.is_approved === false);
  }, [currentUser]);

  React.useEffect(() => {
    void checkDealerApproval();
  }, [checkDealerApproval]);

  // Live catalog: static cars + cars published through the CMS (Supabase "cars" table)
  const { cars: catalogCars } = useCatalogCars();

  // Common Database States
  const [profiles, setProfiles] = React.useState<Profile[]>([]);
  const [inspections, setInspections] = React.useState<Inspection[]>([]);
  const [offers, setOffers] = React.useState<Offer[]>([]);
  const [leads, setLeads] = React.useState<SalesNotification[]>([]);

  // Raw cars table rows (includes pending/unpublished records so Sales
  // Associates can manage the listings they uploaded, even before admin review)
  const [carRows, setCarRows] = React.useState<any[]>([]);

  // Sales Associate car upload wizard + own-listing edit state
  const [isCarWizardOpen, setIsCarWizardOpen] = React.useState(false);
  const [editingOwnCar, setEditingOwnCar] = React.useState<any | null>(null);
  const [ownCarDraft, setOwnCarDraft] = React.useState<Record<string, string | number>>({});
  const [isSavingOwnCar, setIsSavingOwnCar] = React.useState(false);

  // Dealer-offer decision confirmation — accepting or rejecting a cash bid is
  // high-stakes and immediate, so gate it behind an explicit confirm dialog.
  const [confirmOffer, setConfirmOffer] = React.useState<{ offer: Offer; action: "accepted" | "rejected" } | null>(null);

  // Buyer test-drive cancellation confirmation — same principle: releasing a
  // booked appointment is immediate, so ask before doing it.
  const [confirmCancelTd, setConfirmCancelTd] = React.useState<any | null>(null);

  // Sell-form-style catalog (brands/models/variants) shared with the admin
  // editor so Sales Associates upload with the exact same choices.
  const sellCatalog = React.useMemo<SellCatalog>(() => {
    const stored = getStoredSellCatalog();
    return mergeCatalog(
      catalogFromLegacy(defaultBrandData, defaultBrandLogos, DEFAULT_POPULAR_SELL_BRANDS),
      stored?.brands,
      stored?.removed
    );
  }, []);
  
  // Buyer-specific states
  const [savedCars, setSavedCars] = React.useState<string[]>([]);
  const [testDrives, setTestDrives] = React.useState<any[]>([]);
  const [orders, setOrders] = React.useState<OrderRow[]>([]);

  // Buyer test-drive split: upcoming/scheduled rows vs. cancelled history
  // (cancelled slots are kept for the record instead of being dropped).
  const activeTestDrives = testDrives.filter((td: any) => td.status !== "cancelled");
  const cancelledTestDrives = testDrives.filter((td: any) => td.status === "cancelled");

  // Real-time alerts feed hook
  const { notifications: userNotifs, unreadCount, markRead, markAllRead } = useNotifications(currentUser?.id);

  // Selected sub-views / modal triggers
  const [selectedInspection, setSelectedInspection] = React.useState<Inspection | null>(null);
  // Inspector worklist filter: pending assignments vs. submitted history
  // (submitted rows used to vanish with no way to review them).
  const [inspectorListFilter, setInspectorListFilter] = React.useState<"pending" | "done">("pending");
  const [selectedDealerReport, setSelectedDealerReport] = React.useState<any | null>(null);
  const [reportForm, setReportForm] = React.useState({
    overallScore: 8.5,
    engine: "Excellent condition, silent compression",
    brakes: "90% brake pads remaining",
    electronics: "Diagnostics clear, no error codes",
    exterior: "Minor scratch on front-left door, original factory paint",
    interior: "Premium dry-cleaned interiors, minor leather scuff",
    notes: "Superb luxury segment car, highly recommended for dealer bidding."
  });

  const reloadAllData = async () => {
    setIsLoading(true);
    try {
      // Fetch in parallel (sequential round-trips made the overlay feel stuck).
      const [profsRes, inspsRes, offsRes, ldsRes, crsRes] = await Promise.all([
        withTimeout(supabase.from("profiles").select().order("created_at", { ascending: false })),
        withTimeout(supabase.from("inspections").select()),
        withTimeout(supabase.from("offers").select()),
        withTimeout(supabase.from("sales_notifications").select()),
        withTimeout(supabase.from("cars").select())
      ]);
      const profs = (profsRes as any)?.data;
      const insps = (inspsRes as any)?.data;
      const offs = (offsRes as any)?.data;
      const lds = (ldsRes as any)?.data;
      const crs = (crsRes as any)?.data;

      if (profs) setProfiles(profs);
      if (insps) setInspections(insps);
      if (offs) setOffers(offs);
      if (lds) setLeads(lds);
      if (Array.isArray(crs)) setCarRows(crs);

      // Buyer collections — Supabase is the source of truth for a signed-in
      // buyer (cross-device persistence); localStorage stays as the mock-mode
      // cache / fallback so an older database never breaks the dashboard.
      //
      // Scoping: every slice is pinned to THIS buyer. The local caches are
      // shared device-wide (legacy seeds + every booking made in the browser),
      // so they're filtered by the buyer's mobile number — the identifier the
      // booking / order was recorded under. Rows without a matching buyer
      // identity (global demo seeds, other buyers' slots on this device) are
      // never shown, otherwise one buyer booking a single car would see other
      // people's test drives in their "scheduled" list. The Supabase lead feed
      // (already per-mobile) wins whenever it is available.
      const myMobile = normMobile(currentUser.mobile);
      const localSaved = getSavedCarsLocal();
      const belongsToBuyer = (row: any) =>
        !myMobile || normMobile(row.buyer_mobile || row.mobile) === myMobile;
      let savedList = localSaved;
      let tdList = safeParseLocalArray("1stcars_test_drives").filter(belongsToBuyer);
      let orderList = safeParseLocalArray("1stcars_orders").filter(belongsToBuyer);

      if (isRealSupabase && currentUser?.id && currentUser.role === "Buyer") {
        try {
          const dbSaved = await withTimeout(loadSavedCarsFromDb(currentUser.id));
          if (dbSaved) {
            // The remote table is authoritative for a real buyer — it already
            // holds every car they liked while signed in, so merging the
            // device-local list back in would re-inject global demo seeds
            // into a real buyer's dashboard.
            savedList = [...dbSaved];
            setSavedCarsLocal(savedList);
          }
        } catch (e) {
          console.warn("[buyer] saved-cars sync skipped:", e);
        }

        // The buyer's own bookings live in sales_notifications (written by
        // BookingModal / BuyNowCheckout). RLS scopes the read to this buyer
        // via profiles.mobile (see public/saved_cars.sql); if the policy is
        // not deployed yet the query errors and we keep the local cache.
        try {
          const { data: dbLeads, error: leadsErr } = (await withTimeout(
            supabase
              .from("sales_notifications")
              .select("*")
              .order("created_at", { ascending: false }) as any
          )) as { data: any; error: any };
          if (!leadsErr && Array.isArray(dbLeads)) {
            const mine = myMobile
              ? dbLeads.filter(
                  (l: any) =>
                    normMobile(l.mobile) === myMobile &&
                    (l.type === "test_drive" || l.type === "buy_now") &&
                    // Keep cancelled test drives (shown as history); drop
                    // cancelled buy-now rows from wallet/orders entirely.
                    (l.type === "test_drive" || String(l.status || "") !== "cancelled")
                )
              : [];
            tdList = mine.filter((l: any) => l.type === "test_drive").map(testDriveFromLead);
            orderList = mine.filter((l: any) => l.type === "buy_now").map(orderFromLead);
          }
        } catch (e) {
          console.warn("[buyer] Supabase lead sync skipped:", e);
        }
      }
      setSavedCars(savedList);
      setTestDrives(tdList);
      setOrders(orderList);

      // Refresh top level state as well
      if (onReloadAllData) {
        onReloadAllData();
      }

    } catch (err) {
      console.error("Error loading dashboard data", err);
    } finally {
      setIsLoading(false);
      setHasLoadedOnce(true);
    }
  };

  React.useEffect(() => {
    reloadAllData();
    // Default sub-tab based on role
    switch (currentUser.role) {
      case "Buyer": setActiveTab("overview"); break;
      case "Seller": setActiveTab("overview"); break;
      case "Dealer": setActiveTab("auctions"); break;
      case "Inspector": setActiveTab("assigned"); break;
      case "Sales Associate": setActiveTab("overview"); break;
      case "Admin": setActiveTab("overview"); break;
    }
  }, [currentUser]);

  // Safety net: never let the first-load overlay trap the dashboard if a
  // backend request stalls (poor mobile network / paused Supabase project).
  // Panels render with whatever data arrived; AdminCMS keeps its own spinner.
  React.useEffect(() => {
    if (hasLoadedOnce) return;
    const t = window.setTimeout(() => {
      setIsLoading(false);
      setHasLoadedOnce(true);
    }, 15000);
    return () => window.clearTimeout(t);
  }, [hasLoadedOnce]);

  // Keep the seller's Dealer Offers Bids tab fresh without forcing a
  // full-dashboard reload — mirrors the auction tab's 30s poll (see
  // SellerAuctions) so a new bid appears while the seller is looking at offers.
  React.useEffect(() => {
    if (currentUser.role !== "Seller" || activeTab !== "offers") return;
    const poll = window.setInterval(async () => {
      try {
        const { data: offs } = await supabase.from("offers").select();
        const { data: insps } = await supabase.from("inspections").select();
        if (offs) setOffers(offs);
        if (insps) setInspections(insps);
      } catch (e) {
        console.warn("[seller] offers poll skipped:", e);
      }
    }, 30000);
    return () => window.clearInterval(poll);
  }, [currentUser.role, activeTab]);

  // Handle Buyer: Cancel Test Drive — gates the action behind a confirmation
  // and keeps the row as "cancelled" history instead of deleting it. For
  // Supabase-sourced bookings the lead is also marked cancelled on the server
  // when RLS allows it (public/saved_cars.sql); staff-restricted DBs keep the
  // local update and never throw.
  const handleCancelTestDrive = (id: string) => {
    setTestDrives(prev =>
      prev.map((td: any) => (td.id === id ? { ...td, status: "cancelled" } : td))
    );
    try {
      // Mark only this slot cancelled in the device-wide cache — the state is
      // buyer-scoped, so persisting it back wholesale would wipe other
      // buyers' bookings made on this browser.
      const fullLocal = safeParseLocalArray("1stcars_test_drives").map((td: any) =>
        td.id === id ? { ...td, status: "cancelled" } : td
      );
      localStorage.setItem("1stcars_test_drives", JSON.stringify(fullLocal));
    } catch {
      /* non-fatal */
    }
    if (isRealSupabase && id) {
      void (async () => {
        try {
          await supabase.from("sales_notifications").update({ status: "cancelled" }).eq("id", id);
        } catch (err) {
          console.warn("[buyer] cancel test-drive sync skipped:", err);
        }
      })();
    }
  };

  // Handle Seller: Accept / Decline Dealer Offer
  const handleSellerOfferAction = async (offerId: string, action: "accepted" | "rejected") => {
    const targetOffer = offers.find(o => o.id === offerId);
    // Only the owner of the inspected car may act on its offers.
    const ownsInspection = targetOffer
      ? inspections.some(i => i.id === targetOffer.inspection_id && i.seller_id === currentUser.id)
      : false;
    if (!targetOffer || !ownsInspection) {
      toast.error("You can only accept or reject offers placed on your own cars.");
      return;
    }

    // 1. Update Offer
    await supabase.from("offers").update({ status: action }).eq("id", offerId);
    
    // 2. If accepted, update the associated inspection to 'sold'
    if (action === "accepted") {
      await supabase.from("inspections").update({ status: "sold" }).eq("id", targetOffer.inspection_id);
      
      // Also simulate putting this in buyer orders just in case
      const associatedInsp = inspections.find(i => i.id === targetOffer.inspection_id);
      if (associatedInsp) {
        const currentOrders = [...orders, {
          id: `ord-${Math.random().toString(36).substr(2, 5)}`,
          car_id: "custom",
          car_title: `${associatedInsp.year} ${associatedInsp.brand} ${associatedInsp.model}`,
          price: targetOffer.offer_amount,
          date: new Date().toISOString().split("T")[0],
          status: "Awaiting Logistics Dispatch"
        }];
        setOrders(currentOrders);
        localStorage.setItem("1stcars_orders", JSON.stringify(currentOrders));
      }
    }
    reloadAllData();
  };

  // Dealer bidding is handled by DealerAuctions (canonical auctionService.placeBid).

  // Handle Inspector: Upload 120-Point Report Checklist
  const handleUploadReport = async (inspectionId: string, reportData: Full120PointReport) => {
    const targetInsp = inspections.find(i => i.id === inspectionId) || selectedInspection;

    // 1. Update the inspection item as completed with full 120-point report.
    // `.select("id")` detects the silent zero-row case (RLS denial / stale
    // id) so a failed save can never show a success toast.
    const { data: saved, error: reportErr } = await supabase.from("inspections").update({
      status: "completed",
      overall_score: reportData.overallScorePercent ? Number((reportData.overallScorePercent / 10).toFixed(1)) : 9.5,
      report_engine: reportData.categories[0]?.summary || "",
      report_exterior: reportData.categories[1]?.summary || "",
      report_brakes: reportData.categories[2]?.summary || "",
      report_electronics: reportData.categories[3]?.summary || "",
      report_interior: reportData.categories[5]?.summary || "",
      report_120_json: JSON.stringify(reportData),
      report_150_json: JSON.stringify(reportData),
      notes: reportData.notes,
      is_certified: reportData.isCertified
    }).eq("id", inspectionId).select("id");
    if (reportErr || !saved || saved.length === 0) {
      toast.error("Could not save the inspection report: " + (reportErr ? errorMessage(reportErr) : "the inspection was not found or is no longer assigned to you."));
      return;
    }

    // 2. Auto-list this certified car in the Live Dealer Auction via the canonical engine.
    //    (DRAFT -> READY -> SCHEDULED -> LIVE, 24h window — same live-listing the
    //    legacy direct insert used to fake, but now every write is the engine's.)
    if (targetInsp) {
      const actor: AuctionActor = { userId: currentUser.id, role: currentUser.role };
      const basePrice = targetInsp.year > 2020 ? 800000 : 400000;
      try {
        await auctionService.createAndLaunch(actor, {
          car_id: targetInsp.car_id || null,
          inspection_id: targetInsp.id,
          starting_bid: basePrice,
          reserve_price: 0,
          minimum_increment: 25000,
          starts_at: new Date().toISOString(),
          ends_at: new Date(Date.now() + 3600000 * 24).toISOString()
        });

        // Notify Admin
        await notificationService.triggerReportSubmitted({
          inspectionId: targetInsp.id,
          inspectorName: currentUser.name,
          brand: targetInsp.brand,
          model: targetInsp.model,
          score: reportData.overallScorePercent
        });
      } catch (err) {
        toast.error(`Report saved, but the auction could not be auto-listed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    toast.success("120-Point Certified Inspection Report uploaded! Vehicle is now certified and ready for Admin to put up for auction.");
    setSelectedInspection(null);
    reloadAllData();
  };

  // Handle Sales Associate Actions
  const handleLeadStatus = async (id: string, newStatus: "contacted" | "resolved") => {
    await supabase.from("sales_notifications").update({ status: newStatus }).eq("id", id);
    reloadAllData();
  };

  // Sales Associate uploads a new car -> saved as "pending" so it stays hidden
  // from the public website until an admin approves it.
  const handleSalesUploadCar = async (record: any) => {
    const finalRecord = {
      ...record,
      status: "pending",
      created_by: currentUser.id,
      created_by_name: currentUser.name,
      created_at: new Date().toISOString()
    };
    const { error } = await saveCar(finalRecord);
    if (error) throw error;

    // Alert every admin profile so the review desk knows a listing is waiting.
    const { data: admins } = await supabase.from("profiles").select("id").eq("role", "Admin");
    const adminList = admins || [{ id: "u-admin" }];
    await Promise.all(adminList.map((admin: { id: string }) =>
      notificationService.createNotification({
        recipientId: admin.id,
        senderId: currentUser.id,
        title: "New Car Awaits Approval",
        message: `Sales Associate ${currentUser.name} uploaded ${record.brand} ${record.model} (${record.year}) at ₹${Number(record.price).toLocaleString("en-IN")}. Review it in Admin CMS > Cars to publish it live.`,
        type: "action",
        metadata: { car_title: `${record.brand} ${record.model}`, status: "pending" }
      })
    ));

    setIsCarWizardOpen(false);
    toast.success(`${record.brand} ${record.model} submitted to Admin for review. It will go live on the website after approval.`);
    setActiveTab("my_cars");
    reloadAllData();
    setTimeout(() => window.dispatchEvent(new Event("1stcars_settings_updated")), 0);
  };

  // Cars uploaded by THIS associate (never other associates' listings).
  const myCars = React.useMemo(() => {
    return carRows.filter((c) => {
      const owner = c.created_by || c.payload?.created_by;
      return owner && String(owner) === String(currentUser.id);
    });
  }, [carRows, currentUser.id]);

  const openEditOwnCar = (car: any) => {
    // Payload-aware flatten so photos in payload survive the edit round-trip.
    const data = flattenCarRow(car);
    setEditingOwnCar(car);
    setOwnCarDraft({
      variant: data.variant || "",
      color: data.color || "",
      price: data.price ?? "",
      km_driven: data.km_driven ?? data.mileage ?? "",
      fuel: data.fuel || "Petrol",
      transmission: data.transmission || "Automatic",
      bodyType: data.bodyType || "Sedan",
      city: data.city || "Surat",
      reg_number: data.reg_number || ""
    });
  };

  const handleSaveOwnCar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingOwnCar) return;
    const draft = { ...ownCarDraft };
    const price = Number(draft.price);
    if (isNaN(price) || price <= 0) {
      toast.error("Please enter a valid selling price.");
      return;
    }
    const kmDriven = Number(draft.km_driven);
    if (isNaN(kmDriven) || kmDriven <= 0) {
      toast.error("Please enter a valid KM driven.");
      return;
    }

    setIsSavingOwnCar(true);
    try {
      // Payload-aware flatten: keeps payload photos/inspection/etc. intact so
      // the partial draft below never erases them on save.
      const current = flattenCarRow(editingOwnCar);
      const mergedRecord = {
        ...current,
        ...draft,
        price,
        km_driven: kmDriven,
        mileage: kmDriven,
        emi: calculateListingEmi(price),
        id: editingOwnCar.id,
        created_by: current.created_by || currentUser.id,
        created_by_name: current.created_by_name || currentUser.name
      };
      const { error } = await saveCar(mergedRecord, editingOwnCar.id);
      if (error) throw error;

      setEditingOwnCar(null);
      toast.success("Your car listing has been updated.");
      reloadAllData();
      setTimeout(() => window.dispatchEvent(new Event("1stcars_settings_updated")), 0);
    } catch (err) {
      toast.error("Failed to update car: " + errorMessage(err));
    } finally {
      setIsSavingOwnCar(false);
    }
  };

  // Offers placed on THIS seller's own inspected cars (never other sellers').
  const sellerOffers = React.useMemo(() => {
    if (currentUser.role !== "Seller") return [];
    const sellerInspIds = new Set(inspections.filter(i => i.seller_id === currentUser.id).map(i => i.id));
    return offers.filter(o => sellerInspIds.has(o.inspection_id));
  }, [currentUser, inspections, offers]);

  // Seller-owned auctions — polled so the Overview tiles and menu badges stay
  // live without the seller having to open the auctions tab (mirrors the
  // auction tab's own 30s refresh; local mode scopes by seller_id).
  const [sellerAuctions, setSellerAuctions] = React.useState<AuctionRecord[]>([]);
  React.useEffect(() => {
    if (currentUser.role !== "Seller") return;
    let mounted = true;
    const load = async () => {
      try {
        const list = await auctionService.listAuctions({ userId: currentUser.id, role: currentUser.role });
        if (mounted) setSellerAuctions(list);
      } catch (e) {
        console.warn("[seller] auctions overview sync skipped:", e);
      }
    };
    void auctionService.ensureDemo().then(() => load());
    const poll = window.setInterval(() => { void load(); }, 30000);
    return () => { mounted = false; window.clearInterval(poll); };
  }, [currentUser.id, currentUser.role]);

  // Seller's own inspection requests (shared by the Overview hub and the
  // Inspection Status tab) — matched by seller id, or vendor mobile/email.
  const sellerInspections = React.useMemo(() => {
    if (currentUser.role !== "Seller") return [];
    return inspections.filter(i =>
      i.seller_id === currentUser.id ||
      (i.seller_mobile && i.seller_mobile === currentUser.mobile) ||
      (!!i.seller_email && !!currentUser.email && i.seller_email.toLowerCase() === currentUser.email.toLowerCase())
    );
  }, [currentUser, inspections]);

  const inspCount = (s: string) => sellerInspections.filter(i => i.status === s).length;
  const auctionsReviewCount = sellerAuctions.filter(a => a.status === "SELLER_REVIEW").length;
  const auctionsLiveCount = sellerAuctions.filter(a => AUCTION_OPEN_STATES.includes(a.status)).length;
  const pendingOffersCount = sellerOffers.filter(o => o.status === "pending").length;
  const hasAnySellerActivity = auctionsReviewCount + auctionsLiveCount + pendingOffersCount + sellerInspections.length > 0;

  // Dealer KYC gate: show a locked "under review" screen instead of the dealer
  // dashboard until the Admin approves the application.
  if (currentUser.role === "Dealer" && dealerPending === true) {
    return (
<div className="bg-[#FAF9F6] min-h-screen pt-4 pb-16 text-left">
        <div className="max-w-2xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="bg-white border border-amber-200 rounded-3xl shadow-sm p-6 sm:p-10 space-y-6 text-center">
            <div className="mx-auto w-16 h-16 rounded-2xl bg-amber-100 flex items-center justify-center">
              <Clock className="h-8 w-8 text-amber-600" />
            </div>
            <div className="space-y-2">
              <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">
                Dealer Application Under Review
              </h1>
              <p className="text-sm text-slate-500 font-medium leading-relaxed">
                Hi <strong className="text-slate-800">{currentUser.name}</strong>, your dealer application has been
                submitted to the Admin for review. Your Visiting Card and Aadhar Card are being verified.
              </p>
            </div>

            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 text-left text-xs text-amber-800 font-semibold space-y-1.5">
              <p>⏳ Status: <strong>Pending Admin Approval</strong></p>
              <p>🏢 Dealership: <strong>{currentUser.name}</strong> • 📍 {currentUser.city}</p>
              <p>📧 {currentUser.email}</p>
            </div>

            <p className="text-xs text-slate-400 font-medium leading-relaxed">
              You'll get access to live auctions, bidding, and the full Dealer Dashboard as soon as your
              application is approved. No action needed from your side right now.
            </p>

            <div className="flex flex-col sm:flex-row gap-3 pt-2">
              <Button
                onClick={() => { void checkDealerApproval(); }}
                className="flex-1 bg-[#2E7D32] hover:bg-[#25632a] text-white font-black uppercase tracking-wider text-xs h-11 rounded-xl"
              >
                <RefreshCw className="h-4 w-4" /> Check Approval Status
              </Button>
              <Button
                onClick={onLogout}
                className="flex-1 bg-rose-600 hover:bg-rose-700 text-white font-black uppercase tracking-wider text-xs h-11 rounded-xl"
              >
                Logout
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-[#FAF9F6] min-h-screen pt-4 pb-16 text-left">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4">
        
        {/* Dashboard Heading & Meta Info */}
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 bg-white border border-[#2E7D32]/10 p-4 sm:p-6 rounded-3xl shadow-xs">
          <div className="space-y-1">
            <h1 className="text-2xl md:text-3xl font-black text-slate-900 tracking-tighter">
              Welcome back, <span className="text-[#2E7D32]">{currentUser.name}</span>
            </h1>
            <p className="text-xs text-slate-400 font-semibold flex items-center gap-1">
              <MapPin className="h-3.5 w-3.5 text-slate-400" /> Location: <strong className="text-slate-800">{currentUser.city}</strong>
            </p>
          </div>

        </div>

        {/* LOADING STATE */}
        <div className="relative">
          <div className="space-y-4">
            {/* Live System Alerts Hub — redesigned: compact feed + full-screen command center */}
            {userNotifs.length > 0 && (
              <LiveSystemAlertsHub
                notifications={userNotifs}
                unreadCount={unreadCount}
                onMarkRead={markRead}
                onMarkAllRead={markAllRead}
                roleName={currentUser.role}
              />
            )}

            <div className={`grid grid-cols-1 ${(currentUser.role as string) !== "Admin" ? "lg:grid-cols-[280px_minmax(0,1fr)]" : ""} gap-4 lg:gap-6 items-start`}>
            
            {/* LEFT BAR: SUB-NAVIGATION */}
            {(currentUser.role as string) !== "Admin" && (
              <div className="w-full bg-white border border-[#2E7D32]/10 rounded-3xl p-4 lg:p-5 shadow-sm space-y-4 transition-all duration-200 lg:sticky lg:top-4">
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-2.5 px-1">
                  <span className="h-9 w-9 bg-[#2E7D32]/10 border border-[#2E7D32]/15 rounded-xl flex items-center justify-center text-[#2E7D32] shrink-0">
                    <LayoutDashboard className="h-4.5 w-4.5" />
                  </span>
                  <div className="leading-tight">
                    <p className="text-sm font-black text-slate-900">Dashboard Hub</p>
                    <p className="text-[11px] font-semibold text-slate-400">{currentUser.role} workspace</p>
                  </div>
                </div>
              </div>
              
              <div className="flex flex-col gap-1">
                {/* BUYER LINKS */}
                {currentUser.role === "Buyer" && (
                  <>
                    {[
                      { id: "overview", label: "Overview", icon: LayoutDashboard },
                      { id: "saved_cars", label: "Saved Cars Collection", icon: Heart, count: savedCars.length },
                      { id: "test_drives", label: "My Test Drive Bookings", icon: Calendar, count: activeTestDrives.length },
                      { id: "orders", label: "Active Orders & Deposits", icon: CreditCard, count: orders.length }
                    ].map(tab => (
                      <button
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)} title={tab.label}
                        className={`group w-full flex items-center gap-3 rounded-xl px-3.5 py-3 text-left text-sm font-semibold transition-all cursor-pointer ${
                          activeTab === tab.id 
                            ? "bg-[#2E7D32]/10 text-[#2E7D32] border border-[#2E7D32]/20 shadow-sm" 
                            : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 border border-transparent"
                        }`}
                      >
                        <tab.icon className="h-4.5 w-4.5 shrink-0" />
                        <span className="flex-1 whitespace-nowrap">{tab.label}</span>
                        {((tab as any).count || 0) > 0 && (
                          <span className="inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-rose-600 text-white text-[10px] font-black tabular-nums shadow-sm">
                            {(tab as any).count}
                          </span>
                        )}
                        {activeTab !== tab.id && (
                          <ArrowRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-[#2E7D32] transition-colors opacity-0 group-hover:opacity-100" />
                        )}
                      </button>
                    ))}
                  </>
                )}

                {/* SELLER LINKS */}
                {currentUser.role === "Seller" && (
                  <>
                    {[
                      { id: "overview", label: "Overview", icon: LayoutDashboard },
                      { id: "auctions", label: "My Car Auctions", icon: Gavel, count: auctionsReviewCount },
                      { id: "offers", label: "Direct Dealer Offers", icon: DollarSign, count: pendingOffersCount },
                      { id: "inspections", label: "Inspection Status", icon: ClipboardList }
                    ].map(tab => (
                      <button
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)}
                        title={tab.label}
                        className={`group w-full flex items-center gap-3 rounded-xl px-3.5 py-3 text-left text-sm font-semibold transition-all cursor-pointer ${
                          activeTab === tab.id
                            ? "bg-[#2E7D32]/10 text-[#2E7D32] border border-[#2E7D32]/20 shadow-sm"
                            : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 border border-transparent"
                        }`}
                      >
                        <tab.icon className="h-4.5 w-4.5 shrink-0" />
                        <span className="flex-1 whitespace-nowrap">{tab.label}</span>
                        {((tab as any).count || 0) > 0 && (
                          <span className="inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-rose-600 text-white text-[10px] font-black tabular-nums shadow-sm">
                            {(tab as any).count}
                          </span>
                        )}
                        {activeTab !== tab.id && (
                          <ArrowRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-[#2E7D32] transition-colors opacity-0 group-hover:opacity-100" />
                        )}
                      </button>
                    ))}
                  </>
                )}

                {/* DEALER LINKS */}
                {currentUser.role === "Dealer" && (
                  <>
                    {[
                      { id: "auctions", label: "Live Auctions Arena", icon: Hammer },
                      { id: "dealer_inventory", label: "My Purchased Stock", icon: Car }
                    ].map(tab => (
                      <button
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)} title={tab.label}
                        className={`group w-full flex items-center gap-3 rounded-xl px-3.5 py-3 text-left text-sm font-semibold transition-all cursor-pointer ${
                          activeTab === tab.id 
                            ? "bg-[#2E7D32]/10 text-[#2E7D32] border border-[#2E7D32]/20 shadow-sm" 
                            : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 border border-transparent"
                        }`}
                      >
                        <tab.icon className="h-4.5 w-4.5 shrink-0" />
                        <span className="flex-1 whitespace-nowrap">{tab.label}</span>
                        {((tab as any).count || 0) > 0 && (
                          <span className="inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-rose-600 text-white text-[10px] font-black tabular-nums shadow-sm">
                            {(tab as any).count}
                          </span>
                        )}
                        {activeTab !== tab.id && (
                          <ArrowRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-[#2E7D32] transition-colors opacity-0 group-hover:opacity-100" />
                        )}
                      </button>
                    ))}
                  </>
                )}

                {/* INSPECTOR LINKS */}
                {currentUser.role === "Inspector" && (
                  <>
                    {[
                      { id: "assigned", label: "Assigned Field Checklist", icon: ClipboardList }
                    ].map(tab => (
                      <button
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)} title={tab.label}
                        className={`group w-full flex items-center gap-3 rounded-xl px-3.5 py-3 text-left text-sm font-semibold transition-all cursor-pointer ${
                          activeTab === tab.id 
                            ? "bg-[#2E7D32]/10 text-[#2E7D32] border border-[#2E7D32]/20 shadow-sm" 
                            : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 border border-transparent"
                        }`}
                      >
                        <tab.icon className="h-4.5 w-4.5 shrink-0" />
                        <span className="flex-1 whitespace-nowrap">{tab.label}</span>
                        {((tab as any).count || 0) > 0 && (
                          <span className="inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-rose-600 text-white text-[10px] font-black tabular-nums shadow-sm">
                            {(tab as any).count}
                          </span>
                        )}
                        {activeTab !== tab.id && (
                          <ArrowRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-[#2E7D32] transition-colors opacity-0 group-hover:opacity-100" />
                        )}
                      </button>
                    ))}
                  </>
                )}

                {/* SALES ASSOCIATE LINKS */}
                {currentUser.role === "Sales Associate" && (
                  <>
                    {[
                      { id: "overview", label: "CRM Overview", icon: LayoutDashboard },
                      { id: "leads", label: "CRM Active Leads Desk", icon: ClipboardList },
                      { id: "follow_ups", label: "Follow-ups", icon: AlarmClock },
                      { id: "appointments", label: "Appointments", icon: Calendar },
                      { id: "test_drives", label: "Test Drives", icon: CalendarClock },
                      { id: "pipeline", label: "Sales Pipeline", icon: GitBranch },
                      { id: "my_cars", label: "My Car Listings", icon: Car },
                      { id: "upload_car", label: "Upload New Car", icon: Upload },
                      { id: "activities", label: "Activities", icon: History }
                    ].map(tab => (
                      <button
                        key={tab.id}
                        onClick={() => setActiveTab(tab.id)} title={tab.label}
                        className={`group w-full flex items-center gap-3 rounded-xl px-3.5 py-3 text-left text-sm font-semibold transition-all cursor-pointer ${
                          activeTab === tab.id 
                            ? "bg-[#2E7D32]/10 text-[#2E7D32] border border-[#2E7D32]/20 shadow-sm" 
                            : "text-slate-600 hover:bg-slate-50 hover:text-slate-900 border border-transparent"
                        }`}
                      >
                        <tab.icon className="h-4.5 w-4.5 shrink-0" />
                        <span className="flex-1 whitespace-nowrap">{tab.label}</span>
                        {((tab as any).count || 0) > 0 && (
                          <span className="inline-flex items-center justify-center min-w-[1.25rem] h-5 px-1.5 rounded-full bg-rose-600 text-white text-[10px] font-black tabular-nums shadow-sm">
                            {(tab as any).count}
                          </span>
                        )}
                        {activeTab !== tab.id && (
                          <ArrowRight className="h-3.5 w-3.5 text-slate-300 group-hover:text-[#2E7D32] transition-colors opacity-0 group-hover:opacity-100" />
                        )}
                      </button>
                    ))}
                  </>
                )}

              </div>

              {currentUser.role === "Seller" && onNavigateToSell && (
                <>
                  <div className="h-px bg-slate-100" />
                  <button
                    onClick={onNavigateToSell}
                    className="w-full flex items-center justify-center gap-2 rounded-xl bg-[#2E7D32] hover:bg-[#25632a] text-white text-xs font-black uppercase tracking-wider h-11 px-4 shadow-sm transition-colors cursor-pointer"
                  >
                    <Upload className="h-4 w-4" /> Sell a New Car
                  </button>
                </>
              )}
            </div>
          )}

            {/* RIGHT BAR: MAIN WORKSPACE CONTAINER */}
            <div className="w-full space-y-4">
              
              {/* =======================================================
                  1. BUYER DASHBOARD TABS 
                  ======================================================= */}
              
              {/* Buyer Overview — KPI hub that links into the buyer tabs */}
              {currentUser.role === "Buyer" && activeTab === "overview" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div>
                      <h3 className="font-black text-xl text-slate-900 tracking-tight">Your Buying Overview</h3>
                      <p className="text-xs text-slate-400 mt-0.5">Saved cars, upcoming test drives and active deposits at a glance.</p>
                    </div>
                    <Button
                      onClick={onNavigateToInventory}
                      className="bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-10 px-4 rounded-xl shrink-0 flex items-center gap-1.5"
                    >
                      <Car className="h-4 w-4" /> Browse Inventory
                    </Button>
                  </div>

                  <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                    <button
                      onClick={() => setActiveTab("saved_cars")}
                      className="text-left bg-white border border-slate-100 hover:border-rose-300 rounded-2xl p-4 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <Heart className="h-5 w-5 text-rose-600" />
                        <span className="text-base font-black text-slate-900 tabular-nums">{savedCars.length}</span>
                      </div>
                      <p className="text-[11px] font-bold text-slate-500 leading-none mt-3">Saved Cars</p>
                      <p className="text-[10px] text-slate-400 font-semibold mt-1">Vehicles you've favorited</p>
                    </button>

                    <button
                      onClick={() => setActiveTab("test_drives")}
                      className="text-left bg-white border border-slate-100 hover:border-emerald-300 rounded-2xl p-4 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <Calendar className="h-5 w-5 text-emerald-600" />
                        <span className="text-base font-black text-slate-900 tabular-nums">{activeTestDrives.length}</span>
                      </div>
                      <p className="text-[11px] font-bold text-slate-500 leading-none mt-3">Test Drives</p>
                      <p className="text-[10px] text-slate-400 font-semibold mt-1">Upcoming appointments scheduled</p>
                    </button>

                    <button
                      onClick={() => setActiveTab("orders")}
                      className="text-left bg-white border border-slate-100 hover:border-amber-300 rounded-2xl p-4 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <CreditCard className="h-5 w-5 text-amber-600" />
                        <span className="text-base font-black text-slate-900 tabular-nums">{orders.length}</span>
                      </div>
                      <p className="text-[11px] font-bold text-slate-500 leading-none mt-3">Deposits & Bookings</p>
                      <p className="text-[10px] text-slate-400 font-semibold mt-1">Escrow-secured transactions</p>
                    </button>
                  </div>

                  {savedCars.length === 0 && activeTestDrives.length === 0 && orders.length === 0 && (
                    <div className="p-4 sm:p-5 bg-[#FAF9F6] border border-dashed border-slate-200 rounded-2xl text-center space-y-1.5">
                      <Car className="h-9 w-9 text-[#2E7D32] mx-auto" />
                      <p className="text-xs font-black text-slate-700 uppercase tracking-wider">Your buying journey starts here</p>
                      <p className="text-[11px] text-slate-400 font-semibold">Save cars you like, book a test drive, and put a token down securely.</p>
                      <Button
                        onClick={onNavigateToInventory}
                        className="mt-2 bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-9 px-4 rounded-xl"
                      >
                        <Car className="h-3.5 w-3.5 mr-1.5" /> Browse Cars
                      </Button>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2 pt-1">
                    {[
                      { label: "See My Saved Cars", target: "saved_cars" },
                      { label: "See Test Drives", target: "test_drives" },
                      { label: "See Deposits", target: "orders" }
                    ].map((q) => (
                      <button
                        key={q.target}
                        onClick={() => setActiveTab(q.target)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold border border-slate-200 text-slate-600 hover:border-[#2E7D32]/40 hover:text-slate-800 transition-colors cursor-pointer"
                      >
                        <ArrowRight className="h-3 w-3" /> {q.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Saved Cars Collection */}
              {currentUser.role === "Buyer" && activeTab === "saved_cars" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">Saved Premium Cars</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Quick access to vehicles you saved for review.</p>
                  </div>

                  {savedCars.length > 0 ? (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {catalogCars.filter(car => savedCars.includes(car.id)).map(car => {
                        const firstImage = Array.isArray(car.images) && car.images.length ? car.images[0] : car.image_url;
                        return (
                        <div key={car.id} className="border border-slate-100 rounded-2xl p-3 bg-[#FAF9F6] flex items-center gap-3">
                          {firstImage ? (
                            <img
                              src={firstImage}
                              alt={`${car.brand} ${car.model}`}
                              className="h-24 w-28 rounded-xl object-cover bg-slate-100 shrink-0"
                              loading="lazy"
                            />
                          ) : (
                            <div className="h-24 w-28 rounded-xl bg-[#2E7D32]/5 border border-[#2E7D32]/10 flex items-center justify-center shrink-0">
                              <Car className="h-6 w-6 text-[#2E7D32]/40" />
                            </div>
                          )}
                          <div className="flex-1 min-w-0 space-y-1">
                            <span className="text-[10px] font-black text-[#2E7D32] uppercase tracking-widest">{car.brand}</span>
                            <h4 className="font-black text-slate-900 text-sm leading-none truncate">{car.model}</h4>
                            <p className="text-[10px] text-slate-400 font-semibold">{car.year} • {car.fuel} • {car.transmission}</p>
                            <div className="text-sm font-black text-slate-900 pt-1">₹{inrFormat(car.price)}</div>
                          </div>
                          <Button
                            onClick={() => (onViewCar ? onViewCar(car.id) : onNavigateToInventory())}
                            size="sm"
                            className="bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-8 px-3 rounded-lg shrink-0"
                          >
                            Details
                          </Button>
                        </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl">
                      <Heart className="h-8 w-8 text-slate-300 mx-auto mb-2" />
                      <p className="text-xs text-slate-500 font-bold">Your collection is empty.</p>
                      <Button
                        variant="link"
                        onClick={onNavigateToInventory}
                        className="text-[#2E7D32] text-xs font-black uppercase tracking-wider mt-1"
                      >
                        Browse cars and click favorite
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* Test Drives */}
              {currentUser.role === "Buyer" && activeTab === "test_drives" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">My Scheduled Test Drives</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Track your upcoming appointments with concierge associates.</p>
                  </div>

                  {activeTestDrives.length > 0 ? (
                    <div className="space-y-3">
                      {activeTestDrives.map((td: any) => (
                        <div key={td.id} className="border border-slate-100 rounded-2xl p-4 bg-[#FAF9F6] flex flex-col sm:flex-row justify-between sm:items-center gap-3">
                          <div className="space-y-1">
                            <span className="bg-emerald-50 text-[#2E7D32] border border-emerald-200 px-2.5 py-0.5 rounded-full text-[9px] uppercase tracking-widest font-black inline-block">
                              Status: {tdStatusLabel(td.status)}
                            </span>
                            <h4 className="font-black text-slate-900 text-sm">{td.car_title || td.vehicle || `${td.car_brand || ''} ${td.car_model || 'Car'}`}</h4>
                            <p className="text-[10px] text-slate-400 font-semibold">Appointment: {td.date || td.preferred_date} @ {td.time || td.preferred_time}</p>
                          </div>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setConfirmCancelTd(td)}
                            className="border-rose-100 hover:bg-rose-50 text-rose-600 font-bold text-[9px] uppercase tracking-wider h-8 rounded-lg"
                          >
                            Cancel Slot
                          </Button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl">
                      <Calendar className="h-8 w-8 text-slate-300 mx-auto mb-2" />
                      <p className="text-xs text-slate-500 font-bold">No upcoming test drives.</p>
                      <Button
                        variant="link"
                        onClick={onNavigateToInventory}
                        className="text-[#2E7D32] text-xs font-black uppercase tracking-wider mt-1"
                      >
                        Request virtual tour or test drive on details screen
                      </Button>
                    </div>
                  )}

                  {cancelledTestDrives.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest pt-1">Cancelled earlier</p>
                      {cancelledTestDrives.map((td: any) => (
                        <div key={td.id} className="border border-slate-100 rounded-2xl p-3 bg-slate-50/60 flex flex-col sm:flex-row justify-between sm:items-center gap-2 opacity-75">
                          <div className="space-y-0.5">
                            <span className="bg-rose-50 text-rose-500 border border-rose-100 px-2.5 py-0.5 rounded-full text-[9px] uppercase tracking-widest font-black inline-block">
                              Cancelled
                            </span>
                            <h4 className="font-black text-slate-700 text-sm">{td.car_title || td.vehicle || `${td.car_brand || ''} ${td.car_model || 'Car'}`}</h4>
                            <p className="text-[10px] text-slate-400 font-semibold">Was scheduled: {td.date || td.preferred_date} @ {td.time || td.preferred_time}</p>
                          </div>
                          <Button
                            variant="link"
                            size="sm"
                            onClick={onNavigateToInventory}
                            className="text-[#2E7D32] text-[10px] font-black uppercase tracking-wider h-8"
                          >
                            Rebook
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Orders */}
              {currentUser.role === "Buyer" && activeTab === "orders" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">Active Deposits & Bookings</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Secure escrow purchases logged for your account.</p>
                  </div>

                  {orders.length > 0 ? (
                    <div className="space-y-3">
                      {orders.map((ord) => (
                        <div key={ord.id} className="border border-slate-100 rounded-2xl p-4 bg-[#FAF9F6] flex flex-col sm:flex-row justify-between sm:items-center gap-3">
                          <div className="space-y-1">
                            <span className="bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full text-[9px] uppercase tracking-widest font-black inline-block">
                              {ord.status}
                            </span>
                            <h4 className="font-black text-slate-900 text-sm">{ord.car_title}</h4>
                            <p className="text-[10px] text-slate-400 font-semibold">Logged Date: {ord.date} • Order ID: {ord.id}</p>
                          </div>
                          <div className="text-right">
                            <p className="text-xs font-black text-slate-400 uppercase tracking-widest">Amount Paid</p>
                            <p className="text-base font-black text-slate-900">₹{inrFormat(Number(ord.price || 0))}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl">
                      <CreditCard className="h-8 w-8 text-slate-300 mx-auto mb-2" />
                      <p className="text-xs text-slate-500 font-bold">No active transactions.</p>
                      <Button
                        variant="link"
                        onClick={onNavigateToInventory}
                        className="text-[#2E7D32] text-xs font-black uppercase tracking-wider mt-1"
                      >
                        Browse cars to book
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* =======================================================
                  2. SELLER DASHBOARD TABS
                  ======================================================= */}
              
              {/* My Car Auctions (live bidding + settle results) */}
              {currentUser.role === "Seller" && activeTab === "auctions" && (
                <SellerAuctions currentUser={currentUser} />
              )}

              {/* Seller Overview — KPI hub that links into the money tabs */}
              {currentUser.role === "Seller" && activeTab === "overview" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div>
                      <h3 className="font-black text-xl text-slate-900 tracking-tight">Your Selling Overview</h3>
                      <p className="text-xs text-slate-400 mt-0.5">A snapshot of your cars, auctions and offers. Everything that needs your attention.</p>
                    </div>
                    {onNavigateToSell && (
                      <Button
                        onClick={onNavigateToSell}
                        className="bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-10 px-4 rounded-xl shrink-0 flex items-center gap-1.5"
                      >
                        <Upload className="h-4 w-4" /> Sell a New Car
                      </Button>
                    )}
                  </div>

                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                    <button
                      onClick={() => setActiveTab("auctions")}
                      className="text-left bg-white border border-slate-100 hover:border-violet-300 rounded-2xl p-4 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <AlarmClock className="h-5 w-5 text-violet-600" />
                        <span className="text-base font-black text-slate-900 tabular-nums">{auctionsReviewCount}</span>
                      </div>
                      <p className="text-[11px] font-bold text-slate-500 leading-none mt-3">Awaiting Your Decision</p>
                      <p className="text-[10px] text-slate-400 font-semibold mt-1">Closed auctions needing a yes/no</p>
                    </button>

                    <button
                      onClick={() => setActiveTab("auctions")}
                      className="text-left bg-white border border-slate-100 hover:border-[#2E7D32]/40 rounded-2xl p-4 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <Gavel className="h-5 w-5 text-[#2E7D32]" />
                        <span className="text-base font-black text-slate-900 tabular-nums">{auctionsLiveCount}</span>
                      </div>
                      <p className="text-[11px] font-bold text-slate-500 leading-none mt-3">Live Auctions</p>
                      <p className="text-[10px] text-slate-400 font-semibold mt-1">Dealers bidding on your cars now</p>
                    </button>

                    <button
                      onClick={() => setActiveTab("offers")}
                      className="text-left bg-white border border-slate-100 hover:border-amber-300 rounded-2xl p-4 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <DollarSign className="h-5 w-5 text-amber-600" />
                        <span className="text-base font-black text-slate-900 tabular-nums">{pendingOffersCount}</span>
                      </div>
                      <p className="text-[11px] font-bold text-slate-500 leading-none mt-3">Direct Offers Pending</p>
                      <p className="text-[10px] text-slate-400 font-semibold mt-1">Cash bids on your cars to review</p>
                    </button>

                    <button
                      onClick={() => setActiveTab("inspections")}
                      className="text-left bg-white border border-slate-100 hover:border-blue-300 rounded-2xl p-4 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between">
                        <ClipboardList className="h-5 w-5 text-blue-600" />
                        <span className="text-base font-black text-slate-900 tabular-nums">{sellerInspections.length}</span>
                      </div>
                      <p className="text-[11px] font-bold text-slate-500 leading-none mt-3">Cars in Inspection</p>
                      <p className="text-[10px] text-slate-400 font-semibold mt-1">
                        {inspCount("pending")} pending · {inspCount("assigned")} in progress · {inspCount("completed")} completed
                      </p>
                    </button>
                  </div>

                  {!hasAnySellerActivity && onNavigateToSell && (
                    <div className="p-4 sm:p-5 bg-[#FAF9F6] border border-dashed border-slate-200 rounded-2xl text-center space-y-1.5">
                      <Car className="h-9 w-9 text-[#2E7D32] mx-auto" />
                      <p className="text-xs font-black text-slate-700 uppercase tracking-wider">No active deals yet</p>
                      <p className="text-[11px] text-slate-400 font-semibold">Start by listing your car for a free doorstep inspection.</p>
                      <Button
                        onClick={onNavigateToSell}
                        className="mt-2 bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-9 px-4 rounded-xl"
                      >
                        <Upload className="h-3.5 w-3.5 mr-1.5" /> Sell a New Car
                      </Button>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2 pt-1">
                    {[
                      { label: "See My Car Auctions", target: "auctions" },
                      { label: "See Direct Offers", target: "offers" },
                      { label: "See Inspections", target: "inspections" }
                    ].map((q) => (
                      <button
                        key={q.target}
                        onClick={() => setActiveTab(q.target)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold border border-slate-200 text-slate-600 hover:border-[#2E7D32]/40 hover:text-slate-800 transition-colors cursor-pointer"
                      >
                        <ArrowRight className="h-3 w-3" /> {q.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Inspection Status */}
              {currentUser.role === "Seller" && activeTab === "inspections" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 space-y-4">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">My Car Inspections</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Track your 120-point home inspections and certification status in real time.</p>
                  </div>

                  {(() => {
                    const myInspections = sellerInspections;
                    return myInspections.length > 0 ? (
                    <div className="space-y-4">
                      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                        {[
                          { label: "Total Requests", value: myInspections.length, tone: "text-[#2E7D32]" },
                          { label: "Pending", value: inspCount("pending"), tone: "text-amber-600" },
                          { label: "In Progress", value: inspCount("assigned"), tone: "text-blue-600" },
                          { label: "Completed", value: inspCount("completed"), tone: "text-emerald-600" }
                        ].map((st) => (
                          <div key={st.label} className="bg-slate-50 border border-slate-100 rounded-xl p-3">
                            <p className="text-[11px] font-bold text-slate-500 leading-none">{st.label}</p>
                            <p className={`text-base font-black mt-1.5 tabular-nums ${st.tone}`}>{st.value}</p>
                          </div>
                        ))}
                      </div>

                      {myInspections.map(item => (
                        <div key={item.id} className="border border-slate-100 rounded-2xl p-5 bg-[#FAF9F6] space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/50 pb-3">
                            <div>
                              <span className="text-[11px] font-mono text-slate-400">ID: {item.id}</span>
                              <h4 className="font-black text-slate-900 text-base">{item.year} {item.brand} {item.model}</h4>
                              <p className="text-xs font-semibold text-slate-500">{item.variant} • {item.reg_number}</p>
                            </div>
                            <Badge className={`px-3 py-1 rounded-full text-[10px] font-bold border-none text-white ${
                              item.status === "pending" ? "bg-amber-600" :
                              item.status === "assigned" ? "bg-blue-600" :
                              item.status === "completed" ? "bg-emerald-600" :
                              item.status === "offered" ? "bg-sky-600" : "bg-purple-600"
                            }`}>
                              {item.status === "pending" ? "Pending" :
                               item.status === "assigned" ? "In Progress" :
                               item.status === "completed" ? "Completed" :
                               item.status === "offered" ? "Offers Received" :
                               item.status}
                            </Badge>
                          </div>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs font-bold text-slate-600">
                            <div className="flex items-start gap-1.5"><MapPin className="h-3.5 w-3.5 text-slate-400 shrink-0 mt-0.5" /> Inspection Location: <span className="text-slate-800">{item.address}</span></div>
                            <div className="flex items-start gap-1.5"><CalendarClock className="h-3.5 w-3.5 text-[#2E7D32] shrink-0 mt-0.5" /> Preferred Date/Slot: <span className="text-[#2E7D32]">{item.preferred_date} ({item.preferred_time})</span></div>
                          </div>

                          {item.overall_score && (
                            <div className="p-3 bg-emerald-50 border border-emerald-100 rounded-xl space-y-1">
                              <p className="text-[11px] font-bold text-emerald-800 flex items-center gap-1">
                                <ShieldCheck className="h-4 w-4 text-emerald-600" /> Inspector score: {item.overall_score}/10
                              </p>
                              <p className="text-xs font-medium text-slate-600 italic">"{item.notes}"</p>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl">
                      <ClipboardList className="h-8 w-8 text-slate-300 mx-auto mb-2" />
                      <p className="text-xs text-slate-500 font-bold">No active inspection requests found.</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">Submit your vehicle parameters through the Sell Car link!</p>
                    </div>
                    );
                  })()}
                </div>
              )}

              {/* Offers (Sellers can accept/reject dealer cash bids) */}
              {currentUser.role === "Seller" && activeTab === "offers" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 space-y-4">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">Direct Dealer Offers</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Cash offers dealers sent you directly for your cars, separate from live auction bids.</p>
                  </div>

                  {pendingOffersCount > 0 && (
                    <button
                      onClick={() => setActiveTab("auctions")}
                      className="w-full flex items-center justify-between gap-3 p-3 border border-violet-100 bg-violet-50/60 rounded-xl text-left hover:border-violet-300 transition-colors cursor-pointer"
                    >
                      <span className="text-[11px] font-bold text-violet-700">
                        Dealers may also be bidding live on your cars, {auctionsLiveCount} auction{auctionsLiveCount === 1 ? "" : "s"} open right now.
                      </span>
                      <span className="shrink-0 inline-flex items-center gap-1 text-[10px] font-black text-violet-800 uppercase tracking-wider">View live bids <ArrowRight className="h-3 w-3" /></span>
                    </button>
                  )}

                  {/* Only show offers placed on the current seller's own inspected cars */}
                  {sellerOffers.length > 0 ? (
                    <div className="space-y-4">
                      {sellerOffers.map(off => {
                        const associatedInsp = inspections.find(i => i.id === off.inspection_id);
                        return (
                          <div key={off.id} className="border border-slate-100 rounded-2xl p-5 bg-[#FAF9F6] flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
                            <div className="space-y-1">
                    <span className="text-xs font-bold text-[#2E7D32]">Dealer: {off.dealer_name}</span>
                    <h4 className="font-black text-slate-900 text-sm">
                      For: {associatedInsp ? `${associatedInsp.year} ${associatedInsp.brand} ${associatedInsp.model}` : "Custom Vehicle"}
                    </h4>
                    <p className="text-xs font-semibold text-slate-500">Bid status:
                      <span className={`ml-1 text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        off.status === "pending" ? "bg-amber-100 text-amber-700" :
                        off.status === "accepted" ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700"
                      }`}>
                        {off.status === "pending" ? "Pending" : off.status === "accepted" ? "Accepted" : "Rejected"}
                      </span>
                    </p>
                  </div>

                  <div className="flex items-center gap-4 w-full md:w-auto justify-between md:justify-end">
                    <div className="text-left md:text-right">
                      <p className="text-xs font-semibold text-slate-500">Offer amount</p>
                      <p className="text-lg font-black text-[#2E7D32]">₹{off.offer_amount.toLocaleString()}</p>
                    </div>

                    {off.status === "pending" && (
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          onClick={() => setConfirmOffer({ offer: off, action: "accepted" })}
                          className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold h-9 rounded-lg px-3"
                        >
                          Accept
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setConfirmOffer({ offer: off, action: "rejected" })}
                          className="border-rose-100 hover:bg-rose-50 text-rose-600 text-xs font-bold h-9 rounded-lg px-3 bg-white"
                        >
                          Reject
                        </Button>
                      </div>
                    )}
                  </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl">
                      <DollarSign className="h-8 w-8 text-slate-300 mx-auto mb-2" />
                      <p className="text-xs text-slate-500 font-bold">No direct offers placed on your cars yet.</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">Completed inspections enter dealer live bidding instantly.</p>
                      <Button
                        variant="link"
                        onClick={() => setActiveTab("auctions")}
                        className="text-[#2E7D32] text-xs font-black uppercase tracking-wider mt-1"
                      >
                        View live auction bids instead
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* =======================================================
                  3. DEALER DASHBOARD TABS
                  ======================================================= */}
              
              {/* Live Auctions */}
              {currentUser.role === "Dealer" && activeTab === "auctions" && (
                <DealerAuctions currentUser={currentUser} />
              )}

              {/* Purchased Stock */}
              {currentUser.role === "Dealer" && activeTab === "dealer_inventory" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">Purchased Showroom Stock</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Vehicles won in auctions and transferred legally.</p>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="border border-slate-100 rounded-2xl p-4 bg-[#FAF9F6] flex justify-between items-center">
                      <div className="space-y-1">
                        <span className="text-[10px] font-black text-emerald-700 uppercase tracking-widest bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                          Transfer Completed
                        </span>
                        <h4 className="font-black text-slate-900 text-sm">2018 Honda City V</h4>
                        <p className="text-[10px] text-slate-400 font-semibold">Delhi NCR • Petrol • Manual</p>
                      </div>
                      <div className="text-right">
                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest leading-none">Acquired Price</p>
                        <p className="text-sm font-black text-slate-800 mt-1">₹5,35,000</p>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* =======================================================
                  4. INSPECTOR DASHBOARD TABS
                  ======================================================= */}
              
              {/* Assigned Inspections */}
              {currentUser.role === "Inspector" && activeTab === "assigned" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">My Doorstep Inspection Worklist</h3>
                    <p className="text-xs text-slate-400 mt-0.5">Perform 120-point structural evaluations and upload report parameters.</p>
                  </div>

                  {(() => {
                    const assignedToMe = inspections.filter(i => i.status === "assigned" && i.inspector_id === currentUser.id);
                    const completedByMe = inspections.filter(i => i.inspector_id === currentUser.id && ["completed", "auctioned", "published", "sold", "offered"].includes(String(i.status || "").toLowerCase()));
                    const shown = inspectorListFilter === "pending" ? assignedToMe : completedByMe;
                    return (
                      <>
                        <div className="flex gap-1.5 flex-wrap">
                          {(["pending", "done"] as const).map((f) => (
                            <button
                              key={f}
                              onClick={() => setInspectorListFilter(f)}
                              className={`px-3 h-8 rounded-lg text-[9px] font-black uppercase tracking-widest border cursor-pointer transition-all ${
                                inspectorListFilter === f ? "bg-[#2E7D32] text-white border-[#2E7D32]" : "bg-white text-slate-500 border-slate-200 hover:bg-slate-50"
                              }`}
                            >
                              {f === "pending" ? `Pending (${assignedToMe.length})` : `Completed (${completedByMe.length})`}
                            </button>
                          ))}
                        </div>
                        {shown.length > 0 ? (
                          <div className="space-y-4">
                            {shown.map(item => (
                              <div key={item.id} className="border border-slate-100 rounded-2xl p-5 bg-[#FAF9F6] space-y-4">
                                <div className="flex flex-wrap justify-between items-center gap-2 border-b border-slate-200/50 pb-3">
                                  <div>
                                    <span className="text-[9px] font-mono text-slate-400">LEAD ID: {item.id}</span>
                                    <h4 className="font-black text-slate-900 text-base">{item.year} {item.brand} {item.model}</h4>
                                    <p className="text-xs text-slate-400 font-bold uppercase tracking-wider">{item.variant} • {item.reg_number}</p>
                                  </div>

                                  {inspectorListFilter === "pending" ? (
                                    <Button
                                      onClick={() => setSelectedInspection(item)}
                                      className="bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-bold uppercase tracking-wider h-8 rounded-lg px-3 flex items-center gap-1.5"
                                    >
                                      <Upload className="h-3.5 w-3.5" /> Upload Report Card
                                    </Button>
                                  ) : (
                                    <div className="text-right">
                                      <p className="text-[9px] font-mono text-slate-400">STATUS: {String(item.status || "").toUpperCase()}</p>
                                      <p className="font-black text-[#2E7D32] text-base">
                                        Score: {item.overall_score ?? "—"}{item.is_certified ? " • Certified" : ""}
                                      </p>
                                    </div>
                                  )}
                                </div>

                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs text-slate-600 font-semibold">
                                  <div className="space-y-1">
                                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Doorstep Address</p>
                                    <p className="text-slate-800 font-bold">{item.address}, {item.city}</p>
                                  </div>
                                  <div className="space-y-1">
                                    <p className="text-[10px] font-black text-[#2E7D32] uppercase tracking-widest">Booking Time Slot</p>
                                    <p className="text-[#2E7D32] font-bold">{item.preferred_date} • {item.preferred_time}</p>
                                  </div>
                                </div>

                                <div className="p-3 bg-white border border-slate-100 rounded-xl text-[11px] text-slate-500 italic">
                                  Seller Notes: " {item.notes} "
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl">
                            <Check className="h-8 w-8 text-emerald-500 mx-auto mb-2" />
                            <p className="text-xs text-slate-500 font-bold">
                              {inspectorListFilter === "pending" ? "Your worklist is completely clear!" : "No completed inspections yet."}
                            </p>
                            <p className="text-[11px] text-slate-400 mt-0.5">Admins assign newly submitted seller requests in real-time.</p>
                          </div>
                        )}
                      </>
                    );
                  })()}

                  {/* 120-POINT REPORT UPLOAD MODAL */}
                  {!!selectedInspection && (
                    <Inspection120FormModal
                      inspection={selectedInspection}
                      isOpen={!!selectedInspection}
                      onClose={() => setSelectedInspection(null)}
                      onSubmitReport={handleUploadReport}
                      userRole="Inspector"
                    />
                  )}

                  {/* 120-POINT REPORT DEALER VIEW MODAL */}
                  {!!selectedDealerReport && (
                    <Inspection120FormModal
                      inspection={selectedDealerReport}
                      isOpen={!!selectedDealerReport}
                      onClose={() => setSelectedDealerReport(null)}
                      onSubmitReport={() => {
                        toast.success("Inspection report verified by Dealer.");
                        setSelectedDealerReport(null);
                      }}
                      userRole="Dealer"
                    />
                  )}

                </div>
              )}

              {/* =======================================================
                  5. SALES ASSOCIATE DASHBOARD TABS
                  ======================================================= */}
              
              {/* Test Drive Requests — upgraded to the Phase-1 CRM
                  (appointments owned by the vehicle's Sales Associate). */}
              {currentUser.role === "Sales Associate" && activeTab === "test_drives" && (
                <SalesAppointments data={salesData} userId={currentUser.id} isAdmin={false} />
              )}

              {/* CRM Overview — live KPIs for this associate */}
              {currentUser.role === "Sales Associate" && activeTab === "overview" && (
                <SalesOverview data={salesData} onNavigate={(t: string) => setActiveTab(t)} />
              )}

              {/* Appointments & Test Drives */}
              {currentUser.role === "Sales Associate" && activeTab === "appointments" && (
                <SalesAppointments data={salesData} userId={currentUser.id} isAdmin={false} />
              )}

              {/* Follow-ups */}
              {currentUser.role === "Sales Associate" && activeTab === "follow_ups" && (
                <SalesFollowUps data={salesData} userId={currentUser.id} />
              )}

              {/* Sales Pipeline */}
              {currentUser.role === "Sales Associate" && activeTab === "pipeline" && (
                <SalesPipeline data={salesData} userId={currentUser.id} isAdmin={false} />
              )}

              {/* Activities */}
              {currentUser.role === "Sales Associate" && activeTab === "activities" && (
                <SalesActivities data={salesData} />
              )}

              {/* Customer Leads — upgraded to the Phase-1 CRM:
                  pipeline stages, detail panel, follow-ups, timeline. */}
              {currentUser.role === "Sales Associate" && activeTab === "leads" && (
                <SalesLeads data={salesData} userId={currentUser.id} userName={currentUser.name} isAdmin={false} />
              )}

              {/* Upload New Car */}
              {currentUser.role === "Sales Associate" && activeTab === "upload_car" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div>
                      <h3 className="font-black text-xl text-slate-900 tracking-tight">Upload a New Car</h3>
                      <p className="text-xs text-slate-400 mt-0.5">
                        Fill the listing wizard below. Your car is saved as <strong className="text-amber-600">Pending Review</strong>, an admin must approve it before it goes live on the website.
                      </p>
                    </div>
                    <Button
                      onClick={() => setIsCarWizardOpen(true)}
                      className="bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-10 px-4 rounded-xl flex items-center gap-2 shrink-0"
                    >
                      <Upload className="h-4 w-4" /> Open Car Upload Wizard
                    </Button>
                  </div>

                  <div className="p-4 sm:p-6 bg-[#FAF9F6] border border-slate-100 rounded-2xl text-center space-y-2">
                    <Car className="h-10 w-10 text-[#2E7D32] mx-auto" />
                    <p className="text-xs font-black text-slate-700 uppercase tracking-wider">Launch the 9-step wizard to list a vehicle</p>
                    <p className="text-[11px] text-slate-400 font-semibold max-w-md mx-auto leading-relaxed">
                      Brand, model, variant, year, fuel &amp; gear, RTO / city, KM &amp; price, 120-point inspection, and photos. Then submit for admin review.
                    </p>
                  </div>
                </div>
              )}

              {/* My Car Listings */}
              {currentUser.role === "Sales Associate" && activeTab === "my_cars" && (
                <div className="bg-white border border-[#2E7D32]/10 rounded-3xl p-4 sm:p-6 md:p-8 space-y-4 sm:space-y-6">
                  <div className="border-b border-slate-100 pb-4">
                    <h3 className="font-black text-xl text-slate-900 tracking-tight">My Car Listings</h3>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Cars uploaded by you ({myCars.length}). You can edit your own listings; vehicles published by other team members are managed by the Admin.
                    </p>
                  </div>

                  {myCars.length > 0 ? (
                    <div className="space-y-4">
                      {myCars.map(car => {
                        const data = { ...(car.payload || {}), ...car };
                        const isLive = !car.status || car.status === "available";
                        return (
                          <div key={car.id} className="border border-slate-100 rounded-2xl p-5 bg-[#FAF9F6] flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
                            <div className="space-y-1.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className={`text-[9px] uppercase tracking-widest font-black px-2.5 py-1 rounded-full ${
                                  isLive
                                    ? "bg-emerald-100 text-emerald-700"
                                    : car.status === "pending"
                                      ? "bg-amber-100 text-amber-700"
                                      : "bg-indigo-100 text-indigo-700"
                                }`}>
                                  {isLive ? "Live on Website" : String(car.status || "pending").replace("_", " ")}
                                </span>
                                <span className="text-[9px] font-mono text-slate-400">ID: {car.id}</span>
                              </div>
                              <h4 className="font-black text-slate-900 text-base">{data.brand} {data.model} ({data.year})</h4>
                              <p className="text-[11px] text-slate-500 font-bold">
                                {data.variant || "-"} • {data.fuel} • {data.transmission} • {Number(data.km_driven || data.mileage || 0).toLocaleString()} km • {data.city || "Surat"}
                              </p>
                              <p className="text-sm font-black text-[#2E7D32]">₹{Number(data.price || 0).toLocaleString("en-IN")}</p>
                            </div>

                            <div className="flex items-center gap-2 w-full md:w-auto shrink-0">
                              {isLive && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={onNavigateToInventory}
                                  className="border-slate-200 bg-white text-slate-600 text-[9px] font-black uppercase tracking-wider h-8 rounded-lg px-2.5 flex items-center gap-1"
                                >
                                  <Eye className="h-3.5 w-3.5" /> View on Site
                                </Button>
                              )}
                              <Button
                                size="sm"
                                onClick={() => openEditOwnCar(car)}
                                className="bg-[#2E7D32] hover:bg-[#25632a] text-white text-[9px] font-black uppercase tracking-wider h-8 rounded-lg px-2.5 flex items-center gap-1"
                              >
                                <Pencil className="h-3.5 w-3.5" /> Edit Listing
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="text-center py-12 border border-dashed border-slate-200 rounded-2xl">
                      <Car className="h-8 w-8 text-slate-300 mx-auto mb-2" />
                      <p className="text-xs text-slate-500 font-bold">You haven't uploaded any cars yet.</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">Use the "Upload New Car" tab to create your first listing.</p>
                      <Button
                        onClick={() => setActiveTab("upload_car")}
                        className="mt-4 bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-9 px-4 rounded-xl"
                      >
                        <Upload className="h-3.5 w-3.5 mr-1.5" /> Upload New Car
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* =======================================================
                  6. ADMIN DASHBOARD TABS
                  ======================================================= */}
              
              {currentUser.role === "Admin" && (
                <React.Suspense
                  fallback={
                    <div className="py-20 flex flex-col items-center justify-center gap-4">
                      <div className="h-14 w-14 rounded-full border-4 border-[#2E7D32]/20 border-t-[#2E7D32] animate-spin" />
                      <p className="text-sm font-black uppercase tracking-widest text-slate-500">Loading Admin CMS…</p>
                    </div>
                  }
                >
                  <AdminCMS 
                    currentUser={currentUser}
                    onReloadAllData={reloadAllData} 
                    onNavigateToInventory={onNavigateToInventory} 
                  />
                </React.Suspense>
              )}

            </div>
          </div>
        </div>

{isLoading && !hasLoadedOnce && (
            <div className="absolute inset-0 z-40 bg-[#FAF9F6]/85 rounded-3xl flex items-start justify-center pt-24">
              <div className="bg-white border border-slate-100 rounded-3xl px-16 py-14 text-center shadow-sm flex flex-col items-center">
                <div className="relative h-28 w-64 overflow-hidden" aria-hidden="true">
                  <div className="road-lane absolute left-0 right-0 bottom-7 h-1.5" />
                  <div className="absolute left-1/2 bottom-8 -translate-x-1/2 animate-car-bob">
                    <Car className="h-11 w-11 text-[#2E7D32]" strokeWidth={2} />
                  </div>
                </div>
                <h3 className="font-black text-slate-800 tracking-tight text-lg mt-4">Gearing up your dashboard…</h3>
                <p className="text-xs text-slate-400 mt-1 uppercase tracking-widest font-semibold">Loading your cars, leads & deals</p>
                <div className="mt-5 h-1 w-40 overflow-hidden rounded-full bg-emerald-100">
                  <div className="progress-fill h-full w-1/3 rounded-full bg-[#2E7D32]" />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Sales Associate Car Upload Wizard */}
        <CreateCarWizard
          sellCatalog={sellCatalog}
          isOpen={isCarWizardOpen}
          onClose={() => setIsCarWizardOpen(false)}
          onSubmit={handleSalesUploadCar}
          submitStatus="pending"
        />

        {/* Edit My Listing Modal */}
        {!!editingOwnCar && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-xs overflow-y-auto">
            <div className="bg-white rounded-3xl max-w-2xl w-full p-6 md:p-8 space-y-6 shadow-2xl border border-slate-100 animate-in fade-in zoom-in-95 duration-200 my-8">
              <div className="flex items-center justify-between border-b border-slate-100 pb-4">
                <div>
                  <h3 className="font-black text-lg text-slate-900 tracking-tight flex items-center gap-2">
                    <Pencil className="h-4.5 w-4.5 text-[#2E7D32]" /> Edit My Listing
                  </h3>
                  <p className="text-[11px] text-slate-400 mt-0.5 font-semibold">
                    {(editingOwnCar.brand || editingOwnCar.payload?.brand) + " " + (editingOwnCar.model || "")} • Only cars uploaded by you can be edited.
                  </p>
                </div>
                <button
                  onClick={() => setEditingOwnCar(null)}
                  className="p-2 rounded-full text-slate-400 hover:text-slate-600 hover:bg-slate-100 cursor-pointer"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>

              <form onSubmit={handleSaveOwnCar} className="space-y-5 text-xs font-semibold">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">Selling Price (₹)</label>
                    <Input
                      type="number"
                      min={1}
                      required
                      value={String(ownCarDraft.price ?? "")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, price: e.target.value }))}
                      className="h-10 rounded-xl"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">KM Driven</label>
                    <Input
                      type="number"
                      min={1}
                      required
                      value={String(ownCarDraft.km_driven ?? "")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, km_driven: e.target.value }))}
                      className="h-10 rounded-xl"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">Variant</label>
                    <Input
                      value={String(ownCarDraft.variant ?? "")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, variant: e.target.value }))}
                      className="h-10 rounded-xl"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">Color</label>
                    <Input
                      value={String(ownCarDraft.color ?? "")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, color: e.target.value }))}
                      className="h-10 rounded-xl"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">Fuel</label>
                    <select
                      value={String(ownCarDraft.fuel ?? "Petrol")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, fuel: e.target.value }))}
                      className="w-full h-10 border border-slate-200 bg-white rounded-xl text-xs font-bold px-3 outline-none cursor-pointer focus:ring-1 focus:ring-[#2E7D32]"
                    >
                      {["Petrol", "Diesel", "CNG", "Electric", "Hybrid"].map((f) => (
                        <option key={f} value={f}>{f}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">Transmission</label>
                    <select
                      value={String(ownCarDraft.transmission ?? "Automatic")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, transmission: e.target.value }))}
                      className="w-full h-10 border border-slate-200 bg-white rounded-xl text-xs font-bold px-3 outline-none cursor-pointer focus:ring-1 focus:ring-[#2E7D32]"
                    >
                      {["Automatic", "Manual", "DCT", "AWD"].map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">Body Type</label>
                    <select
                      value={String(ownCarDraft.bodyType ?? "Sedan")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, bodyType: e.target.value }))}
                      className="w-full h-10 border border-slate-200 bg-white rounded-xl text-xs font-bold px-3 outline-none cursor-pointer focus:ring-1 focus:ring-[#2E7D32]"
                    >
                      {["Sedan", "SUV", "Hatchback", "Coupe", "Convertible", "EV"].map((b) => (
                        <option key={b} value={b}>{b}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-black uppercase tracking-widest text-slate-500">City / Location</label>
                    <Input
                      value={String(ownCarDraft.city ?? "")}
                      onChange={(e) => setOwnCarDraft((prev) => ({ ...prev, city: e.target.value }))}
                      className="h-10 rounded-xl"
                    />
                  </div>
                </div>

                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-[10px] font-bold text-amber-800 leading-relaxed">
                  ⏳ Listing status stays "{editingOwnCar.status === "available" ? "Live" : "Pending Review"}" after editing.
                  {editingOwnCar.status === "pending" && " A pending listing only goes live after the Admin approves it."}
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setEditingOwnCar(null)}
                    className="border-slate-200 bg-white text-slate-600 text-[10px] font-black uppercase tracking-wider h-10 px-4 rounded-xl"
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    disabled={isSavingOwnCar}
                    className="bg-[#2E7D32] hover:bg-[#25632a] text-white text-[10px] font-black uppercase tracking-wider h-10 px-5 rounded-xl flex items-center gap-1.5"
                  >
                    <Check className="h-3.5 w-3.5" /> {isSavingOwnCar ? "Saving..." : "Save Changes"}
                  </Button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Dealer offer decision confirmation */}
        {!!confirmOffer && (() => {
          const insp = inspections.find(i => i.id === confirmOffer.offer.inspection_id);
          const vehicleTitle = insp ? `${insp.year} ${insp.brand} ${insp.model}` : confirmOffer.offer.dealer_name || "Your vehicle";
          return (
            <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
              <div className="bg-white rounded-3xl max-w-md w-full p-6 space-y-5 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <h3 className="font-black text-lg text-slate-900">
                      {confirmOffer.action === "accepted" ? "Confirm sale to this dealer" : "Reject this dealer offer?"}
                    </h3>
                    <p className="text-[10px] text-slate-400 font-bold">
                      {vehicleTitle} • Dealer: {confirmOffer.offer.dealer_name}
                    </p>
                  </div>
                  <button
                    onClick={() => setConfirmOffer(null)}
                    className="p-2 rounded-full hover:bg-slate-100 cursor-pointer"
                    aria-label="Close confirmation"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="space-y-1.5">
                  {confirmOffer.action === "accepted" ? (
                    <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-[11px] font-bold text-emerald-800 leading-relaxed">
                      You're committing to sell for <strong>₹{Number(confirmOffer.offer.offer_amount).toLocaleString("en-IN")}</strong>. Accepting finalizes this dealer's cash bid.
                    </div>
                  ) : (
                    <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-[11px] font-bold text-rose-800 leading-relaxed">
                      The dealer's <strong>₹{Number(confirmOffer.offer.offer_amount).toLocaleString("en-IN")}</strong> bid will be declined and the offer closed.
                    </div>
                  )}
                </div>

                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setConfirmOffer(null)} className="h-9 px-4 text-[10px]">Keep</Button>
                  <Button
                    size="sm"
                    onClick={() => {
                      void handleSellerOfferAction(confirmOffer.offer.id, confirmOffer.action);
                      setConfirmOffer(null);
                    }}
                    className={confirmOffer.action === "accepted"
                      ? "h-9 px-5 text-[10px] bg-[#2E7D32] hover:bg-[#25632a] text-white"
                      : "h-9 px-5 text-[10px] bg-rose-600 hover:bg-rose-700 text-white"}
                  >
                    {confirmOffer.action === "accepted" ? "Confirm Sale" : "Reject Offer"}
                  </Button>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Buyer test-drive cancellation confirmation */}
        {!!confirmCancelTd && (
          <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
            <div className="bg-white rounded-3xl max-w-md w-full p-6 space-y-5 shadow-2xl animate-in fade-in zoom-in-95 duration-200">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1">
                  <h3 className="font-black text-lg text-slate-900">Cancel this test drive?</h3>
                  <p className="text-[10px] text-slate-400 font-bold">
                    {confirmCancelTd.car_title || confirmCancelTd.vehicle || `${confirmCancelTd.car_brand || ''} ${confirmCancelTd.car_model || 'Car'}`} • {confirmCancelTd.date || confirmCancelTd.preferred_date} @ {confirmCancelTd.time || confirmCancelTd.preferred_time}
                  </p>
                </div>
                <button
                  onClick={() => setConfirmCancelTd(null)}
                  className="p-2 rounded-full hover:bg-slate-100 cursor-pointer"
                  aria-label="Close cancellation confirmation"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-[11px] font-bold text-rose-800 leading-relaxed">
                Your slot will be released. The appointment stays in your history as cancelled.
              </div>

              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={() => setConfirmCancelTd(null)} className="h-9 px-4 text-[10px]">Keep Slot</Button>
                <Button
                  size="sm"
                  onClick={() => {
                    const id = confirmCancelTd.id;
                    setConfirmCancelTd(null);
                    handleCancelTestDrive(id);
                  }}
                  className="h-9 px-5 text-[10px] bg-rose-600 hover:bg-rose-700 text-white"
                >
                  Cancel Test Drive
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
