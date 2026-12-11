import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  activityFindUnique: vi.fn(),
  activityUpdateMany: vi.fn(),
  registrationCount: vi.fn(),
  registrationFindMany: vi.fn(),
  registrationUpdateMany: vi.fn(),
  registrationDeleteMany: vi.fn(),
  findPendingApproval: vi.fn(),
  activityManagerUpdateMany: vi.fn(),
  existingFlags: vi.fn(),
  yellowActivities: vi.fn(),
  createFlag: vi.fn(),
  headObject: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({
    user: { email: "manager@example.com", role: "manager" },
  })),
}));
vi.mock("@/lib/permissions", () => ({ can: vi.fn(() => true) }));
const transactionClient = {
  activity: { updateMany: mocks.activityUpdateMany },
  registration: {
    count: mocks.registrationCount,
    findMany: mocks.registrationFindMany,
    updateMany: mocks.registrationUpdateMany,
    deleteMany: mocks.registrationDeleteMany,
  },
  activityManager: { updateMany: mocks.activityManagerUpdateMany },
  pendingRegistrationApproval: { findFirst: mocks.findPendingApproval },
  userFlag: { findMany: mocks.existingFlags, groupBy: mocks.yellowActivities, create: mocks.createFlag },
};
vi.mock("@/lib/db", () => ({ db: { activity: { findUnique: mocks.activityFindUnique }, $transaction: mocks.transaction } }));
vi.mock("@/lib/settings", () => ({ getSetting: async () => 3 }));
vi.mock("@/lib/flags", () => ({
  getFlagSettings: async () => ({ flag_expiry_days_yellow: 180 }),
}));
vi.mock("@/lib/r2", () => ({
  deleteFile: vi.fn(),
  getKeyFromUrl: vi.fn(),
  headObject: mocks.headObject,
}));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));

import { PATCH } from "./route";

const version = "2026-09-10T20:00:00.000Z";
const activity = {
  metadata: { route: "Alps", qrCodeUrl: "qr" },
  status: "open",
  updatedAt: new Date(version),
  activityManagers: [{ userEmail: "manager@example.com", role: "manager", status: "confirmed" }],
};
const recap = {
  description: "Great hike",
  albumUrl: "https://photos.app.goo.gl/album1234",
  photoKeys: [
    "activity-recaps/activity-1/12345678-1234-1234-1234-123456789012.jpg",
    "activity-recaps/activity-1/12345678-1234-1234-1234-123456789013.png",
  ],
  groupPhotoAnonymized: true,
};

function finish(body: unknown = { status: "completed", version, recap }) {
  const request = new Request("http://localhost/api/activities/activity-1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return PATCH(request as never, { params: Promise.resolve({ id: "activity-1" }) });
}

describe("completing an activity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activityFindUnique.mockResolvedValue(activity);
    mocks.activityUpdateMany.mockResolvedValue({ count: 1 });
    mocks.registrationCount.mockResolvedValue(1);
    mocks.registrationFindMany.mockResolvedValue([]);
    mocks.findPendingApproval.mockResolvedValue(null);
    mocks.existingFlags.mockResolvedValue([]);
    mocks.yellowActivities.mockResolvedValue([]);
    mocks.headObject.mockResolvedValue({ sizeBytes: 24, contentType: "image/jpeg" });
    mocks.transaction.mockImplementation((callback) => callback(transactionClient));
  });

  it("stores the recap and defaults still-confirmed registrations to attended in one transaction", async () => {
    expect((await finish()).status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.activityUpdateMany).toHaveBeenCalledWith({
      where: { id: "activity-1", status: "open", updatedAt: activity.updatedAt },
      data: { status: "completed", metadata: { route: "Alps" }, recapDescription: recap.description, recapAlbumUrl: recap.albumUrl, recapPhotoKeys: recap.photoKeys },
    });
    expect(mocks.registrationUpdateMany).toHaveBeenCalledWith({
      where: {
        activityId: "activity-1",
        status: "registration_confirmed",
      },
      data: { status: "attended" },
    });
    expect(mocks.registrationDeleteMany).toHaveBeenCalledWith({
      where: { activityId: "activity-1", status: "registered" },
    });
  });

  it.each([
    undefined,
    { ...recap, photoKeys: recap.photoKeys.slice(0, 1) },
    { ...recap, photoKeys: [recap.photoKeys[0], recap.photoKeys[0]] },
    { ...recap, groupPhotoAnonymized: false },
    { ...recap, albumUrl: "https://photos.app.goo.gl.example.com/album" },
  ])("rejects an invalid completion recap before modifying the activity", async (invalidRecap) => {
    expect((await finish({ status: "completed", version, recap: invalidRecap })).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("accepts an empty album link but rejects missing uploaded photos", async () => {
    const body = { status: "completed", version, recap: { ...recap, albumUrl: "" } };
    mocks.headObject.mockResolvedValueOnce(null);
    expect((await finish(body)).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect((await finish(body)).status).toBe(200);
  });

  it("does not issue flags or change attendance if another completion wins", async () => {
    mocks.activityUpdateMany.mockResolvedValue({ count: 0 });
    expect((await finish()).status).toBe(409);
    expect(mocks.registrationFindMany).not.toHaveBeenCalled();
    expect(mocks.registrationUpdateMany).not.toHaveBeenCalled();
    expect(mocks.createFlag).not.toHaveBeenCalled();
  });

  it("leaves staged registrations intact while they are waiting to finalize", async () => {
    mocks.findPendingApproval.mockResolvedValue({ id: "pending-approval" });
    expect((await finish()).status).toBe(409);
    expect(mocks.registrationDeleteMany).not.toHaveBeenCalled();
    expect(mocks.registrationUpdateMany).not.toHaveBeenCalled();
  });

  it("skips members already flagged for this activity and counts distinct prior yellow activities", async () => {
    mocks.registrationFindMany.mockResolvedValue([
      { userEmail: "repeat@example.com", pendingFlag: "yellow" },
      { userEmail: "new@example.com", pendingFlag: "yellow", pendingFlagReason: "Reason" },
    ]);
    mocks.existingFlags.mockResolvedValue([{ userEmail: "repeat@example.com" }, { userEmail: "repeat@example.com" }]);
    mocks.yellowActivities.mockResolvedValue([{ activityId: "one-prior-activity" }]);

    expect((await finish()).status).toBe(200);
    expect(mocks.yellowActivities).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      by: ["activityId"],
      where: expect.objectContaining({ userEmail: "new@example.com", flagType: "yellow", invalidated: false }),
    }));
    expect(mocks.createFlag).toHaveBeenCalledExactlyOnceWith({ data: {
      userEmail: "new@example.com", activityId: "activity-1", flagType: "yellow", reason: "Reason", issuedBy: "manager@example.com",
    } });
  });
});
