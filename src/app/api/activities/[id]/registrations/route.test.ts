import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findFlag: vi.fn(), findActivity: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {
  userFlag: { findFirst: mocks.findFlag },
  activity: { findUnique: mocks.findActivity },
  registration: { update: mocks.update },
  registrationProposal: { deleteMany: vi.fn() },
  $transaction: mocks.transaction,
} }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { role: "manager" } }) }));
vi.mock("@/lib/permissions", () => ({ can: () => true, canApproveRegistrations: () => true }));
vi.mock("@/lib/settings", () => ({ getSettings: async () => ({
  ban_duration_yellow: 7, ban_duration_red: 30, flag_expiry_days_yellow: 180, flag_expiry_days_red: 365,
}) }));
vi.mock("@/lib/activity", () => ({ findSameDayCommitment: async () => null }));
vi.mock("@/lib/notify", () => ({}));

import { PATCH } from "./route";

function updateRegistration(body: unknown) {
  const request = new Request("http://localhost/api/activities/hike/registrations", { method: "PATCH", body: JSON.stringify(body) });
  return PATCH(request as never, { params: Promise.resolve({ id: "hike" }) });
}

const approval = { userEmail: "member@example.com", status: "registration_confirmed" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findActivity.mockResolvedValue(null);
  mocks.findFlag.mockResolvedValue(null);
});

it("blocks approval with an active flag before changing the registration", async () => {
  mocks.findFlag.mockResolvedValue({ id: "yellow-flag" });
  const response = await updateRegistration(approval);
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe("REGISTRATION_FLAG_ACTIVE");
  const { where } = mocks.findFlag.mock.calls[0][0];
  expect(where).toMatchObject({
    userEmail: approval.userEmail,
    invalidated: false,
    OR: [
      { flagType: "yellow", activity: { date: { gt: expect.any(Date) } } },
      { flagType: "red", activity: { date: { gt: expect.any(Date) } } },
    ],
  });
  expect(mocks.update).not.toHaveBeenCalled();
});

it("approves an eligible pending registration and guards the write against a new flag", async () => {
  expect((await updateRegistration(approval)).status).toBe(200);
  expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ status: "registered", user: { flags: { none: expect.objectContaining({ invalidated: false }) } } }),
    data: { status: "registration_confirmed", confirmedAt: expect.any(Date) },
  }));
});

it("does not allow a pending registration to skip approval through attendance updates", async () => {
  const attendance = { userEmail: approval.userEmail, status: "attended" };
  expect((await updateRegistration({ updates: [attendance] })).status).toBe(200);
  expect((await updateRegistration(attendance)).status).toBe(200);
  for (const [update] of mocks.update.mock.calls) {
    expect(update.where.status).toEqual({ in: ["registration_confirmed", "attended", "absent"] });
  }
  expect(mocks.update).toHaveBeenCalledTimes(2);
});
