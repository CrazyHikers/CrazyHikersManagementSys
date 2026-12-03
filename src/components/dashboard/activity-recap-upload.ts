export async function uploadRecapPhoto(activityId: string, file: File): Promise<string> {
  const data = new FormData();
  data.append("file", file);
  data.append("folder", `activity-recaps/${activityId}`);
  const response = await fetch("/api/upload", { method: "POST", body: data });
  if (!response.ok) throw new Error("Photo upload failed");
  const { key } = await response.json();
  if (typeof key !== "string" || !key) throw new Error("Missing photo key");
  return key;
}
