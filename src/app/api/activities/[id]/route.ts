import { NextRequest, NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { getSetting } from "@/lib/settings";
import { getFlagSettings } from "@/lib/flags";
import { deleteFile, getKeyFromUrl, headObject } from "@/lib/r2";
import { cacheTags } from "@/lib/cache-tags";
import { canEditActivityRecap, isGooglePhotosAlbumUrl, parseActivityRecap, RECAP_IMAGE_TYPES } from "@/lib/activity-recap";
import type { Prisma } from "@/generated/prisma/client";

class NoConfirmedMembersError extends Error {}
class PendingRegistrationApprovalsError extends Error {}

function activityChanged() {
  return NextResponse.json({ error: "Activity changed. Reload before continuing." }, { status: 409 });
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const activity = await db.activity.findUnique({
    where: { id },
    include: {
      activityManagers: { include: { user: true } },
      _count: {
        select: {
          registrations: {
            where: { status: { in: ["registration_confirmed", "attended"] } },
          },
        },
      },
    },
  });

  if (!activity) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return NextResponse.json(activity);
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!can(session, "activities.edit")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await params;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid activity update" }, { status: 400 });
  }

  try {
    // Handle status transitions with business logic
    if (body.status) {
      const activity = await db.activity.findUnique({
        where: { id },
        include: { activityManagers: { select: { userEmail: true, status: true, role: true } } },
      });
      if (!activity) {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }

      if (body.status === "completed") {
        const issuedBy = session.user.email;
        if (!issuedBy || !canEditActivityRecap(session.user, activity.activityManagers)) {
          return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        if (activity.status !== "open") return activityChanged();

        const recap = parseActivityRecap(body.recap, id);
        if (!recap || recap.photoKeys.length !== 2 || body.recap.groupPhotoAnonymized !== true ||
            (recap.albumUrl && !isGooglePhotosAlbumUrl(recap.albumUrl))) {
          return NextResponse.json({ error: "Invalid completion recap" }, { status: 400 });
        }
        if (body.version !== activity.updatedAt.toISOString()) return activityChanged();

        const photos = await Promise.all(recap.photoKeys.map(headObject));
        if (photos.some((photo) => !photo || photo.sizeBytes <= 0 || !RECAP_IMAGE_TYPES.includes(photo.contentType))) {
          return NextResponse.json({ error: "Invalid photo" }, { status: 400 });
        }

        const [flagSettings, yellowThreshold] = await Promise.all([
          getFlagSettings(),
          getSetting("yellow_to_red_threshold"),
        ]);
        const activeYellowCutoff = new Date();
        activeYellowCutoff.setDate(activeYellowCutoff.getDate() - flagSettings.flag_expiry_days_yellow);

        const { qrCodeUrl, ...cleanedMetadata } = (activity.metadata as Record<string, unknown> | null) ?? {};
        const completed = await db.$transaction(async (tx) => {
          // Claim the transition before issuing flags or changing registrations.
          const result = await tx.activity.updateMany({
            where: { id, status: "open", updatedAt: activity.updatedAt },
            data: {
              status: "completed",
              metadata: cleanedMetadata as Prisma.InputJsonValue,
              recapDescription: recap.description,
              recapPhotoKeys: recap.photoKeys,
              recapAlbumUrl: recap.albumUrl,
            },
          });
          if (!result.count) return false;

          const pendingApproval = await tx.pendingRegistrationApproval.findFirst({
            where: { activityId: id, finalizedAt: null },
            select: { id: true },
          });
          if (pendingApproval) throw new PendingRegistrationApprovalsError();

          const confirmedCount = await tx.registration.count({
            where: { activityId: id, status: { in: ["registration_confirmed", "attended"] } },
          });
          if (confirmedCount === 0) throw new NoConfirmedMembersError();

          const flaggedRegistrations = await tx.registration.findMany({
            where: {
              activityId: id,
              pendingFlag: { in: ["yellow", "red"] },
              status: { in: ["registration_confirmed", "attended", "absent"] },
            },
          });

          const issuedFlags = flaggedRegistrations.length === 0 ? [] : await tx.userFlag.findMany({
            where: { activityId: id, userEmail: { in: flaggedRegistrations.map((reg) => reg.userEmail) } },
            select: { userEmail: true },
          });
          const alreadyFlagged = new Set(issuedFlags.map((flag) => flag.userEmail));
          for (const reg of flaggedRegistrations) {
            if (alreadyFlagged.has(reg.userEmail)) continue;
            let effectiveFlagType: "yellow" | "red" = reg.pendingFlag === "yellow" ? "yellow" : "red";

            // Auto-escalation: check if yellow flags should become red
            if (effectiveFlagType === "yellow") {
              const priorYellowActivities = await tx.userFlag.groupBy({
                by: ["activityId"],
                where: {
                  userEmail: reg.userEmail,
                  flagType: "yellow",
                  invalidated: false,
                  activity: { date: { gt: activeYellowCutoff } },
                },
              });
              if (priorYellowActivities.length + 1 >= yellowThreshold) {
                effectiveFlagType = "red";
              }
            }

            await tx.userFlag.create({
              data: {
                userEmail: reg.userEmail,
                activityId: id,
                flagType: effectiveFlagType,
                reason: reg.pendingFlagReason || null,
                issuedBy,
              },
            });
          }

          await tx.registration.updateMany({
            where: { activityId: id, status: "registration_confirmed" },
            data: { status: "attended" },
          });
          await tx.registration.deleteMany({
            where: { activityId: id, status: "registered" },
          });
          await tx.activityManager.updateMany({
            where: { activityId: id, status: "invited" },
            data: { token: null },
          });
          return true;
        });
        if (!completed) return activityChanged();

        // Delete QR code file from R2
        if (typeof qrCodeUrl === "string") {
          const key = getKeyFromUrl(qrCodeUrl);
          if (key) await deleteFile(key).catch(() => {});
        }
      } else if (body.status === "cancelled") {
        if (activity.status !== "open") return activityChanged();
        // Clean up QR code URL from metadata
        const { qrCodeUrl, ...cleanedMetadata } = (activity.metadata as Record<string, unknown> | null) ?? {};
        const cancelled = await db.$transaction(async (tx) => {
          const result = await tx.activity.updateMany({
            where: { id, status: "open", updatedAt: activity.updatedAt },
            data: { status: "cancelled", metadata: cleanedMetadata as Prisma.InputJsonValue },
          });
          if (!result.count) return false;
          await tx.registration.deleteMany({ where: { activityId: id } });
          await tx.activityManager.updateMany({
            where: { activityId: id, status: "invited" },
            data: { token: null },
          });
          return true;
        });
        if (!cancelled) return activityChanged();

        // Delete QR code file from R2
        if (typeof qrCodeUrl === "string") {
          const key = getKeyFromUrl(qrCodeUrl);
          if (key) await deleteFile(key).catch(() => {});
        }
      } else {
        await db.activity.update({
          where: { id },
          data: { status: body.status },
        });
      }
    } else {
      // General update
      const updateData: Record<string, unknown> = {};
      const allowedFields = [
        "title",
        "description",
        "coverImgId",
        "homepageThumbnailImgId",
        "registrationHeroImgId",
        "deadline",
        "date",
        "capacity",
        "maximumRegistration",
        "metadata",
      ];

      for (const field of allowedFields) {
        if (body[field] !== undefined) {
          updateData[field] = body[field];
        }
      }

      if (Object.keys(updateData).length > 0) {
        // Fetch current activity to compare old images
        const current = await db.activity.findUnique({ where: { id } });

        // The edit form only owns the hiking-detail + QR keys of metadata.
        // Other keys — slug (/slug endpoint), template (/template endpoint),
        // privacyNotice and any future template config — are managed
        // elsewhere and are NOT sent by the form, so overwriting metadata
        // wholesale silently wiped them on every edit. Merge instead: keep
        // all existing keys, then apply the form-owned keys (set when
        // present in the payload, delete when the form omitted them — which
        // is how the form signals a cleared field).
        if ("metadata" in updateData && current) {
          const FORM_OWNED_META_KEYS = [
            "route",
            "distance",
            "elevationGain",
            "elevationLoss",
            "duration",
            "technicalDifficulty",
            "enduranceDifficulty",
            "notes",
            "qrCodeUrl",
          ];
          const existingMeta =
            (current.metadata as Record<string, unknown> | null) ?? {};
          const incomingMeta =
            (updateData.metadata as Record<string, unknown> | null) ?? {};
          const merged: Record<string, unknown> = { ...existingMeta };
          for (const key of FORM_OWNED_META_KEYS) {
            if (incomingMeta[key] !== undefined) {
              merged[key] = incomingMeta[key];
            } else {
              delete merged[key];
            }
          }
          updateData.metadata =
            Object.keys(merged).length > 0 ? merged : null;
        }

        await db.activity.update({
          where: { id },
          data: updateData,
        });

        // Clean up replaced images from R2
        if (current) {
          // Cover image changed
          if (body.coverImgId && current.coverImgId && body.coverImgId !== current.coverImgId) {
            await deleteFile(current.coverImgId).catch(() => {});
          }
          // Optional images: delete old when replaced or explicitly cleared
          for (const field of ["homepageThumbnailImgId", "registrationHeroImgId"] as const) {
            if (body[field] === undefined) continue;
            const oldKey = current[field];
            const newKey = body[field];
            if (oldKey && oldKey !== newKey) {
              await deleteFile(oldKey).catch(() => {});
            }
          }
          // QR code changed
          const oldQr = (current.metadata as Record<string, unknown> | null)?.qrCodeUrl;
          const newQr = (body.metadata as Record<string, unknown> | null)?.qrCodeUrl;
          if (typeof oldQr === "string" && typeof newQr === "string" && oldQr !== newQr) {
            const key = getKeyFromUrl(oldQr);
            if (key) await deleteFile(key).catch(() => {});
          }
        }
      }
    }

    // expire: 0 for read-your-own-writes — the manager who just edited
    // expects the next view to show the new content, not the stale one.
    revalidateTag(cacheTags.activity(id), { expire: 0 });
    revalidateTag(cacheTags.activities, { expire: 0 });
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof PendingRegistrationApprovalsError) {
      return NextResponse.json({ error: "Wait for pending approvals before finishing the activity" }, { status: 409 });
    }
    if (error instanceof NoConfirmedMembersError) {
      return NextResponse.json(
        { error: "Cannot finish activity without confirmed members", code: "NO_CONFIRMED_MEMBERS" },
        { status: 400 },
      );
    }
    console.error("Update activity error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
