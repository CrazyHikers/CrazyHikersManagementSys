"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { isGooglePhotosAlbumUrl, MAX_RECAP_TEXT, RECAP_IMAGE_TYPES } from "@/lib/activity-recap";
import { uploadRecapPhoto } from "./activity-recap-upload";

export function ActivityCompletionDialog({ activityId, version, disabled, flushAttendance }: {
  activityId: string;
  version: string;
  disabled: boolean;
  flushAttendance: () => Promise<boolean>;
}) {
  const t = useTranslations("dashboard.activities");
  const recapT = useTranslations("recap");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState("");
  const [groupPhotoAnonymized, setGroupPhotoAnonymized] = useState(false);
  const uploaded = useRef<{ landscape?: string; group?: string }>({});

  function changeOpen(next: boolean) {
    if (busy) return;
    setOpen(next);
    if (next) {
      setError("");
      setGroupPhotoAnonymized(false);
      uploaded.current = {};
    }
  }

  async function finish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || finished) return;
    const fields = event.currentTarget.elements;
    const form = new FormData(event.currentTarget);
    const landscape = (fields.namedItem("landscape") as HTMLInputElement).files?.[0];
    const group = (fields.namedItem("group") as HTMLInputElement).files?.[0];
    const albumUrl = String(form.get("albumUrl") ?? "").trim();
    const description = String(form.get("description") ?? "");
    if (!landscape?.size || !group?.size || !groupPhotoAnonymized) {
      setError(recapT("requiredCompletionPhotos"));
      return;
    }
    if (!RECAP_IMAGE_TYPES.includes(landscape.type) || !RECAP_IMAGE_TYPES.includes(group.type)) {
      setError(recapT("uploadFailed"));
      return;
    }
    if (albumUrl && !isGooglePhotosAlbumUrl(albumUrl)) {
      setError(recapT("googleAlbumInvalid"));
      return;
    }

    setBusy(true);
    setError("");
    try {
      try {
        uploaded.current.landscape ??= await uploadRecapPhoto(activityId, landscape);
        uploaded.current.group ??= await uploadRecapPhoto(activityId, group);
      } catch {
        setError(recapT("uploadFailed"));
        return;
      }
      if (!(await flushAttendance())) {
        setError(recapT("attendanceSaveFailed"));
        return;
      }
      const response = await fetch(`/api/activities/${activityId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: "completed",
          version,
          recap: { albumUrl, description, groupPhotoAnonymized, photoKeys: [uploaded.current.landscape, uploaded.current.group] },
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setError(recapT(response.status === 409 ? "conflict" : body?.code === "NO_CONFIRMED_MEMBERS" ? "noConfirmedMembers" : "finishFailed"));
        return;
      }
      setFinished(true);
      setOpen(false);
      toast.success(t("activityFinished"));
      router.refresh();
    } catch {
      setError(recapT("finishFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<Button size="sm" className="bg-green-600 hover:bg-green-700" disabled={disabled || finished} />}>
        {t("finishActivity")}
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl" showCloseButton={!busy}>
        <DialogHeader className="pr-6">
          <DialogTitle>{recapT("finishTitle")}</DialogTitle>
          <DialogDescription>{t("finishConfirmDescription")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={finish} className="space-y-4">
          <fieldset disabled={busy} className="space-y-4 disabled:opacity-60">
            <p className="text-muted-foreground">{recapT("finishPublicHelp")}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <CompletionPhotoField name="landscape" label={recapT("landscapeLabel")} onChange={() => { delete uploaded.current.landscape; }} />
              <CompletionPhotoField name="group" label={recapT("groupPhotoLabel")} onChange={() => {
                delete uploaded.current.group;
                setGroupPhotoAnonymized(false);
              }} />
            </div>
            <Label className="items-start leading-normal">
              <input type="checkbox" required checked={groupPhotoAnonymized} onChange={(event) => setGroupPhotoAnonymized(event.target.checked)} className="mt-0.5 size-4 shrink-0 accent-green-700" />
              {recapT("groupPhotoConfirmation")}
            </Label>
            <div className="space-y-2">
              <Label htmlFor="finish-album">{recapT("googleAlbumLabel")}</Label>
              <Input name="albumUrl" id="finish-album" type="url" maxLength={2048} placeholder="https://photos.app.goo.gl/…" />
              <p className="text-xs text-muted-foreground">{recapT("googleAlbumHelp")}</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="finish-description">{recapT("descriptionLabel")}</Label>
              <Textarea name="description" id="finish-description" rows={3} maxLength={MAX_RECAP_TEXT} />
            </div>
          </fieldset>
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>{t("cancelAction")}</DialogClose>
            <Button type="submit" className="bg-green-600 hover:bg-green-700" disabled={busy || finished}>
              {busy ? recapT("working") : recapT("publishAndFinish")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CompletionPhotoField({ name, label, onChange }: { name: string; label: string; onChange: () => void }) {
  const [preview, setPreview] = useState("");
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  return (
    <div className="min-w-0 space-y-2 rounded-lg border p-3">
      <Label htmlFor={`finish-${name}`}>{label}</Label>
      <Input id={`finish-${name}`} name={name} type="file" required accept={RECAP_IMAGE_TYPES.join(",")} onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        setPreview(file && RECAP_IMAGE_TYPES.includes(file.type) ? URL.createObjectURL(file) : "");
        onChange();
      }} />
      {preview && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={preview} alt={label} className="aspect-[4/3] w-full rounded-md bg-muted object-contain" />
      )}
    </div>
  );
}
