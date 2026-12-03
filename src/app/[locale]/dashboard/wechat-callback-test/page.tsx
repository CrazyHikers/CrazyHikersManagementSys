import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { auth } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { getBaseUrl } from "@/lib/url";
import { createWeChatCallbackTest, getWeChatTestSecret, readWeChatCallbackTest, WECHAT_APP_ID_PATTERN } from "@/lib/wechat/callback-test";

export default async function WeChatCallbackTestPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ appId?: string | string[]; test?: string | string[] }>;
}) {
  const session = await auth();
  if (!session?.user || !can(session, "settings.edit")) notFound();

  const { locale } = await params;
  const { appId, test: ticket } = await searchParams;
  const path = "/" + locale + "/dashboard/wechat-callback-test";
  const secret = getWeChatTestSecret();
  if (secret && typeof appId === "string") {
    const created = createWeChatCallbackTest(appId.trim(), secret);
    if (created) redirect(path + "?test=" + created.ticket);
  }

  const t = await getTranslations("wechatCallbackTest");
  const test = secret && typeof ticket === "string" ? readWeChatCallbackTest(ticket, secret) : null;
  const expires = test ? new Intl.DateTimeFormat(locale, {
    timeStyle: "short",
    timeZone: "Europe/Zurich",
  }).format(test.expiresAt) : "";
  const fields = test ? [
    { name: "URL", value: getBaseUrl() + "/api/wechat/callback-test/" + test.ticket },
    { name: "Token", value: test.token },
    { name: "EncodingAESKey", value: test.encodingAESKey },
  ] : [];

  return (
    <div className="max-w-2xl space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-xl">{t("title")}</CardTitle>
          <CardDescription>{t("description")}</CardDescription>
        </CardHeader>
        <CardContent>
          <form action={path} method="get" className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="wechat-app-id">{t("appId")}</Label>
              <Input id="wechat-app-id" name="appId" pattern={WECHAT_APP_ID_PATTERN} required
                autoComplete="off" spellCheck={false} placeholder="wx…" defaultValue={test?.appId}
                aria-describedby="wechat-app-id-help" className="max-w-sm font-mono" />
              <p id="wechat-app-id-help" className="text-sm text-muted-foreground">{t("appIdHelp")}</p>
            </div>
            <Button type="submit" disabled={!secret}>{t("generate")}</Button>
            {!secret && <p role="alert" className="text-sm text-destructive">{t("unavailable")}</p>}
            {secret && appId && <p role="alert" className="text-sm text-destructive">{t("invalidAppId")}</p>}
            {secret && ticket && !test && <p role="alert" className="text-sm text-destructive">{t("expired")}</p>}
          </form>
        </CardContent>
      </Card>
      {test && (
        <Card>
          <CardHeader>
            <CardTitle>{t("credentials")}</CardTitle>
            <CardDescription>{t("expiresAt", { time: expires })}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {fields.map(({ name, value }) => (
              <div key={name} className="space-y-2">
                <Label htmlFor={"wechat-test-" + name}>{name}</Label>
                <Input id={"wechat-test-" + name} className="font-mono" value={value} readOnly spellCheck={false} />
              </div>
            ))}
            <p className="text-sm">{t("mode")}</p>
            <div className="space-y-2 rounded-lg border bg-muted/60 p-3">
              <Label htmlFor="wechat-test-message">{t("message")}</Label>
              <Input id="wechat-test-message" className="max-w-sm font-mono" value={test.testMessage} readOnly />
              <p className="text-sm text-muted-foreground">{t("messageHelp")}</p>
            </div>
            <p className="text-sm text-muted-foreground">{t("restore")}</p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
