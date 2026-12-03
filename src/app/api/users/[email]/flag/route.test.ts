import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(), lockActivity: vi.fn(), findRegistration: vi.fn(), findFlag: vi.fn(), updateRegistration: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: { $transaction: mocks.transaction } }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { role: "manager" } }) }));
vi.mock("@/lib/permissions", () => ({ can: () => true }));
vi.mock("@/lib/flags", () => ({}));

import { DELETE, POST } from "./route";

function setFlag(flagType = "yellow") {
  const request = new Request("http://localhost/api/users/member/flag", {
    method: "POST",
    body: JSON.stringify({ activityId: "hike", flagType, reason: "Reason" }),
  });
  return POST(request as never, { params: Promise.resolve({ email: "member@example.com" }) });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation((callback) => callback({
    $queryRaw: mocks.lockActivity,
    registration: { findUnique: mocks.findRegistration, update: mocks.updateRegistration },
    userFlag: { findFirst: mocks.findFlag },
  }));
  mocks.lockActivity.mockResolvedValue([{ id: "hike" }]);
  mocks.findRegistration.mockResolvedValue({ status: "attended", pendingFlag: null });
  mocks.findFlag.mockResolvedValue(null);
});

it("allows one pending flag and rejects attempts to overwrite or toggle it", async () => {
  expect((await setFlag()).status).toBe(200);
  mocks.findRegistration.mockResolvedValue({ status: "attended", pendingFlag: "yellow" });
  for (const type of ["yellow", "red"]) {
    const response = await setFlag(type);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("ACTIVITY_FLAG_EXISTS");
  }
  expect(mocks.updateRegistration).toHaveBeenCalledTimes(1);
});

it("rejects another flag when the activity already issued one", async () => {
  mocks.findFlag.mockResolvedValue({ id: "historical-flag" });
  expect((await setFlag()).status).toBe(409);
  expect(mocks.updateRegistration).not.toHaveBeenCalled();
});

it("does not change pending flags after completion claims the activity", async () => {
  mocks.lockActivity.mockResolvedValue([]);
  expect((await setFlag()).status).toBe(409);
  expect(mocks.findRegistration).not.toHaveBeenCalled();
});

it("still allows a leader to clear a pending flag explicitly", async () => {
  const request = new Request("http://localhost/api/users/member/flag", {
    method: "DELETE",
    body: JSON.stringify({ activityId: "hike" }),
  });
  const response = await DELETE(request as never, { params: Promise.resolve({ email: "member@example.com" }) });
  expect(response.status).toBe(200);
  expect(mocks.updateRegistration).toHaveBeenCalledWith(expect.objectContaining({ data: { pendingFlag: null, pendingFlagReason: null } }));
});
