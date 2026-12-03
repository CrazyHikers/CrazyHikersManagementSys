import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), upload: vi.fn(), flushAttendance: vi.fn(), fetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));
vi.mock("./activity-recap-upload", () => ({ uploadRecapPhoto: mocks.upload }));

import { ActivityCompletionDialog } from "./activity-completion-dialog";

const landscape = new File(["landscape"], "scenery.jpg", { type: "image/jpeg" });
const group = new File(["group"], "group.png", { type: "image/png" });

function openDialog() {
  render(<ActivityCompletionDialog activityId="hike" version="version" disabled={false} flushAttendance={mocks.flushAttendance} />);
  fireEvent.click(screen.getByRole("button", { name: "finishActivity" }));
  return screen.getByRole("button", { name: "publishAndFinish" }).closest("form")!;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.upload.mockImplementation(async (_id, file: File) => file.name);
  mocks.flushAttendance.mockResolvedValue(true);
  mocks.fetch.mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", mocks.fetch);
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: () => "blob:https://example.com/photo",
    revokeObjectURL: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("requires the scenery photo, group photo and anonymization confirmation before uploading", () => {
  const form = openDialog();
  fireEvent.change(screen.getByLabelText("landscapeLabel"), { target: { files: [landscape] } });
  fireEvent.submit(form);
  expect(screen.getByRole("alert").textContent).toBe("requiredCompletionPhotos");
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("reuses uploaded photos after an attendance save failure and completes without an album", async () => {
  mocks.flushAttendance.mockResolvedValueOnce(false);
  const form = openDialog();
  fireEvent.change(screen.getByLabelText("landscapeLabel"), { target: { files: [landscape] } });
  fireEvent.change(screen.getByLabelText("groupPhotoLabel"), { target: { files: [group] } });
  fireEvent.click(screen.getByRole("checkbox", { name: "groupPhotoConfirmation" }));
  fireEvent.submit(form);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("attendanceSaveFailed"));
  expect(mocks.fetch).not.toHaveBeenCalled();

  fireEvent.submit(form);
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
  expect(mocks.upload).toHaveBeenCalledTimes(2);
  expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith("/api/activities/hike", expect.objectContaining({ method: "PATCH" }));
  expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({
    status: "completed",
    version: "version",
    recap: { albumUrl: "", description: "", groupPhotoAnonymized: true, photoKeys: ["scenery.jpg", "group.png"] },
  });
});
