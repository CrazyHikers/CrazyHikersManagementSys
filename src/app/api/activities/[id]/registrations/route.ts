import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { can, canApproveRegistrations } from "@/lib/permissions";
import { stageRegistrationApproval } from "@/lib/registration-approvals";
import type { Prisma } from "@/generated/prisma/client";

const attendanceEligible: Prisma.RegistrationWhereInput = {
  status: { in: ["registration_confirmed", "attended", "absent"] },
  activity: { status: "open" },
};

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!can(session, "registrations.manage")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await params;
  if (request.nextUrl.searchParams.has("approvalStatus")) {
    const rows = await db.registration.findMany({
      where: { activityId: id },
      select: {
        userEmail: true,
        status: true,
        confirmedAt: true,
        pendingApproval: { select: { id: true, finalizeAt: true } },
      },
    });
    return NextResponse.json(rows);
  }

  const registrations = await db.registration.findMany({
    where: { activityId: id },
    include: { user: true },
    orderBy: { registeredAt: "asc" },
  });

  return NextResponse.json(registrations);
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!can(session, "registrations.manage")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id: activityId } = await params;
  const body = await request.json();

  // Batch attendance updates — used by the debounced auto-save. Only
  // `attended` / `absent` transitions are allowed in batch mode, so this
  // path skips capacity checks and confirmation emails.
  if (Array.isArray(body.updates)) {
    const updates = (body.updates as { userEmail?: string; status?: string }[])
      .filter(
        (u): u is { userEmail: string; status: "attended" | "absent" } =>
          !!u.userEmail && (u.status === "attended" || u.status === "absent")
      );
    if (updates.length === 0) {
      return NextResponse.json({ success: true, updated: 0 });
    }
    try {
      await db.$transaction(
        updates.map((u) =>
          db.registration.update({
            where: { activityId_userEmail: { activityId, userEmail: u.userEmail }, ...attendanceEligible },
            data: { status: u.status },
          })
        )
      );
      return NextResponse.json({ success: true, updated: updates.length });
    } catch (error) {
      console.error("Batch registration update error:", error);
      return NextResponse.json(
        { error: "Internal server error" },
        { status: 500 }
      );
    }
  }

  const { userEmail, status, approvalId } = body;

  if (!userEmail || !status) {
    return NextResponse.json({ error: "Missing fields" }, { status: 400 });
  }

  try {
    if (status === "registration_confirmed" || status === "registered") {
      // Approving a member into the activity is reserved for non-intern
      // managers. Even if an intern is the main manager of this activity,
      // a qualified co-manager must perform the confirm.
      if (!canApproveRegistrations(session)) {
        return NextResponse.json(
          { error: "Intern managers cannot approve registrations" },
          { status: 403 }
        );
      }

      if (status === "registered") {
        if (typeof approvalId !== "string" || !approvalId) {
          return NextResponse.json({ error: "Missing approval ID" }, { status: 400 });
        }
        const { count } = await db.pendingRegistrationApproval.deleteMany({
          where: {
            id: approvalId,
            activityId,
            userEmail,
            finalizedAt: null,
            finalizeAt: { gt: new Date() },
            registration: { status: "registered", activity: { status: "open" } },
          },
        });
        if (!count) {
          return NextResponse.json({ error: "Approval can no longer be undone", code: "APPROVAL_WINDOW_CLOSED" }, { status: 409 });
        }
        return NextResponse.json({ success: true, approval: null });
      }

      const result = await stageRegistrationApproval(activityId, userEmail);
      if (result.error) return NextResponse.json(result, { status: 409 });
      return NextResponse.json({ success: true, approval: result.approval });
    } else {
      await db.registration.update({
        where: {
          activityId_userEmail: { activityId, userEmail },
          ...(status === "attended" || status === "absent" ? attendanceEligible : {}),
        },
        data: { status },
      });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error &&
        (error.code === "P2025" || error.code === "P2002" || error.code === "P2034")) {
      return NextResponse.json({ error: "Registration has changed or is no longer eligible" }, { status: 409 });
    }
    console.error("Update registration error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!can(session, "registrations.manage")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id: activityId } = await params;
  const body = await request.json();

  // Exclude applications the leader has already approved for finalization.
  if (body.all === "unconfirmed") {
    const result = await db.registration.deleteMany({
      where: { activityId, status: "registered", pendingApproval: { is: null } },
    });
    return NextResponse.json({ success: true, removed: result.count });
  }

  // Single removal
  const { userEmail } = body;
  if (!userEmail) {
    return NextResponse.json({ error: "Missing userEmail" }, { status: 400 });
  }

  await db.registration.delete({
    where: {
      activityId_userEmail: { activityId, userEmail },
    },
  });

  return NextResponse.json({ success: true });
}
