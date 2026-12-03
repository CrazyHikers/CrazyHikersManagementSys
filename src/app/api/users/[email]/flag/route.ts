import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { getFlagSettings, unexpiredCutoff } from "@/lib/flags";

async function changePendingFlag(activityId: string, userEmail: string, pendingFlag: "yellow" | "red" | null, pendingFlagReason: string | null) {
  return db.$transaction(async (tx) => {
    // Serialize with activity completion, which updates this row before issuing flags.
    const [activity] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM activities WHERE id = ${activityId} AND status = 'open' FOR UPDATE
    `;
    if (!activity) return { error: "Activity is no longer open", status: 409 };

    const where = { activityId_userEmail: { activityId, userEmail } };
    const registration = await tx.registration.findUnique({ where });
    if (!registration) return { error: "Registration not found", status: 404 };
    if (pendingFlag) {
      if (!["registration_confirmed", "attended", "absent"].includes(registration.status)) {
        return { error: "Can only flag users with confirmed, attended, or absent registrations", status: 400 };
      }
      const issuedFlag = await tx.userFlag.findFirst({ where: { activityId, userEmail }, select: { id: true } });
      if (registration.pendingFlag || issuedFlag) {
        return { error: "This member already has a flag for this activity", status: 409, code: "ACTIVITY_FLAG_EXISTS" };
      }
    }

    await tx.registration.update({ where, data: { pendingFlag, pendingFlagReason } });
    return null;
  });
}

// SET a pending flag on a registration (not finalized until activity completion)
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ email: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!can(session, "registrations.flag")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { email: userEmail } = await params;
  const decodedEmail = decodeURIComponent(userEmail);
  const { flagType, activityId, reason } = await request.json();

  if (flagType !== "yellow" && flagType !== "red") {
    return NextResponse.json({ error: "Invalid flag type" }, { status: 400 });
  }
  if (typeof activityId !== "string" || !activityId) {
    return NextResponse.json({ error: "Activity ID required" }, { status: 400 });
  }
  if (!reason || typeof reason !== "string" || !reason.trim()) {
    return NextResponse.json({ error: "Reason is required" }, { status: 400 });
  }

  const pendingFlagReason = reason.trim();
  const conflict = await changePendingFlag(activityId, decodedEmail, flagType, pendingFlagReason);
  if (conflict) return NextResponse.json({ error: conflict.error, code: conflict.code }, { status: conflict.status });

  return NextResponse.json({
    success: true,
    pendingFlag: flagType,
    pendingFlagReason,
  });
}

// CLEAR a pending flag
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ email: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!can(session, "registrations.flag")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { email: userEmail } = await params;
  const decodedEmail = decodeURIComponent(userEmail);
  const { activityId } = await request.json();

  if (typeof activityId !== "string" || !activityId) {
    return NextResponse.json({ error: "Activity ID required" }, { status: 400 });
  }

  const conflict = await changePendingFlag(activityId, decodedEmail, null, null);
  if (conflict) return NextResponse.json({ error: conflict.error }, { status: conflict.status });

  return NextResponse.json({ success: true });
}

// GET: Retrieve flag history for a user (manager-only)
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ email: string }> }
) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!can(session, "registrations.flag")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { email: userEmail } = await params;
  const decodedEmail = decodeURIComponent(userEmail);
  const flagSettings = await getFlagSettings();
  const flags = await db.userFlag.findMany({
    where: {
      userEmail: decodedEmail,
      invalidated: false,
      activity: { date: { gt: unexpiredCutoff(flagSettings) } },
    },
    orderBy: { activity: { date: "desc" } },
  });

  return NextResponse.json(flags);
}
