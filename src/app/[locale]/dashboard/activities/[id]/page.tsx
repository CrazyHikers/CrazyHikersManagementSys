import { formatActivityDeadline } from "@/lib/activity-time";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { getFlagSettings, unexpiredCutoff, isRegistrationFlagActive } from "@/lib/flags";
import { getPublicUrl } from "@/lib/r2";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EditButton } from "@/components/dashboard/activity-detail-client";
import { ShareButton } from "@/components/share-button";
import { InviteComanager } from "@/components/dashboard/invite-comanager";
import { RegistrationManager } from "@/components/dashboard/registration-manager";
import { RegistrationsStore } from "@/components/dashboard/registrations-store";
import { RegistrationCountDisplay } from "@/components/dashboard/registration-count-display";
import { getDisplayStatus, computeEffectiveSubmissionCounts } from "@/lib/activity";
import { ActivityNotificationCard } from "@/components/activity-notification-card";
import { ActivityRecapEditor } from "@/components/dashboard/activity-recap-editor";
import { ActivityRecapSection } from "@/components/activity-recap";
import { canEditActivityRecap, readPublicActivityRecap } from "@/lib/activity-recap";

export default async function ActivityDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; locale: string }>;
  searchParams: Promise<{ recap?: string }>;
}) {
  const { id, locale } = await params;
  const t = await getTranslations("dashboard.activities");
  const recapT = await getTranslations("recap");
  const session = await auth();
  if (!session?.user || !can(session, "registrations.manage")) notFound();
  const canViewMemberDetail = can(session, "members.viewDetail");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const viewerIsIntern = (session?.user as any)?.isIntern === true;
  const flagSettings = await getFlagSettings();

  const activity = await db.activity.findUnique({
    where: { id },
    include: {
      activityManagers: {
        include: { user: true },
      },
      registrations: {
        include: {
          proposals: true,
          pendingApproval: { select: { id: true, finalizeAt: true } },
          user: {
            include: {
              registrations: {
                include: { activity: { select: { id: true, title: true, date: true } } },
                orderBy: { registeredAt: "desc" },
              },
              waivers: {
                where: { status: "approved" },
                orderBy: { signedAt: "desc" },
                take: 1,
                select: { status: true, signedName: true },
              },
              flags: {
                where: { activity: { date: { gt: unexpiredCutoff(flagSettings) } }, invalidated: false },
                orderBy: { activity: { date: "desc" } },
                include: { activity: true, issuer: true },
              },
            },
          },
        },
        orderBy: { registeredAt: "asc" },
      },
    },
  });

  if (!activity) notFound();

  const isEditable = activity.status === "open";
  const publicRecap = readPublicActivityRecap({ description: activity.recapDescription, photoKeys: activity.recapPhotoKeys }, id);
  const canManageRecap = canEditActivityRecap(session?.user, activity.activityManagers);
  const canEditRecap = activity.status === "completed" && canManageRecap;
  const privateRecap = canEditRecap ? await db.activity.findUnique({ where: { id }, select: { recapAlbumUrl: true } }) : null;
  const openRecap = (await searchParams).recap === "1";

  // Prefer the memorable /events/<slug> URL for sharing when this
  // activity has a slug. Falls back to /activities/<id> otherwise.
  const shareSlug = (activity.metadata as Record<string, unknown> | null)?.slug;
  const sharePath =
    typeof shareSlug === "string" && shareSlug.trim() !== ""
      ? `/${locale}/events/${shareSlug}`
      : `/${locale}/activities/${activity.id}`;
  const submissionMap = await computeEffectiveSubmissionCounts([
    { id: activity.id, date: activity.date },
  ]);
  const displayStatus = getDisplayStatus(activity, {
    effectiveSubmissionCount: submissionMap.get(activity.id) ?? 0,
  });
  const existingEmails = new Set(activity.activityManagers.map((am) => am.userEmail));

  // Include flagged members in the registration list and show their approval restriction.
  const now = new Date();
  const viewerEmail = session?.user?.email ?? null;
  const registrations = activity.registrations
    .map((r) => {
      const activeFlags = r.user.flags;
      const yellowCount = new Set(activeFlags.filter((f) => f.flagType === "yellow").map((f) => f.activityId)).size;
      const redCount = new Set(activeFlags.filter((f) => f.flagType === "red").map((f) => f.activityId)).size;
      const approvalFlags = activeFlags.filter((f) => isRegistrationFlagActive(f, flagSettings, now));
      const activeApprovalFlag = approvalFlags.find((f) => f.flagType === "red")?.flagType ?? approvalFlags[0]?.flagType ?? null;
      const proposalCount = r.proposals.length;
      const viewerProposed = viewerEmail
        ? r.proposals.some((p) => p.proposerEmail === viewerEmail)
        : false;

      return {
        userEmail: r.userEmail,
        userUid: r.user.uid,
        userName: r.user.name,
        userEmailDisplay: r.user.email,
        status: r.status,
        registeredAt: r.registeredAt.toISOString(),
        confirmedAt: r.confirmedAt?.toISOString() || null,
        pendingApproval: r.status === "registered" && r.pendingApproval ? {
          id: r.pendingApproval.id,
          finalizeAt: r.pendingApproval.finalizeAt.toISOString(),
        } : null,
        notes: r.notes,
        formData: r.formData ? JSON.parse(JSON.stringify(r.formData)) : null,
        userProfile: r.user.profile ? JSON.parse(JSON.stringify(r.user.profile)) : null,
        totalAttended: r.user.registrations.filter((reg) => reg.status === "attended").length,
        hasValidWaiver: r.user.waivers.length > 0,
        waiverSignedName: r.user.waivers[0]?.signedName || null,
        yellowFlags: yellowCount,
        redFlags: redCount,
        flagHistory: activeFlags.map((f) => ({
          flagType: f.flagType,
          reason: f.reason,
          activityDate: f.activity.date.toISOString(),
          activityTitle: f.activity.title,
          issuerName: f.issuer.name,
        })),
        activeApprovalFlag,
        pendingFlag: r.pendingFlag || null,
        pendingFlagReason: r.pendingFlagReason || null,
        proposalCount,
        viewerProposed,
        activityHistory: r.user.registrations
          .filter((reg) => reg.activityId !== id)
          .map((reg) => ({
            activityId: reg.activityId,
            activityTitle: reg.activity.title,
            activityDate: reg.activity.date.toISOString(),
            status: reg.status,
          })),
      };
    })
    .sort((a, b) => {
      const statusOrder: Record<string, number> = {
        registration_confirmed: 0,
        attended: 1,
        absent: 2,
        registered: 3,
      };
      const aRank = statusOrder[a.status] ?? 99;
      const bRank = statusOrder[b.status] ?? 99;
      if (aRank !== bRank) return aRank - bRank;
      return new Date(a.registeredAt).getTime() - new Date(b.registeredAt).getTime();
    });

  // Fetch available managers for co-manager invitations
  const allManagers = isEditable
    ? await db.user.findMany({
        where: { role: { in: ["manager", "admin", "dev"] } },
        include: { managerProfile: true },
        orderBy: { name: "asc" },
      })
    : [];
  const availableManagers = allManagers
    .filter((m) => !existingEmails.has(m.email))
    .map((m) => ({
      email: m.email,
      name: m.name,
      intern: m.managerProfile?.intern ?? false,
    }));

  const statusColors: Record<string, string> = {
    open: "bg-green-100 text-green-800",
    closed: "bg-yellow-100 text-yellow-800",
    completed: "bg-gray-100 text-gray-800",
    cancelled: "bg-red-100 text-red-800",
  };

  return (
    <RegistrationsStore initialRegistrations={registrations}>
    <div>
      <div className="mb-6">
        <div className="flex items-center gap-2 mb-2">
          <h1 className="text-2xl font-bold">{activity.title}</h1>
          <Badge className={`${statusColors[displayStatus]}`}>
            {displayStatus}
          </Badge>
        </div>
        {isEditable && (
        <div className="flex gap-2 flex-wrap items-center">
          {displayStatus === "open" && (
            <ShareButton path={sharePath} title={activity.title} activityKind="registration" />
          )}
            <EditButton
              activity={{
                id: activity.id,
                title: activity.title,
                description: activity.description,
                deadline: activity.deadline.toISOString(),
                date: activity.date.toISOString(),
                capacity: activity.capacity,
                maximumRegistration: activity.maximumRegistration,
                coverImgId: activity.coverImgId,
                homepageThumbnailImgId: activity.homepageThumbnailImgId,
                registrationHeroImgId: activity.registrationHeroImgId,
                metadata: activity.metadata as Record<string, unknown> | null,
              }}
            />
        </div>
        )}
      </div>

      {(() => {
        const heroKey = activity.registrationHeroImgId || activity.coverImgId;
        if (!heroKey) return null;
        return (
          <div className="rounded-lg overflow-hidden mb-6 max-h-64 bg-gray-100">
            <img
              src={getPublicUrl(heroKey)}
              alt={activity.title}
              className="w-full h-full max-h-64 object-contain"
            />
          </div>
        );
      })()}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <Card>
          <CardContent className="pt-4">
            <div className="text-sm text-muted-foreground">{t("activityDate")}</div>
            <div className="font-medium">{activity.date.toLocaleDateString()}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <div className="text-sm text-muted-foreground">{t("deadline")}</div>
            <div className="font-medium">{formatActivityDeadline(activity.deadline, locale)}</div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <div className="text-sm text-muted-foreground">{t("registeredCount")}</div>
            <div className="font-medium">
              <RegistrationCountDisplay maximumRegistration={activity.maximumRegistration} />
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4">
            <div className="text-sm text-muted-foreground">{t("capacity")}</div>
            <div className="font-medium">{activity.capacity || "Unlimited"}</div>
          </CardContent>
        </Card>
      </div>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>{t("description")}</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="whitespace-pre-wrap">{activity.description}</p>
        </CardContent>
      </Card>

      {/* Hiking Details */}
      {activity.metadata && typeof activity.metadata === "object" && Object.keys(activity.metadata as object).length > 0 && (() => {
        const meta = activity.metadata as Record<string, unknown>;
        const stars = (n: unknown) => typeof n === "number" ? "★".repeat(n) + "☆".repeat(5 - n) : "";
        const has = (key: string) => meta[key] != null && meta[key] !== "";
        return (
          <Card className="mb-6">
            <CardHeader>
              <CardTitle className="text-lg">{t("hikingDetails")}</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3">
                {has("route") ? (
                  <div>
                    <div className="text-sm text-muted-foreground">{t("route")}</div>
                    <div className="font-medium">{String(meta.route)}</div>
                  </div>
                ) : null}
                {has("distance") ? (
                  <div>
                    <div className="text-sm text-muted-foreground">{t("distance")}</div>
                    <div className="font-medium">{Number(meta.distance)} km</div>
                  </div>
                ) : null}
                {has("elevationGain") ? (
                  <div>
                    <div className="text-sm text-muted-foreground">{t("elevationGain")}</div>
                    <div className="font-medium">{Number(meta.elevationGain)} m</div>
                  </div>
                ) : null}
                {has("elevationLoss") ? (
                  <div>
                    <div className="text-sm text-muted-foreground">{t("elevationLoss")}</div>
                    <div className="font-medium">{Number(meta.elevationLoss)} m</div>
                  </div>
                ) : null}
                {has("duration") ? (
                  <div>
                    <div className="text-sm text-muted-foreground">{t("duration")}</div>
                    <div className="font-medium">{String(meta.duration)}</div>
                  </div>
                ) : null}
                {has("technicalDifficulty") ? (
                  <div>
                    <div className="text-sm text-muted-foreground">{t("technicalDifficulty")}</div>
                    <div className="font-medium">{stars(meta.technicalDifficulty)}</div>
                  </div>
                ) : null}
                {has("enduranceDifficulty") ? (
                  <div>
                    <div className="text-sm text-muted-foreground">{t("enduranceDifficulty")}</div>
                    <div className="font-medium">{stars(meta.enduranceDifficulty)}</div>
                  </div>
                ) : null}
                {has("notes") ? (
                  <div className="sm:col-span-2">
                    <div className="text-sm text-muted-foreground">{t("hikingNotes")}</div>
                    <div className="font-medium whitespace-pre-wrap">{String(meta.notes)}</div>
                  </div>
                ) : null}
              </div>
            </CardContent>
          </Card>
        );
      })()}

      {activity.status === "completed" && <ActivityRecapSection recap={publicRecap} />}
      {canEditRecap && privateRecap?.recapAlbumUrl && (
        <a className="inline-block mb-6 text-green-700 underline underline-offset-4" href={privateRecap.recapAlbumUrl} target="_blank" rel="noopener noreferrer">
          {recapT("viewAlbum")}
        </a>
      )}
      {canEditRecap && (
        <ActivityRecapEditor
          key={activity.updatedAt.toISOString()}
          activityId={id}
          initialRecap={{ description: publicRecap?.description ?? "", photoKeys: publicRecap?.photoKeys ?? [], albumUrl: privateRecap?.recapAlbumUrl ?? "" }}
          version={activity.updatedAt.toISOString()}
          publicUrlPrefix={getPublicUrl("").replace(/\/$/, "")}
          initialOpen={openRecap}
        />
      )}
      <ActivityNotificationCard />

      <Card className="mb-6">
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle>{t("manager")} / {t("comanagers")}</CardTitle>
          </div>
        </CardHeader>
        <CardContent>
          <div className="space-y-2">
            {activity.activityManagers.map((am) => (
              <div key={am.userEmail} className="flex items-center gap-2">
                <Badge variant={am.role === "manager" ? "default" : "secondary"}>
                  {am.role === "manager" ? t("manager") : t("comanagers")}
                </Badge>
                <span>{am.user.name}</span>
                <span className="text-sm text-muted-foreground">
                  ({am.user.email})
                </span>
                {am.status !== "confirmed" && (
                  <Badge variant="outline">
                    {am.status === "invited" ? t("invited") : am.status}
                  </Badge>
                )}
              </div>
            ))}
          </div>
          {isEditable && (
            <div className="mt-4">
              <InviteComanager activityId={activity.id} availableManagers={availableManagers} />
            </div>
          )}
        </CardContent>
      </Card>

      {(() => {
        const qrCodeUrl = (activity.metadata as Record<string, unknown> | null)?.qrCodeUrl as string | undefined;
        if (!qrCodeUrl) return null;
        return (
          <Card className="mb-6">
            <CardHeader>
              <CardTitle>{t("qrCode")}</CardTitle>
            </CardHeader>
            <CardContent>
              <img
                src={qrCodeUrl}
                alt={t("qrCode")}
                className="max-w-64 rounded-lg"
              />
            </CardContent>
          </Card>
        );
      })()}

      {isEditable && (
        <RegistrationManager
          activityId={activity.id}
          activityStatus={activity.status}
          activityVersion={activity.updatedAt.toISOString()}
          canFinish={canManageRecap}
          canViewMemberDetail={canViewMemberDetail}
          capacity={activity.capacity}
          viewerIsIntern={viewerIsIntern}
          template={
            activity.metadata && typeof activity.metadata === "object"
              ? ((activity.metadata as Record<string, unknown>).template as string | undefined) ?? null
              : null
          }
          publicUrlPrefix={getPublicUrl("").replace(/\/$/, "")}
        />
      )}
    </div>
    </RegistrationsStore>
  );
}
