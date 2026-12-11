import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  notify: vi.fn(),
  find: vi.fn(),
  count: vi.fn(),
  findFlag: vi.fn(),
  updateRegistrations: vi.fn(),
  findApproval: vi.fn(),
  create: vi.fn(),
  removeApprovals: vi.fn(),
  updateApproval: vi.fn(),
  deleteProposals: vi.fn(),
  conflict: vi.fn(),
}));

vi.mock("@vercel/queue", () => ({ send: mocks.send }));
vi.mock("@/lib/db", () => {
  const tx = {
    userFlag: { findFirst: mocks.findFlag },
    registration: { findUnique: mocks.find, count: mocks.count, updateMany: mocks.updateRegistrations },
    pendingRegistrationApproval: {
      findUnique: mocks.findApproval, create: mocks.create, deleteMany: mocks.removeApprovals, update: mocks.updateApproval,
    },
    registrationProposal: { deleteMany: mocks.deleteProposals },
  };
  return { db: { $transaction: (run: (connection: typeof tx) => Promise<unknown>) => run(tx) } };
});
vi.mock("@/lib/settings", () => ({ getSettings: async () => ({
  ban_duration_yellow: 7, ban_duration_red: 30, flag_expiry_days_yellow: 180, flag_expiry_days_red: 365,
}) }));
vi.mock("@/lib/activity", () => ({ findSameDayCommitment: mocks.conflict }));
vi.mock("@/lib/notify", () => ({ notify: mocks.notify, registrationConfirmedDispatch: (meta: unknown) => meta }));

import { finalizeRegistrationApproval, stageRegistrationApproval } from "./registration-approvals";

const member = "member@example.com";
const activity = { id: "hike", title: "Test hike", status: "open", date: new Date("2026-12-20"), capacity: 4 };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.find.mockResolvedValue({ status: "registered", activity, pendingApproval: null });
  mocks.count.mockResolvedValue(0);
  mocks.create.mockImplementation(async ({ data }) => ({ id: "approval-1", finalizeAt: data.finalizeAt }));
});

it("stages for 600 seconds and makes no change to the member's registration", async () => {
  const before = Date.now();
  const result = await stageRegistrationApproval(activity.id, member);
  expect(result.approval?.finalizeAt.getTime()).toBeGreaterThanOrEqual(before + 600_000);
  expect(mocks.send).toHaveBeenCalledWith("registration-approvals", { approvalId: "approval-1" }, {
    delaySeconds: 600, idempotencyKey: "approval-1",
  });
  expect(mocks.updateRegistrations).not.toHaveBeenCalled();
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("keeps staged approvals within capacity and continues to block active flags", async () => {
  mocks.findFlag.mockResolvedValueOnce({ id: "active-flag" });
  expect((await stageRegistrationApproval(activity.id, member)).code).toBe("REGISTRATION_FLAG_ACTIVE");
  mocks.count.mockResolvedValueOnce(activity.capacity);
  expect((await stageRegistrationApproval(activity.id, member)).error).toMatch(/capacity/);
  expect(mocks.count).toHaveBeenCalledWith({ where: { activityId: activity.id, OR: [
    { status: { in: ["registration_confirmed", "attended"] } },
    { status: "registered", pendingApproval: { isNot: null } },
  ] } });
  expect(mocks.send).not.toHaveBeenCalled();
});

it("does nothing after withdrawal, undo, or a consumed queue message", async () => {
  mocks.findApproval.mockResolvedValue(null);
  await finalizeRegistrationApproval("missing-approval");
  expect(mocks.updateRegistrations).not.toHaveBeenCalled();
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("rejects early delivery and finalizes a due approval before attempting notification even with no channels", async () => {
  const approval = { activityId: activity.id, userEmail: member, registration: { activity } };
  mocks.findApproval.mockResolvedValueOnce({ ...approval, finalizeAt: new Date(Date.now() + 60_000) });
  await expect(finalizeRegistrationApproval("approval-1")).rejects.toThrow("not due");
  expect(mocks.updateRegistrations).not.toHaveBeenCalled();

  mocks.findApproval
    .mockResolvedValueOnce({ ...approval, finalizeAt: new Date(Date.now() - 1000) })
    .mockResolvedValueOnce({ ...approval, registration: { activity, status: "registration_confirmed" } });
  mocks.updateRegistrations.mockResolvedValue({ count: 1 });
  mocks.removeApprovals.mockResolvedValue({ count: 1 });
  mocks.notify.mockResolvedValue([]);

  await finalizeRegistrationApproval("approval-1");
  expect(mocks.updateRegistrations).toHaveBeenCalledWith({
    where: {
      activityId: activity.id, userEmail: member, status: "registered", pendingApproval: { is: { id: "approval-1" } },
      activity: { status: "open" }, user: { flags: { none: expect.objectContaining({ invalidated: false }) } },
    },
    data: { status: "registration_confirmed", confirmedAt: expect.any(Date) },
  });
  expect(mocks.updateApproval.mock.invocationCallOrder[0]).toBeLessThan(mocks.notify.mock.invocationCallOrder[0]);
  expect(mocks.notify).toHaveBeenCalledOnce();
});
