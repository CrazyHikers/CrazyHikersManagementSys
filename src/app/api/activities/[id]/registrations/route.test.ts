import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ stageApproval: vi.fn(), undo: vi.fn(), update: vi.fn(), transaction: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {
  registration: { update: mocks.update },
  pendingRegistrationApproval: { deleteMany: mocks.undo },
  $transaction: mocks.transaction,
} }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { role: "manager" } }) }));
vi.mock("@/lib/permissions", () => ({ can: () => true, canApproveRegistrations: () => true }));
vi.mock("@/lib/registration-approvals", () => ({ stageRegistrationApproval: mocks.stageApproval }));

import { PATCH } from "./route";

function updateRegistration(body: unknown) {
  const request = new Request("http://localhost/api/activities/hike/registrations", { method: "PATCH", body: JSON.stringify(body) });
  return PATCH(request as never, { params: Promise.resolve({ id: "hike" }) });
}

const approval = { userEmail: "member@example.com", status: "registration_confirmed" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stageApproval.mockResolvedValue({ approval: { id: "approval-1", finalizeAt: "2026-12-11T12:10:00.000Z" } });
  mocks.undo.mockResolvedValue({ count: 1 });
});

it("blocks approval with an active flag before changing the registration", async () => {
  mocks.stageApproval.mockResolvedValue({ error: "Active flag", code: "REGISTRATION_FLAG_ACTIVE" });
  const response = await updateRegistration(approval);
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe("REGISTRATION_FLAG_ACTIVE");
  expect(mocks.update).not.toHaveBeenCalled();
});

it("returns the staged approval without confirming the registration", async () => {
  const response = await updateRegistration(approval);
  expect(response.status).toBe(200);
  expect((await response.json()).approval.id).toBe("approval-1");
  expect(mocks.stageApproval).toHaveBeenCalledWith("hike", approval.userEmail);
  expect(mocks.update).not.toHaveBeenCalled();
});

it("undoes only the matching approval that is still within its 10-minute window", async () => {
  const undo = { ...approval, status: "registered", approvalId: "approval-1" };
  expect((await updateRegistration(undo)).status).toBe(200);
  expect(mocks.undo).toHaveBeenCalledWith({ where: {
    id: undo.approvalId,
    activityId: "hike",
    userEmail: undo.userEmail,
    finalizedAt: null,
    finalizeAt: { gt: expect.any(Date) },
    registration: { status: "registered", activity: { status: "open" } },
  } });
  mocks.undo.mockResolvedValue({ count: 0 });
  const late = await updateRegistration(undo);
  expect(late.status).toBe(409);
  expect((await late.json()).code).toBe("APPROVAL_WINDOW_CLOSED");
  expect(mocks.update).not.toHaveBeenCalled();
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
