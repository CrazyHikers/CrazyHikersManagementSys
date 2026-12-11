import { send } from "@vercel/queue";
import type { Prisma } from "@/generated/prisma/client";
import { findSameDayCommitment } from "@/lib/activity";
import { db } from "@/lib/db";
import { getFlagSettings, registrationBlockingFlags } from "@/lib/flags";
import { notify, registrationConfirmedDispatch } from "@/lib/notify";
import { getBaseUrl } from "@/lib/url";

const approvalDelaySeconds = 600;
const approvalTopic = "registration-approvals";
const confirmedSlots: Prisma.RegistrationWhereInput = {
  status: { in: ["registration_confirmed", "attended"] },
};

export async function stageRegistrationApproval(activityId: string, userEmail: string) {
  const blockingFlags = registrationBlockingFlags(await getFlagSettings());

  return db.$transaction(async (tx) => {
    const registration = await tx.registration.findUnique({
      where: { activityId_userEmail: { activityId, userEmail } },
      select: {
        status: true,
        activity: { select: { status: true, date: true, capacity: true } },
        pendingApproval: { select: { id: true, finalizeAt: true } },
      },
    });
    if (registration?.status !== "registered" || registration.activity.status !== "open") {
      return { error: "Registration has changed or is no longer eligible" };
    }
    if (registration.pendingApproval) return { approval: registration.pendingApproval };

    const activeFlag = await tx.userFlag.findFirst({ where: { ...blockingFlags, userEmail }, select: { id: true } });
    if (activeFlag) {
      return { error: "A member with an active flag cannot be approved", code: "REGISTRATION_FLAG_ACTIVE" };
    }

    const { capacity, date } = registration.activity;
    if (capacity > 0) {
      const reserved = await tx.registration.count({
        where: {
          activityId,
          OR: [confirmedSlots, { status: "registered", pendingApproval: { isNot: null } }],
        },
      });
      if (reserved >= capacity) return { error: "Activity has reached maximum capacity" };
    }

    const conflict = await findSameDayCommitment(userEmail, date, activityId, {
      database: tx,
      includePendingApprovals: true,
    });
    if (conflict) {
      return { error: `This member already has a commitment to "${conflict.title}" on the same day` };
    }

    const approval = await tx.pendingRegistrationApproval.create({
      data: { activityId, userEmail, finalizeAt: new Date(Date.now() + approvalDelaySeconds * 1000) },
      select: { id: true, finalizeAt: true },
    });
    // Roll back the staged approval if the queue cannot accept it. A message
    // left by a failed commit is harmless because its approval ID is absent.
    await send(approvalTopic, { approvalId: approval.id }, {
      delaySeconds: approvalDelaySeconds,
      idempotencyKey: approval.id,
    });
    return { approval };
  }, { isolationLevel: "Serializable", timeout: 15_000 });
}

export async function finalizeRegistrationApproval(approvalId: string) {
  const blockingFlags = registrationBlockingFlags(await getFlagSettings());
  const readyToNotify = await db.$transaction(async (tx) => {
    const approval = await tx.pendingRegistrationApproval.findUnique({
      where: { id: approvalId },
      include: { registration: { include: { activity: true } } },
    });
    if (!approval) return false;
    if (approval.finalizedAt) return true;

    const now = new Date();
    if (approval.finalizeAt > now) throw new Error("Registration approval is not due yet");

    const { activityId, userEmail, registration: { activity } } = approval;
    const conflict = await findSameDayCommitment(userEmail, activity.date, activityId, { database: tx });
    const reserved = activity.capacity > 0 ? await tx.registration.count({
      where: { activityId, ...confirmedSlots },
    }) : 0;

    if (conflict || (activity.capacity > 0 && reserved >= activity.capacity)) {
      await tx.pendingRegistrationApproval.deleteMany({ where: { id: approvalId } });
      return false;
    }

    const { count } = await tx.registration.updateMany({
      where: {
        activityId,
        userEmail,
        status: "registered",
        pendingApproval: { is: { id: approvalId } },
        activity: { status: "open" },
        user: { flags: { none: blockingFlags } },
      },
      data: { status: "registration_confirmed", confirmedAt: now },
    });
    if (!count) {
      await tx.pendingRegistrationApproval.deleteMany({ where: { id: approvalId } });
      return false;
    }

    await tx.registrationProposal.deleteMany({ where: { activityId, userEmail } });
    await tx.pendingRegistrationApproval.update({ where: { id: approvalId }, data: { finalizedAt: now } });
    return true;
  }, { isolationLevel: "Serializable" });

  if (!readyToNotify) return;

  // Retain the delivery record across retries after confirmation commits.
  await db.$transaction(async (tx) => {
    const approval = await tx.pendingRegistrationApproval.findUnique({
      where: { id: approvalId },
      select: { userEmail: true, registration: { select: {
        status: true,
        activity: { select: { id: true, title: true, status: true } },
      } } },
    });
    if (!approval) return;

    const { count } = await tx.pendingRegistrationApproval.deleteMany({ where: { id: approvalId } });
    const { registration: { status, activity }, userEmail } = approval;
    if (!count || status !== "registration_confirmed" || activity.status !== "open") return;

    await notify(userEmail, registrationConfirmedDispatch({
      activityId: activity.id,
      activityTitle: activity.title,
      url: `${getBaseUrl()}/activities/${activity.id}`,
    }));
  }, { timeout: 30_000 });
}
