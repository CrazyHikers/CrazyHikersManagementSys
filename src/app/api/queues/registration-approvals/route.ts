import { handleCallback } from "@vercel/queue";
import { finalizeRegistrationApproval } from "@/lib/registration-approvals";

export const POST = handleCallback<{ approvalId: string }>(async ({ approvalId }) => {
  await finalizeRegistrationApproval(approvalId);
});
